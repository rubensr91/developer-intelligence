import test from 'node:test';
import assert from 'node:assert/strict';
import { startRelayFixture,receiveRelayFixture,type RelayEnvelope,type RelayFixtureStateV1 } from './delivery/relay';
import { projectRelayConversationHistory,relayConversationHistorySchema } from './delivery/relay-conversation-history';
import type { DiagnosticReport } from './delivery/relay-diagnostics';
const b={schemaVersion:1 as const,mailboxId:'MAILBOX-TEST',sessionId:'SESSION-TEST',taskId:'TASK-TEST',runId:'RUN-TEST',attempt:1,repositoryId:'101',pullRequestNumber:2,dotPrincipalId:'11',agentPrincipalId:'22'};
const epoch=Date.parse('2026-01-01T10:00:00.000Z'),at=(seconds:number)=>new Date(epoch+seconds*1000).toISOString();
const base=(version:1|2|3|4,id:string,sender:'dot'|'agent',seconds:number)=>({schemaVersion:version,mailboxId:b.mailboxId,sessionId:b.sessionId,taskId:b.taskId,runId:b.runId,attempt:1,
 messageId:id,sender,receiver:sender==='dot'?'agent' as const:'dot' as const,createdAt:at(seconds),expiresAt:at(seconds+600)});
function history(messages:RelayEnvelope[]):RelayFixtureStateV1{
 let ledger=startRelayFixture(b);
 for(const [i,m] of messages.entries())ledger=receiveRelayFixture(ledger,{source:'synthetic-fixture',repositoryId:b.repositoryId,visibility:'private',pullRequestNumber:b.pullRequestNumber,pullRequestState:'open',
  commentId:String(5000+i),principalId:m.sender==='dot'?b.dotPrincipalId:b.agentPrincipalId,createdAt:m.createdAt,updatedAt:m.createdAt,body:JSON.stringify(m)},m.createdAt).state;
 return ledger;
}
const diagnostic=(seconds:number):DiagnosticReport=>({schemaVersion:1,mode:'di-local-diagnostics',observedAt:at(seconds),node:'24.24.0',nodeCompatible:true,
 checkout:{sha:'a'.repeat(40),trackedChanges:'clean'},dependencies:{managerExpected:'10.28.0',managerInstalled:'10.28.0',lock:'different',files:{pdfjs:'missing',angular:'present',angularCli:'present',nest:'present',tsx:'present'}},
 configurationPresence:{privateConfigSelected:true,authModeConfigured:true,databaseConfigured:false},loopback:{api:'healthy',web:'not-listening',proxy:'not-listening'},logs:{api:{status:'observed',record:{schemaVersion:1,service:'api',attempt:'550e8400-e29b-41d4-a716-446655440000',checkoutSha:'a'.repeat(40),startedAt:at(0),observedAt:at(seconds),stage:'running',exitCode:null,signal:null,logs:{counts:{'missing-pdfjs':0,'missing-dependency':0,'unsupported-runtime':0,'ipc-permission':0,'port-in-use':0,'compilation-error':0,'api-startup-error':0,'proxy-error':0,'ready-marker':1,other:7},total:8,truncated:false}}},web:{status:'not-recorded'}},executionAuthorized:false,externalNetworkUsed:false,rawLogsIncluded:false});
