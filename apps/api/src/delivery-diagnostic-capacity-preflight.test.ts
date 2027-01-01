import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, readFileSync, readdirSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { acquireDirectoryLocks } from './delivery/directory-lock.js';
import { prepareCapacityLocalPreflight } from './delivery/diagnostic-capacity-preflight';
import { appendDiagnosticRotationStore, capturePinnedDiagnosticRotationRecords, initializeDiagnosticRotationStore } from './delivery/diagnostic-rotation-store';
import { prepareDiagnosticCapacityMigration } from './delivery/diagnostic-rotation-transaction';
import { capacityMigrationSelection } from './delivery/diagnostic-capacity-seal';
import { capacityMonotonicSelectionDigest } from './delivery/diagnostic-capacity-pin';
import { parseRelayBinding } from './delivery/relay';

const digest=(v:Uint8Array|string)=>createHash('sha256').update(v).digest('hex');
const binding=(n=1)=>parseRelayBinding({schemaVersion:1,mailboxId:'MAILBOX-E'+n,sessionId:'SESSION-TEST',taskId:'TASK-TEST',runId:'RUN-TEST',
  attempt:1,repositoryId:'101',pullRequestNumber:n+1,dotPrincipalId:'11',agentPrincipalId:'22'});
const bindingDigest=(n=1)=>digest(JSON.stringify(binding(n)));
const provider={repository:'fixture/private',appId:'51',appSlug:'fixture-app',installationId:'61'};
const blocked=/blocked/;
function fixture(t:TestContext){
  const parent=realpathSync(mkdtempSync(join(tmpdir(),'di-capacity-preflight-')));
  const root=join(parent,'checkout'),relay=join(parent,'relay'),journalDir=join(parent,'journal'),history=join(parent,'history');
  for(const p of [root,relay,journalDir,history])mkdirSync(p,{mode:0o700});
  t.after(()=>rmSync(parent,{recursive:true,force:true}));
  const configPath=join(relay,'relay.json'),journalPath=join(journalDir,'di-relay-diagnostic-journal.json');
  const config=Buffer.from(JSON.stringify({github:{schemaVersion:1,...provider,binding:binding()},privateKeyPath:join(parent,'not-read.pem')},null,2)+'\n');
  const live=Buffer.from(JSON.stringify({schemaVersion:1,bindingDigest:bindingDigest(),lastFingerprint:digest('state'),lastPostAt:'2026-01-01T10:00:10.000Z',
    posts:1,requests:[{id:'MSG-OLD',digest:digest('request')}]},null,2)+'\n');
  for(const [p,b] of [[configPath,config],[journalPath,live]] as const)writeFileSync(p,b,{mode:0o600});
  const source={schemaVersion:1,mode:'offline-capacity-migration-source',lineage:'initial-v1',installationDigest:digest('installation'),
    rootBindingDigest:bindingDigest(),currentBindingDigest:bindingDigest(),historyHead:null,recordCount:0,liveSha256:digest(live)};
  const input={schemaVersion:1,checkoutRoot:root,configPath,journalDir,expectedConfigSha256:digest(config),history:null,source};
  return {parent,root,relay,journalDir,history,config,live,journalPath,configPath,input};
}

test('pinned source capture preserves exact canonical legacy records and refuses stale inventory',t=>{
  const f=fixture(t),prior=initializeDiagnosticRotationStore(f.history,f.root);
  const old=JSON.parse(f.live.toString());
  const next=JSON.stringify({...old,bindingDigest:bindingDigest(2),posts:0,requests:[]});
  const intent={kind:'intent',observedAt:'2026-01-01T10:00:11.000Z',operatorConsentDigest:digest('consent'),provider,
    plan:{schemaVersion:1,mode:'offline-first-rotation-plan',planDigest:digest('plan'),priorJournalSha256:digest(f.live),
      priorConfigSha256:digest(f.config),nextConfigSha256:digest('next-config'),priorBindingDigest:bindingDigest(),nextBindingDigest:bindingDigest(2),
      priorPosts:1,priorReservedRequests:1,priorJournalRetained:true,providerVerified:false,executionAuthorized:false,externalNetworkUsed:false},
    priorBinding:binding(),nextBinding:binding(2),priorJournalRaw:f.live.toString()};
  const a=appendDiagnosticRotationStore(f.history,f.root,prior.pin,intent);
  const file=join(f.history,'record-0001.json');
  const captured=capturePinnedDiagnosticRotationRecords(f.history,f.root,a.pin);
  assert.equal(captured.records.length,1);
  assert.deepEqual(captured.records[0],readFileSync(file));
  assert.throws(()=>capturePinnedDiagnosticRotationRecords(f.history,f.root,prior.pin),blocked);
  const destination={kind:'destination-evidence',nextJournalRaw:next}; // cannot fabricate a missing retirement event
  assert.throws(()=>appendDiagnosticRotationStore(f.history,f.root,a.pin,destination),blocked);
  const raw=readFileSync(file);
  writeFileSync(file,Buffer.concat([raw,Buffer.from(' ')]));
  assert.throws(()=>capturePinnedDiagnosticRotationRecords(f.history,f.root,a.pin),blocked);
  writeFileSync(file,raw);
  writeFileSync(join(f.history,'writer.lock'),'unknown',{mode:0o600});
  assert.throws(()=>capturePinnedDiagnosticRotationRecords(f.history,f.root,a.pin),blocked);
});

