import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { encodeCapacityJournal, type CapacityJournal } from './delivery/diagnostic-capacity-journal';
import { capacitySelectionDigest, type CapacityPin } from './delivery/diagnostic-capacity-seal';
import { appendCapacityStore, inspectCapacityStore } from './delivery/diagnostic-capacity-store';

const hash = (v: string) => createHash('sha256').update(v).digest('hex');
const binding = (n: number) => hash('binding-' + n);
const selection = { schemaVersion: 1, profile: 'comments-1000-posts-500-v1', installationDigest: hash('installation'), firstBindingDigest: binding(0) };
const initial = (): CapacityPin => ({ selectionDigest: capacitySelectionDigest(selection), sequence: 0, head: null });
const time = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString();
const reservations = (count: number, start = 0) => Array.from({ length: count }, (_, i) => ({
  id: 'MSG-' + (i + start).toString(36).toUpperCase().padStart(59, '0'), digest: hash(String(i + start)),
}));
const journal = (n: number, ancestors: CapacityJournal['ancestors'], count: number): CapacityJournal => ({
  schemaVersion: 3, mode: 'offline-capacity-journal', profile: 'comments-1000-posts-500-v1',
  bindingDigest: binding(n), lastPostAt: time(n + 1), lastFingerprint: hash('status-' + n),
  posts: count, ancestors, requests: reservations(count, ancestors.length),
});
const staged = (source: CapacityJournal, next: number): CapacityJournal => ({
  ...source, bindingDigest: binding(next), posts: 0, ancestors: [...source.ancestors, ...source.requests], requests: [],
});
function fixture(t: TestContext) {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'di-capacity-store-')));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, 'checkout'), dir = join(parent, 'evidence');
  mkdirSync(root, { mode: 0o700 }); mkdirSync(dir, { mode: 0o700 });
  return { parent, root, dir };
}
const snapshot = (dir: string) => Object.fromEntries(readdirSync(dir).sort().map(n => [n, readFileSync(join(dir, n)).toString('base64')]));
const first = () => { const source = journal(0, [], 2); return { source: encodeCapacityJournal(source), next: encodeCapacityJournal(staged(source, 1)) }; };

test('durable eight-epoch capacity store reopens exact 4000 retained reservations, never changes prior files', t => {
  const f = fixture(t); let pin = initial(), ancestors: CapacityJournal['ancestors'] = [];
  let prior: Record<string, string> = {};
  const start = performance.now();
  for (let i = 0; i < 8; i++) {
    const source = journal(i, ancestors, 500), next = staged(source, i + 1);
    const result = appendCapacityStore(f.dir, f.root, selection, pin, encodeCapacityJournal(source), encodeCapacityJournal(next));
    assert.equal(result.pinPersistenceVerified, false);
    assert.equal(result.externalPinAuthenticated, false);
    assert.equal(result.executionAuthorized, false);
    assert.equal(result.localPublicationVerified, true);
    for (const [name, data] of Object.entries(prior)) assert.equal(readFileSync(join(f.dir, name)).toString('base64'), data);
    prior = snapshot(f.dir); pin = result.nextPinProposal; ancestors = next.ancestors;
    assert.equal(pin.sequence, i + 1);
    assert.equal(Object.keys(prior).length, 2 * (i + 1));
  }
  const live = journal(8, ancestors, 500);
  const reopened = inspectCapacityStore(f.dir, f.root, selection, JSON.parse(JSON.stringify(pin)), encodeCapacityJournal(live));
  assert.equal(reopened.sealedEpochs, 8);
  assert.equal(reopened.retainedReservations, 4000);
  assert.equal(reopened.currentReservedRequests, 500);
  assert.equal(reopened.artifactBytes, 2685001);
  assert.equal(reopened.liveRollbackVerified, false);
  assert.equal(reopened.automaticReplay, false);
  assert.equal(reopened.executionAuthorized, false);
  for (const name of readdirSync(f.dir)) { const s = lstatSync(join(f.dir, name)); assert.equal(s.mode & 0o777, 0o600); assert.equal(s.nlink, 1); }
  assert.throws(() => appendCapacityStore(f.dir, f.root, selection, pin, encodeCapacityJournal(live), encodeCapacityJournal(staged(live, 9))));
  assert.deepEqual(snapshot(f.dir), prior);
  t.diagnostic('eight publications and reopen ms: ' + Math.round(performance.now() - start));
});