const fixture=()=>history([
 {...base(1,'MSG-H','agent',0),schemaVersion:1,kind:'heartbeat'},
 {...base(1,'MSG-Q','dot',5),schemaVersion:1,kind:'question',text:'¿Está lista la revisión?'},
 {...base(1,'MSG-R','agent',10),schemaVersion:1,kind:'response',replyTo:'MSG-Q',text:'Revisión terminada.'},
 {...base(1,'MSG-A','dot',15),schemaVersion:1,kind:'ack',replyTo:'MSG-R'},
 {...base(2,'MSG-D','dot',20),schemaVersion:2,sender:'dot',receiver:'agent',kind:'diagnostic-request',request:'di-health'},
 {...base(2,'MSG-DR','agent',25),schemaVersion:2,sender:'agent',receiver:'dot',kind:'diagnostic-result',replyTo:'MSG-D',report:diagnostic(25),expectedServices:['api','web']},
 {...base(2,'MSG-DS','agent',30),schemaVersion:2,sender:'agent',receiver:'dot',kind:'diagnostic-status',report:diagnostic(30),expectedServices:['api','web']}
]);
test('historical replay preserves both directions, answer/ack links and expiry without authority',()=>{
 const ledger=fixture();const p=projectRelayConversationHistory(ledger,at(6000),2);
 assert.equal(p.source,'validated-history-projection');assert.equal(p.readOnly,true);assert.equal(p.providerIdentityVerified,false);assert.equal(p.executionAuthorized,false);
 assert.equal(p.ignored,2);assert.equal(p.entries.length,7);assert(p.entries.every(e=>e.freshness==='expired'));
 assert.equal(p.entries[1].direction,'dot-to-agent');assert.equal(p.entries[2].direction,'agent-to-dot');
 assert.deepEqual(p.entries[1].payload,{kind:'question',text:'¿Está lista la revisión?',textOmitted:false});assert.equal(p.entries[1].answeredBy,'MSG-R');
 assert.equal(p.entries[2].acknowledgedBy,'MSG-A');assert.equal(p.entries[4].answeredBy,'MSG-DR');assert.equal(p.entries[5].protocolVersion,2);
 assert.equal(projectRelayConversationHistory(ledger,at(40),0).entries[1].freshness,'within-ttl');
 assert.equal(relayConversationHistorySchema.parse(p).entries.length,7);
});
test('diagnostic result has only closed health/lock and running SHA summary, no raw report, provider identifiers, IDs or execution fields',()=>{
 const p=projectRelayConversationHistory(fixture(),at(40),0),d=p.entries[5].payload;
 assert(d.kind==='diagnostic-result');
 assert.deepEqual(d.diagnostics.dependencyIssues,[{name:'pdfjs',state:'missing'}]);assert.equal(d.diagnostics.lock,'different');
 assert.equal(d.diagnostics.health.web,'not-listening');assert.deepEqual(d.diagnostics.services.api,{status:'observed',releaseSha:'a'.repeat(40),stage:'running',ready:true});
 assert.deepEqual(d.diagnostics.services.web,{status:'not-recorded',releaseSha:null,stage:null,ready:null});
 const serialized=JSON.stringify(p);
 for(const forbidden of ['commentId','principalId','repositoryId','mailboxId','sessionId','taskId','runId','digest','configurationPresence','managerExpected','ready-marker','truncated','550e8400','rawLogsIncluded','externalNetworkUsed'])assert(!serialized.includes(forbidden),forbidden);
});
test('high-risk text is omitted, normal prose retained; forged local snapshot cannot reinsert redacted text',()=>{
 const fakeSensitive=['token','synthetic-example'].join('='); // synthetic field/value, never a credential
 const p=projectRelayConversationHistory(history([
 {...base(1,'MSG-P','dot',1),schemaVersion:1,kind:'question',text:fakeSensitive},
 {...base(1,'MSG-R','agent',2),schemaVersion:1,kind:'response',replyTo:'MSG-P',text:'Revisa /home/example/key.pem'},
 {...base(1,'MSG-P2','dot',3),schemaVersion:1,kind:'question',text:'Consulta estado del build'}
 ]),at(10),0);
 assert.deepEqual(p.entries[0].payload,{kind:'question',text:null,textOmitted:true});
 assert.deepEqual(p.entries[1].payload,{kind:'response',replyTo:'MSG-P',text:null,textOmitted:true});
 assert.equal(p.entries[2].payload.kind==='question'&&p.entries[2].payload.text,'Consulta estado del build');
 assert(!JSON.stringify(p).includes('synthetic-example'));
 const forged=structuredClone(p);forged.entries[0].payload={kind:'question',text:fakeSensitive,textOmitted:false};assert.throws(()=>relayConversationHistorySchema.parse(forged));
 assert.throws(()=>relayConversationHistorySchema.parse({...p,providerIdentityVerified:true}));
});
test('replay rejects modified digest, duplicate and reordered records, wrong binding, impossible observation and forged correlation',()=>{
 const ledger=fixture(),records=[...ledger.records];
 assert.throws(()=>projectRelayConversationHistory({...ledger,records:[{...records[0],digest:'b'.repeat(64)},...records.slice(1)]},at(100),0));
 assert.throws(()=>projectRelayConversationHistory({...ledger,records:[records[0],records[0],...records.slice(1)]},at(100),0));
 assert.throws(()=>projectRelayConversationHistory({...ledger,records:[records[1],records[0],...records.slice(2)]},at(100),0));
 assert.throws(()=>projectRelayConversationHistory({...ledger,binding:{...ledger.binding,attempt:2}},at(100),0));
 assert.throws(()=>projectRelayConversationHistory(ledger,at(3),0));
  assert.throws(()=>projectRelayConversationHistory(ledger,at(100),195));
 const p=projectRelayConversationHistory(ledger,at(100),0);
 const forged=structuredClone(p);forged.entries[1].answeredBy='MSG-H';assert.throws(()=>relayConversationHistorySchema.parse(forged));
 const unknown=structuredClone(p);Object.assign(unknown.entries[5].payload,{raw:'private'});assert.throws(()=>relayConversationHistorySchema.parse(unknown));
});


