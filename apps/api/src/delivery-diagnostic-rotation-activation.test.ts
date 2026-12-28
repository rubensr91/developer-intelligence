import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  activateDiagnosticRotation, assertDiagnosticRuntimeHandoff, inspectDiagnosticRotationTransition,
  previewDiagnosticRotationActivation, reconcileDiagnosticRotationTransition, verifyDiagnosticRuntimeActivation,
} from './delivery/diagnostic-rotation-activation';
import { acquireDirectoryLocks } from './delivery/directory-lock.js';
import {
  rotationCompletedPath, rotationPendingPath,
} from './delivery/diagnostic-rotation-markers';
import { parseRelayBinding } from './delivery/relay';
import { withLocalRelaySendLock } from './delivery/relay-local-config';
import { canonicalDeliveryJson, decodeDeliveryJson } from './delivery/snapshots';

const sha=(v:Uint8Array|string)=>createHash('sha256').update(v).digest('hex');
const JOURNAL='di-relay-diagnostic-journal.json';
const LOCK='di-relay-diagnostic-journal.lock';
const RETIRED='di-relay-diagnostic-retired.json';
const EPOCH='di-relay-diagnostic-epoch.json';
const TRANSITION='di-relay-diagnostic-transition.json';
const oldBinding={schemaVersion:1 as const,mailboxId:'MAILBOX-OLD',sessionId:'SESSION-TEST',taskId:'TASK-TEST',
  runId:'RUN-TEST',attempt:1,repositoryId:'101',pullRequestNumber:2,dotPrincipalId:'11',agentPrincipalId:'22'};
const nextBinding={...oldBinding,mailboxId:'MAILBOX-NEW',pullRequestNumber:3};
const oldId='MSG-OLD-RESERVED';
const extraId='MSG-OLD-RESERVED-TWO';
const lastPostAt='2026-01-01T10:00:00.000Z';
const consentDigest='c'.repeat(64);

function fixture(t:TestContext,layout:{priorConfigDir?:string;nextConfigDir?:string}={},extraRequests:Array<{id:string;digest:string}>=[]){
  const parent=realpathSync(mkdtempSync(join(tmpdir(),'di-rotation-activation-')));
  const root=join(parent,'checkout'),state=join(parent,'logs'),prior=join(parent,'epoch-a');
  const next=join(parent,'epoch-b'),control=join(parent,'control');
  for(const dir of [root,state,prior,next,control])mkdirSync(dir,{mode:0o700});
  const priorConfig=join(layout.priorConfigDir??control,'prior.json'),nextConfig=join(layout.nextConfigDir??control,'next.json');
  const privateKeyPath=join(control,'not-opened.pem');
  const github={schemaVersion:1 as const,repository:'fixture/private',appId:'51',appSlug:'fixture-app',
    installationId:'61',binding:oldBinding};
  const nextGithub={...github,binding:nextBinding};
  const oldConfig={github,privateKeyPath},newConfig={github:nextGithub,privateKeyPath};
  const config=(path:string,data:unknown)=>writeFileSync(path,JSON.stringify(data),{mode:0o600});
  config(priorConfig,oldConfig);config(nextConfig,newConfig);
  const bindHash=(b:unknown)=>sha(JSON.stringify(parseRelayBinding(b)));
  const priorJournal={schemaVersion:1 as const,bindingDigest:bindHash(oldBinding),lastFingerprint:'a'.repeat(64),
    lastPostAt,posts:extraRequests.length+1,requests:[{id:oldId,digest:'b'.repeat(64)},...extraRequests]};
  const priorRaw=JSON.stringify(priorJournal);
  writeFileSync(join(prior,JOURNAL),priorRaw,{mode:0o600});
  const input={stateDir:state,priorConfig,priorJournalDir:prior,nextConfig,nextJournalDir:next};
  const plan=previewDiagnosticRotationActivation(input,root);
  const cleanup=()=>{
    for(const dir of [state,prior,next,root,control]){try{chmodSync(dir,0o700);}catch{/* fixture cleanup best effort */}}
    rmSync(parent,{recursive:true,force:true});
  };
  t.after(cleanup);
  return {parent,root,state,prior,next,control,priorConfig,nextConfig,oldConfig,newConfig,
    priorJournal,priorRaw,input,plan,bindHash,config};
}
const snap=(dir:string)=>Object.fromEntries(readdirSync(dir).sort().map(name=>[name,readFileSync(join(dir,name)).toString('base64')]));
const names=(dir:string)=>readdirSync(dir).sort();
const waitFor=(path:string)=>new Promise<void>((resolve,reject)=>{
  const deadline=Date.now()+5000;
  const check=()=>{if(existsSync(path))return resolve();if(Date.now()>deadline)return reject(new Error('fixture wait timeout'));setTimeout(check,5);};
  check();
});
const verifyArgs=(f:ReturnType<typeof fixture>)=>{
  const raw=readFileSync(join(f.next,JOURNAL));
  return {raw,journal:decodeDeliveryJson(raw),binding:f.bindHash(nextBinding)};
};

