import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, chownSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { appendDiagnosticRotationStore, checkDiagnosticRotationStoreRequest, initializeDiagnosticRotationStore,
  inspectDiagnosticRotationStore, type DiagnosticRotationStorePinV1 } from './delivery/diagnostic-rotation-store';
import { parseRelayBinding } from './delivery/relay';

const hash=(v:string)=>createHash('sha256').update(v).digest('hex');
const t=(n:number)=>new Date(Date.UTC(2026,0,1,10,0,n)).toISOString();
const binding=(n:number)=>parseRelayBinding({schemaVersion:1,mailboxId:'MAILBOX-E'+n,
  sessionId:'SESSION-TEST',taskId:'TASK-TEST',runId:'RUN-TEST',attempt:1,repositoryId:'101',
  pullRequestNumber:n+1,dotPrincipalId:'11',agentPrincipalId:'22'});
const bindingHash=(n:number)=>hash(JSON.stringify(binding(n)));
const provider={repository:'fixture/private',appId:'51',appSlug:'fixture-app',installationId:'61'};
function events(epoch=1,requestId='MSG-OLD-'+epoch){
  const priorBinding=binding(epoch),nextBinding=binding(epoch+1);
  const old={schemaVersion:1,bindingDigest:bindingHash(epoch),lastFingerprint:'a'.repeat(64),lastPostAt:t(epoch*10),
    posts:1,requests:[{id:requestId,digest:hash(requestId)}]};
  const priorJournalRaw=JSON.stringify(old,null,1)+'\n';
  const nextJournalRaw=JSON.stringify({...old,bindingDigest:bindingHash(epoch+1),posts:0,requests:[]});
  const plan={schemaVersion:1,mode:'offline-first-rotation-plan',planDigest:hash('plan'+epoch),
    priorJournalSha256:hash(priorJournalRaw),priorConfigSha256:hash('config'+epoch),nextConfigSha256:hash('config'+(epoch+1)),
    priorBindingDigest:bindingHash(epoch),nextBindingDigest:bindingHash(epoch+1),priorPosts:1,priorReservedRequests:1,
    priorJournalRetained:true,providerVerified:false,executionAuthorized:false,externalNetworkUsed:false};
  const intent={kind:'intent',observedAt:t(epoch*10+1),operatorConsentDigest:hash('consent'+epoch),
    provider:structuredClone(provider),plan,priorBinding,nextBinding,priorJournalRaw};
  const retirement=(intentDigest:string)=>({kind:'retirement-evidence',observedAt:t(epoch*10+2),intentDigest,
    evidenceDigest:hash('retire'+epoch),priorJournalSha256:plan.priorJournalSha256,declaration:'operator-reported-source-retired-and-restart-blocked'});
  const destination=(intentDigest:string)=>({kind:'destination-evidence',observedAt:t(epoch*10+3),intentDigest,
    evidenceDigest:hash('stage'+epoch),priorJournalSha256:plan.priorJournalSha256,nextConfigSha256:plan.nextConfigSha256,nextJournalRaw,
    declaration:'operator-reported-target-staged-not-started'});
  const reconcile=(intentDigest:string)=>({kind:'reconciliation-evidence',observedAt:t(epoch*10+4),intentDigest,
    evidenceDigest:hash('reconcile'+epoch),priorJournalSha256:plan.priorJournalSha256,nextConfigSha256:plan.nextConfigSha256,
    nextJournalSha256:hash(nextJournalRaw),declaration:'operator-reported-retention-and-target-review'});
  return {intent,retirement,destination,reconcile};
}
function fixture(testContext:TestContext){
  const parent=realpathSync(mkdtempSync(join(tmpdir(),'di-rotation-writer-'))),root=join(parent,'checkout'),dir=join(parent,'evidence');
  testContext.after(()=>rmSync(parent,{recursive:true,force:true}));
  mkdirSync(root,{mode:0o700});mkdirSync(dir,{mode:0o700});
  return {parent,root,dir};
}
function request(epoch:number,id:string){
  const b=binding(epoch);
  return JSON.stringify({schemaVersion:2,mailboxId:b.mailboxId,sessionId:b.sessionId,taskId:b.taskId,runId:b.runId,
    attempt:b.attempt,messageId:id,sender:'dot',receiver:'agent',createdAt:t(10),expiresAt:t(20),
    kind:'diagnostic-request',request:'di-health'});
}
function complete(f:ReturnType<typeof fixture>,pin:DiagnosticRotationStorePinV1,epoch=1){
  const e=events(epoch);
  const i=appendDiagnosticRotationStore(f.dir,f.root,pin,e.intent);
  const r=appendDiagnosticRotationStore(f.dir,f.root,i.pin,e.retirement(i.pin.head!));
  const d=appendDiagnosticRotationStore(f.dir,f.root,r.pin,e.destination(i.pin.head!));
  return appendDiagnosticRotationStore(f.dir,f.root,d.pin,e.reconcile(i.pin.head!));
}
const files=(dir:string)=>Object.fromEntries(readdirSync(dir).sort().map(name=>[name,readFileSync(join(dir,name)).toString('base64')]));

