import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  initializeOpenCodeInterruptJournal, INTERRUPT_JOURNAL_LIMIT, OpenCodeInterruptJournal, type InterruptJournalTarget
} from './delivery/opencode-interrupt-journal';
import { canonicalDeliveryJson, deliveryDigest } from './delivery/snapshots';

const exec = promisify(execFile);
const baseTime = Date.parse('2026-01-01T12:00:00.000Z');
const at = (offset:number) => new Date(baseTime+offset).toISOString();
const clock = () => new Date(baseTime+100_000);
const target = (n=1):InterruptJournalTarget => ({instanceId:'INSTANCE-DEMO',sessionId:'SESSION-DEMO',executionRef:`REF-DEMO-${n}`,
  executionStartedAt:at(n),revision:n,scope:'turn'});
const fixture = () => {
  const root = mkdtempSync(join(tmpdir(),'di-interrupt-journal-'));
  const dir = join(root,'opencode-interrupt-journal');
  const file = join(dir,'journal.json');
  return {root,dir,file, cleanup:()=>rmSync(root,{recursive:true,force:true})};
};
const rejected = /Interruption journal unavailable or conflicting/;

test('interrupt journal initialization is explicit, private, fixed-name and non-destructive', () => {
  const f = fixture();
  try {
    assert.throws(()=>new OpenCodeInterruptJournal(f.root),rejected);
    assert.throws(()=>lstatSync(f.dir));
    initializeOpenCodeInterruptJournal(f.root);
    assert.equal(lstatSync(f.dir).mode & 0o7777,0o700);
    assert.equal(lstatSync(f.file).mode & 0o7777,0o600);
    const journal = new OpenCodeInterruptJournal(f.root,clock);
    assert.deepEqual(journal.snapshot(),[]);
    assert.throws(()=>initializeOpenCodeInterruptJournal(f.root),rejected);
    journal.reserve(target());
    const before = readFileSync(f.file,'utf8');
    assert.throws(()=>initializeOpenCodeInterruptJournal(f.root),rejected);
    assert.equal(readFileSync(f.file,'utf8'),before);
    rmSync(f.file);
    assert.equal(journal.canReserve(target(2)),false);
    assert.throws(()=>journal.reserve(target(2)),rejected);
    assert.throws(()=>new OpenCodeInterruptJournal(f.root,clock),rejected);
    assert.throws(()=>initializeOpenCodeInterruptJournal(f.root),rejected);
    assert.throws(()=>lstatSync(f.file));
  } finally { f.cleanup(); }
});

test('reserve commits opaque exact target before return; outcome is compare-and-swap, not stop proof', () => {
  const f = fixture();
  try {
    initializeOpenCodeInterruptJournal(f.root);
    const journal = new OpenCodeInterruptJournal(f.root,clock);
    assert.equal(journal.canReserve(target()),true);
    const {scope,...candidate}=target();
    assert.equal(scope,'turn');
    assert.equal(journal.canReserve(candidate),true);
    assert.throws(()=>journal.reserve(candidate),rejected);
    const reservation = journal.reserve(target());
    const reader = new OpenCodeInterruptJournal(f.root,clock);
    assert.deepEqual(reader.snapshot(),[reservation]);
    assert.equal(reader.canReserve(target()),false);
    assert.throws(()=>journal.reserve(target()),rejected);
    assert.throws(()=>journal.reserve({...target(),instanceId:'INSTANCE-OTHER',sessionId:'SESSION-OTHER'}),rejected);
    assert.throws(()=>journal.complete({...reservation,target:{...target(),revision:2}},'interrupted'),rejected);
    assert.throws(()=>journal.complete(reservation,'stopped'),rejected);
    assert.throws(()=>reader.complete(reservation,'interrupted'),rejected);
    const completed = journal.complete(reservation,'not-interrupted');
    assert.equal(completed.status,'not-interrupted');
    assert.deepEqual(reader.snapshot(),[completed]);
    assert.throws(()=>journal.complete(reservation,'interrupted'),rejected);
    assert.throws(()=>reader.reserve(target()),rejected);
    const stored = readFileSync(f.file,'utf8');
    assert.doesNotMatch(stored,/ses_|sh_|\/api\/|command|password|prompt/);
    assert.throws(()=>reader.reserve({...target(2),payload:'private'}),rejected);
  } finally { f.cleanup(); }
});

test('lost completion stays reserved across restart; only strictly newer evidence may reserve within same session', () => {
  const f = fixture();
  try {
    initializeOpenCodeInterruptJournal(f.root);
    const old = new OpenCodeInterruptJournal(f.root,clock).reserve(target());
    const restarted = new OpenCodeInterruptJournal(f.root,clock);
    assert.equal(restarted.snapshot()[0].status,'reserved');
    assert.throws(()=>restarted.complete(old,'interrupted'),rejected);
    assert.throws(()=>restarted.reserve({...target(),revision:2}),rejected);
    assert.throws(()=>restarted.reserve({...target(2),executionStartedAt:target().executionStartedAt}),rejected);
    assert.throws(()=>restarted.reserve({...target(2),revision:1}),rejected);
    assert.throws(()=>restarted.reserve({...target(2),executionStartedAt:at(110_000)}),rejected);
    const fresh = restarted.reserve({...target(2),scope:'shell'});
    const terminal = restarted.complete(fresh,'unconfirmed');
    assert.equal(terminal.status,'unconfirmed');
    assert.deepEqual(new OpenCodeInterruptJournal(f.root,clock).snapshot(),[old,terminal]);
    assert.throws(()=>restarted.reserve(target(2)),rejected);
    const sibling = restarted.reserve({...target(3),sessionId:'SESSION-SIBLING',revision:1});
    assert.equal(sibling.status,'reserved');
  } finally { f.cleanup(); }
});