test('explicit offline activation retires source immutably and materializes cooldown plus ancestors',async t=>{
  const f=fixture(t);
  const before=snap(f.prior);
  assert.equal(inspectDiagnosticRotationTransition(f.input,f.root,f.plan.planDigest).status,'pristine');
  const result=activateDiagnosticRotation(f.input,f.root,{planDigest:f.plan.planDigest,consentDigest});
  assert.equal(result.status,'activated');assert.equal(result.providerVerified,false);
  assert.equal(result.executionAuthorized,false);assert.equal(result.ancestors,1);
  assert.equal(result.sourceRetirementLockRetained,true);assert.equal(result.sourceSendLockRetained,true);
  assert.equal(result.globalWriterExclusion,false);
  assert.equal(JSON.stringify(result).includes(f.parent),false);
  assert.equal(JSON.stringify(result).includes(oldId),false);
  // Prior journal remains byte-for-byte intact; source directory is durable-retired.
  assert.equal(readFileSync(join(f.prior,JOURNAL)).toString('utf8'),f.priorRaw);
  assert.equal(lstatSync(f.prior).mode&0o777,0o500);assert.equal(lstatSync(f.state).mode&0o777,0o500);
  const retired=JSON.parse(readFileSync(join(f.prior,RETIRED)).toString('utf8'));
  assert.equal(retired.journalRetained,true);assert.equal(retired.providerVerified,false);
  const sourceLock=readFileSync(join(f.prior,LOCK),'utf8');
  assert.match(sourceLock,/^di-rotation-transition-lock-v1:[a-f0-9-]+:source\n$/);
  assert.equal(readFileSync(join(f.state,LOCK),'utf8'),sourceLock);
  const sourceSend=readFileSync(f.priorConfig+'.send.lock','utf8');
  assert.match(sourceSend,/^di-rotation-transition-lock-v1:[a-f0-9-]+:source-send\n$/);
  assert.equal(existsSync(f.nextConfig+'.send.lock'),false);
  assert.equal(existsSync(join(f.next,LOCK)),false);
  // Source and destination exclusion markers are immutable files, not unlinked locks.
  assert.equal(existsSync(rotationPendingPath(f.priorConfig)),true);
  assert.equal(existsSync(rotationCompletedPath(f.priorConfig)),false);
  assert.equal(existsSync(rotationPendingPath(f.nextConfig)),true);
  assert.equal(existsSync(rotationCompletedPath(f.nextConfig)),true);
  // No writer can open a fresh lock in the retired directory, even if a lock is later lost.
  assert.throws(()=>closeSync(openSync(join(f.prior,'other.lock'),constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600)),error=>(error as NodeJS.ErrnoException).code==='EACCES');
  // Destination contains exact materialized journal, durable transition marker and activation marker.
  assert.deepEqual(names(f.next),[EPOCH,JOURNAL,TRANSITION].sort());
  const raw=readFileSync(join(f.next,JOURNAL));
  const journal=JSON.parse(raw.toString('utf8'));
  assert.equal(journal.schemaVersion,2);assert.equal(journal.mode,'activated-diagnostic-journal');
  assert.equal(journal.posts,0);assert.deepEqual(journal.requests,[]);
  assert.equal(journal.bindingDigest,f.bindHash(nextBinding));
  assert.equal(journal.lastPostAt,lastPostAt);assert.equal(journal.lastFingerprint,'a'.repeat(64));
  assert.deepEqual(journal.ancestors,[{id:oldId,digest:'b'.repeat(64)}]);
  const verified=verifyDiagnosticRuntimeActivation(f.next,f.bindHash(nextBinding),raw,journal);
  assert.equal(verified.status,'offline-epoch-marker-verified');assert.equal(verified.ancestorsCount,1);
  assert.equal(assertDiagnosticRuntimeHandoff(f.next,f.nextConfig).status,'offline-runtime-handoff-verified');
  assert.throws(()=>assertDiagnosticRuntimeHandoff(f.next,f.priorConfig));
  // Old files in the source never appear in the destination; second activation is rejected.
  assert.equal(snap(f.prior)[JOURNAL],before[JOURNAL]);
  const nextSnap=snap(f.next);
  assert.throws(()=>activateDiagnosticRotation(f.input,f.root,{planDigest:f.plan.planDigest,consentDigest}));
  assert.deepEqual(snap(f.next),nextSnap);
  assert.equal(readFileSync(join(f.prior,JOURNAL)).toString('utf8'),f.priorRaw);
  // Reconcile over a complete activation is read-only and reports no new authority.
  const already=reconcileDiagnosticRotationTransition(f.input,f.root,{planDigest:f.plan.planDigest,consentDigest});
  assert.equal(already.status,'already-activated');assert.equal(already.providerVerified,false);
  assert.equal(already.globalWriterExclusion,false);
  assert.deepEqual(snap(f.next),nextSnap);
  await withLocalRelaySendLock(f.nextConfig,async()=>{});
  await assert.rejects(withLocalRelaySendLock(f.priorConfig,async()=>{}));
  assert.equal(inspectDiagnosticRotationTransition(f.input,f.root,f.plan.planDigest).status,'activated-marker-observed');
  // Tampered epoch, transition marker or journal fails closed at runtime.
  assert.throws(()=>verifyDiagnosticRuntimeActivation(f.next,'f'.repeat(64),raw,journal));
  const altered={...journal,lastPostAt:'2026-01-01T09:59:59.000Z'};
  assert.throws(()=>verifyDiagnosticRuntimeActivation(f.next,f.bindHash(nextBinding),Buffer.from(canonicalDeliveryJson(altered)),altered));
  const epochRaw=readFileSync(join(f.next,EPOCH));
  writeFileSync(join(f.next,EPOCH),'{"partial":',{mode:0o600});
  assert.throws(()=>verifyDiagnosticRuntimeActivation(f.next,f.bindHash(nextBinding),raw,journal));
  writeFileSync(join(f.next,EPOCH),epochRaw,{mode:0o600});
  const transitionRaw=readFileSync(join(f.next,TRANSITION));
  const transition=JSON.parse(transitionRaw.toString('utf8'));
  writeFileSync(join(f.next,TRANSITION),canonicalDeliveryJson({...transition,planDigest:'e'.repeat(64)})+'\n',{mode:0o600});
  assert.throws(()=>verifyDiagnosticRuntimeActivation(f.next,f.bindHash(nextBinding),raw,journal));
  writeFileSync(join(f.next,TRANSITION),transitionRaw,{mode:0o600});
  rmSync(join(f.next,TRANSITION));
  assert.throws(()=>verifyDiagnosticRuntimeActivation(f.next,f.bindHash(nextBinding),raw,journal));
});