test('explicit genesis, immutable prior records, exact pins across reopening and ancestor blocking',t=>{
  const f=fixture(t);
  assert.throws(()=>inspectDiagnosticRotationStore(f.dir,f.root,null));
  const init=initializeDiagnosticRotationStore(f.dir,f.root);
  assert.equal(init.pin.sequence,0);assert.equal(init.pin.head,null);
  assert.deepEqual(readdirSync(f.dir),['genesis.json']);
  assert.throws(()=>initializeDiagnosticRotationStore(f.dir,f.root));
  const first=complete(f,init.pin);
  const retained=files(f.dir);
  assert.equal(first.pin.sequence,4);assert.equal(first.recovery.retainedRequests,1);
  const reopened=inspectDiagnosticRotationStore(f.dir,f.root,JSON.parse(JSON.stringify(first.pin)));
  assert.deepEqual(reopened,first);assert.equal(reopened.recovery.automaticActivation,false);
  const second=complete(f,reopened.pin,2);
  assert.equal(second.pin.sequence,8);assert.equal(second.recovery.retainedRequests,2);
  assert.equal(second.recovery.lastPriorPostAt,timestamp(20));
  assert.equal(second.executionAuthorized,false);assert.equal(second.recovery.retirementVerified,false);
  for(const [name,old] of Object.entries(retained))assert.equal(readFileSync(join(f.dir,name)).toString('base64'),old);
  for(const id of ['MSG-OLD-1','MSG-OLD-2'])assert.equal(checkDiagnosticRotationStoreRequest(f.dir,f.root,second.pin,request(3,id)).state,'blocked-ancestor-request');
  assert.equal(checkDiagnosticRotationStoreRequest(f.dir,f.root,second.pin,request(3,'MSG-FRESH')).state,'unverified-candidate');
  for(const name of readdirSync(f.dir)){const s=lstatSync(join(f.dir,name));assert.equal(s.mode&0o777,0o600);assert.equal(s.nlink,1);}
  const bytesBefore=files(f.dir);
  assert.throws(()=>appendDiagnosticRotationStore(f.dir,f.root,first.pin,events(2).intent));
  assert.throws(()=>inspectDiagnosticRotationStore(f.dir,f.root,{...second.pin,head:hash('fork')}));
  assert.deepEqual(files(f.dir),bytesBefore);
});
const timestamp=t; // avoid shadowing test context time helper.

test('unexpected file, unknown lock, changed pin or malformed event do not overwrite or reset',t=>{
  const f=fixture(t);
  writeFileSync(join(f.dir,'unexpected'),'fixture',{mode:0o600});
  assert.throws(()=>initializeDiagnosticRotationStore(f.dir,f.root));assert.deepEqual(readdirSync(f.dir),['unexpected']);
  rmSync(join(f.dir,'unexpected'));const init=initializeDiagnosticRotationStore(f.dir,f.root),before=files(f.dir);
  assert.throws(()=>appendDiagnosticRotationStore(f.dir,f.root,init.pin,{kind:'activate',command:'anything'}));
  assert.deepEqual(files(f.dir),before);
  writeFileSync(join(f.dir,'writer.lock'),'unknown',{mode:0o600});
  assert.throws(()=>inspectDiagnosticRotationStore(f.dir,f.root,init.pin));
  assert.throws(()=>appendDiagnosticRotationStore(f.dir,f.root,init.pin,events().intent));
  assert.equal(readFileSync(join(f.dir,'writer.lock'),'utf8'),'unknown');
  assert.deepEqual(readdirSync(f.dir).sort(),['genesis.json','writer.lock']);
});

