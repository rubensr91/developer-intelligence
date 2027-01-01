import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { replayRelayCapacityHistory, receiveRelayFixture, startRelayFixture } from './delivery/relay';
import { capacityConversationHistorySchema, projectCapacityConversationHistory, projectRelayConversationHistory, relayConversationHistorySchema } from './delivery/relay-conversation-history';
import { CAPACITY_HISTORY_CODEC, decodeCapacityConversationHistory, encodeCapacityConversationHistory } from './delivery/relay-capacity-history-codec';
import { canonicalDeliveryJson, decodeDeliveryJson } from './delivery/snapshots';
import { PILOT_REQUEST, pilotRequestId } from './delivery/relay-agent-pilot';

const binding={schemaVersion:1,mailboxId:'MAILBOX-TEST',sessionId:'SESSION-TEST',taskId:'TASK-TEST',runId:'RUN-TEST',attempt:1,
 repositoryId:'101',pullRequestNumber:2,dotPrincipalId:'11',agentPrincipalId:'22'};
const createdAt='2026-01-01T10:00:00.000Z',expiresAt='2026-01-01T10:10:00.000Z',later='2026-01-02T10:00:00.000Z';
const common={schemaVersion:1,mailboxId:binding.mailboxId,sessionId:binding.sessionId,taskId:binding.taskId,runId:binding.runId,attempt:1,createdAt,expiresAt};
const request=(n:number,text='Estado de la revisión')=>({...common,kind:'question',sender:'dot',receiver:'agent',messageId:'MSG-Q-'+String(n).padStart(57,'0'),text});
const answer=(n:number,text='Revisión terminada')=>({...common,kind:'response',sender:'agent',receiver:'dot',messageId:'MSG-A-'+String(n).padStart(57,'0'),replyTo:request(n).messageId,text});
const observation=(m: {sender:string;createdAt:string},i:number)=>({source:'synthetic-fixture',repositoryId:binding.repositoryId,visibility:'private',pullRequestNumber:2,pullRequestState:'open',
 commentId:String(i+1),principalId:m.sender==='dot'?'11':'22',createdAt:m.createdAt,updatedAt:m.createdAt,body:JSON.stringify(m)});
const replay=(messages: {sender:string;createdAt:string}[])=>replayRelayCapacityHistory(binding,messages.map(observation),later);
const questions=Array.from({length:500},(_,i)=>request(i,'界'.repeat(500)));
const answers=Array.from({length:500},(_,i)=>answer(i,'界'.repeat(500)));
const bytes=(v:unknown)=>Buffer.from(canonicalDeliveryJson(v),'utf8');
const sha=(v:Uint8Array)=>createHash('sha256').update(v).digest('hex');
const report={schemaVersion:1,mode:'di-local-diagnostics',observedAt:createdAt,node:'24.24.0',nodeCompatible:true,
 checkout:{sha:'a'.repeat(40),trackedChanges:'clean'},dependencies:{managerExpected:'10.28.0',managerInstalled:null,lock:'missing',
 files:{pdfjs:'missing',angular:'outside-scope',angularCli:'unknown',nest:'missing',tsx:'missing'}},
 configurationPresence:{privateConfigSelected:false,authModeConfigured:false,databaseConfigured:false},loopback:{api:'not-listening',web:'not-listening',proxy:'not-listening'},
 logs:{api:{status:'not-recorded'},web:{status:'not-recorded'}},executionAuthorized:false,externalNetworkUsed:false,rawLogsIncluded:false};

test('500 long text pairs across chunks preserve correlation, Unicode and exact bounded canonical bytes',()=>{
 const r=replay([...questions,...answers]);assert.equal(r.ignored,0);
 const p=projectCapacityConversationHistory(r.state,later,r.ignored);
 assert.equal(p.entries.length,1000);assert.equal(p.ignored,0);assert(p.entries.every(e=>e.freshness==='expired'));
 for(let i=0;i<500;i++){
  assert.equal(p.entries[i].answeredBy,answers[i].messageId);
  assert.deepEqual(p.entries[500+i].payload,{kind:'response',replyTo:questions[i].messageId,text:'界'.repeat(500),textOmitted:false});
 }
 const c=encodeCapacityConversationHistory(p);
 assert.equal(c.chunks.length,16);assert.equal(c.manifestSha256,sha(c.manifest));
 assert.deepEqual(decodeCapacityConversationHistory(c.manifest,c.chunks,c.manifestSha256),p);
 assert(c.chunks.every(b=>b.byteLength<=CAPACITY_HISTORY_CODEC.maxChunkBytes));
 const total=c.chunks.reduce((n,b)=>n+b.byteLength,c.manifest.byteLength);
 assert(total>1024*1024&&total<=CAPACITY_HISTORY_CODEC.maxTotalBytes);
 console.log('candidate wide history bytes:',total);
 assert.equal(p.providerIdentityVerified,false);assert.equal(p.stableSnapshotVerified,false);assert.equal(p.executionAuthorized,false);
 assert.throws(()=>relayConversationHistorySchema.parse(p));
 assert.throws(()=>projectRelayConversationHistory(r.state,later,0));
 assert.throws(()=>decodeDeliveryJson(Buffer.from(JSON.stringify(p.entries))));
});