test('invalid plans, paths, modes, changed journal or occupied locks reject without mutation',t=>{
  const f=fixture(t);
  const sourceBefore=snap(f.prior),destBefore=snap(f.next),controlBefore=snap(f.control);
  assert.throws(()=>activateDiagnosticRotation(f.input,f.root,{planDigest:'f'.repeat(64),consentDigest}));
  assert.throws(()=>activateDiagnosticRotation(f.input,f.root,{planDigest:f.plan.planDigest,consentDigest:'not-a-hash'}));
  assert.throws(()=>activateDiagnosticRotation({...f.input,nextJournalDir:f.prior},f.root,{planDigest:f.plan.planDigest,consentDigest}));
  chmodSync(f.next,0o755);
  assert.throws(()=>activateDiagnosticRotation(f.input,f.root,{planDigest:f.plan.planDigest,consentDigest}));
  chmodSync(f.next,0o700);
  writeFileSync(join(f.next,'unexpected'),'x',{mode:0o600});
  assert.throws(()=>activateDiagnosticRotation(f.input,f.root,{planDigest:f.plan.planDigest,consentDigest}));
  rmSync(join(f.next,'unexpected'));
  writeFileSync(join(f.prior,JOURNAL),f.priorRaw+'\n',{mode:0o600});
  assert.throws(()=>activateDiagnosticRotation(f.input,f.root,{planDigest:f.plan.planDigest,consentDigest}));
  writeFileSync(join(f.prior,JOURNAL),f.priorRaw,{mode:0o600});
  writeFileSync(join(f.next,LOCK),'foreign',{mode:0o600});
  assert.throws(()=>activateDiagnosticRotation(f.input,f.root,{planDigest:f.plan.planDigest,consentDigest}));
  assert.equal(readFileSync(join(f.next,LOCK),'utf8'),'foreign');
  rmSync(join(f.next,LOCK));
  for(const sendLock of [f.priorConfig+'.send.lock',f.nextConfig+'.send.lock']){
   writeFileSync(sendLock,'foreign-send',{mode:0o600});
   assert.throws(()=>activateDiagnosticRotation(f.input,f.root,{planDigest:f.plan.planDigest,consentDigest}));
   assert.equal(readFileSync(sendLock,'utf8'),'foreign-send');
   rmSync(sendLock);
  }
  for(const marker of [rotationPendingPath(f.priorConfig),rotationPendingPath(f.nextConfig),rotationCompletedPath(f.nextConfig)]){
   writeFileSync(marker,'{"foreign":true}',{mode:0o600});
   assert.throws(()=>activateDiagnosticRotation(f.input,f.root,{planDigest:f.plan.planDigest,consentDigest}));
   assert.equal(readFileSync(marker,'utf8'),'{"foreign":true}');
   rmSync(marker);
  }
  assert.deepEqual(snap(f.prior),sourceBefore);assert.deepEqual(snap(f.next),destBefore);
  assert.deepEqual(snap(f.control),controlBefore);
  const pristine=reconcileDiagnosticRotationTransition(f.input,f.root,{planDigest:f.plan.planDigest,consentDigest});
  assert.equal(pristine.status,'pristine-not-activated');
  assert.equal(reconcileDiagnosticRotationTransition(f.input,f.root,{planDigest:f.plan.planDigest,consentDigest}).status,'pristine-not-activated');
  assert.throws(()=>reconcileDiagnosticRotationTransition(f.input,f.root,{planDigest:'f'.repeat(64),consentDigest}));
});

