import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendDiagnosticRotationRecord, checkDiagnosticRotationTransactionRequest, inspectDiagnosticRotationTransaction } from './delivery/diagnostic-rotation-transaction';
import { parseRelayBinding } from './delivery/relay';
import { decodeDeliveryJson } from './delivery/snapshots';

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