test('wrong store, missing/torn record and copied alternative fork are rejected with exact caller pin',t=>{
  const f=fixture(t),g=fixture(t);
  const init=initializeDiagnosticRotationStore(f.dir,f.root),other=initializeDiagnosticRotationStore(g.dir,g.root);
  assert.throws(()=>inspectDiagnosticRotationStore(f.dir,f.root,other.pin));
  const r=appendDiagnosticRotationStore(f.dir,f.root,init.pin,events().intent);
  const fork=appendDiagnosticRotationStore(g.dir,g.root,other.pin,events(1,'MSG-OTHER').intent);
  assert.notEqual(fork.pin.head,r.pin.head);
  const record=join(f.dir,'record-0001.json'),bytes=readFileSync(record);
  rmSync(record);assert.throws(()=>inspectDiagnosticRotationStore(f.dir,f.root,r.pin));
  writeFileSync(record,'{"torn":',{mode:0o600});assert.throws(()=>inspectDiagnosticRotationStore(f.dir,f.root,r.pin));
  writeFileSync(record,readFileSync(join(g.dir,'record-0001.json')));assert.throws(()=>inspectDiagnosticRotationStore(f.dir,f.root,r.pin));
  writeFileSync(record,bytes);assert.deepEqual(inspectDiagnosticRotationStore(f.dir,f.root,r.pin),r);
  // A valid older prefix is not accepted using the independently pinned head.
  assert.throws(()=>inspectDiagnosticRotationStore(f.dir,f.root,init.pin));
  const oldDir=join(f.parent,'renamed');renameSync(f.dir,oldDir);mkdirSync(f.dir,{mode:0o700});
  for(const name of readdirSync(oldDir))writeFileSync(join(f.dir,name),readFileSync(join(oldDir,name)),{mode:0o600});
  assert.throws(()=>inspectDiagnosticRotationStore(f.dir,f.root,r.pin));
});

test('unsafe storage paths, ownership, permissions and hardlinks/symlinks block access',t=>{
  const f=fixture(t);
  assert.throws(()=>initializeDiagnosticRotationStore(f.root,f.root));
  assert.throws(()=>initializeDiagnosticRotationStore(f.parent,f.root));
  const alias=join(f.parent,'alias');symlinkSync(f.dir,alias);assert.throws(()=>initializeDiagnosticRotationStore(alias,f.root));
  chmodSync(f.dir,0o750);assert.throws(()=>initializeDiagnosticRotationStore(f.dir,f.root));chmodSync(f.dir,0o700);
  if(process.getuid?.()===0){chownSync(f.dir,65534,65534);assert.throws(()=>initializeDiagnosticRotationStore(f.dir,f.root));chownSync(f.dir,0,0);}
  const init=initializeDiagnosticRotationStore(f.dir,f.root);
  const genesis=join(f.dir,'genesis.json'),saved=readFileSync(genesis);
  chmodSync(genesis,0o644);assert.throws(()=>inspectDiagnosticRotationStore(f.dir,f.root,init.pin));chmodSync(genesis,0o600);
  const hard=join(f.parent,'hard');linkSync(genesis,hard);assert.throws(()=>inspectDiagnosticRotationStore(f.dir,f.root,init.pin));rmSync(hard);
  const other=join(f.parent,'other');writeFileSync(other,saved,{mode:0o600});rmSync(genesis);symlinkSync(other,genesis);
  assert.throws(()=>inspectDiagnosticRotationStore(f.dir,f.root,init.pin));
});

// Fault injection uses only a child process on synthetic fixture storage.
// There is deliberately no runtime fault hook in the writer.
const moduleUrl=pathToFileURL(join(__dirname,'delivery/diagnostic-rotation-store.ts')).href;
const childScript=`
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const input=JSON.parse(fs.readFileSync(0,'utf8'));
if (input.fault==='partial-record') {
  const write=fs.writeFileSync;
  fs.writeFileSync=(fd,data,...rest)=>{
    if (Buffer.isBuffer(data) && data.includes(Buffer.from('"recordDigest"'))) {
      write(fd,data.subarray(0,27),...rest);process.exit(77);
    }
    return write(fd,data,...rest);
  };
}
if (input.fault==='failed-file-fsync') {
  const sync=fs.fsyncSync;let calls=0;
  fs.fsyncSync=fd=>{if(++calls===3)throw new Error('injected I/O error');return sync(fd);};
}
if (input.fault==='linked-before-sync') {
  const link=fs.linkSync;
  fs.linkSync=(a,b)=>{link(a,b);if(b.endsWith('record-0001.json')||b.endsWith('genesis.json'))process.exit(77);};
}
if (input.fault==='committed-before-unlock') {
  const unlink=fs.unlinkSync;
  fs.unlinkSync=p=>{if(p.endsWith('writer.lock'))process.exit(77);return unlink(p);};
}
syncBuiltinESMExports();
const m=await import(${JSON.stringify(moduleUrl)});
try {
  const r=input.initialize?m.initializeDiagnosticRotationStore(input.dir,input.root):m.appendDiagnosticRotationStore(input.dir,input.root,input.pin,input.event);
  console.log(JSON.stringify(r.pin));
} catch {process.exit(1);}
`;
const childArgs=['--import','tsx','--input-type=module','-e',childScript];
const childInput=(f:ReturnType<typeof fixture>,pin:DiagnosticRotationStorePinV1,fault?:string)=>JSON.stringify({
  dir:f.dir,root:f.root,pin,event:events().intent,...(fault?{fault}:{})});