const moduleUrl=pathToFileURL(join(__dirname,'delivery/diagnostic-rotation-activation.ts')).href;
const childArgs=['--import','tsx','--input-type=module','-e',`
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const input=JSON.parse(fs.readFileSync(0,'utf8'));
const isEpoch=data=>Buffer.isBuffer(data)&&data.includes(Buffer.from('"offline-diagnostic-epoch-activation"'));
const isCompleted=data=>Buffer.isBuffer(data)&&data.includes(Buffer.from('"offline-diagnostic-rotation-completed"'));
if(input.fault==='crash-after-retired'||input.fault==='hold-after-retired'){
  const chmod=fs.chmodSync;fs.chmodSync=(p,m,...rest)=>{
    if(m===0o500){
      if(input.fault==='crash-after-retired')process.exit(77);
      if(input.readyPath)fs.writeFileSync(input.readyPath,'');
      while(input.goPath&&!fs.existsSync(input.goPath))Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5);
    }
    return chmod(p,m,...rest);
  };
}
if(input.fault==='crash-after-transition'){
  const write=fs.writeFileSync;fs.writeFileSync=(target,data,...rest)=>{
    if(Buffer.isBuffer(data)&&data.includes(Buffer.from('"offline-diagnostic-transition-pending"'))){
      write(target,data,...rest);process.exit(77);
    }
    return write(target,data,...rest);
  };
}
if(input.fault==='crash-after-journal'||input.fault==='partial-journal'){
  const write=fs.writeFileSync;fs.writeFileSync=(target,data,...rest)=>{
    if(Buffer.isBuffer(data)&&data.includes(Buffer.from('"lastFingerprint"'))){
      if(input.fault==='partial-journal'){write(target,data.subarray(0,Math.floor(data.length/2)),...rest);process.exit(77);}
      write(target,data,...rest);process.exit(77);
    }
    return write(target,data,...rest);
  };
}
if(input.fault==='crash-after-epoch-before-fsync'){
  const write=fs.writeFileSync;fs.writeFileSync=(target,data,...rest)=>{if(isEpoch(data)){write(target,data,...rest);process.exit(77);}return write(target,data,...rest);};
}
if(input.fault==='crash-after-epoch'){
  const open=fs.openSync;fs.openSync=(target,flags,...rest)=>{if(typeof target==='string'&&target.endsWith('.rotation-completed.json'))process.exit(77);return open(target,flags,...rest);};
}
if(input.fault==='partial-epoch'){
  const write=fs.writeFileSync;fs.writeFileSync=(target,data,...rest)=>{if(isEpoch(data)){write(target,data.subarray(0,17),...rest);process.exit(77);}return write(target,data,...rest);};
}
if(input.fault==='partial-completed'){
  const write=fs.writeFileSync;fs.writeFileSync=(target,data,...rest)=>{if(isCompleted(data)){write(target,data.subarray(0,13),...rest);process.exit(77);}return write(target,data,...rest);};
}
if(input.fault==='fsync-journal-fails'||input.fault==='fsync-epoch-fails'){
  let target=null;
  const open=fs.openSync;fs.openSync=(path,flags,...rest)=>{
    const fd=open(path,flags,...rest);
    if(typeof path==='string'&&((input.fault==='fsync-journal-fails'&&path.endsWith('di-relay-diagnostic-journal.json'))||
      (input.fault==='fsync-epoch-fails'&&path.endsWith('di-relay-diagnostic-epoch.json'))))target=fd;
    return fd;
  };
  const sync=fs.fsyncSync;fs.fsyncSync=fd=>{if(fd===target)throw new Error('injected fsync failure');return sync(fd);};
}
if(input.fault==='slow-first-fsync'){
  const sync=fs.fsyncSync;let first=true;
  fs.fsyncSync=fd=>{if(first){first=false;Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,400);}return sync(fd);};
}
syncBuiltinESMExports();
const m=await import(${JSON.stringify(moduleUrl)});
if(input.readyPath&&input.fault!=='hold-after-retired')fs.writeFileSync(input.readyPath,'');
while(input.goPath&&input.fault!=='hold-after-retired'&&!fs.existsSync(input.goPath))await new Promise(resolve=>setTimeout(resolve,2));
try{
  const run=input.action==='reconcile'?m.reconcileDiagnosticRotationTransition:m.activateDiagnosticRotation;
  const r=run(input.input,input.root,input.options);
  console.log(JSON.stringify(r));
}catch{process.exit(1);}
`];
const childInput=(f:ReturnType<typeof fixture>,fault?:string,extra:Record<string,unknown>={})=>JSON.stringify({
  input:f.input,root:f.root,options:{planDigest:f.plan.planDigest,consentDigest},...(fault?{fault}:{}),...extra});

function startChild(input:string,env:NodeJS.ProcessEnv=process.env){
  const child=spawn(process.execPath,childArgs,{stdio:['pipe','pipe','ignore'],env});
  let stdout='';
  child.stdout.setEncoding('utf8').on('data',data=>{stdout+=data;});
  const done=new Promise<{status:number|null;signal:NodeJS.Signals|null;stdout:string;error?:Error}>((resolve,reject)=>{
    const timer=setTimeout(()=>{child.kill('SIGKILL');reject(new Error('fixture process timeout'));},12000);
    child.on('error',error=>{clearTimeout(timer);reject(error);});
    child.on('close',(status,signal)=>{clearTimeout(timer);resolve({status,signal,stdout});});
  });
  child.stdin.end(input);
  return {child,done};
}
const runChild=(input:string)=>startChild(input).done;

