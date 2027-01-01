import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readGitHubRelayCapacityHistory, readGitHubRelayComments, GITHUB_RELAY_MAILBOX_LIMIT } from './delivery/relay-github';
import { replayRelayCapacityHistory, receiveRelayFixture, startRelayFixture } from './delivery/relay';
import { PILOT_REQUEST, pilotRequestId } from './delivery/relay-agent-pilot';

const binding={schemaVersion:1,mailboxId:'MAILBOX-TEST',sessionId:'SESSION-TEST',taskId:'TASK-TEST',runId:'RUN-TEST',attempt:1,
  repositoryId:'101',pullRequestNumber:2,dotPrincipalId:'11',agentPrincipalId:'22'};
const config={schemaVersion:1,repository:'fixture/mailbox',appId:'55',appSlug:'fixture-agent',installationId:'77',binding};
const createdAt='2026-01-01T10:00:00.000Z',expiresAt='2026-01-01T10:10:00.000Z',later='2026-01-02T10:00:00.000Z';
const common={schemaVersion:2,mailboxId:binding.mailboxId,sessionId:binding.sessionId,taskId:binding.taskId,runId:binding.runId,attempt:1,createdAt,expiresAt};
const report={schemaVersion:1,mode:'di-local-diagnostics',observedAt:createdAt,node:'24.24.0',nodeCompatible:true,checkout:{sha:null,trackedChanges:'unknown'},dependencies:{managerExpected:'10.28.0',managerInstalled:null,lock:'missing',files:{pdfjs:'missing',angular:'missing',angularCli:'missing',nest:'missing',tsx:'missing'}},configurationPresence:{privateConfigSelected:false,authModeConfigured:false,databaseConfigured:false},loopback:{api:'not-listening',web:'not-listening',proxy:'not-listening'},logs:{api:{status:'not-recorded'},web:{status:'not-recorded'}},executionAuthorized:false,externalNetworkUsed:false,rawLogsIncluded:false};
const request=(n:number)=>({...common,kind:'diagnostic-request',sender:'dot',receiver:'agent',messageId:'MSG-REQ-'+n,request:'di-health'});
const result=(n:number)=>({...common,kind:'diagnostic-result',sender:'agent',receiver:'dot',messageId:'MSG-RESULT-'+n,replyTo:'MSG-REQ-'+n,report,expectedServices:['api','web']});
const row=<T extends {sender:string;createdAt:string}>(id:number,m:T,principal=m.sender==='dot'?11:22)=>({id,user:{id:principal},created_at:m.createdAt,updated_at:m.createdAt,body:JSON.stringify(m)});
const rows=(n:number)=>Array.from({length:n},(_,i)=>row(i+1,i%2===0?request(i>>1):result(i>>1)));
const path='/repos/fixture/mailbox/issues/2/comments';
function pages(input:readonly unknown[]){
  const calls:string[]=[];
  return {calls,read:async(p:string)=>{
    const page=calls.length+1;assert.equal(p,path+'?per_page=100&page='+page);calls.push(p);
    return {body:input.slice((page-1)*100,page*100),hasMore:input.length>page*100};
  }};
}
const observation=(r:ReturnType<typeof row>)=>({source:'synthetic-fixture',visibility:'private',repositoryId:'101',
  pullRequestNumber:2,pullRequestState:'open',commentId:String(r.id),principalId:String(r.user.id),createdAt:r.created_at,updatedAt:r.updated_at,body:r.body});