test('on-demand V3 agent read is intentionally omitted from legacy local history; existing correlations survive',()=>{
 const ledger=history([
  {...base(1,'MSG-H','agent',0),schemaVersion:1,kind:'heartbeat'},
  {...base(3,'MSG-OBS-Q','dot',5),schemaVersion:3,sender:'dot',receiver:'agent',kind:'agent-observation-request',request:'di-agent-observations'},
  {...base(3,'MSG-OBS-R','agent',10),schemaVersion:3,sender:'agent',receiver:'dot',kind:'agent-observation-result',replyTo:'MSG-OBS-Q',expiresAt:at(605),report:{schemaVersion:1,mode:'di-agent-observations',observedAt:at(10),status:'ok',sources:{observed:1,unknown:0,stale:0,incomplete:0},items:[{observationRef:'OBS-'+'a'.repeat(32),state:'active',sourceStatus:'observed',sourceObservedAt:at(10),binding:{taskId:'TASK-PRIVATE',attempt:1},heartbeatAt:at(10),lastActivityAt:at(10)}],knownTotal:1,omittedKnown:0,readOnly:true,executionAuthorized:false,rawDataIncluded:false}},
  {...base(1,'MSG-Q','dot',15),schemaVersion:1,kind:'question',text:'¿Lista la revisión?'},
  {...base(1,'MSG-A','agent',20),schemaVersion:1,kind:'response',replyTo:'MSG-Q',text:'Lista.'},
 ]);const p=projectRelayConversationHistory(ledger,at(30),1);
 assert.equal(p.ignored,3);assert.equal(p.entries.length,3);assert.equal(p.entries[1].answeredBy,'MSG-A');
 for(const field of ['TASK-PRIVATE','MSG-OBS','agent-observation-result','observationRef'])assert(!JSON.stringify(p).includes(field));
 assert.equal(relayConversationHistorySchema.parse(p).entries.length,3);
});

test('V4 pilot status and grant are omitted from legacy communication history',()=>{
 const grantId='e99354c1-a74f-4479-a0af-bd167cdbf23b',messageId='MSG-PILOT-'+grantId.replace(/-/g,'').toUpperCase();
 const ledger=history([
  {...base(1,'MSG-H','agent',0),schemaVersion:1,kind:'heartbeat'},
  {...base(4,messageId,'dot',5),schemaVersion:4,grantId,sender:'dot',receiver:'agent',kind:'agent-pilot-request',request:'di-agent-create-queue-pilot'},
  {...base(4,'MSG-PILOT-RESULT','agent',10),schemaVersion:4,grantId,sender:'agent',receiver:'dot',kind:'agent-pilot-result',replyTo:messageId,expiresAt:at(605),report:{schemaVersion:1,mode:'di-agent-create-queue-pilot',observedAt:at(10),status:'queued',sessionRef:'PILOT-'+'b'.repeat(32),sessionCreated:true,taskQueued:true,modelStartRequested:false,executionAuthorized:false,developmentResult:null,rawDataIncluded:false}},
 ]);const p=projectRelayConversationHistory(ledger,at(30),0);assert.equal(p.ignored,2);assert.equal(p.entries.length,1);assert(!JSON.stringify(p).includes(grantId));
});