test('two competing offline transitions acquire exclusive source ownership and publish once',async t=>{
  const f=fixture(t),input=childInput(f);
  const outcomes=await Promise.all([runChild(input),runChild(input)]);
  assert.deepEqual(outcomes.map(o=>o.status).sort(),[0,1]);
  const result=JSON.parse(outcomes.find(o=>o.status===0)!.stdout);
  assert.equal(result.status,'activated');
  assert.equal(readFileSync(join(f.prior,JOURNAL)).toString('utf8'),f.priorRaw);
  assert.deepEqual(names(f.next),[EPOCH,JOURNAL,TRANSITION].sort());
  const retired=JSON.parse(readFileSync(join(f.prior,RETIRED)).toString('utf8'));
  assert.equal(retired.transitionId,result.transitionId);
  assert.equal(readFileSync(join(f.prior,LOCK),'utf8'),`di-rotation-transition-lock-v1:${result.transitionId}:source\n`);
  assert.equal(existsSync(join(f.next,LOCK)),false);
  assert.equal(existsSync(f.nextConfig+'.send.lock'),false);
  assert.match(readFileSync(f.priorConfig+'.send.lock','utf8'),/:source-send\n$/);
  assert.equal(existsSync(rotationCompletedPath(f.nextConfig)),true);
});

test('crash between durable marks is reconciled explicitly without replay and partial files block',async t=>{
  for(const fault of ['crash-after-retired','crash-after-journal','crash-after-epoch-before-fsync','crash-after-epoch']){
    const f=fixture(t),before=readFileSync(join(f.prior,JOURNAL));
    const child=spawnSync(process.execPath,childArgs,{input:childInput(f,fault),encoding:'utf8',timeout:12000});
    assert.equal(child.status,77,child.stderr);
    assert.equal(readFileSync(join(f.prior,JOURNAL)).compare(before),0);
    const expected=fault==='crash-after-retired'?[TRANSITION]:
      fault==='crash-after-journal'?[JOURNAL,TRANSITION].sort():[EPOCH,JOURNAL,TRANSITION].sort();
    assert.deepEqual(names(f.next),expected);
    assert.equal(existsSync(join(f.next,LOCK)),false);
    assert.equal(existsSync(f.nextConfig+'.send.lock'),false);
    assert.equal(existsSync(rotationPendingPath(f.nextConfig)),true);
    assert.equal(existsSync(rotationCompletedPath(f.nextConfig)),false);
    await assert.rejects(withLocalRelaySendLock(f.nextConfig,async()=>{}));
    await assert.rejects(withLocalRelaySendLock(f.priorConfig,async()=>{}));
    if(fault.includes('epoch')){
      const {raw,journal,binding}=verifyArgs(f);
      assert.equal(verifyDiagnosticRuntimeActivation(f.next,binding,raw,journal).status,'offline-epoch-marker-verified');
    }
    const beforeHandoff=snap(f.next),beforeControl=snap(f.control);
    assert.throws(()=>assertDiagnosticRuntimeHandoff(f.next,f.nextConfig));
    assert.deepEqual(snap(f.next),beforeHandoff);assert.deepEqual(snap(f.control),beforeControl);
    const result=reconcileDiagnosticRotationTransition(f.input,f.root,{planDigest:f.plan.planDigest,consentDigest});
    assert.equal(result.status,'reconciled-activated');
    assert.equal(existsSync(join(f.next,LOCK)),false);
    assert.equal(existsSync(f.nextConfig+'.send.lock'),false);
    assert.equal(existsSync(f.priorConfig+'.send.lock'),true);
    assert.equal(existsSync(rotationCompletedPath(f.nextConfig)),true);
    assert.deepEqual(names(f.next),[EPOCH,JOURNAL,TRANSITION].sort());
    assert.equal(lstatSync(f.prior).mode&0o777,0o500);
    const raw=readFileSync(join(f.next,JOURNAL));
    const journal=decodeDeliveryJson(raw);
    assert.equal(verifyDiagnosticRuntimeActivation(f.next,f.bindHash(nextBinding),raw,journal).status,'offline-epoch-marker-verified');
    assert.equal(assertDiagnosticRuntimeHandoff(f.next,f.nextConfig).status,'offline-runtime-handoff-verified');
    assert.equal(readFileSync(join(f.prior,JOURNAL)).compare(before),0);
    await withLocalRelaySendLock(f.nextConfig,async()=>{});
    await assert.rejects(withLocalRelaySendLock(f.priorConfig,async()=>{}));
  }
  for(const fault of ['crash-after-transition','partial-journal','partial-epoch','partial-completed']){
    const f=fixture(t),child=spawnSync(process.execPath,childArgs,{input:childInput(f,fault),encoding:'utf8',timeout:12000});
    assert.equal(child.status,77,child.stderr);
    const snapshots={prior:snap(f.prior),next:snap(f.next),control:snap(f.control)};
    assert.throws(()=>reconcileDiagnosticRotationTransition(f.input,f.root,{planDigest:f.plan.planDigest,consentDigest}));
    assert.deepEqual(snap(f.prior),snapshots.prior);assert.deepEqual(snap(f.next),snapshots.next);assert.deepEqual(snap(f.control),snapshots.control);
  }
});