test('candidate scans all 1000 physical comments in exactly ten pages and replays 500 historical diagnostic pairs',async()=>{
  const input=rows(1000),p=pages(input);
  const h=await readGitHubRelayCapacityHistory(config,1000,later,p.read);
  assert.equal(p.calls.length,10);assert.equal(h.physicalCount,1000);assert.equal(h.ignored,0);
  assert.equal(h.state.records.length,1000);
  assert.deepEqual(h.state.records.map(r=>r.envelope.messageId),input.map(r=>JSON.parse(r.body).messageId));
  assert.equal(h.executionAuthorized,false);assert.equal(h.realPrincipalVerified,false);
  assert.equal(h.realProviderContacted,false);assert.equal(h.stableSnapshotVerified,false);
  assert.equal(h.readOnly,true);assert.ok(Object.isFrozen(h.state.records[999].envelope));
  assert.throws(()=>receiveRelayFixture(h.state,observation(row(1001,request(500))),createdAt));
});
test('candidate and ordinary replay share the exact accepted history but ordinary trust and capacity stay bounded',async()=>{
  const input=rows(257),p=pages(input.slice(0,256));
  const h=await readGitHubRelayCapacityHistory(config,256,later,p.read);
  let s=startRelayFixture(binding);
  for(const r of input.slice(0,256))s=receiveRelayFixture(s,observation(r),createdAt).state;
  assert.deepEqual(h.state,s);
  assert.throws(()=>receiveRelayFixture(s,observation(input[256]),createdAt));
  assert.throws(()=>receiveRelayFixture(h.state,observation(input[256]),createdAt));
  assert.equal(GITHUB_RELAY_MAILBOX_LIMIT,200);
  const old=pages(rows(201));await assert.rejects(readGitHubRelayComments(path,old.read));assert.equal(old.calls.length,2);
});
test('empty, partial and exact-page counts require exact termination and no hidden eleventh page',async()=>{
  for(const n of [0,1,99,100,101,999,1000]){
    const p=pages(rows(n)),h=await readGitHubRelayCapacityHistory(config,n,later,p.read);
    assert.equal(h.physicalCount,n);assert.equal(p.calls.length,Math.max(1,Math.ceil(n/100)));
  }
  for(const n of [-1,1001,1.5,'100',null]){
    const p=pages([]);await assert.rejects(readGitHubRelayCapacityHistory(config,n,later,p.read));assert.equal(p.calls.length,0);
  }
  const p=pages(rows(1001));await assert.rejects(readGitHubRelayCapacityHistory(config,1000,later,p.read));assert.equal(p.calls.length,10);
  for(const [declared,actual] of [[99,100],[100,99],[201,200],[200,201],[0,1]]){
    const p=pages(rows(actual));await assert.rejects(readGitHubRelayCapacityHistory(config,declared,later,p.read));
  }
  for(const response of [{body:rows(100),hasMore:'false'},{body:rows(101),hasMore:false},{body:[],hasMore:true}]){
    await assert.rejects(readGitHubRelayCapacityHistory(config,100,later,async()=>response as never));
  }
});
test('all physical IDs must increase, including ignored rows and the single-page path',async()=>{
  for(const sample of [
    [{id:1},{id:1}], [{id:2},{id:1}], [{id:0}], [{id:'1'}], [{}],
    [...rows(100),{id:100}], [...rows(100),{id:99}], [{id:Number.MAX_SAFE_INTEGER+1}]
  ]){
    const p=pages(sample);await assert.rejects(readGitHubRelayCapacityHistory(config,sample.length,later,p.read));
  }
  const p=pages([row(1,request(0)),{id:2},row(3,result(0)),row(4,request(1),333)]);
  const h=await readGitHubRelayCapacityHistory(config,4,later,p.read);
  assert.equal(h.physicalCount,4);assert.equal(h.ignored,2);assert.equal(h.state.records.length,2);
});
test('strict V3/V4 duplicates across pages refuse ambiguity even if edited or future; other principals cannot poison it',async()=>{
  const v3={...common,schemaVersion:3,kind:'agent-observation-request',sender:'dot',receiver:'agent',messageId:'MSG-OBS',request:'di-agent-observations'};
  const grantId='e99354c1-a74f-4479-a0af-bd167cdbf23b';
  const v4={...common,schemaVersion:4,grantId,kind:'agent-pilot-request',sender:'dot',receiver:'agent',messageId:pilotRequestId(grantId),request:PILOT_REQUEST};
  for(const m of [v3,v4]){
    const prefix=[row(1,m),...rows(100).slice(1)];
    for(const duplicate of [row(101,m),{...row(101,m),updated_at:expiresAt},{...row(101,m),created_at:later,updated_at:later}]){
      const p=pages([...prefix,duplicate]);await assert.rejects(readGitHubRelayCapacityHistory(config,101,later,p.read));
    }
    const p=pages([...prefix,row(101,m,333)]);const h=await readGitHubRelayCapacityHistory(config,101,later,p.read);
    assert.ok(h.state.records.some(x=>x.envelope.messageId===m.messageId));
    assert.equal(h.state.records.filter(x=>x.envelope.messageId===m.messageId).length,1);
  }
});
test('V3 and V4 pair across page boundaries with exact grant, expiry and correlation',async()=>{
  const v3={...common,schemaVersion:3,kind:'agent-observation-request',sender:'dot',receiver:'agent',messageId:'MSG-OBS',request:'di-agent-observations'};
  const v3result={...common,schemaVersion:3,kind:'agent-observation-result',sender:'agent',receiver:'dot',messageId:'MSG-OBS-RESULT',replyTo:v3.messageId,
    report:{schemaVersion:1,mode:'di-agent-observations',observedAt:createdAt,status:'unavailable',sources:{observed:0,unknown:0,stale:0,incomplete:0},items:[],knownTotal:null,omittedKnown:null,readOnly:true,executionAuthorized:false,rawDataIncluded:false}};
  const grantId='e99354c1-a74f-4479-a0af-bd167cdbf23b';
  const v4={...common,schemaVersion:4,grantId,kind:'agent-pilot-request',sender:'dot',receiver:'agent',messageId:pilotRequestId(grantId),request:PILOT_REQUEST};
  const v4result={...common,schemaVersion:4,grantId,kind:'agent-pilot-result',sender:'agent',receiver:'dot',messageId:'MSG-PILOT-RESULT-TEST',replyTo:v4.messageId,
    report:{schemaVersion:1,mode:PILOT_REQUEST,observedAt:createdAt,status:'queued',sessionRef:'PILOT-'+'a'.repeat(32),sessionCreated:true,taskQueued:true,modelStartRequested:false,executionAuthorized:false,developmentResult:null,rawDataIncluded:false}};
  for(const [q,a] of [[v3,v3result],[v4,v4result]]){
    const p=pages([...rows(99),row(100,q),row(101,a),row(102,{...a,messageId:a.messageId+'-REPLAY'}),row(103,{...a,messageId:a.messageId+'-LATE',expiresAt:'2026-01-01T10:11:00.000Z'})]);
    const h=await readGitHubRelayCapacityHistory(config,103,later,p.read);
    assert.deepEqual(h.state.records.slice(-2).map(x=>x.envelope.messageId),[q.messageId,a.messageId]);
    assert.equal(h.ignored,2);
  }
});
test('historical replay does not validate future, uncorrelated, expired-at-post or duplicate replies',async()=>{
  const q=request(0),a=result(0),future='2026-01-03T10:00:00.000Z';
  const p=pages([row(1,q),row(2,a),row(3,{...a,messageId:'MSG-DUP'}),row(4,result(77)),
    row(5,{...request(1),attempt:2}),{...row(6,request(2)),created_at:expiresAt,updated_at:expiresAt},
    row(7,{...request(3),createdAt:future,expiresAt:'2026-01-03T10:10:00.000Z'}),row(8,q),
    {...row(9,request(4)),updated_at:expiresAt}, {...row(10,request(5)),body:'x'.repeat(4097)}]);
  const h=await readGitHubRelayCapacityHistory(config,10,later,p.read);
  assert.deepEqual(h.state.records.map(x=>x.envelope.messageId),[q.messageId,a.messageId]);assert.equal(h.ignored,8);
  assert.throws(()=>replayRelayCapacityHistory(binding,Array.from({length:1001},()=>null),later));
  assert.throws(()=>replayRelayCapacityHistory(binding,[observation(row(1,q)),observation(row(1,q))],later));
  const noCalls=pages([]);await assert.rejects(readGitHubRelayCapacityHistory({...config,repository:'../mailbox'},0,later,noCalls.read));
  await assert.rejects(readGitHubRelayCapacityHistory(config,0,'invalid',noCalls.read));assert.equal(noCalls.calls.length,0);
});