test('500 diagnostics pairs preserve safe summaries, omit raw metadata and keep mixed freshness',()=>{
 const qs=Array.from({length:500},(_,i)=>({...common,schemaVersion:2,sender:'dot',receiver:'agent',kind:'diagnostic-request',request:'di-health',messageId:'MSG-DQ-'+String(i).padStart(56,'0')}));
 const rs=qs.map((q,i)=>({...common,schemaVersion:2,sender:'agent',receiver:'dot',kind:'diagnostic-result',replyTo:q.messageId,messageId:'MSG-DR-'+String(i).padStart(56,'0'),report,expectedServices:['api','web']}));
 const r=replay([...qs,...rs]);assert.equal(r.ignored,0);
 const p=projectCapacityConversationHistory(r.state,createdAt,0);
 assert.equal(p.entries.length,1000);assert.equal(p.entries[0].freshness,'within-ttl');assert.equal(p.entries[0].answeredBy,rs[0].messageId);
 const d=p.entries[500].payload;assert(d.kind==='diagnostic-result');assert.equal(d.diagnostics.dependencyIssues.length,5);
 const c=encodeCapacityConversationHistory(p);
 assert.deepEqual(decodeCapacityConversationHistory(c.manifest,c.chunks,c.manifestSha256),p);
 const serialized=Buffer.concat([Buffer.from(c.manifest),...c.chunks.map(b=>Buffer.from(b))]).toString('utf8');
 for(const name of ['configurationPresence','managerExpected','commentId','repositoryId','principalId','mailboxId','sessionId','taskId','runId','rawLogsIncluded'])assert(!serialized.includes(name),name);
});

test('small candidate shares legacy masking, links and omissions, not V3/V4 identifiers',()=>{
 const v3={...common,schemaVersion:3,kind:'agent-observation-request',sender:'dot',receiver:'agent',messageId:'MSG-OBS-PRIVATE',request:'di-agent-observations'};
 const v3result={...common,schemaVersion:3,kind:'agent-observation-result',sender:'agent',receiver:'dot',messageId:'MSG-OBS-RESULT',replyTo:v3.messageId,
 report:{schemaVersion:1,mode:'di-agent-observations',observedAt:createdAt,status:'unavailable',sources:{observed:0,unknown:0,stale:0,incomplete:0},items:[],knownTotal:null,omittedKnown:null,readOnly:true,executionAuthorized:false,rawDataIncluded:false}};
 const grantId='e99354c1-a74f-4479-a0af-bd167cdbf23b';
 const v4={...common,schemaVersion:4,grantId,kind:'agent-pilot-request',sender:'dot',receiver:'agent',messageId:pilotRequestId(grantId),request:PILOT_REQUEST};
 const v4result={...common,schemaVersion:4,grantId,kind:'agent-pilot-result',sender:'agent',receiver:'dot',messageId:'MSG-PILOT-RESULT',replyTo:v4.messageId,
 report:{schemaVersion:1,mode:PILOT_REQUEST,observedAt:createdAt,status:'queued',sessionRef:'PILOT-'+'a'.repeat(32),sessionCreated:true,taskQueued:true,modelStartRequested:false,executionAuthorized:false,developmentResult:null,rawDataIncluded:false}};
 const ack={...common,kind:'ack',sender:'dot',receiver:'agent',messageId:'MSG-ACK',replyTo:answer(0).messageId};
 const messages=[request(0,['password','fixture-example'].join('=')),v3,v3result,v4,v4result,answer(0,'Consulta /home/example/key.pem'),ack];
 const r=replay(messages);assert.equal(r.ignored,0);
 const p=projectCapacityConversationHistory(r.state,later,1);const legacy=projectRelayConversationHistory(r.state,later,1);
 assert.deepEqual(p.entries,legacy.entries);assert.equal(p.ignored,5);assert.equal(legacy.ignored,5);
 assert.equal(p.entries[1].acknowledgedBy,'MSG-ACK');assert.deepEqual(p.entries[0].payload,{kind:'question',text:null,textOmitted:true});
 const c=encodeCapacityConversationHistory(p);const serialized=Buffer.concat([Buffer.from(c.manifest),...c.chunks.map(b=>Buffer.from(b))]).toString('utf8');
 for(const v of ['fixture-example','/home/example','MSG-OBS','PILOT-',grantId,'agent-observation-result'])assert(!serialized.includes(v),v);
 const empty=projectCapacityConversationHistory(startRelayFixture(binding),later,1000),e=encodeCapacityConversationHistory(empty);
 assert.equal(e.chunks.length,0);assert.deepEqual(decodeCapacityConversationHistory(e.manifest,[],e.manifestSha256),empty);
});

