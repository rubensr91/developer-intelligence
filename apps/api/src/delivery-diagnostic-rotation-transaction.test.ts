import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, readFileSync, readdirSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { PinNodeStore, type PinCasRequest } from './delivery/pin-node';
import { commitCapacityMigrationAnchor, commitCapacityMigratedLive, inspectCapacityMigratedLive,
  commitCapacityLive, inspectCapacityLive, type CapacityLivePinAdapter } from './delivery/diagnostic-capacity-store';
import { appendDiagnosticRotationRecord, checkDiagnosticRotationTransactionRequest, inspectDiagnosticRotationTransaction, prepareDiagnosticCapacityMigration } from './delivery/diagnostic-rotation-transaction';
import { parseRelayBinding } from './delivery/relay';
import { canonicalDeliveryJson, decodeDeliveryJson } from './delivery/snapshots';
import { CAPACITY_JOURNAL_CANDIDATE, decodeCapacityJournal, encodeCapacityJournal, type CapacityJournal } from './delivery/diagnostic-capacity-journal';
import { capacitySelectionDigest, capacityMigrationSelection, type CapacityMigrationEvidence } from './delivery/diagnostic-capacity-seal';
import { capacityMonotonicSelectionDigest, prepareCapacityAnchor, prepareCapacityMigrationAnchor, prepareCapacityPost, prepareCapacityRotation, inspectPinnedCapacityState } from './delivery/diagnostic-capacity-pin';

const hash=(v:string)=>createHash('sha256').update(v).digest('hex');
const t=(n:number)=>new Date(Date.UTC(2026,0,1,10,0,n)).toISOString();
const binding=(n:number)=>parseRelayBinding({schemaVersion:1,mailboxId:'MAILBOX-E'+n,
  sessionId:'SESSION-TEST',taskId:'TASK-TEST',runId:'RUN-TEST',attempt:1,repositoryId:'101',
  pullRequestNumber:n+1,dotPrincipalId:'11',agentPrincipalId:'22'});