test('live activation rejects reconciliation and sends, and abrupt termination releases the OS lock for legitimate recovery',async t=>{
  for(const terminate of [false,true]){
    const f=fixture(t),ready=join(f.parent,'ready'),go=join(f.parent,'go');
    const run=startChild(childInput(f,'hold-after-retired',{readyPath:ready,goPath:go}));
    await waitFor(ready);
    const before={prior:snap(f.prior),next:snap(f.next),control:snap(f.control)};
    assert.throws(()=>reconcileDiagnosticRotationTransition(f.input,f.root,{planDigest:f.plan.planDigest,consentDigest}));
    await assert.rejects(withLocalRelaySendLock(f.nextConfig,async()=>{}));
    assert.deepEqual(snap(f.prior),before.prior);
    assert.deepEqual(snap(f.next),before.next);
    assert.deepEqual(snap(f.control),before.control);
    if(terminate){
      run.child.kill('SIGKILL');
      const killed=await run.done;
      assert.equal(killed.signal,'SIGKILL');
      const result=reconcileDiagnosticRotationTransition(f.input,f.root,{planDigest:f.plan.planDigest,consentDigest});
      assert.equal(result.status,'reconciled-activated');
      assert.equal(readFileSync(join(f.prior,JOURNAL)).toString('utf8'),f.priorRaw);
      assert.equal(lstatSync(f.prior).mode&0o777,0o500);
      const raw=readFileSync(join(f.next,JOURNAL));
      const journal=decodeDeliveryJson(raw);
      assert.equal(verifyDiagnosticRuntimeActivation(f.next,f.bindHash(nextBinding),raw,journal).status,'offline-epoch-marker-verified');
      await withLocalRelaySendLock(f.nextConfig,async()=>{});
      await assert.rejects(withLocalRelaySendLock(f.priorConfig,async()=>{}));
    }else{
      const fs=await import('node:fs');
      fs.writeFileSync(go,'go',{mode:0o600});
      const finished=await run.done;
      assert.equal(finished.status,0);
      assert.equal(JSON.parse(finished.stdout).status,'activated');
      assert.equal(readFileSync(join(f.prior,JOURNAL)).toString('utf8'),f.priorRaw);
    }
  }
});

test('missing or non-exclusive OS lock primitive blocks before any mutation',t=>{
  for(const scenario of ['missing','noop'] as const){
    const f=fixture(t);
    const bin=realpathSync(mkdtempSync(join(tmpdir(),'di-lock-bin-')));
    t.after(()=>rmSync(bin,{recursive:true,force:true}));
    if(scenario==='noop'){
      writeFileSync(join(bin,'flock'),'#!/bin/sh\nexit 0\n',{mode:0o755});
    }
    const env={...process.env,PATH:bin};
    const before={prior:snap(f.prior),next:snap(f.next),control:snap(f.control)};
    for(const action of ['activate','reconcile'] as const){
      const input=childInput(f,undefined,action==='reconcile'?{action:'reconcile'}:{});
      const result=spawnSync(process.execPath,childArgs,{input,encoding:'utf8',timeout:12000,env});
      assert.notEqual(result.status,0);
      assert.deepEqual(snap(f.prior),before.prior);
      assert.deepEqual(snap(f.next),before.next);
      assert.deepEqual(snap(f.control),before.control);
    }
  }
});

test('directory kernel locks keep stable inodes, serialize and never delete foreign files',t=>{
  const parent=realpathSync(mkdtempSync(join(tmpdir(),'di-directory-lock-')));
  t.after(()=>rmSync(parent,{recursive:true,force:true}));
  const dir=join(parent,'locked');
  mkdirSync(dir,{mode:0o700});
  writeFileSync(join(dir,'foreign.lock'),'foreign-content',{mode:0o600});
  const before=snap(dir),ino=lstatSync(dir).ino;
  const held=acquireDirectoryLocks([dir]);
  assert.throws(()=>acquireDirectoryLocks([dir]));
  held.releaseAll();
  assert.equal(lstatSync(dir).ino,ino);
  assert.deepEqual(snap(dir),before);
  assert.equal(readFileSync(join(dir,'foreign.lock'),'utf8'),'foreign-content');
});