test('V1 preflight reads literal config and live bytes under real shared exclusion, exposes only redacted projection',t=>{
  const f=fixture(t),report=prepareCapacityLocalPreflight(f.input);
  const migration={records:[],binding:binding(),live:f.live,source:f.input.source};
  const proposal=prepareDiagnosticCapacityMigration([],binding(),f.live,f.input.source);
  assert.equal(report.sourceManifestDigest,proposal.manifestDigest);
  assert.equal(report.selectionDigest,capacityMonotonicSelectionDigest(capacityMigrationSelection(migration),migration));
  assert.equal(report.livePosts,1);assert.equal(report.liveReservations,1);assert.equal(report.sourceExclusionVerified,true);
  assert.equal(report.sourceExclusionRetained,false);assert.equal(report.sourceRetired,false);
  assert.equal(report.externalPinAuthenticated,false);assert.equal(report.executionAuthorized,false);
  const raw=JSON.stringify(report);
  for(const v of ['MSG-OLD','MAILBOX-E1','privateKeyPath','not-read.pem',f.root,f.journalDir,f.configPath])
    assert.equal(raw.includes(v),false);
  assert.deepEqual(readFileSync(f.configPath),f.config);
  assert.deepEqual(readFileSync(f.journalPath),f.live);
  assert.deepEqual(readdirSync(f.journalDir),['di-relay-diagnostic-journal.json']);
  // Lease released on successful read.
  const gate=acquireDirectoryLocks([f.relay,f.journalDir]);gate.releaseAll();
});

test('active writer exclusion and legacy lock or retirement marker block without altering evidence',t=>{
  const f=fixture(t);
  const gate=acquireDirectoryLocks([f.journalDir]);
  try{assert.throws(()=>prepareCapacityLocalPreflight(f.input),blocked);}finally{gate.releaseAll();}
  for(const [dir,name] of [[f.journalDir,'di-relay-diagnostic-journal.lock'],
    [f.journalDir,'di-relay-diagnostic-retired.json'],[f.relay,'relay.json.send.lock'],[f.relay,'relay.json.rotation-pending.json']]){
    const p=join(dir,name);writeFileSync(p,'unknown',{mode:0o600});
    assert.throws(()=>prepareCapacityLocalPreflight(f.input),blocked);
    assert.equal(readFileSync(p,'utf8'),'unknown');rmSync(p);
  }
  assert.equal(prepareCapacityLocalPreflight(f.input).state,'source-matched');
});

test('unsafe config, changed commitment and missing history or live source all fail closed',t=>{
  const f=fixture(t);
  assert.throws(()=>prepareCapacityLocalPreflight({...f.input,expectedConfigSha256:digest('different')}),blocked);
  assert.throws(()=>prepareCapacityLocalPreflight({...f.input,source:{...f.input.source,liveSha256:digest('other')}}),blocked);
  assert.throws(()=>prepareCapacityLocalPreflight({...f.input,source:{...f.input.source,lineage:'activated-v2'}}),blocked);
  assert.throws(()=>prepareCapacityLocalPreflight({...f.input,checkoutRoot:f.parent}),blocked);
  chmodSync(f.configPath,0o644);assert.throws(()=>prepareCapacityLocalPreflight(f.input),blocked);chmodSync(f.configPath,0o600);
  writeFileSync(f.journalPath,Buffer.concat([f.live,Buffer.from(' ')]));assert.throws(()=>prepareCapacityLocalPreflight(f.input),blocked);
  rmSync(f.journalPath);assert.throws(()=>prepareCapacityLocalPreflight(f.input),blocked);
  assert.deepEqual(readdirSync(f.journalDir),[]);
});

test('standalone preflight CLI has no grant or secrets on stdout, refuses extra arguments and malformed input',t=>{
  const f=fixture(t);
  const run=(input:unknown,args:string[]=[])=>spawnSync(process.execPath,['--import','tsx','src/diagnostic-capacity-preflight-cli.ts',...args],{
    cwd:join(__dirname,'..'),input:JSON.stringify(input),encoding:'utf8',timeout:15000,maxBuffer:16384});
  const ok=run(f.input);
  assert.equal(ok.status,0);assert.equal(JSON.parse(ok.stdout).executionAuthorized,false);assert.equal(ok.stdout.includes('not-read.pem'),false);
  for(const bad of [run(f.input,['--execute']),run({...f.input,unknown:'sensitive fixture text'})]){
    assert.equal(bad.status,1);assert.equal(JSON.parse(bad.stdout).state,'blocked');assert.equal(bad.stdout.includes('sensitive fixture text'),false);
  }
});