test('separate processes cannot reserve the same execution; no automatic recovery of a lock', async () => {
  const f = fixture();
  try {
    initializeOpenCodeInterruptJournal(f.root);
    const code = `const {OpenCodeInterruptJournal}=require('./src/delivery/opencode-interrupt-journal');
      try { new OpenCodeInterruptJournal(process.argv[1]).reserve(JSON.parse(process.argv[2])); console.log('reserved'); }
      catch {console.log('denied');}`;
    const results = await Promise.all([1,2].map(()=>exec(process.execPath,['--import','tsx','-e',code,f.root,JSON.stringify(target())],{cwd:join(__dirname,'..'),timeout:10_000})));
    assert.deepEqual(results.map(r=>r.stdout.trim()).sort(),['denied','reserved']);
    const journal = new OpenCodeInterruptJournal(f.root);
    assert.equal(journal.snapshot().length,1);
    assert.equal(journal.canReserve(target(2)),true);
    const lock = join(f.dir,'journal.lock');
    mkdirSync(lock,{mode:0o700});
    assert.equal(journal.canReserve(target(2)),false);
    assert.throws(()=>journal.reserve(target(2)),rejected);
    assert.ok(lstatSync(lock).isDirectory());
    assert.equal(journal.snapshot().length,1);
  } finally { f.cleanup(); }
});

test('malformed, corrupt, unsafe or substituted storage never falls back to empty history', () => {
  for(const kind of ['corrupt','wrong-digest','valid-digest-conflict','file-mode','dir-mode','root-mode','symlink','hardlink','root-swap','file-missing','oversized','dir-symlink'] as const) {
    const f = fixture();
    try {
      initializeOpenCodeInterruptJournal(f.root);
      const journal = new OpenCodeInterruptJournal(f.root,clock);
      const record = journal.reserve(target());
      switch(kind) {
        case 'corrupt':writeFileSync(f.file,'{');break;
        case 'wrong-digest':writeFileSync(f.file,JSON.stringify({schemaVersion:1,records:[],digest:'0'.repeat(64)}));break;
        case 'valid-digest-conflict':{
          const data = {schemaVersion:1,records:[record,structuredClone(record)]};
          writeFileSync(f.file,canonicalDeliveryJson({...data,digest:deliveryDigest('evidence',{interruptJournal:data})}));break;
        }
        case 'file-mode':chmodSync(f.file,0o640);break;
        case 'dir-mode':chmodSync(f.dir,0o750);break;
        case 'root-mode':chmodSync(f.root,0o750);break;
        case 'symlink':renameSync(f.file,join(f.dir,'outside'));symlinkSync(join(f.dir,'outside'),f.file);break;
        case 'hardlink':linkSync(f.file,join(f.dir,'other'));break;
        case 'root-swap':renameSync(f.dir,join(f.root,'original'));mkdirSync(f.dir,{mode:0o700});break;
        case 'file-missing':rmSync(f.file);break;
        case 'oversized':writeFileSync(f.file,' '.repeat(256*1024+1));break;
        case 'dir-symlink':renameSync(f.dir,join(f.root,'original'));symlinkSync(join(f.root,'original'),f.dir);break;
      }
      assert.equal(journal.canReserve(target(2)),false,kind);
      assert.throws(()=>journal.reserve(target(2)),rejected,kind);
      assert.throws(()=>journal.complete(record,'interrupted'),rejected,kind);
      assert.throws(()=>new OpenCodeInterruptJournal(f.root,clock),rejected,kind);
    } finally { f.cleanup(); }
  }
});

test('a full bounded journal blocks new reservations permanently; existing completion remains available', () => {
  const f = fixture();
  try {
    initializeOpenCodeInterruptJournal(f.root);
    const journal = new OpenCodeInterruptJournal(f.root,clock);
    let last;
    for (let n=1;n<=INTERRUPT_JOURNAL_LIMIT;n++) last=journal.reserve(target(n));
    assert.ok(last);
    assert.equal(journal.canReserve(target(INTERRUPT_JOURNAL_LIMIT+1)),false);
    assert.throws(()=>journal.reserve(target(INTERRUPT_JOURNAL_LIMIT+1)),rejected);
    assert.equal(journal.complete(last,'unconfirmed').status,'unconfirmed');
    const reader = new OpenCodeInterruptJournal(f.root,clock);
    assert.equal(reader.snapshot().length,INTERRUPT_JOURNAL_LIMIT);
    assert.equal(reader.canReserve(target(INTERRUPT_JOURNAL_LIMIT+1)),false);
  } finally { f.cleanup(); }
});


test('local CLI initialization requires explicit execute and does not start provider or control',()=>{
  const f=fixture();
  const run=(args:string[])=>spawnSync(process.execPath,['--import','tsx','src/opencode-observer-cli.ts',...args],{
    cwd:join(__dirname,'..'),env:{...process.env,DI_AGENT_REGISTRY_DIR:f.root,OPENCODE_SERVER_PASSWORD:''},encoding:'utf8',timeout:10_000});
  try{
    assert.notEqual(run(['--initialize-interrupt-journal']).status,0);
    assert.throws(()=>lstatSync(f.dir));
    const initialized=run(['--initialize-interrupt-journal','--execute']);
    assert.equal(initialized.status,0,initialized.stderr);
    assert.deepEqual(JSON.parse(initialized.stdout),{status:'interrupt-journal-initialized',executionAuthorized:false});
    assert.deepEqual(new OpenCodeInterruptJournal(f.root).snapshot(),[]);
    assert.notEqual(run(['--initialize-interrupt-journal','--execute']).status,0);
    assert.deepEqual(new OpenCodeInterruptJournal(f.root).snapshot(),[]);
  }finally{f.cleanup();}
});