test('both configurations inside directories that will be retired are rejected before locks without root privileges',t=>{
 for(const field of ['priorConfigDir','nextConfigDir'] as const){
  for(const target of ['state','prior'] as const){
   const parent=realpathSync(mkdtempSync(join(tmpdir(),'di-rotation-config-layout-')));
   t.after(()=>{for(const name of ['checkout','logs','epoch-a','epoch-b','control'])
     {try{chmodSync(join(parent,name),0o700);}catch{/* fixture cleanup best effort */}}
     rmSync(parent,{recursive:true,force:true});});
   const root=join(parent,'checkout'),state=join(parent,'logs'),prior=join(parent,'epoch-a');
   const next=join(parent,'epoch-b'),control=join(parent,'control');
   for(const dir of [root,state,prior,next,control])mkdirSync(dir,{mode:0o700});
   const priorConfig=join(field==='priorConfigDir'?(target==='state'?state:prior):control,'prior.json');
   const nextConfig=join(field==='nextConfigDir'?(target==='state'?state:prior):control,'next.json');
   const github={schemaVersion:1 as const,repository:'fixture/private',appId:'51',appSlug:'fixture-app',
     installationId:'61',binding:oldBinding};
   const config=(path:string,data:unknown)=>writeFileSync(path,JSON.stringify(data),{mode:0o600});
   config(priorConfig,{github,privateKeyPath:join(control,'not-opened.pem')});
   config(nextConfig,{github:{...github,binding:nextBinding},privateKeyPath:join(control,'not-opened.pem')});
   const bindHash=(b:unknown)=>sha(JSON.stringify(parseRelayBinding(b)));
   const journal={schemaVersion:1,bindingDigest:bindHash(oldBinding),lastFingerprint:'a'.repeat(64),
     lastPostAt,posts:1,requests:[{id:oldId,digest:'b'.repeat(64)}]};
   writeFileSync(join(prior,JOURNAL),JSON.stringify(journal),{mode:0o600});
   const input={stateDir:state,priorConfig,priorJournalDir:prior,nextConfig,nextJournalDir:next};
   const before={state:snap(state),prior:snap(prior),next:snap(next),control:snap(control)};
   assert.throws(()=>previewDiagnosticRotationActivation(input,root));
   assert.throws(()=>activateDiagnosticRotation(input,root,{planDigest:'a'.repeat(64),consentDigest}));
   assert.throws(()=>reconcileDiagnosticRotationTransition(input,root,{planDigest:'a'.repeat(64),consentDigest}));
   assert.deepEqual(snap(state),before.state);assert.deepEqual(snap(prior),before.prior);
   assert.deepEqual(snap(next),before.next);assert.deepEqual(snap(control),before.control);
   assert.equal(lstatSync(state).mode&0o777,0o700);assert.equal(lstatSync(prior).mode&0o777,0o700);
  }
 }
});

test('source and destination send locks exclude concurrent local or MCP senders and release safely',async t=>{
 const f=fixture(t),sourceBefore=snap(f.prior),destBefore=snap(f.next);
 for(const config of [f.priorConfig,f.nextConfig]){
  let release:()=>void=()=>{};
  const held=withLocalRelaySendLock(config,()=>new Promise<void>(resolve=>{release=resolve;}));
  assert.throws(()=>activateDiagnosticRotation(f.input,f.root,{planDigest:f.plan.planDigest,consentDigest}));
  assert.deepEqual(snap(f.prior),sourceBefore);assert.deepEqual(snap(f.next),destBefore);
  release();await held;
 }
 const result=activateDiagnosticRotation(f.input,f.root,{planDigest:f.plan.planDigest,consentDigest});
 assert.equal(result.status,'activated');
 assert.match(readFileSync(f.priorConfig+'.send.lock','utf8'),/:source-send\n$/);
 assert.equal(existsSync(f.nextConfig+'.send.lock'),false);
 await withLocalRelaySendLock(f.nextConfig,async()=>{});
 await assert.rejects(withLocalRelaySendLock(f.priorConfig,async()=>{}));
});

test('reconcile fsyncs existing journal and epoch before publishing completion or releasing gates',t=>{
 for(const [crashFault,reconcileFault] of [
  ['crash-after-journal','fsync-journal-fails'],
  ['crash-after-epoch-before-fsync','fsync-epoch-fails'],
 ] as const){
  const f=fixture(t);
  const crashed=spawnSync(process.execPath,childArgs,{input:childInput(f,crashFault),encoding:'utf8',timeout:12000});
  assert.equal(crashed.status,77,crashed.stderr);
  const before={prior:snap(f.prior),next:snap(f.next),control:snap(f.control)};
  const failed=spawnSync(process.execPath,childArgs,{input:childInput(f,reconcileFault,{action:'reconcile'}),encoding:'utf8',timeout:12000});
  assert.equal(failed.status,1,failed.stderr);
  assert.deepEqual(snap(f.prior),before.prior);assert.deepEqual(snap(f.next),before.next);assert.deepEqual(snap(f.control),before.control);
  assert.equal(existsSync(join(f.next,LOCK)),false);
  assert.equal(existsSync(rotationCompletedPath(f.nextConfig)),false);
  const result=reconcileDiagnosticRotationTransition(f.input,f.root,{planDigest:f.plan.planDigest,consentDigest});
  assert.equal(result.status,'reconciled-activated');
  assert.equal(existsSync(join(f.next,LOCK)),false);
  assert.equal(existsSync(rotationCompletedPath(f.nextConfig)),true);
  assert.equal(existsSync(f.nextConfig+'.send.lock'),false);
 }
});

