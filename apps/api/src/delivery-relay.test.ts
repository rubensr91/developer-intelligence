import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startRelayFixture, receiveRelayFixture, relayFixture, type RelayEnvelopeV1 } from './delivery/relay';
const binding = { schemaVersion:1, mailboxId:'MAILBOX-TEST', repositoryId:'101', pullRequestNumber:2,
  dotPrincipalId:'11', agentPrincipalId:'22', sessionId:'SESSION-TEST', taskId:'TASK-TEST', runId:'RUN-TEST', attempt:1 };
const createdAt = '2026-01-01T10:00:00.000Z', expiresAt = '2026-01-01T11:00:00.000Z';
const common = { schemaVersion:1 as const, mailboxId:binding.mailboxId, sessionId:binding.sessionId,
  taskId:binding.taskId, runId:binding.runId, attempt:1, createdAt, expiresAt };
const q: RelayEnvelopeV1 = { ...common,messageId:'MSG-A',sender:'agent',receiver:'dot',kind:'question',text:'¿Lista la revisión?' };
const a: RelayEnvelopeV1 = { ...common,messageId:'MSG-B',sender:'dot',receiver:'agent',kind:'response',replyTo:'MSG-A',text:'Lista.' };
const k: RelayEnvelopeV1 = { ...common,messageId:'MSG-C',sender:'agent',receiver:'dot',kind:'ack',replyTo:'MSG-B' };
const observation = (m:RelayEnvelopeV1, commentId='1') => ({source:'synthetic-fixture',repositoryId:'101',visibility:'private',
  pullRequestNumber:2,pullRequestState:'open',commentId,principalId:m.sender==='dot'?'11':'22',
  createdAt,updatedAt:createdAt,body:JSON.stringify(m)});
test('round trip question -> response -> ACK, read-only and idempotent',()=>{
  let s=startRelayFixture(binding);
  let r=receiveRelayFixture(s,observation(q),createdAt);s=r.state;
  assert.equal(r.executionAuthorized,false);assert.equal(r.realPrincipalVerified,false);
  assert.equal(receiveRelayFixture(s,observation(q),createdAt).outcome,'duplicate');
  assert.throws(()=>receiveRelayFixture(s,observation(q,'2'),createdAt));
  r=receiveRelayFixture(s,observation(a,'2'),createdAt);s=r.state;
  r=receiveRelayFixture(s,observation(k,'3'),createdAt);
  assert.equal(r.state.records.length,3);assert.equal(relayFixture().realCommunication,false);
  assert.throws(()=>receiveRelayFixture(r.state,observation({...k,messageId:'MSG-D'},'4'),createdAt));
});
test('private mailbox requirement and principal/run/attempt binding are enforced in the fixture',()=>{
  const s=startRelayFixture(binding);
  assert.throws(()=>startRelayFixture({...binding,agentPrincipalId:'11'}));
  for (const patch of [{visibility:'public'},{visibility:'internal'},{repositoryId:'102'},{pullRequestNumber:3},
    {pullRequestState:'closed'},{principalId:'11'},{updatedAt:'2026-01-01T10:00:01.000Z'}]){
    assert.throws(()=>receiveRelayFixture(s,{...observation(q),...patch},createdAt));
  }
  assert.throws(()=>receiveRelayFixture(s,observation({...q,taskId:'TASK-OTHER'}),createdAt));
  assert.throws(()=>receiveRelayFixture(s,observation({...q,runId:'RUN-OTHER'}),createdAt));
  assert.throws(()=>receiveRelayFixture(s,observation({...q,attempt:2}),createdAt));
  assert.throws(()=>receiveRelayFixture(structuredClone(s),observation(q),createdAt));
});
test('stale, invalid JSON, unsolicited responses and edited/replayed messages fail closed',()=>{
  const s=startRelayFixture(binding);
  assert.throws(()=>receiveRelayFixture(s,observation(q),expiresAt));
  assert.throws(()=>receiveRelayFixture(s,observation(a,'2'),createdAt));
  assert.throws(()=>receiveRelayFixture(s,{...observation(q),body:'{"schemaVersion":1,"schemaVersion":1}'},createdAt));
  assert.throws(()=>receiveRelayFixture(s,{...observation(q),body:'x'.repeat(4097)},createdAt));
  assert.throws(()=>receiveRelayFixture(s,{...observation(q),body:JSON.stringify({...q,command:'test'})},createdAt));
  const first=receiveRelayFixture(s,observation(q),createdAt).state;
  assert.throws(()=>receiveRelayFixture(first,observation({...q,text:'Cambio'}),createdAt));
  assert.throws(()=>receiveRelayFixture(first,observation({...a,replyTo:'MSG-MISSING'},'2'),createdAt));
});