const bindingHash=(n:number)=>hash(JSON.stringify(binding(n)));
const provider={repository:'fixture/private',appId:'51',appSlug:'fixture-app',installationId:'61'};
function fixture(epoch=1,requestId='MSG-OLD-'+epoch){
  const priorBinding=binding(epoch),nextBinding=binding(epoch+1);
  const old={schemaVersion:1,bindingDigest:bindingHash(epoch),lastFingerprint:'a'.repeat(64),lastPostAt:t(epoch*10),
    posts:1,requests:[{id:requestId,digest:hash(requestId)}]};
  // Keep exact bytes, including whitespace, retained in canonical record.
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
type Chain={records:unknown[];head:string|null};
const empty=():Chain=>({records:[],head:null});
function add(chain:Chain,event:unknown){
  const r=appendDiagnosticRotationRecord(chain.records,chain.head,event);
  chain.records.push(decodeDeliveryJson(Buffer.from(r.recordJson)));chain.head=r.recordDigest;return r;
}
function complete(chain=empty(),epoch=1,requestId='MSG-OLD-'+epoch){
  const f=fixture(epoch,requestId),i=add(chain,f.intent).recordDigest;
  add(chain,f.retirement(i));add(chain,f.destination(i));add(chain,f.reconcile(i));return chain;
}
function request(epoch:number,id:string){
  const b=binding(epoch);
  return JSON.stringify({schemaVersion:2,mailboxId:b.mailboxId,sessionId:b.sessionId,taskId:b.taskId,runId:b.runId,
    attempt:b.attempt,messageId:id,sender:'dot',receiver:'agent',createdAt:t(10),expiresAt:t(20),
    kind:'diagnostic-request',request:'di-health'});
}

test('recovery matrix: every pinned crash prefix blocks automatic execution and replay',()=>{
  const chain=empty(),f=fixture();
  const states=['empty','intent-recorded','retirement-declared','destination-declared','reconciliation-declared'];
  const reviews=['explicit-intent','verify-source-retirement','verify-destination-staging','reconcile-retained-evidence','independent-activation-gates'];
  function check(n:number){
    const r=inspectDiagnosticRotationTransaction(chain.records,chain.head);
    assert.equal(r.state,states[n]);assert.equal(r.requiredReview,reviews[n]);assert.equal(r.executionAuthorized,false);
    assert.equal(r.retirementVerified,false);assert.equal(r.providerVerified,false);assert.equal(r.automaticActivation,false);assert.equal(r.automaticReplay,false);
    if(n){assert.equal(r.retainedRequests,1);assert.equal(r.lastPriorPostAt,t(10));
      assert.equal(checkDiagnosticRotationTransactionRequest(chain.records,chain.head,request(2,'MSG-OLD-1')).state,'blocked-ancestor-request');
      assert.equal(checkDiagnosticRotationTransactionRequest(chain.records,chain.head,request(2,'MSG-FRESH')).state,
        n===4?'unverified-candidate':'blocked-unreconciled');}
  }
  check(0);assert.equal(inspectDiagnosticRotationTransaction(chain.records,chain.head).latestIntent,null);
  const i=add(chain,f.intent);check(1);
  assert.ok(i.recordJson.includes('priorJournalRaw'));assert.equal(i.recovery.evidence,'caller-declared-unverified');
  add(chain,f.retirement(i.recordDigest));check(2);
  add(chain,f.destination(i.recordDigest));check(3);
  add(chain,f.reconcile(i.recordDigest));check(4);
  const bound=inspectDiagnosticRotationTransaction(chain.records,chain.head);
  assert.deepEqual(bound.latestIntent,{
    planDigest:f.intent.plan.planDigest,operatorConsentDigest:f.intent.operatorConsentDigest,
    provider:f.intent.provider,
    priorConfigSha256:f.intent.plan.priorConfigSha256,nextConfigSha256:f.intent.plan.nextConfigSha256,
    priorBindingDigest:f.intent.plan.priorBindingDigest,nextBindingDigest:f.intent.plan.nextBindingDigest,
    priorJournalSha256:f.intent.plan.priorJournalSha256,
    nextJournalSha256:hash(f.destination(i.recordDigest).nextJournalRaw),
  });
  // Round-trip durable record representation without recomputing expected head.
  const restored=JSON.parse(JSON.stringify(chain.records));
  assert.deepEqual(inspectDiagnosticRotationTransaction(restored,chain.head),inspectDiagnosticRotationTransaction(chain.records,chain.head));
});

test('missing/torn/altered records, stale pinned head, fork and out-of-order evidence reject',()=>{
  const chain=complete(),records=chain.records as Array<{recordDigest:string;event:Record<string,unknown>}>;
  assert.throws(()=>inspectDiagnosticRotationTransaction(records.slice(0,-1),chain.head));
  assert.throws(()=>inspectDiagnosticRotationTransaction(records.slice(1),chain.head));
  assert.throws(()=>inspectDiagnosticRotationTransaction([records[0],records[2]],records[2].recordDigest));
  assert.throws(()=>inspectDiagnosticRotationTransaction(records,records[0].recordDigest));
  assert.throws(()=>inspectDiagnosticRotationTransaction([...records,'{torn'],chain.head));
  assert.throws(()=>inspectDiagnosticRotationTransaction([records[0],records[1],structuredClone(records[1])],records[1].recordDigest));
  const altered=structuredClone(records);altered[0].event.priorJournalRaw='{}';
  assert.throws(()=>inspectDiagnosticRotationTransaction(altered,chain.head));
  const f=fixture(),i=add(empty(),f.intent),partial:Chain={records:[JSON.parse(i.recordJson)],head:i.recordDigest};
  assert.throws(()=>appendDiagnosticRotationRecord(partial.records,partial.head,f.destination(i.recordDigest)));
  assert.throws(()=>appendDiagnosticRotationRecord(partial.records,null,f.retirement(i.recordDigest)));
  const fork=appendDiagnosticRotationRecord(partial.records,partial.head,{...f.retirement(i.recordDigest),evidenceDigest:hash('fork')});
  assert.throws(()=>inspectDiagnosticRotationTransaction([...partial.records,JSON.parse(fork.recordJson)],records[1].recordDigest));
});

test('prior exact journal bytes, reservations, binding and operator consent cannot be altered or substituted',()=>{
  const f=fixture(),p=f.intent.plan;
  for(const event of [
    {...f.intent,priorJournalRaw:f.intent.priorJournalRaw+' '},
    {...f.intent,plan:{...p,priorReservedRequests:0}},
    {...f.intent,plan:{...p,priorPosts:2}},
    {...f.intent,plan:{...p,priorBindingDigest:bindingHash(2)}},
    {...f.intent,operatorConsentDigest:'invalid'},
    {...f.intent,nextBinding:{...f.intent.nextBinding,agentPrincipalId:'23'}},
    {...f.intent,nextBinding:{...f.intent.nextBinding,mailboxId:f.intent.priorBinding.mailboxId}},
    {...f.intent,nextBinding:{...f.intent.nextBinding,pullRequestNumber:f.intent.priorBinding.pullRequestNumber}},
  ])assert.throws(()=>appendDiagnosticRotationRecord([],null,event));
});

test('destination evidence preserves cooldown and fingerprint and cannot stage a reset or changed config',()=>{
  const f=fixture(),chain=empty(),i=add(chain,f.intent).recordDigest;
  add(chain,f.retirement(i));const d=f.destination(i);
  for(const e of [
    {...d,nextConfigSha256:hash('wrong-config')},
    {...d,priorJournalSha256:hash('wrong-journal')},
    {...d,nextJournalRaw:JSON.stringify({...JSON.parse(d.nextJournalRaw),lastPostAt:null})},
    {...d,nextJournalRaw:JSON.stringify({...JSON.parse(d.nextJournalRaw),lastFingerprint:null})},
    {...d,nextJournalRaw:JSON.stringify({...JSON.parse(d.nextJournalRaw),posts:1})},
  ])assert.throws(()=>appendDiagnosticRotationRecord(chain.records,chain.head,e));
  add(chain,d);
  assert.throws(()=>appendDiagnosticRotationRecord(chain.records,chain.head,{...f.reconcile(i),nextJournalSha256:hash('different-bytes')}));
  add(chain,f.reconcile(i));
  assert.equal(inspectDiagnosticRotationTransaction(chain.records,chain.head).requiredReview,'independent-activation-gates');
});

test('ancestor history retains all old reservations, denies reused ID even with changed envelope, and forbids prior mailbox reuse',()=>{
  const chain=complete(),f=fixture(2);
  assert.throws(()=>appendDiagnosticRotationRecord(chain.records,chain.head,fixture(2,'MSG-OLD-1').intent));
  assert.throws(()=>appendDiagnosticRotationRecord(chain.records,chain.head,{...f.intent,provider:{...provider,installationId:'62'}}));
  const oldTarget={...f.intent.nextBinding,mailboxId:binding(1).mailboxId,pullRequestNumber:binding(1).pullRequestNumber};
  assert.throws(()=>appendDiagnosticRotationRecord(chain.records,chain.head,{...f.intent,nextBinding:oldTarget,
    plan:{...f.intent.plan,nextBindingDigest:hash(JSON.stringify(parseRelayBinding(oldTarget)))}}));
  complete(chain,2);
  const r=inspectDiagnosticRotationTransaction(chain.records,chain.head);
  assert.equal(r.epochs,2);assert.equal(r.retainedRequests,2);assert.equal(r.lastPriorPostAt,t(20));
  for(const id of ['MSG-OLD-1','MSG-OLD-2'])assert.equal(checkDiagnosticRotationTransactionRequest(chain.records,chain.head,request(3,id)).state,'blocked-ancestor-request');
  assert.equal(checkDiagnosticRotationTransactionRequest(chain.records,chain.head,request(3,'MSG-NEW')).state,'unverified-candidate');
  assert.throws(()=>checkDiagnosticRotationTransactionRequest(chain.records,chain.head,request(2,'MSG-NEW')));
});

test('epoch chain bound and strict JSON fail closed; no unlimited throughput or injected actions',()=>{
  const chain=empty();
  for(let i=1;i<=8;i++)complete(chain,i);
  assert.equal(inspectDiagnosticRotationTransaction(chain.records,chain.head).epochs,8);
  assert.throws(()=>appendDiagnosticRotationRecord(chain.records,chain.head,fixture(9).intent));
  assert.throws(()=>appendDiagnosticRotationRecord([],null,{...fixture().intent,command:'activate'}));
  let called=false;
  const unsafe=Object.defineProperty({...fixture().intent},'provider',{enumerable:true,get(){called=true;return provider;}});
  assert.throws(()=>appendDiagnosticRotationRecord([],null,unsafe));assert.equal(called,false);
});


test('V3 observation requests use the same offline ancestor replay guard, without granting execution',()=>{
 const chain=complete();const query=JSON.parse(request(2,'MSG-OLD-1'));
 const migrated={...query,schemaVersion:3,kind:'agent-observation-request',request:'di-agent-observations'};
 assert.equal(checkDiagnosticRotationTransactionRequest(chain.records,chain.head,JSON.stringify(migrated)).state,'blocked-ancestor-request');
 const fresh=checkDiagnosticRotationTransactionRequest(chain.records,chain.head,JSON.stringify({...migrated,messageId:'MSG-NEW-OBS'}));
 assert.deepEqual(fresh,{state:'unverified-candidate',providerVerified:false,executionAuthorized:false,automaticReplay:false});
 assert.throws(()=>checkDiagnosticRotationTransactionRequest(chain.records,chain.head,JSON.stringify({...migrated,selector:'SESSION-OTHER'})));
});

test('V4 pilot reservations remain blocked across a mailbox epoch; no authority granted',()=>{
 const grantId='e99354c1-a74f-4479-a0af-bd167cdbf23b',id='MSG-PILOT-'+grantId.replace(/-/g,'').toUpperCase();
 const chain=complete(empty(),1,id);const q={...JSON.parse(request(2,id)),schemaVersion:4,grantId,kind:'agent-pilot-request',request:'di-agent-create-queue-pilot'};
 const result=checkDiagnosticRotationTransactionRequest(chain.records,chain.head,JSON.stringify(q));assert.equal(result.state,'blocked-ancestor-request');assert.equal(result.executionAuthorized,false);
});

test('v2 activated destination requires exact ancestors while legacy v1 B.2 compatibility remains explicit',()=>{
 const f=fixture(),chain=empty(),i=add(chain,f.intent);
 add(chain,f.retirement(i.recordDigest));
 const destination=f.destination(i.recordDigest),base=JSON.parse(destination.nextJournalRaw);
 const v2={...base,schemaVersion:2,mode:'activated-diagnostic-journal',ancestors:[{id:'MSG-OLD-1',digest:hash('MSG-OLD-1')}]};
 const {ancestors:_omitted,...withoutAncestors}=v2;
 void _omitted;
 const good=JSON.stringify(v2);
 for(const bad of [
  {...v2,ancestors:[{id:'MSG-OLD-1',digest:hash('changed')}]},
  {...v2,ancestors:[]},
  withoutAncestors,
  {...v2,mode:'legacy'},
 ])assert.throws(()=>appendDiagnosticRotationRecord(chain.records,chain.head,{...destination,nextJournalRaw:JSON.stringify(bad)}));
 // Legacy schemaVersion 1 destination without ancestors stays accepted as B.2 staging evidence only.
 const legacy=empty(),li=add(legacy,f.intent);add(legacy,f.retirement(li.recordDigest));add(legacy,f.destination(li.recordDigest));
 const legacyStaged=inspectDiagnosticRotationTransaction(legacy.records,legacy.head);
 assert.equal(legacyStaged.state,'destination-declared');
 assert.equal(legacyStaged.priorJournalVersion,1);assert.equal(legacyStaged.nextJournalVersion,1);
 assert.equal(legacyStaged.ancestralGuarantee,'legacy-v1-unspecified');
 add(legacy,f.reconcile(li.recordDigest));
 const legacyDone=inspectDiagnosticRotationTransaction(legacy.records,legacy.head);
 assert.equal(legacyDone.state,'reconciliation-declared');
 assert.equal(legacyDone.priorJournalVersion,1);assert.equal(legacyDone.nextJournalVersion,1);
 assert.equal(legacyDone.ancestralGuarantee,'legacy-v1-unspecified');
 add(chain,{...destination,nextJournalRaw:good});
 const staged=inspectDiagnosticRotationTransaction(chain.records,chain.head);
 assert.equal(staged.state,'destination-declared');
 assert.equal(staged.priorJournalVersion,1);assert.equal(staged.nextJournalVersion,2);
 assert.equal(staged.ancestralGuarantee,'activated-v2-exact');
 add(chain,{...f.reconcile(i.recordDigest),nextJournalSha256:hash(good)});
 const recovery=inspectDiagnosticRotationTransaction(chain.records,chain.head);
 assert.equal(recovery.state,'reconciliation-declared');assert.equal(recovery.retainedRequests,1);
 assert.equal(recovery.priorJournalVersion,1);assert.equal(recovery.nextJournalVersion,2);
 assert.equal(recovery.ancestralGuarantee,'activated-v2-exact');
 assert.equal(recovery.executionAuthorized,false);
});

const migrationSource=(chain:Chain,epoch:number,raw:Buffer,lineage:'initial-v1'|'activated-v2')=>({
  schemaVersion:1,mode:'offline-capacity-migration-source',lineage,installationDigest:hash('fixture-installation'),
  rootBindingDigest:bindingHash(1),currentBindingDigest:bindingHash(epoch),historyHead:chain.head,
  recordCount:chain.records.length,liveSha256:hash(raw.toString('utf8')),
});
function activated(chain=empty(),epoch=1,posts=1,ancestors: Array<{id:string;digest:string}>=[]){
  const f=fixture(epoch),prior=JSON.parse(f.intent.priorJournalRaw);
  prior.posts=posts;
  if(epoch>1){prior.schemaVersion=2;prior.mode='activated-diagnostic-journal';prior.ancestors=ancestors;}
  const priorRaw=JSON.stringify(prior,null,1)+'\n';
  const nextAncestors=[...ancestors,...prior.requests];
  const nextRaw=JSON.stringify({...prior,schemaVersion:2,mode:'activated-diagnostic-journal',
    bindingDigest:bindingHash(epoch+1),posts:0,requests:[],ancestors:nextAncestors});
  const intent={...f.intent,priorJournalRaw:priorRaw,plan:{...f.intent.plan,priorJournalSha256:hash(priorRaw),priorPosts:posts}};
  const i=add(chain,intent).recordDigest;
  add(chain,{...f.retirement(i),priorJournalSha256:hash(priorRaw)});
  add(chain,{...f.destination(i),priorJournalSha256:hash(priorRaw),nextJournalRaw:nextRaw});
  add(chain,{...f.reconcile(i),priorJournalSha256:hash(priorRaw),nextJournalSha256:hash(nextRaw)});
  return {chain,raw:Buffer.from(nextRaw),ancestors:nextAncestors,priorRaw};
}

test('migration accepts initial V1 only with exact source commitment and preserves status-only post count',()=>{
  const chain=empty(),value={...JSON.parse(fixture().intent.priorJournalRaw),posts:3};
  const raw=Buffer.from(JSON.stringify(value,null,2)+'\n');
  const pin=migrationSource(chain,1,raw,'initial-v1');
  const r=prepareDiagnosticCapacityMigration(chain.records,binding(1),raw,pin);
  assert.equal(r.sourceRetentionRequired,true);
  assert.equal(r.historyCompleteness,'caller-declared-only');
  assert.equal(r.externalPinAuthenticated,false);
  assert.equal(r.liveRollbackVerified,false);
  assert.equal(r.relayPostAuthorized,false);
  assert.equal(r.executionAuthorized,false);
  assert.equal(r.automaticActivation,false);
  assert.equal(r.manifest.liveSha256,hash(raw.toString()));
  assert.equal(r.manifest.liveBytes,raw.length);
  assert.equal(r.manifest.historicalPosts,0);
  assert.equal(r.manifest.livePosts,3);
  assert.deepEqual(decodeCapacityJournal(r.candidate),{
    schemaVersion:3,mode:'offline-capacity-journal',profile:CAPACITY_JOURNAL_CANDIDATE.profile,
    bindingDigest:bindingHash(1),posts:3,requests:value.requests,ancestors:[],
    lastPostAt:value.lastPostAt,lastFingerprint:value.lastFingerprint,
  });
  assert.equal(r.manifest.candidateSha256,hash(r.candidate.toString()));
  assert.match(r.manifestDigest,/^[a-f0-9]{64}$/);
  assert.deepEqual(prepareDiagnosticCapacityMigration([],binding(1),raw,pin),r);
});

test('migration projects two fully reconciled V2 epochs, every reservation and exact live cooldown',()=>{
  const first=activated(empty(),1,3);
  const second=activated(first.chain,2,7,first.ancestors);
  const current={...JSON.parse(second.raw.toString()),posts:4,lastPostAt:t(30),lastFingerprint:hash('later-state'),
    requests:[{id:'MSG-CURRENT',digest:hash('current')}]};
  const raw=Buffer.from(JSON.stringify(current,null,2)+'\n');
  const pin=migrationSource(second.chain,3,raw,'activated-v2');
  const r=prepareDiagnosticCapacityMigration(second.chain.records,binding(3),raw,pin);
  const projected=decodeCapacityJournal(r.candidate);
  assert.deepEqual(projected.ancestors,second.ancestors);
  assert.deepEqual(projected.requests,current.requests);
  assert.equal(projected.posts,4);
  assert.equal(projected.lastPostAt,current.lastPostAt);
  assert.equal(projected.lastFingerprint,current.lastFingerprint);
  assert.deepEqual(r.manifest.historicalEpochs.map(e=>[e.journalSha256,e.posts,e.requests]),
    [[hash(first.priorRaw),3,1],[hash(second.priorRaw),7,1]]);
  assert.equal(r.manifest.historicalPosts,10);
  assert.equal(r.manifest.historicalReservations,2);
  assert.equal(r.manifest.livePosts,4);
  assert.equal(r.manifest.liveReservations,1);
  assert.equal(r.manifest.historyHead,second.chain.head);
  assert.equal(r.manifest.recordCount,8);
  assert.equal(r.selection.firstBindingDigest,bindingHash(3));
  assert.equal(r.automaticReplay,false);
  // This projection cannot masquerade as an empty V3 monotonic genesis.
  const epochPin={selectionDigest:capacitySelectionDigest(r.selection),sequence:0,head:null};
  assert.throws(()=>prepareCapacityAnchor(r.selection,{selectionDigest:capacityMonotonicSelectionDigest(r.selection),
    sequence:0,head:null},{epochPin,records:[],artifacts:[],live:r.candidate}));
});

test('migration pin mismatch, truncated history, wrong binding or changed exact source bytes fail closed',()=>{
  const f=activated(),pin=migrationSource(f.chain,2,f.raw,'activated-v2');
  for(const p of [{...pin,rootBindingDigest:bindingHash(2)},{...pin,currentBindingDigest:bindingHash(3)},
    {...pin,historyHead:hash('old-head')},{...pin,recordCount:0},{...pin,liveSha256:hash('wrong-live')},
    {...pin,lineage:'initial-v1'},{...pin,executionAuthorized:true}]){
    assert.throws(()=>prepareDiagnosticCapacityMigration(f.chain.records,binding(2),f.raw,p));
  }
  assert.throws(()=>prepareDiagnosticCapacityMigration(f.chain.records,binding(3),f.raw,pin));
  assert.throws(()=>prepareDiagnosticCapacityMigration(f.chain.records, binding(2),Buffer.concat([f.raw,Buffer.from(' ')]),pin));
  assert.throws(()=>prepareDiagnosticCapacityMigration(f.chain.records.slice(0,-1),binding(2),f.raw,pin));
  const partial={records:f.chain.records.slice(0,-1),head:(f.chain.records.at(-2) as {recordDigest:string}).recordDigest};
  assert.throws(()=>prepareDiagnosticCapacityMigration(partial.records,binding(2),f.raw,migrationSource(partial,2,f.raw,'activated-v2')));
  const changed=structuredClone(f.chain.records) as Array<{event:{priorJournalRaw:string}}>;
  changed[0].event.priorJournalRaw+=' ';
  assert.throws(()=>prepareDiagnosticCapacityMigration(changed,binding(2),f.raw,pin));
  // An old but valid staged snapshot cannot match the later committed live bytes.
  const newer=Buffer.from(JSON.stringify({...JSON.parse(f.raw.toString()),posts:1,lastPostAt:t(20),lastFingerprint:hash('new')}));
  assert.throws(()=>prepareDiagnosticCapacityMigration(f.chain.records,binding(2),f.raw,migrationSource(f.chain,2,newer,'activated-v2')));
});

test('migration never resets inherited IDs, cooldown or freshness and rejects V1 after rotation',()=>{
  const f=activated(),v=JSON.parse(f.raw.toString());
  for(const value of [
    {...v,ancestors:[]},
    {...v,ancestors:[{...v.ancestors[0],digest:hash('changed')}]},
    {...v,lastPostAt:null,lastFingerprint:null},
    {...v,lastFingerprint:hash('other')},
    {...v,posts:1,lastPostAt:t(10)},
    {...v,posts:1,lastPostAt:t(20),requests:v.ancestors},
  ]){
    const raw=Buffer.from(JSON.stringify(value));
    assert.throws(()=>prepareDiagnosticCapacityMigration(f.chain.records,binding(2),raw,migrationSource(f.chain,2,raw,'activated-v2')));
  }
  const old=complete(),raw=Buffer.from(fixture().destination('unused').nextJournalRaw);
  for(const lineage of ['initial-v1','activated-v2'] as const){
    assert.throws(()=>prepareDiagnosticCapacityMigration(old.records,binding(2),raw,migrationSource(old,2,raw,lineage)));
  }
  const v1root=Buffer.from(JSON.stringify({...v,schemaVersion:1,mode:undefined,ancestors:undefined,bindingDigest:bindingHash(1)}));
  assert.throws(()=>prepareDiagnosticCapacityMigration([],binding(1),v1root,migrationSource(empty(),1,v1root,'initial-v1')));
});

test('migration refuses invalid UTF-8, oversized or duplicate-key raw journals even with matching commitment',()=>{
  const chain=empty(),old=fixture().intent.priorJournalRaw;
  for(const raw of [Buffer.from([0xc3,0x28]),Buffer.alloc(16385,32),Buffer.from(old.replace('"posts": 1','"posts": 1, "posts": 1'))]){
    assert.throws(()=>prepareDiagnosticCapacityMigration([],binding(1),raw,migrationSource(chain,1,raw,'initial-v1')));
  }
});

test('migration retains a bounded full legacy chain without reconstructing synthetic V3 epochs',()=>{
  const chain=empty();
  let ancestors:Array<{id:string;digest:string}>=[],raw:Buffer=Buffer.alloc(0);
  for(let n=1;n<=8;n++){
    const f=activated(chain,n,100,ancestors);ancestors=f.ancestors;raw=f.raw;
  }
  const r=prepareDiagnosticCapacityMigration(chain.records,binding(9),raw,migrationSource(chain,9,raw,'activated-v2'));
  assert.equal(r.manifest.historicalPosts,800);
  assert.equal(r.manifest.historicalEpochs.length,8);
  assert.equal(r.manifest.recordCount,32);
  assert.equal(r.manifest.livePosts,0);
  assert.deepEqual(decodeCapacityJournal(r.candidate).ancestors,ancestors);
  assert.equal(r.executionAuthorized,false);
});

test('migration rejects ambiguous legacy version transitions even if the historical record chain hashes match',()=>{
  const legacy=complete();
  const next=activated(legacy,2,1,[{id:'MSG-OLD-1',digest:hash('MSG-OLD-1')}]);
  assert.equal(inspectDiagnosticRotationTransaction(next.chain.records,next.chain.head).state,'reconciliation-declared');
  assert.throws(()=>prepareDiagnosticCapacityMigration(next.chain.records,binding(3),next.raw,
    migrationSource(next.chain,3,next.raw,'activated-v2')));
  const first=activated(),second=fixture(2);
  const i=add(first.chain,second.intent).recordDigest;
  add(first.chain,second.retirement(i));
  const destination=second.destination(i);
  const raw=Buffer.from(JSON.stringify({...JSON.parse(destination.nextJournalRaw),schemaVersion:2,
    mode:'activated-diagnostic-journal',ancestors:[...first.ancestors,{id:'MSG-OLD-2',digest:hash('MSG-OLD-2')}]}));
  add(first.chain,{...destination,nextJournalRaw:raw.toString()});
  add(first.chain,{...second.reconcile(i),nextJournalSha256:hash(raw.toString())});
  assert.equal(inspectDiagnosticRotationTransaction(first.chain.records,first.chain.head).state,'reconciliation-declared');
  assert.throws(()=>prepareDiagnosticCapacityMigration(first.chain.records,binding(3),raw,
    migrationSource(first.chain,3,raw,'activated-v2')));
});

function migrated(chain:Chain, n:number, raw:Buffer, lineage:'initial-v1'|'activated-v2') {
  const migration:CapacityMigrationEvidence={records:chain.records,binding:binding(n),live:raw,
    source:migrationSource(chain,n,raw,lineage)};
  const projection=prepareDiagnosticCapacityMigration(migration.records,migration.binding,migration.live,migration.source);
  const selection=capacityMigrationSelection(migration), epochPin={selectionDigest:capacitySelectionDigest(selection,migration),sequence:0,head:null};
  const state={epochPin,records:[] as unknown[],artifacts:[] as Uint8Array[],live:projection.candidate,migration};
  const zero={selectionDigest:capacityMonotonicSelectionDigest(selection,migration),sequence:0,head:null};
  return {migration,projection,selection,state,zero,diary:decodeCapacityJournal(projection.candidate)};
}
const newPost=(j:CapacityJournal,n:number,id?:string):CapacityJournal=>({...j,posts:j.posts+1,
  lastPostAt:t(n),lastFingerprint:hash('new-'+n),requests:id?[...j.requests,{id,digest:hash(id)}]:j.requests});
const newEpoch=(j:CapacityJournal,digest:string):CapacityJournal=>({...j,bindingDigest:digest,posts:0,
  ancestors:[...j.ancestors,...j.requests],requests:[]});

test('migration anchor exact initial V1 baseline advances only new posts and cannot reset',()=>{
  const raw=Buffer.from(JSON.stringify({...JSON.parse(fixture().intent.priorJournalRaw),posts:3}));
  const m=migrated(empty(),1,raw,'initial-v1'),g=prepareCapacityMigrationAnchor(m.selection,m.zero,m.state);
  assert.equal(g.transition,'migration-anchor');
  assert.equal(g.nextPinProposal.sequence,1);
  assert.equal(g.nextEpochPin.sequence,0);
  assert.equal(g.externalPinAuthenticated,false);
  assert.equal(g.relayPostAuthorized,false);
  const report=inspectPinnedCapacityState(m.selection,g.nextPinProposal,m.state);
  assert.equal(report.importedPosts,3);
  assert.equal(report.importedEpochs,0);
  assert.equal(report.migrationManifestDigest,m.projection.manifestDigest);
  assert.equal(report.currentReservedRequests,1);
  const j=newPost(m.diary,11),state={...m.state,live:encodeCapacityJournal(j)};
  const post=prepareCapacityPost(m.selection,g.nextPinProposal,m.state,state.live);
  assert.equal(post.nextPinProposal.sequence,2);
  assert.equal(inspectPinnedCapacityState(m.selection,post.nextPinProposal,state).sequence,2);
  assert.throws(()=>inspectPinnedCapacityState(m.selection,post.nextPinProposal,m.state));
  assert.throws(()=>prepareCapacityMigrationAnchor(m.selection,m.zero,state));
  assert.throws(()=>prepareCapacityMigrationAnchor(m.selection,g.nextPinProposal,m.state));
  assert.throws(()=>prepareCapacityAnchor(m.selection,m.zero,m.state));
  assert.throws(()=>capacitySelectionDigest(m.selection));
  assert.throws(()=>capacityMonotonicSelectionDigest(m.projection.selection,m.migration));
});

test('even pristine import uses a distinct selection and requires the original source for inspection',()=>{
  const value={...JSON.parse(fixture().intent.priorJournalRaw),posts:0,requests:[],lastFingerprint:null,lastPostAt:null};
  const m=migrated(empty(),1,Buffer.from(JSON.stringify(value)),'initial-v1');
  const g=prepareCapacityMigrationAnchor(m.selection,m.zero,m.state);
  assert.notEqual(m.zero.selectionDigest,capacityMonotonicSelectionDigest(m.projection.selection));
  assert.throws(()=>prepareCapacityAnchor(m.selection,m.zero,m.state));
  assert.throws(()=>inspectPinnedCapacityState(m.selection,g.nextPinProposal,{...m.state,migration:undefined}));
  assert.throws(()=>inspectPinnedCapacityState(m.projection.selection,g.nextPinProposal,{...m.state,migration:undefined}));
  const j=newPost(m.diary,11,'MSG-NEW');
  const next=prepareCapacityPost(m.selection,g.nextPinProposal,m.state,encodeCapacityJournal(j));
  assert.equal(next.nextPinProposal.sequence,2);
});

test('imported V2 anchor and two rotations retain every ID, old bindings and exact transition count',()=>{
  const first=activated(empty(),1,3),second=activated(first.chain,2,7,first.ancestors);
  const current={...JSON.parse(second.raw.toString()),posts:4,lastPostAt:t(30),lastFingerprint:hash('baseline'),
    requests:[{id:'MSG-CURRENT',digest:hash('current')}]};
  const m=migrated(second.chain,3,Buffer.from(JSON.stringify(current)),'activated-v2');
  const g=prepareCapacityMigrationAnchor(m.selection,m.zero,m.state);
  assert.equal(g.nextPinProposal.sequence,1);
  const j=newPost(m.diary,31,'MSG-NEW'),live=encodeCapacityJournal(j);
  const post=prepareCapacityPost(m.selection,g.nextPinProposal,m.state,live),state={...m.state,live};
  assert.equal(post.nextPinProposal.sequence,2);
  assert.throws(()=>prepareCapacityRotation(m.selection,post.nextPinProposal,state,encodeCapacityJournal(newEpoch(j,bindingHash(1)))));
  const next=newEpoch(j,bindingHash(4)),staged=encodeCapacityJournal(next);
  const r=prepareCapacityRotation(m.selection,post.nextPinProposal,state,staged);
  const sealed={...state,epochPin:r.nextEpochPin,records:[r.sealProposal.record],artifacts:[live],live:staged};
  assert.equal(r.nextPinProposal.sequence,3);
  const report=inspectPinnedCapacityState(m.selection,r.nextPinProposal,sealed);
  assert.equal(report.retainedReservations,4);
  assert.equal(report.importedEpochs,2);
  assert.equal(report.importedPosts,4);
  assert.equal(report.sealedEpochs,1);
  assert.deepEqual(next.ancestors,[...second.ancestors,...current.requests,...j.requests.slice(1)]);
  assert.throws(()=>inspectPinnedCapacityState(m.selection,r.nextPinProposal,state));
  assert.throws(()=>prepareCapacityPost(m.selection,r.nextPinProposal,sealed,encodeCapacityJournal(newPost(next,32,'MSG-CURRENT'))));
  const later=newPost(next,32,'MSG-AFTER'),laterBytes=encodeCapacityJournal(later);
  const p2=prepareCapacityPost(m.selection,r.nextPinProposal,sealed,laterBytes);
  const r2=prepareCapacityRotation(m.selection,p2.nextPinProposal,{...sealed,live:laterBytes},
    encodeCapacityJournal(newEpoch(later,bindingHash(5))));
  assert.equal(r2.nextPinProposal.sequence,5);
  assert.equal(inspectPinnedCapacityState(m.selection,r2.nextPinProposal,{...sealed,epochPin:r2.nextEpochPin,
    records:[...sealed.records,r2.sealProposal.record],artifacts:[...sealed.artifacts,laterBytes],
    live:encodeCapacityJournal(newEpoch(later,bindingHash(5)))}).retainedReservations,5);
  assert.throws(()=>inspectPinnedCapacityState(m.selection,r.nextPinProposal,{...sealed,migration:undefined}));
  assert.throws(()=>inspectPinnedCapacityState(m.selection,r.nextPinProposal,{...sealed,migration:{...m.migration,records:[]}}));
});

test('imported baseline refuses changed source, prefix loss, reordered ancestry and unaccounted requests',()=>{
  const f=activated(empty(),1,3);
  const value={...JSON.parse(f.raw.toString()),posts:3,lastPostAt:t(20),lastFingerprint:hash('baseline'),
    requests:[{id:'MSG-CURRENT',digest:hash('current')}]};
  const m=migrated(f.chain,2,Buffer.from(JSON.stringify(value)),'activated-v2');
  const g=prepareCapacityMigrationAnchor(m.selection,m.zero,m.state);
  const wrong=(diary:CapacityJournal)=>prepareCapacityMigrationAnchor(m.selection,m.zero,{...m.state,live:encodeCapacityJournal(diary)});
  assert.throws(()=>wrong({...m.diary,posts:2}));
  assert.throws(()=>wrong({...m.diary,requests:[]}));
  assert.throws(()=>wrong({...m.diary,ancestors:[]}));
  assert.throws(()=>wrong({...m.diary,lastFingerprint:hash('changed')}));
  assert.throws(()=>wrong({...m.diary,lastPostAt:t(19)}));
  assert.throws(()=>wrong({...m.diary,requests:[{id:'MSG-REPLACED',digest:hash('replacement')}]}));
  const altered=Buffer.concat([m.migration.live,Buffer.from(' ')]);
  const different={...m.migration,live:altered,source:migrationSource(f.chain,2,altered,'activated-v2')};
  assert.notEqual(capacityMigrationSelection(different).migrationManifestDigest,m.selection.migrationManifestDigest);
  assert.throws(()=>inspectPinnedCapacityState(m.selection,g.nextPinProposal,{...m.state,migration:different}));
  assert.throws(()=>inspectPinnedCapacityState(m.selection,g.nextPinProposal,{...m.state,migration:{...m.migration,live:altered}}));
  assert.throws(()=>prepareCapacityPost(m.selection,g.nextPinProposal,m.state,encodeCapacityJournal({...newPost(m.diary,21),
    requests:[...m.diary.requests,{id:'MSG-A',digest:hash('a')},{id:'MSG-B',digest:hash('b')}]})));
});

test('legacy epochs consume retention budget without pretending legacy posts were new CAS transitions',()=>{
  const chain=empty();let ancestors:Array<{id:string;digest:string}>=[],raw:Buffer=Buffer.alloc(0);
  for(let n=1;n<=8;n++){const f=activated(chain,n,100,ancestors);ancestors=f.ancestors;raw=f.raw;}
  const m=migrated(chain,9,raw,'activated-v2'),g=prepareCapacityMigrationAnchor(m.selection,m.zero,m.state);
  assert.equal(m.projection.manifest.historicalPosts,800);
  const report=inspectPinnedCapacityState(m.selection,g.nextPinProposal,m.state);
  assert.equal(report.importedEpochs,8);assert.equal(report.sequence,1);
  const j=newPost(m.diary,90,'MSG-NEW'),live=encodeCapacityJournal(j);
  const post=prepareCapacityPost(m.selection,g.nextPinProposal,m.state,live);
  assert.equal(post.nextPinProposal.sequence,2);
  assert.throws(()=>prepareCapacityRotation(m.selection,post.nextPinProposal,{...m.state,live},
    encodeCapacityJournal(newEpoch(j,bindingHash(10)))));
});

function migrationStore(t:TestContext,m:ReturnType<typeof migrated>){
  const parent=realpathSync(mkdtempSync(join(tmpdir(),'di-migrated-store-'))),dir=join(parent,'candidate'),
    root=join(parent,'checkout'),remote=join(parent,'pin');
  for(const path of [dir,root,remote])mkdirSync(path,{mode:0o700});
  const db=new PinNodeStore(remote);
  t.after(()=>{db.close();rmSync(parent,{recursive:true,force:true});});
  const e=db.enroll({installationId:'migration-fixture',role:'writer',selectionDigest:m.zero.selectionDigest});
  const adapter:CapacityLivePinAdapter={installationId:e.installationId,readPin:()=>db.readPin(e.credential,e.installationId),
    casPin:r=>db.casPin(e.credential,e.installationId,r)};
  const source={...m.migration,records:m.migration.records.map(record=>Buffer.from(canonicalDeliveryJson(record)+'\n'))};
  const anchor=(a=adapter,input=source)=>commitCapacityMigrationAnchor(dir,root,m.selection,a,input);
  const inspect=(a=adapter)=>inspectCapacityMigratedLive(dir,root,m.selection,a);
  const commit=(kind:'post'|'rotation',next:CapacityJournal,a=adapter)=>commitCapacityMigratedLive(dir,root,m.selection,a,kind,encodeCapacityJournal(next));
  const read=(name:string)=>readFileSync(join(dir,name)),files=()=>readdirSync(dir).sort();
  const archiveNames=['migration-source.json','legacy-live.json',...source.records.map((_,i)=>'legacy-record-'+String(i+1).padStart(4,'0')+'.json')].sort();
  const exactArchive=()=> {
    assert.deepEqual(read('legacy-live.json'),source.live);
    for(let i=0;i<source.records.length;i++) assert.deepEqual(read('legacy-record-'+String(i+1).padStart(4,'0')+'.json'),source.records[i]);
  };
  return {dir,root,remote,e,adapter,source,anchor,inspect,commit,read,files,archiveNames,exactArchive,pin:()=>adapter.readPin().pin};
}

test('durable migrated V1 anchor, status-only post and rotation retain literal source with one CAS each',t=>{
  const raw=Buffer.from(JSON.stringify({...JSON.parse(fixture().intent.priorJournalRaw),posts:3},null,2)+'\n');
  const m=migrated(empty(),1,raw,'initial-v1'),f=migrationStore(t,m);
  let calls=0;
  const adapter={...f.adapter,casPin:(r:PinCasRequest)=>{
    calls++;const intent=JSON.parse(f.read('transition.json').toString());
    assert.equal(intent.migrationSourceSha256,hash(f.read('migration-source.json').toString()));
    assert.deepEqual(intent.casRequest,r);
    f.exactArchive();
    assert.throws(()=>f.inspect(),/blocked/);
    return f.adapter.casPin(r);
  }};
  const a=f.anchor(adapter);
  assert.equal(a.transition,'migration-anchor');assert.equal(a.sequence,1);assert.equal(a.importedPosts,3);
  assert.equal(a.externalPinAuthenticated,false);assert.equal(a.executionAuthorized,false);assert.equal(a.relayPostAuthorized,false);
  assert.deepEqual(f.files(),[...f.archiveNames,'live.json'].sort());
  assert.deepEqual(f.read('live.json'),m.projection.candidate);
  assert.throws(()=>inspectCapacityLive(f.dir,f.root,m.selection,f.adapter),/blocked/);
  assert.throws(()=>commitCapacityLive(f.dir,f.root,m.selection,f.adapter,'post',encodeCapacityJournal(newPost(m.diary,11))),/blocked/);
  assert.throws(()=>f.anchor(),/blocked/);
  const j=newPost(m.diary,11),p=f.commit('post',j,adapter);
  assert.equal(p.sequence,2);
  const next=newEpoch(j,bindingHash(2));
  assert.equal(f.commit('rotation',next,adapter).sequence,3);
  assert.equal(f.inspect().retainedReservations,1);assert.equal(calls,3);
  assert.equal(f.pin().sequence,3);
  f.exactArchive();
  assert.deepEqual(f.read('artifact-0001.json'),encodeCapacityJournal(j));
  assert.deepEqual(f.files(),[...f.archiveNames,'artifact-0001.json','seal-0001.json','epoch.json','live.json'].sort());
});

test('durable migrated V2 archive survives new post and epoch; denies missing, malformed and stale evidence',t=>{
  const old=activated(empty(),1,3),m=migrated(old.chain,2,old.raw,'activated-v2'),f=migrationStore(t,m);
  let calls=0;
  const a={...f.adapter,casPin:(r:PinCasRequest)=>{calls++;return f.adapter.casPin(r);}};
  assert.throws(()=>f.anchor(a,{...f.source,records:[...f.source.records.slice(0,-1),Buffer.from('{}\n')]}),/blocked/);
  const first=f.source.records[0];assert.throws(()=>f.anchor(a,{...f.source,records:[first.subarray(0,-1),...f.source.records.slice(1)]}),/blocked/);
  assert.deepEqual(f.files(),[]);assert.equal(calls,0);
  f.anchor(a);f.exactArchive();
  const oldPin=f.pin(),j=newPost(m.diary,20,'MSG-NEW');
  f.commit('post',j,a);
  const next=newEpoch(j,bindingHash(3));f.commit('rotation',next,a);
  assert.equal(f.inspect().retainedReservations,2);assert.equal(f.inspect().importedEpochs,1);
  assert.throws(()=>f.inspect({...a,readPin:()=>({...a.readPin(),pin:oldPin})}),/blocked/);
  const later=newPost(next,30,'MSG-LATER');
  assert.throws(()=>f.commit('post',newPost(next,30,'MSG-OLD-1'),a),/Invalid offline capacity journal/);
  const descriptor=f.read('migration-source.json');
  for(const name of f.archiveNames){
    const original=f.read(name),path=join(f.dir,name);
    writeFileSync(path,Buffer.concat([original,Buffer.from(' ')]));
    assert.throws(()=>f.inspect(),/blocked/);assert.throws(()=>f.commit('post',later,a),/blocked/);
    writeFileSync(path,original);assert.equal(f.inspect().sequence,3);
  }
  // Even a new raw digest in the local descriptor cannot change the
  // independently selected source commitment in the monotonic pin.
  const changed=Buffer.concat([f.source.live,Buffer.from(' ')]);
  const desc=JSON.parse(descriptor.toString());desc.liveSha256=hash(changed.toString());desc.source.liveSha256=desc.liveSha256;
  writeFileSync(join(f.dir,'legacy-live.json'),changed);
  writeFileSync(join(f.dir,'migration-source.json'),Buffer.from(canonicalDeliveryJson(desc)));
  assert.throws(()=>f.inspect(),/blocked/);assert.throws(()=>f.commit('post',later,a),/blocked/);
  writeFileSync(join(f.dir,'legacy-live.json'),f.source.live);writeFileSync(join(f.dir,'migration-source.json'),descriptor);
  chmodSync(join(f.dir,'legacy-live.json'),0o644);assert.throws(()=>f.inspect(),/blocked/);
  chmodSync(join(f.dir,'legacy-live.json'),0o600);
  rmSync(join(f.dir,'legacy-record-0001.json'));assert.throws(()=>f.inspect(),/blocked/);
  assert.throws(()=>f.commit('post',later,a),/blocked/);
  assert.equal(calls,3);assert.equal(f.pin().sequence,3);
});

const migratedChild=`
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const i=JSON.parse(fs.readFileSync(0,'utf8'));
if(i.fault==='archive-linked'){
  const link=fs.linkSync;
  fs.linkSync=(a,b)=>{link(a,b);if(b.endsWith('/legacy-live.json'))process.exit(77);};
}
syncBuiltinESMExports();
const {PinNodeStore}=await import(${JSON.stringify(pathToFileURL(join(__dirname,'delivery','pin-node.ts')).href)});
const {commitCapacityMigrationAnchor}=await import(${JSON.stringify(pathToFileURL(join(__dirname,'delivery','diagnostic-capacity-store.ts')).href)});
const db=new PinNodeStore(i.remote);let reads=0;
try{
  commitCapacityMigrationAnchor(i.dir,i.root,i.selection,{
    installationId:i.installationId,
    readPin:()=>{if(++reads===2&&i.fault==='prepared')process.exit(77);return db.readPin(i.fixtureIdentity,i.installationId);},
    casPin:r=>{const applied=db.casPin(i.fixtureIdentity,i.installationId,r);if(i.fault==='committed-cas')process.exit(77);return applied;}
  },{binding:i.binding,source:i.source,records:i.records.map(r=>Buffer.from(r,'base64')),live:Buffer.from(i.live,'base64')});
}catch{process.exitCode=2;}finally{db.close();}
`;
for(const fault of ['archive-linked','prepared','committed-cas']){
  test('migrated anchor abrupt exit '+fault+' retains source evidence and cannot retry',t=>{
    const old=activated(empty(),1,3),m=migrated(old.chain,2,old.raw,'activated-v2'),f=migrationStore(t,m);
    const child=spawnSync(process.execPath,['--import','tsx','--input-type=module','-e',migratedChild],{
      input:JSON.stringify({dir:f.dir,root:f.root,remote:f.remote,selection:m.selection,installationId:f.e.installationId,
        fixtureIdentity:f.e.credential,fault,binding:f.source.binding,source:f.source.source,
        live:Buffer.from(f.source.live).toString('base64'),records:f.source.records.map(b=>b.toString('base64'))}),
      encoding:'utf8',timeout:15000});
    assert.equal(child.status,77);
    assert(f.files().includes('writer.lock'));
    if(fault!=='archive-linked'){
      f.exactArchive();assert(f.files().includes('transition.json'));assert(f.files().includes('next-live.json'));
    }
    const before=Object.fromEntries(f.files().map(name=>[name,hash(f.read(name).toString())]));
    assert.equal(f.pin().sequence,fault==='committed-cas'?1:0);
    assert.throws(()=>f.inspect(),/blocked/);assert.throws(()=>f.anchor(),/blocked/);
    assert.deepEqual(Object.fromEntries(f.files().map(name=>[name,hash(f.read(name).toString())])),before);
  });
}

test('migration source tamper after CAS preserves lock and blocks new transitions',t=>{
  const old=activated(empty(),1,3),m=migrated(old.chain,2,old.raw,'activated-v2'),f=migrationStore(t,m);
  f.anchor();let calls=0;
  const adapter={...f.adapter,casPin:(r:PinCasRequest)=>{
    calls++;const applied=f.adapter.casPin(r);
    writeFileSync(join(f.dir,'legacy-record-0001.json'),Buffer.concat([f.source.records[0],Buffer.from(' ')]));
    return applied;
  }};
  assert.throws(()=>f.commit('post',newPost(m.diary,20,'MSG-NEW'),adapter),/blocked/);
  assert.equal(calls,1);assert.equal(f.pin().sequence,2);
  assert.deepEqual(f.read('live.json'),m.projection.candidate);
  assert(f.files().includes('writer.lock'));assert(f.files().includes('transition.json'));
  assert.throws(()=>f.inspect(),/blocked/);assert.throws(()=>f.commit('post',newPost(m.diary,20,'MSG-NEW')),/blocked/);
});