test('concurrent reconcilers serialize via the shared kernel gate and preserve foreign locks',async t=>{
 const f=fixture(t);
 const crashed=spawnSync(process.execPath,childArgs,{input:childInput(f,'crash-after-retired'),encoding:'utf8',timeout:12000});
 assert.equal(crashed.status,77,crashed.stderr);
 const go=join(f.parent,'go'),ready1=join(f.parent,'ready1'),ready2=join(f.parent,'ready2');
 const p1=runChild(childInput(f,'slow-first-fsync',{action:'reconcile',readyPath:ready1,goPath:go}));
 const p2=runChild(childInput(f,'slow-first-fsync',{action:'reconcile',readyPath:ready2,goPath:go}));
 await waitFor(ready1);await waitFor(ready2);
 writeFileSync(go,'go',{mode:0o600});
 const outcomes=await Promise.all([p1,p2]);
 assert.deepEqual(outcomes.map(o=>o.status).sort(),[0,1]);
 assert.deepEqual(names(f.next),[EPOCH,JOURNAL,TRANSITION].sort());
 assert.equal(existsSync(rotationCompletedPath(f.nextConfig)),true);
 assert.equal(existsSync(f.nextConfig+'.send.lock'),false);
 assert.equal(existsSync(f.priorConfig+'.send.lock'),true);
 const raw=readFileSync(join(f.next,JOURNAL)),journal=decodeDeliveryJson(raw);
 assert.equal(verifyDiagnosticRuntimeActivation(f.next,f.bindHash(nextBinding),raw,journal).status,'offline-epoch-marker-verified');
 // A later reconcile must reject and preserve a foreign lock without unlinking it.
 writeFileSync(join(f.next,LOCK),'NEW-WORKER-LOCK',{mode:0o600});
 assert.throws(()=>reconcileDiagnosticRotationTransition(f.input,f.root,{planDigest:f.plan.planDigest,consentDigest}));
 assert.equal(readFileSync(join(f.next,LOCK),'utf8'),'NEW-WORKER-LOCK');
});

test('runtime handoff accepts legacy state and blocks draft c3ff6e0 v2 artifacts without migration or journal/transport touch',t=>{
 const legacy=fixture(t);
 assert.equal(assertDiagnosticRuntimeHandoff(legacy.next,legacy.nextConfig).status,'offline-runtime-handoff-legacy');
 assert.equal(assertDiagnosticRuntimeHandoff(legacy.prior,legacy.priorConfig).status,'offline-runtime-handoff-legacy');
 const stale=fixture(t);
 writeFileSync(stale.nextConfig+'.send.lock','foreign-send',{mode:0o600});
 assert.throws(()=>assertDiagnosticRuntimeHandoff(stale.next,stale.nextConfig));
 assert.equal(readFileSync(stale.nextConfig+'.send.lock','utf8'),'foreign-send');
 rmSync(stale.nextConfig+'.send.lock');
 writeFileSync(join(stale.next,LOCK),'foreign-journal',{mode:0o600});
 assert.throws(()=>assertDiagnosticRuntimeHandoff(stale.next,stale.nextConfig));
 assert.equal(readFileSync(join(stale.next,LOCK),'utf8'),'foreign-journal');
 const draft=fixture(t);
 activateDiagnosticRotation(draft.input,draft.root,{planDigest:draft.plan.planDigest,consentDigest});
 rmSync(join(draft.next,TRANSITION));
 rmSync(rotationPendingPath(draft.priorConfig));
 rmSync(rotationPendingPath(draft.nextConfig));
 rmSync(rotationCompletedPath(draft.nextConfig));
 const nextBefore=snap(draft.next),controlBefore=snap(draft.control);
 const journalBefore=readFileSync(join(draft.next,JOURNAL));
 assert.throws(()=>assertDiagnosticRuntimeHandoff(draft.next,draft.nextConfig));
 assert.deepEqual(snap(draft.next),nextBefore);assert.deepEqual(snap(draft.control),controlBefore);
 assert.equal(readFileSync(join(draft.next,JOURNAL)).compare(journalBefore),0);
 assert.throws(()=>reconcileDiagnosticRotationTransition(draft.input,draft.root,{planDigest:draft.plan.planDigest,consentDigest}));
 assert.deepEqual(snap(draft.next),nextBefore);assert.deepEqual(snap(draft.control),controlBefore);
 assert.equal(readFileSync(join(draft.next,JOURNAL)).compare(journalBefore),0);
});

test('all retained ancestral reservations survive activation and crash recovery byte-for-byte',t=>{
 const f=fixture(t,{},[{id:extraId,digest:'d'.repeat(64)}]);
 const before=readFileSync(join(f.prior,JOURNAL));
 const result=activateDiagnosticRotation(f.input,f.root,{planDigest:f.plan.planDigest,consentDigest});
 assert.equal(result.ancestors,2);assert.equal(result.priorReservedRequests,2);
 assert.equal(result.priorPosts,2);
 assert.equal(readFileSync(join(f.prior,JOURNAL)).compare(before),0);
 const raw=readFileSync(join(f.next,JOURNAL));
 const journal=JSON.parse(raw.toString('utf8'));
 assert.deepEqual(journal.ancestors,[
  {id:oldId,digest:'b'.repeat(64)},{id:extraId,digest:'d'.repeat(64)},
 ]);
 assert.equal(journal.posts,0);assert.deepEqual(journal.requests,[]);
 assert.equal(journal.lastPostAt,lastPostAt);assert.equal(journal.lastFingerprint,'a'.repeat(64));
 assert.equal(verifyDiagnosticRuntimeActivation(f.next,f.bindHash(nextBinding),raw,journal).ancestorsCount,2);
});
