import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,readdirSync,lstatSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PrivateDeliveryStore,encodeDraftPlanExchange} from './delivery/private-store';
import {catalogFixture} from './delivery/catalog-fixtures';
import {canonicalDeliveryJson,policySnapshot,sealPlan,specificationSnapshot} from './delivery/snapshots';
import {preparePilotInference,pilotInferenceOnce} from './delivery/pilot-inference';
import type {ExecutionStateV1} from './delivery/execution';
const at=(s:number)=>new Date(Date.UTC(2026,0,1,10,0,s)).toISOString();
const operator={channel:'local-operator',actorId:'ACTOR-3'} as const;
const h='a'.repeat(64),task='TASK-DI-250';
function event(s:ExecutionStateV1,fields:Record<string,unknown>,now:string){return {schemaVersion:1,id:'EVENT-'+(s.stateVersion+1),taskId:s.binding.taskId,projectId:s.binding.projectId,specDigest:s.binding.specDigest,planDigest:s.binding.planDigest,policyDigest:s.binding.policyDigest,sequence:s.stateVersion+1,expectedStateVersion:s.stateVersion,previousEventDigest:s.lastEventDigest,at:now,...fields};}
function setup(){
 const parent=mkdtempSync(join(tmpdir(),'di-pilot-claim-')),options={dataRoot:join(parent,'data'),authorityRoot:join(parent,'authority')};mkdirSync(options.dataRoot,{mode:0o700});mkdirSync(options.authorityRoot,{mode:0o700});
 const f=catalogFixture('backend'),spec={...f.spec,taskId:task},budget={...f.policy.budget,maxAttempts:1,maxRequests:1,maxTokens:10256,maxCostMicroUsd:3000,maxTaskWallMs:60000,maxAttemptWallMs:30000};
 const policy={...f.policy,budget},bundle=sealPlan(spec,policy,{...f.preimage,taskId:task,budget,specDigest:specificationSnapshot(spec).digest,policy:{...f.preimage.policy,digest:policySnapshot(policy).digest}});
 for(const [name,value] of [['catalog.json',f.catalog],['roster.json',f.roster]] as const)writeFileSync(join(options.authorityRoot,name),canonicalDeliveryJson(value),{mode:0o600});
 const store=new PrivateDeliveryStore(options),trusted=store.loadTrustedContext();store.importPlan(encodeDraftPlanExchange(bundle),trusted.catalog);
 const approval=store.decide(task,bundle.plan.planDigest,trusted,{...operator,roleId:'ROLE-OPERATOR',id:'APPROVAL-1',at:at(0),decision:'approved'});
 const pilotPolicy={schemaVersion:1,taskId:task,runId:'RUN-1',sessionRef:'PILOT-'+'a'.repeat(32),attempt:1,approvalDigest:approval.approvalDigest,deliveryPlanDigest:bundle.plan.planDigest,expiresAt:at(55),maxRequests:1,maxTokens:10256,maxCostMicroUsd:3000,maxWallMs:30000,maxOutputTokens:128,modelPrice:{schemaVersion:1,provider:'opencode-go',model:'fixture-model',sourceDigest:h,observedAt:at(0),expiresAt:at(60),contextTokenLimit:10000,maxOutputTokens:1000,inputUpperMicroUsdPerMillion:200000,outputUpperMicroUsdPerMillion:800000,priceKind:'bounded-text-upper-rate',reasoningDisabled:true,toolsDisabled:true,outputCapVerified:true}};
 const plan=preparePilotInference(pilotPolicy,new Date(at(1)));let ledger=store.initExecution(task,bundle.plan.planDigest);ledger=store.commitExecution(event(ledger.execution,{...operator,kind:'approve-plan',approvalId:approval.id,approvalDigest:approval.approvalDigest},at(1)),{kind:'none'},trusted);
 function dispatch(){ledger=store.commitExecution(event(ledger.execution,{...operator,kind:'reserve-attempt',runId:'RUN-1',attempt:1,reservationRef:'REF-RESERVE-1',dispatchAuthorizationRef:'REF-DISPATCH-1',implementerActorId:'ACTOR-0'},at(2)),{kind:'reserve',reservationRef:'REF-RESERVE-1',expectedGeneration:0,maximum:plan.maximum},trusted);
 ledger=store.commitExecution(event(ledger.execution,{...operator,kind:'dispatch-manual',runId:'RUN-1',reservationRef:'REF-RESERVE-1'},at(3)),{kind:'dispatch',reservationRef:'REF-RESERVE-1',generation:1},trusted);}
 return {parent,options,store,pilotPolicy,plan,approval,bundle,trusted,dispatch,clean:()=>rmSync(parent,{recursive:true,force:true})};
}