test('missing, extra, stale pin or tampered descriptor and diary fail without recovery', t => {
  const f = fixture(t), { source, next } = first(), pin = initial();
  assert.throws(() => inspectCapacityStore(f.dir, f.root, selection, null, next));
  const result = appendCapacityStore(f.dir, f.root, selection, pin, source, next), good = result.nextPinProposal;
  assert.throws(() => inspectCapacityStore(f.dir, f.root, selection, pin, source));
  assert.throws(() => appendCapacityStore(f.dir, f.root, selection, pin, source, next));
  assert.throws(() => inspectCapacityStore(f.dir, f.root, selection, { ...good, head: hash('fork') }, next));
  const paths = readdirSync(f.dir).sort(), artifact = join(f.dir, paths.find(n => n.startsWith('artifact-'))!), descriptor = join(f.dir, paths.find(n => n.startsWith('seal-'))!);
  const bytes = readFileSync(artifact), desc = readFileSync(descriptor);
  rmSync(artifact); assert.throws(() => inspectCapacityStore(f.dir, f.root, selection, good, next));
  writeFileSync(artifact, Buffer.from('{"partial":'), { mode: 0o600 });
  assert.throws(() => inspectCapacityStore(f.dir, f.root, selection, good, next));
  writeFileSync(artifact, bytes);
  writeFileSync(descriptor, Buffer.concat([desc, Buffer.from(' ')]));
  assert.throws(() => inspectCapacityStore(f.dir, f.root, selection, good, next));
  writeFileSync(descriptor, desc);
  writeFileSync(join(f.dir, '.pending-unknown'), 'partial', { mode: 0o600 });
  const blocked = snapshot(f.dir);
  assert.throws(() => inspectCapacityStore(f.dir, f.root, selection, good, next));
  assert.deepEqual(snapshot(f.dir), blocked);
});

test('invalid input causes no publication; foreign lock and unsafe paths/links are not removed', t => {
  const f = fixture(t), { source, next } = first(), pin = initial();
  assert.throws(() => appendCapacityStore(f.dir, f.root, selection, pin, source, source));
  assert.deepEqual(readdirSync(f.dir), []);
  assert.throws(() => appendCapacityStore(f.root, f.root, selection, pin, source, next));
  assert.throws(() => appendCapacityStore(f.parent, f.root, selection, pin, source, next));
  const alias = join(f.parent, 'alias'); symlinkSync(f.dir, alias);
  assert.throws(() => appendCapacityStore(alias, f.root, selection, pin, source, next));
  chmodSync(f.dir, 0o750);
  assert.throws(() => appendCapacityStore(f.dir, f.root, selection, pin, source, next));
  chmodSync(f.dir, 0o700);
  const lock = join(f.dir, 'writer.lock'); writeFileSync(lock, 'foreign', { mode: 0o600 });
  assert.throws(() => appendCapacityStore(f.dir, f.root, selection, pin, source, next));
  assert.equal(readFileSync(lock, 'utf8'), 'foreign');
  rmSync(lock);
  const good = appendCapacityStore(f.dir, f.root, selection, pin, source, next).nextPinProposal;
  const artifact = join(f.dir, readdirSync(f.dir).find(n => n.startsWith('artifact-'))!);
  chmodSync(artifact, 0o644); assert.throws(() => inspectCapacityStore(f.dir, f.root, selection, good, next)); chmodSync(artifact, 0o600);
  const hard = join(f.parent, 'hard'); linkSync(artifact, hard);
  assert.throws(() => inspectCapacityStore(f.dir, f.root, selection, good, next)); rmSync(hard);
  const external = join(f.parent, 'external'); writeFileSync(external, source, { mode: 0o600 }); rmSync(artifact); symlinkSync(external, artifact);
  assert.throws(() => inspectCapacityStore(f.dir, f.root, selection, good, next));
  assert.deepEqual(readFileSync(external), source);
});

