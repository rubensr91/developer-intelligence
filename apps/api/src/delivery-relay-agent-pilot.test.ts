import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRelayEnvelope, receiveRelayFixture, startRelayFixture } from './delivery/relay';
import { PILOT_REQUEST, pilotRequestId } from './delivery/relay-agent-pilot';
const grantId='e99354c1-a74f-4479-a0af-bd167cdbf23b';
const binding={schemaVersion:1,mailboxId:'MAILBOX-TEST',sessionId:'SESSION-TEST',taskId:'TASK-TEST',runId:'RUN-TEST',attempt:1,repositoryId:'101',pullRequestNumber:2,dotPrincipalId:'11',agentPrincipalId:'22'};
const base={mailboxId:binding.mailboxId,sessionId:binding.sessionId,taskId:binding.taskId,runId:binding.runId,attempt:1,createdAt:'2026-01-01T10:00:00.000Z',expiresAt:'2026-01-01T10:10:00.000Z',schemaVersion:4,grantId};
const q={...base,messageId:pilotRequestId(grantId),sender:'dot',receiver:'agent',kind:'agent-pilot-request',request:PILOT_REQUEST};
const result={...base,createdAt:'2026-01-01T10:01:00.000Z',messageId:'MSG-PILOT-RESULT-TEST',sender:'agent',receiver:'dot',kind:'agent-pilot-result',replyTo:q.messageId,report:{schemaVersion:1,mode:PILOT_REQUEST,observedAt:'2026-01-01T10:01:00.000Z',status:'queued',sessionRef:'PILOT-'+'a'.repeat(32),sessionCreated:true,taskQueued:true,modelStartRequested:false,executionAuthorized:false,developmentResult:null,rawDataIncluded:false}};
const fixture=(m:typeof q|typeof result,commentId:string)=>({source:'synthetic-fixture',repositoryId:'101',visibility:'private',pullRequestNumber:2,pullRequestState:'open',commentId,principalId:m.sender==='dot'?'11':'22',createdAt:m.createdAt,updatedAt:m.createdAt,body:JSON.stringify(m)});

test('closed pilot contract only permits exact grant, task and no model start',()=>{
 assert.deepEqual(parseRelayEnvelope(JSON.stringify(q)),q);assert.deepEqual(parseRelayEnvelope(JSON.stringify(result)),result);
 for(const body of [{...q,text:'arbitrary prompt'},{...q,request:'shell'},{...q,messageId:'MSG-WRONG'},{...q,expiresAt:'2026-01-01T11:00:00.000Z'},{...result,report:{...result.report,modelStartRequested:true}},{...result,report:{...result.report,developmentResult:'passed'}},{...result,report:{...result.report,sessionRef:'ses_raw'}},{...result,report:{...result.report,rawDataIncluded:true}}])assert.throws(()=>parseRelayEnvelope(JSON.stringify(body)));
});
test('result requires exact prior valid request and cannot be acknowledged or replayed',()=>{
 const s=startRelayFixture(binding);assert.throws(()=>receiveRelayFixture(s,fixture(result,'2'),result.createdAt));
 const prior=receiveRelayFixture(s,fixture(q,'1'),q.createdAt).state;
 const received=receiveRelayFixture(prior,fixture(result,'2'),result.createdAt);assert.equal(received.outcome,'received');
 assert.throws(()=>receiveRelayFixture(received.state,fixture({...result,messageId:'MSG-RESULT-2'},'3'),result.createdAt));
 assert.throws(()=>receiveRelayFixture(prior,{...fixture(result,'2'),principalId:'99'},result.createdAt));
 assert.throws(()=>receiveRelayFixture(prior,fixture({...result,expiresAt:'2026-01-01T10:11:00.000Z'},'2'),result.createdAt));
 const ack={...base,schemaVersion:1,messageId:'MSG-ACK',sender:'agent',receiver:'dot',kind:'ack',replyTo:q.messageId};delete (ack as Record<string,unknown>).grantId;
 assert.throws(()=>receiveRelayFixture(prior,{...fixture(q,'3'),principalId:'22',body:JSON.stringify(ack)},q.createdAt));
});