test('candidate ledger revalidates exact digest, binding, chronology, duplicates, capacity and future records',()=>{
 const r=replay([request(0),answer(0)]),records=r.state.records;
 for(const v of [
  {...r.state,records:[{...records[0],digest:'b'.repeat(64)},records[1]]},
  {...r.state,records:[...records].reverse()},
  {...r.state,records:[records[0],records[0]]},
  {...r.state,records:[records[1]]},
  {...r.state,binding:{...r.state.binding,attempt:2}},
  {...r.state,records:[{...records[0],commentId:'01'},records[1]]}
 ])assert.throws(()=>projectCapacityConversationHistory(v,later,0));
 assert.throws(()=>projectCapacityConversationHistory(r.state,later,999));
 assert.throws(()=>projectCapacityConversationHistory(r.state,'2025-01-01T00:00:00.000Z',0));
 assert.throws(()=>receiveRelayFixture(r.state,observation(request(1),5),createdAt));
});

test('codec refuses missing, reordered, extra, changed or noncanonical bytes and mismatched version',()=>{
 const r=replay([...questions.slice(0,40),...answers.slice(0,40)]),p=projectCapacityConversationHistory(r.state,later,0),c=encodeCapacityConversationHistory(p);
 assert.equal(c.chunks.length,2);
 for(const chunks of [[c.chunks[0]],[...c.chunks].reverse(),[...c.chunks,c.chunks[1]],
  [Buffer.concat([Buffer.from(c.chunks[0]),Buffer.from(' ')]),c.chunks[1]]])assert.throws(()=>decodeCapacityConversationHistory(c.manifest,chunks,c.manifestSha256));
 assert.throws(()=>decodeCapacityConversationHistory(c.manifest,c.chunks,'0'.repeat(64)));
 const m=Buffer.concat([Buffer.from(c.manifest),Buffer.from(' ')]);assert.throws(()=>decodeCapacityConversationHistory(m,c.chunks,sha(m)));
 assert.throws(()=>encodeCapacityConversationHistory({...p,schemaVersion:1}));
 assert.throws(()=>encodeCapacityConversationHistory({...p,executionAuthorized:true}));
 assert.throws(()=>decodeCapacityConversationHistory(Buffer.alloc(CAPACITY_HISTORY_CODEC.maxManifestBytes+1),[],sha(Buffer.alloc(CAPACITY_HISTORY_CODEC.maxManifestBytes+1))));
});

test('even internally rehashed chunks must pass global message links, order and redaction',()=>{
 const r=replay([...questions.slice(0,40),...answers.slice(0,40)]),p=projectCapacityConversationHistory(r.state,later,0),c=encodeCapacityConversationHistory(p);
 type RewrittenChunk={schemaVersion:number;index:number;entries:typeof p.entries};
 type RewrittenManifest={chunks:{index:number;bytes:number;count:number;sha256:string}[];entryCount:number;ignored:number};
 const mutate=(f:(chunk:RewrittenChunk)=>void)=>{
  const chunk=JSON.parse(Buffer.from(c.chunks[1]).toString('utf8')) as RewrittenChunk;f(chunk);
  const b=bytes(chunk),m=JSON.parse(Buffer.from(c.manifest).toString('utf8')) as RewrittenManifest;
  m.chunks[1].bytes=b.byteLength;m.chunks[1].sha256=sha(b);const manifest=bytes(m);
  assert.throws(()=>decodeCapacityConversationHistory(manifest,[c.chunks[0],b],sha(manifest)));
 };
 mutate(v=>{v.entries[0].messageId=p.entries[0].messageId;});
 mutate(v=>{v.entries[0].payload={kind:'response',replyTo:'MSG-UNKNOWN',text:'Hola',textOmitted:false};});
 mutate(v=>{v.entries[0].payload={kind:'response',replyTo:questions[24].messageId,text:['token','fixture-example'].join('='),textOmitted:false};});
 mutate(v=>{v.entries[0].providerAt='2026-01-01T09:59:59.000Z';});
 mutate(v=>{v.entries[0].freshness='within-ttl';});
 mutate(v=>{v.index=0;});
 assert.throws(()=>capacityConversationHistorySchema.parse({...p,ignored:921}));
});

test('chunk boundaries are exact, and historical responses cannot post after original expiry',()=>{
 for(const size of [0,1,63,64,65,127,128,129]){
  const r=replay(questions.slice(0,size)),p=projectCapacityConversationHistory(r.state,later,1000-size),c=encodeCapacityConversationHistory(p);
  assert.equal(c.chunks.length,Math.ceil(size/CAPACITY_HISTORY_CODEC.chunkSize));
  assert.deepEqual(decodeCapacityConversationHistory(c.manifest,c.chunks,c.manifestSha256),p);
 }
 const r=replay([request(0),{...answer(0),createdAt:'2026-01-01T10:09:59.000Z',expiresAt:'2026-01-01T10:19:59.000Z'}]);
 assert.equal(r.ignored,0);
 const p=projectCapacityConversationHistory(r.state,later,0),forged=structuredClone(p);
 forged.entries[1].providerAt='2026-01-01T10:10:01.000Z';
 assert.throws(()=>encodeCapacityConversationHistory(forged));
});