test('process crashes before and after no-clobber publication leave evidence/lock, block restart without auto repair',t=>{
  for(const fault of ['partial-record','failed-file-fsync','linked-before-sync','committed-before-unlock']){
    const f=fixture(t),init=initializeDiagnosticRotationStore(f.dir,f.root);
    const before=readFileSync(join(f.dir,'genesis.json'));
    const child=spawnSync(process.execPath,childArgs,{input:childInput(f,init.pin,fault),encoding:'utf8',timeout:10000});
    assert.equal(child.status,fault==='failed-file-fsync'?1:77,child.stderr);
    const names=readdirSync(f.dir);
    assert.ok(names.includes('writer.lock'));assert.deepEqual(readFileSync(join(f.dir,'genesis.json')),before);
    assert.equal(names.includes('record-0001.json'),!['partial-record','failed-file-fsync'].includes(fault));
    assert.equal(names.some(n=>n.startsWith('.pending-')),fault!=='committed-before-unlock');
    if(fault==='linked-before-sync')assert.equal(lstatSync(join(f.dir,'record-0001.json')).nlink,2);
    const snapshot=files(f.dir);
    assert.throws(()=>inspectDiagnosticRotationStore(f.dir,f.root,init.pin));
    assert.throws(()=>appendDiagnosticRotationStore(f.dir,f.root,init.pin,events().intent));
    assert.throws(()=>initializeDiagnosticRotationStore(f.dir,f.root));
    assert.deepEqual(files(f.dir),snapshot);
  }
});
test('interrupted genesis never silently reinitializes or adopts an unreturned pin',t=>{
  const f=fixture(t);
  const child=spawnSync(process.execPath,childArgs,{input:JSON.stringify({dir:f.dir,root:f.root,initialize:true,fault:'linked-before-sync'}),encoding:'utf8',timeout:10000});
  assert.equal(child.status,77,child.stderr);
  const snapshot=files(f.dir);assert.ok('genesis.json' in snapshot&&'writer.lock' in snapshot);
  assert.throws(()=>initializeDiagnosticRotationStore(f.dir,f.root));
  assert.throws(()=>inspectDiagnosticRotationStore(f.dir,f.root,null));
  assert.deepEqual(files(f.dir),snapshot);
});
function runChild(input:string){
  return new Promise<{status:number|null;stdout:string}>((resolve,reject)=>{
    const p=spawn(process.execPath,childArgs,{stdio:['pipe','pipe','ignore']});
    let stdout='';const timer=setTimeout(()=>{p.kill('SIGKILL');reject(new Error('fixture process timeout'));},10000);
    p.stdout.setEncoding('utf8').on('data',data=>{stdout+=data;});
    p.on('error',e=>{clearTimeout(timer);reject(e);});
    p.on('close',status=>{clearTimeout(timer);resolve({status,stdout});});
    p.stdin.end(input);
  });
}
test('two competing processes using one expected head cannot publish twice; successful return is externally pinnable',async t=>{
  const f=fixture(t),init=initializeDiagnosticRotationStore(f.dir,f.root),input=childInput(f,init.pin);
  const outcomes=await Promise.all([runChild(input),runChild(input)]);
  assert.deepEqual(outcomes.map(o=>o.status).sort(),[0,1]);
  const pin=JSON.parse(outcomes.find(o=>o.status===0)!.stdout);
  const checked=inspectDiagnosticRotationStore(f.dir,f.root,pin);
  assert.equal(checked.pin.sequence,1);assert.equal(checked.recovery.retainedRequests,1);
  assert.deepEqual(readdirSync(f.dir).sort(),['genesis.json','record-0001.json']);
  assert.throws(()=>appendDiagnosticRotationStore(f.dir,f.root,init.pin,events().intent));
});