// Faults are injected only into a disposable child and synthetic fixture.
// No fault injection hook exists in production code.
const moduleUrl = pathToFileURL(join(__dirname, 'delivery/diagnostic-capacity-store.ts')).href;
const childScript = `
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const i=JSON.parse(fs.readFileSync(0,'utf8'));
const link=fs.linkSync, unlink=fs.unlinkSync, write=fs.writeFileSync, sync=fs.fsyncSync;
if(i.fault==='artifact-fsync') {let count=0;fs.fsyncSync=fd=>{if(++count===3)throw new Error('injected I/O failure');return sync(fd);};}
if(i.fault==='artifact-linked') fs.linkSync=(a,b)=>{link(a,b);if(b.includes('artifact-'))process.exit(77);};
if(i.fault==='descriptor-partial') fs.writeFileSync=(fd,data,...rest)=>{if(Buffer.isBuffer(data)&&data.includes(Buffer.from('"recordDigest"'))){write(fd,data.subarray(0,25),...rest);process.exit(77);}return write(fd,data,...rest);};
if(i.fault==='before-unlock') fs.unlinkSync=p=>{if(p.endsWith('writer.lock'))process.exit(77);return unlink(p);};
syncBuiltinESMExports();
const m=await import(${JSON.stringify(moduleUrl)});
try { const r=m.appendCapacityStore(i.dir,i.root,i.selection,i.pin,Buffer.from(i.source,'base64'),Buffer.from(i.next,'base64')); console.log(JSON.stringify(r.nextPinProposal)); }
catch { process.exitCode=2; }
`;
const childInput = (f: ReturnType<typeof fixture>, fault: string | null) => {
  const { source, next } = first(); return JSON.stringify({ dir: f.dir, root: f.root, selection, pin: initial(), source: source.toString('base64'), next: next.toString('base64'), fault });
};
for (const fault of ['artifact-fsync', 'artifact-linked', 'descriptor-partial', 'before-unlock']) {
  test('interrupted ' + fault + ' retains evidence and blocks subsequent inspection/append', t => {
    const f = fixture(t), { source, next } = first();
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', childScript], { input: childInput(f, fault), encoding: 'utf8', timeout: 10000 });
    assert.equal(child.status, fault === 'artifact-fsync' ? 2 : 77, child.stderr);
    assert.ok(readdirSync(f.dir).includes('writer.lock'));
    const before = snapshot(f.dir);
    assert.throws(() => inspectCapacityStore(f.dir, f.root, selection, initial(), source));
    assert.throws(() => appendCapacityStore(f.dir, f.root, selection, initial(), source, next));
    assert.deepEqual(snapshot(f.dir), before);
  });
}

test('two competing processes publish exactly one pair, with no overwrite or retry', async t => {
  const f = fixture(t), { source, next } = first();
  const run = () => new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', childScript], { stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk.toString(); });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('fixture process timeout')); }, 10000);
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => { clearTimeout(timer); resolve({ code, output }); });
    child.stdin.end(childInput(f, null));
  });
  const results = await Promise.all([run(), run()]);
  assert.deepEqual(results.map(r => r.code).sort(), [0, 2]);
  const pin = JSON.parse(results.find(r => r.code === 0)!.output);
  assert.equal(pin.sequence, 1);
  assert.equal(inspectCapacityStore(f.dir, f.root, selection, pin, next).retainedReservations, 2);
  assert.equal(readdirSync(f.dir).length, 2);
  assert.throws(() => appendCapacityStore(f.dir, f.root, selection, initial(), source, next));
});

test('ninth publication is blocked even with tiny valid journals and an exact pin', t => {
  const f = fixture(t); let pin = initial(), ancestors: CapacityJournal['ancestors'] = [];
  for (let i = 0; i < 8; i++) {
    const source = journal(i, ancestors, 1), next = staged(source, i + 1);
    pin = appendCapacityStore(f.dir, f.root, selection, pin,
      encodeCapacityJournal(source), encodeCapacityJournal(next)).nextPinProposal;
    ancestors = next.ancestors;
  }
  const source = journal(8, ancestors, 1), next = staged(source, 9);
  const a = encodeCapacityJournal(source), b = encodeCapacityJournal(next), before = snapshot(f.dir);
  assert.throws(() => appendCapacityStore(f.dir, f.root, selection, pin, a, b));
  assert.deepEqual(snapshot(f.dir), before);
});