test('current approved and dispatched real journal reservation can be durably claimed once; replay/reload cannot duplicate or settle',()=>{
 const s=setup();try{assert.throws(()=>s.store.claimPilotInference(s.pilotPolicy,s.plan.digest,'ACTOR-3',at(2)));s.dispatch();const before=s.store.readExecution(task);
 const claim=s.store.claimPilotInference(s.pilotPolicy,s.plan.digest,'ACTOR-3',at(4));assert.equal(claim.ledgerDispatched,true);assert.equal(claim.executionAuthorized,false);assert.equal(claim.ledgerGeneration,1);assert.equal(claim.reservationRef,'REF-RESERVE-1');assert.deepEqual(claim.maximum,s.plan.maximum);assert.deepEqual(s.store.readExecution(task),before);
 const reopened=new PrivateDeliveryStore(s.options);assert.deepEqual(reopened.verifyPilotInferenceClaim(s.pilotPolicy,s.plan.digest,claim.claimDigest,'ACTOR-3',at(5)),claim);
 assert.throws(()=>reopened.claimPilotInference(s.pilotPolicy,s.plan.digest,'ACTOR-3',at(5)));assert.throws(()=>reopened.verifyPilotInferenceClaim(s.pilotPolicy,s.plan.digest,h,'ACTOR-3',at(5)));assert.throws(()=>reopened.verifyPilotInferenceClaim(s.pilotPolicy,s.plan.digest,claim.claimDigest,'ACTOR-3',at(32)));
 const name=readdirSync(s.options.authorityRoot).find(n=>n.startsWith('pilot-claim.'));assert(name);assert.equal(lstatSync(join(s.options.authorityRoot,name)).mode&0o777,0o600);
 }finally{s.clean();}
});
test('foreign actor, altered scope, revoked approval or new ledger state cannot make/use claim',()=>{
 const s=setup();try{s.dispatch();assert.throws(()=>s.store.claimPilotInference(s.pilotPolicy,s.plan.digest,'ACTOR-0',at(4)));assert.throws(()=>s.store.claimPilotInference(s.pilotPolicy,h,'ACTOR-3',at(4)));
 const changed={...s.pilotPolicy,maxOutputTokens:64};const other=preparePilotInference(changed,new Date(at(4)));assert.throws(()=>s.store.claimPilotInference(changed,other.digest,'ACTOR-3',at(4)));
 const claim=s.store.claimPilotInference(s.pilotPolicy,s.plan.digest,'ACTOR-3',at(4));const ledger=s.store.readExecution(task);s.store.commitExecution(event(ledger.execution,{...operator,kind:'request-cancel',reason:'operator-stop'},at(5)),{kind:'none'},s.trusted);
 assert.throws(()=>s.store.verifyPilotInferenceClaim(s.pilotPolicy,s.plan.digest,claim.claimDigest,'ACTOR-3',at(6)));
 }finally{s.clean();}
 const r=setup();try{r.dispatch();const claim=r.store.claimPilotInference(r.pilotPolicy,r.plan.digest,'ACTOR-3',at(4));r.store.decide(task,r.bundle.plan.planDigest,r.trusted,{...operator,roleId:'ROLE-OPERATOR',id:'APPROVAL-2',at:at(5),decision:'revoked'});assert.throws(()=>r.store.verifyPilotInferenceClaim(r.pilotPolicy,r.plan.digest,claim.claimDigest,'ACTOR-3',at(6)));}finally{r.clean();}
});

test('real local claim and recheck gate a single synthetic model reply; unknown does not settle reservation',async()=>{
 const s=setup();try{s.dispatch();let calls=0;const now=new Date(at(4)),clock=()=>now;
 const result=await pilotInferenceOnce(s.plan,{clock,reserve:async p=>{const c=s.store.claimPilotInference(p.policy,p.digest,'ACTOR-3',at(4));
  // Synthetic evidence for the two gates only: no provider or engine runs.
  return {claimDigest:c.claimDigest,planDigest:c.planDigest,deliveryPlanDigest:c.deliveryPlanDigest,approvalDigest:c.approvalDigest,ledgerGeneration:c.ledgerGeneration,taskId:'TASK-DI-250',runId:c.runId,sessionRef:c.sessionRef,attempt:c.attempt,reservationRef:c.reservationRef,maximum:c.maximum,ledgerDispatched:true,providerEvidenceVerified:true,isolatedEngineVerified:true,expiresAt:c.expiresAt};},
  verifyClaim:async(p,r)=>{s.store.verifyPilotInferenceClaim(p.policy,p.digest,r.claimDigest,'ACTOR-3',at(4));},wire:async()=>{calls++;throw Error('uncertain fixture');}});
 assert.equal(result.status,'unknown');assert.equal(calls,1);const ledger=s.store.readExecution(task);assert.equal(ledger.activeReservationRef,'REF-RESERVE-1');assert.equal(ledger.execution.phase,'dispatched_manually');assert.deepEqual(ledger.retained,s.plan.maximum);
 assert.throws(()=>s.store.claimPilotInference(s.pilotPolicy,s.plan.digest,'ACTOR-3',at(5)));
 }finally{s.clean();}
});
