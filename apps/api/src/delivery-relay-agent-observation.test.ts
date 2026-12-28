import { test } from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentRegistry } from './delivery/agent-registry';
import { collectRelayAgentObservations, openRelayAgentObservationGrant, relayAgentObservationReportSchema, type RelayAgentObservationReport } from './delivery/relay-agent-observation';
import { parseRelayEnvelope, receiveRelayFixture, startRelayFixture } from './delivery/relay';
const baseTime=new Date('2026-01-01T10:00:00.000Z');
const stamp=baseTime.toISOString();
const external={instanceId:'INSTANCE-PRIVATE-EXTERNAL',adapter:'test-adapter',version:'1',mode:'external'};
const fixture={instanceId:'INSTANCE-PRIVATE-FIXTURE',adapter:'fixture',version:'1',mode:'fixture'};
const session=(n:number,time=stamp)=>({sessionId:`SESSION-PRIVATE-${n}`,agentId:`AGENT-PRIVATE-${n}`,
  binding:n===0?{projectId:'PROJECT-PRIVATE',taskId:'TASK-DEMO',runId:'RUN-PRIVATE',attempt:1,roleId:'ROLE-PRIVATE'}:null,
  model:'private-model-example',observedTitle:'Título ficticio relay',startedAt:time,heartbeatAt:time,lastActivityAt:time,
  state:n===0?'active':'idle',revision:1,declaredCapabilities:['observe'],probedCapabilities:['observe'],usage:null,
  events:[{revision:1,at:time,state:n===0?'active':'idle',kind:'registered',referenceId:null}]});
async function dir(fn:(root:string)=>Promise<void>){const root=await mkdtemp(join(await realpath(tmpdir()),'di-relay-agent-fixture-'));try{await fn(root);}finally{await rm(root,{recursive:true,force:true});}}
async function manifest(root:string,sources:unknown[]){await writeFile(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources}),{mode:0o600});}
async function setup(root:string,time=stamp){
  await manifest(root,[fixture,external]);
  for(const entry of [fixture,external])await writeFile(join(root,entry.instanceId+'.json'),JSON.stringify({schemaVersion:1,instanceId:entry.instanceId,
    adapter:entry.adapter,version:entry.version,sequence:1,observedAt:time,kind:'snapshot',sessions:Array.from({length:6},(_,n)=>session(n,time))}),{mode:0o600});
}
const b={schemaVersion:1,mailboxId:'MAILBOX-TEST',sessionId:'SESSION-TEST',taskId:'TASK-TEST',runId:'RUN-TEST',attempt:1,repositoryId:'101',pullRequestNumber:2,dotPrincipalId:'11',agentPrincipalId:'22'};
const at=(n:number)=>new Date(+baseTime+n*1000).toISOString();
const request={schemaVersion:3,mailboxId:b.mailboxId,sessionId:b.sessionId,taskId:b.taskId,runId:b.runId,attempt:b.attempt,sender:'dot',receiver:'agent',messageId:'MSG-OBS-REQUEST',createdAt:stamp,expiresAt:at(60),kind:'agent-observation-request',request:'di-agent-observations'};
const unavailable:RelayAgentObservationReport={schemaVersion:1,mode:'di-agent-observations',observedAt:at(1),status:'unavailable',sources:{observed:0,unknown:0,stale:0,incomplete:0},items:[],knownTotal:null,omittedKnown:null,readOnly:true,executionAuthorized:false,rawDataIncluded:false};
const response={...request,sender:'agent',receiver:'dot',messageId:'MSG-OBS-RESULT',createdAt:at(2),expiresAt:at(60),kind:'agent-observation-result',replyTo:request.messageId,report:unavailable};
const reply=Object.fromEntries(Object.entries(response).filter(([k])=>k!=='request'));
const observation=(envelope:unknown,id:string,principalId:string,time:string)=>({source:'synthetic-fixture',repositoryId:b.repositoryId,visibility:'private',pullRequestNumber:2,pullRequestState:'open',commentId:id,principalId,createdAt:time,updatedAt:time,body:JSON.stringify(envelope)});

test('agent relay projection shares at most four external rows, sanitized IDs, explicit task only and truthful freshness',async()=>{
  await dir(async root=>{
    await setup(root);const registry=new AgentRegistry(root,()=>baseTime);const report=collectRelayAgentObservations(registry);
    assert.equal(report.status,'ok');assert.equal(report.knownTotal,6);assert.equal(report.omittedKnown,2);assert.equal(report.items.length,4);assert.deepEqual(report.sources,{observed:1,stale:0,unknown:0,incomplete:0});
    assert.deepEqual(report.items[0].binding,{taskId:'TASK-DEMO',attempt:1});assert.equal(report.items[1].binding,null);
    assert.equal(report.items[0].state,'active');assert.match(report.items[0].observationRef,/^OBS-[a-f0-9]{32}$/);
    const serialized=JSON.stringify(report);for(const field of ['INSTANCE-PRIVATE','SESSION-PRIVATE','AGENT-PRIVATE','RUN-PRIVATE','ROLE-PRIVATE','PROJECT-PRIVATE','private-model-example','Título ficticio relay',root,'fixture','events','usage'])assert(!serialized.includes(field),field);
    const stale=collectRelayAgentObservations(new AgentRegistry(root,()=>new Date(+baseTime+121000)));
    assert.equal(stale.status,'unavailable');assert.equal(stale.knownTotal,null);assert.equal(stale.omittedKnown,null);
    assert.deepEqual(stale.items,[]);
    await chmod(join(root,external.instanceId+'.json'),0o644);
    const historical=collectRelayAgentObservations(registry);assert.equal(historical.status,'unavailable');
    assert.equal(historical.knownTotal,null);assert.deepEqual(historical.items,[]);
    const absent=collectRelayAgentObservations(new AgentRegistry(root,()=>baseTime));assert.equal(absent.status,'unavailable');assert.equal(absent.knownTotal,null);assert.equal(absent.omittedKnown,null);
  });
});
test('manifest change, permission loss and absent selection fail closed, never report unknown as zero',async()=>{
  await dir(async root=>{
    await setup(root,new Date().toISOString());const read=openRelayAgentObservationGrant(root);assert.equal(read().status,'ok');
    await manifest(root,[fixture]);const revoked=read();assert.equal(revoked.status,'unavailable');assert.equal(revoked.knownTotal,null);assert.deepEqual(revoked.items,[]);
    await manifest(root,[fixture,external]);assert.equal(read().status,'unavailable');
    await manifest(root,[]);const empty=openRelayAgentObservationGrant(root)();assert.equal(empty.status,'unavailable');assert.equal(empty.knownTotal,null);
    await chmod(root,0o755);assert.throws(()=>openRelayAgentObservationGrant(root));
  });
});
test('same manifest cannot add new external session identities or enlarge an empty grant',async()=>{
  await dir(async root=>{
    const time=new Date().toISOString();
    await setup(root,time);
    const read=openRelayAgentObservationGrant(root);
    assert.equal(read().status,'ok');const digest=read.grantDigest;assert.match(digest,/^[a-f0-9]{64}$/);
    const replace=async(count:number,sequence:number)=>writeFile(join(root,external.instanceId+'.json'),JSON.stringify({
      schemaVersion:1,instanceId:external.instanceId,adapter:external.adapter,version:external.version,
      sequence,observedAt:time,kind:'snapshot',sessions:Array.from({length:count},(_,n)=>session(n,time))
    }),{mode:0o600});
    await replace(7,2);
    const result=read();assert.equal(result.status,'unavailable');assert.equal(result.knownTotal,null);assert.deepEqual(result.items,[]);
    await replace(6,3);assert.equal(read().status,'unavailable');assert.equal(read.grantDigest,digest);
    await replace(0,4);const empty=openRelayAgentObservationGrant(root);const zero=empty();
    assert.equal(zero.status,'ok');assert.equal(zero.knownTotal,0);assert.equal(zero.omittedKnown,0);assert.deepEqual(zero.items,[]);
    await replace(1,5);assert.equal(empty().knownTotal,null);assert.equal(empty().status,'unavailable');
  });
});
test('OpenCode explicit selection pins hashed session identities and true binding, revokes on config edit before observer updates',async()=>{
  await dir(async root=>{
    const source={...external,adapter:'opencode',version:'2.6.6'};
    const time=new Date().toISOString();
    const selected={instanceId:source.instanceId,sessions:[{openCodeSessionId:'ses_example',agentId:'AGENT-PRIVATE-1',binding:null}]};
    const config=(value:unknown)=>writeFile(join(root,'opencode-observer.json'),JSON.stringify(value),{mode:0o600});
    await manifest(root,[source]);await config(selected);
    const sid='SESSION-'+createHash('sha256').update(source.instanceId+':ses_example').digest('hex').slice(0,40).toUpperCase();
    const original={...session(1,time),sessionId:sid};
    const record=async(sessions:unknown[],sequence:number)=>writeFile(join(root,source.instanceId+'.json'),JSON.stringify({
      schemaVersion:1,instanceId:source.instanceId,adapter:source.adapter,version:source.version,sequence,observedAt:time,kind:'snapshot',sessions
    }),{mode:0o600});
    await record([original],1);const read=openRelayAgentObservationGrant(root);const result=read();
    assert.equal(result.knownTotal,1);assert(!JSON.stringify(result).includes('ses_example'));const digest=read.grantDigest;
    await config({...selected,sessions:[...selected.sessions,{openCodeSessionId:'ses_other',agentId:'AGENT-OTHER',binding:null}]});
    assert.equal(read().status,'unavailable');assert.equal(read().knownTotal,null);
    await config(selected);assert.equal(read().status,'unavailable');assert.equal(read.grantDigest,digest);
    const fresh=openRelayAgentObservationGrant(root);assert.equal(fresh().knownTotal,1);
    // Misbound snapshots cannot introduce a new advertised task even when
    // the configured session hash is correct.
    await record([{...original,binding:session(0,time).binding}],2);
    const misbound=openRelayAgentObservationGrant(root)();assert.equal(misbound.knownTotal,null);assert.equal(misbound.status,'unavailable');
  });
});
test('observed empty source reports zero known rows instead of unavailable while stale/unknown remains unavailable or partial',async()=>{
  await dir(async root=>{
    const time=new Date().toISOString();
    await manifest(root,[external]);
    const record=async(sessions:unknown[],sequence:number,observedAt=time)=>writeFile(join(root,external.instanceId+'.json'),JSON.stringify({
      schemaVersion:1,instanceId:external.instanceId,adapter:external.adapter,version:external.version,
      sequence,observedAt,kind:'snapshot',sessions
    }),{mode:0o600});
    await record([],1);
    const registry=new AgentRegistry(root,()=>new Date(time));
    const empty=collectRelayAgentObservations(registry);
    assert.equal(empty.status,'ok');assert.equal(empty.knownTotal,0);assert.equal(empty.omittedKnown,0);
    assert.deepEqual(empty.items,[]);assert.deepEqual(empty.sources,{observed:1,stale:0,unknown:0,incomplete:0});
    assert.equal(relayAgentObservationReportSchema.parse(empty).knownTotal,0);
    const stale=collectRelayAgentObservations(new AgentRegistry(root,()=>new Date(+new Date(time)+121000)));
    assert.equal(stale.status,'unavailable');assert.equal(stale.knownTotal,null);assert.equal(stale.omittedKnown,null);
    await record([],2,time);await rm(join(root,external.instanceId+'.json'));
    const missing=collectRelayAgentObservations(new AgentRegistry(root,()=>new Date(time)));
    assert.equal(missing.status,'unavailable');assert.equal(missing.knownTotal,null);
  });
});
test('relay reports only rows from observed external sources when a stale source retains historical rows',async()=>{
  await dir(async root=>{
    const time=new Date().toISOString();
    const oldTime=new Date(Date.parse(time)-121000).toISOString();
    const fresh={...external,instanceId:'INSTANCE-FRESH'};
    const old={...external,instanceId:'INSTANCE-OLD'};
    await manifest(root,[fresh,old]);
    const rows=(n:number,at:string)=>Array.from({length:n},(_,i)=>({...session(i,at)}));
    await writeFile(join(root,fresh.instanceId+'.json'),JSON.stringify({schemaVersion:1,instanceId:fresh.instanceId,
      adapter:fresh.adapter,version:fresh.version,sequence:1,observedAt:time,kind:'snapshot',sessions:[rows(1,time)[0]]}),{mode:0o600});
    await writeFile(join(root,old.instanceId+'.json'),JSON.stringify({schemaVersion:1,instanceId:old.instanceId,
      adapter:old.adapter,version:old.version,sequence:1,observedAt:oldTime,kind:'snapshot',sessions:rows(2,oldTime)}),{mode:0o600});
    const report=collectRelayAgentObservations(new AgentRegistry(root,()=>new Date(time)));
    assert.equal(report.status,'partial');assert.equal(report.knownTotal,1);assert.equal(report.omittedKnown,0);
    assert.equal(report.items.length,1);assert.equal(report.items[0].sourceStatus,'observed');
    assert.deepEqual(report.sources,{observed:1,stale:1,unknown:0,incomplete:0});
    assert(!JSON.stringify(report).includes('TASK-OLD'));
  });
});
test('OpenCode auto discovery grants only dynamic opaque unbound rows from the single live source and revokes on config, manifest or identity violation',async()=>{
  await dir(async root=>{
    const time=new Date().toISOString();
    const source={instanceId:'INSTANCE-AUTO-RELAY',adapter:'opencode',version:'2.6.7',mode:'external',retention:'live'};
    const selection={schemaVersion:2,instanceId:source.instanceId,discovery:'active'};
    const row=(n:number)=>({...session(n,time),
      sessionId:'SESSION-'+n.toString(16).toUpperCase().padStart(40,'0'),
      agentId:'AGENT-'+n.toString(16).toUpperCase().padStart(40,'0'),binding:null,state:'active',
      events:[{revision:1,at:time,state:'active',kind:'registered',referenceId:null}]});
    const record=async(sessions:unknown[],sequence:number)=>writeFile(join(root,source.instanceId+'.json'),JSON.stringify({
      schemaVersion:1,instanceId:source.instanceId,adapter:source.adapter,version:source.version,
      sequence,observedAt:time,kind:'snapshot',sessions,discovery:'active'
    }),{mode:0o600});
    await manifest(root,[source]);
    await writeFile(join(root,'opencode-observer.json'),JSON.stringify(selection),{mode:0o600});
    await record([row(1)],1);
    const read=openRelayAgentObservationGrant(root);
    const first=read();
    assert.equal(first.status,'ok');assert.equal(first.knownTotal,1);
    assert(!JSON.stringify(first).includes('INSTANCE-AUTO-RELAY'));
    assert(!JSON.stringify(first).includes(row(1).agentId));
    const digest=read.grantDigest;

    await record([row(2)],2);
    const dynamic=read();
    assert.equal(dynamic.status,'ok');assert.equal(dynamic.knownTotal,1);
    assert.notEqual(dynamic.items[0].observationRef,first.items[0].observationRef);
    assert.equal(read.grantDigest,digest);

    await record([{...row(3),binding:session(0,time).binding}],3);
    const bound=read();assert.equal(bound.status,'unavailable');assert.equal(bound.knownTotal,null);assert.equal(read.isRevoked(),true);

    await record([row(4)],4);
    const read2=openRelayAgentObservationGrant(root);assert.equal(read2().status,'ok');
    await manifest(root,[source,fixture]);
    const changed=read2();assert.equal(changed.status,'unavailable');assert.equal(changed.knownTotal,null);assert.equal(read2.isRevoked(),true);

    await manifest(root,[source]);
    await record([row(5)],5);
    const read3=openRelayAgentObservationGrant(root);assert.equal(read3().status,'ok');
    await record([{...row(6),agentId:'AGENT-NOTOPAQUE'}],6);
    const opaque=read3();assert.equal(opaque.status,'unavailable');assert.equal(opaque.knownTotal,null);assert.equal(read3.isRevoked(),true);
  });
});
test('OpenCode auto grant reports an observed empty live snapshot as ok zero and accepts later dynamic rows',async()=>{
  await dir(async root=>{
    const time=new Date().toISOString();
    const source={instanceId:'INSTANCE-AUTO-EMPTY',adapter:'opencode',version:'2.6.7',mode:'external',retention:'live'};
    const selection={schemaVersion:2,instanceId:source.instanceId,discovery:'active'};
    const row={...session(1,time),sessionId:'SESSION-'+'1'.repeat(40),agentId:'AGENT-'+'2'.repeat(40),
      binding:null,state:'active',events:[{revision:1,at:time,state:'active',kind:'registered',referenceId:null}]};
    const record=async(sessions:unknown[],sequence:number)=>writeFile(join(root,source.instanceId+'.json'),JSON.stringify({
      schemaVersion:1,instanceId:source.instanceId,adapter:source.adapter,version:source.version,
      sequence,observedAt:time,kind:'snapshot',sessions,...(sequence>0?{discovery:'active'}:{})
    }),{mode:0o600});
    await manifest(root,[source]);
    await writeFile(join(root,'opencode-observer.json'),JSON.stringify(selection),{mode:0o600});
    await record([],1);
    const read=openRelayAgentObservationGrant(root);
    const empty=read();
    assert.equal(empty.status,'ok');assert.equal(empty.knownTotal,0);assert.equal(empty.omittedKnown,0);
    assert.deepEqual(empty.items,[]);assert.equal(read.isRevoked(),false);
    await record([row],2);
    const dynamic=read();
    assert.equal(dynamic.status,'ok');assert.equal(dynamic.knownTotal,1);assert.equal(dynamic.items.length,1);
    assert.equal(read.isRevoked(),false);
  });
});
test('V3 strict fixed request and closed result, exact correlation, legacy ACK forbidden and replay rejected',()=>{
  assert.equal(parseRelayEnvelope(JSON.stringify(request)).kind,'agent-observation-request');
  assert.equal(parseRelayEnvelope(JSON.stringify(reply)).kind,'agent-observation-result');
  for(const bad of [{...request,selector:'SESSION-PRIVATE'},{...request,request:'di-health'},{...request,text:'do something'},{...reply,path:'/example/private'},
    {...reply,report:{...unavailable,knownTotal:0}},{...reply,report:{...unavailable,rawDataIncluded:true}},
    {...reply,report:{...unavailable,observedAt:at(3)}},{...request,expiresAt:at(901)}])assert.throws(()=>parseRelayEnvelope(JSON.stringify(bad)));
  const ledger=startRelayFixture(b);
  assert.throws(()=>receiveRelayFixture(ledger,observation(reply,'2','22',at(2)),at(2)));
  assert.throws(()=>receiveRelayFixture(ledger,observation(request,'1','22',stamp),stamp));
  const q=receiveRelayFixture(ledger,observation(request,'1','11',stamp),stamp).state;
  for(const bad of [{...reply,replyTo:'MSG-OTHER'},{...reply,expiresAt:at(61)},{...reply,report:{...unavailable,observedAt:new Date(+baseTime-1).toISOString()}},{...reply,taskId:'TASK-OTHER'}])
    assert.throws(()=>receiveRelayFixture(q,observation(bad,'2','22',at(2)),at(2)));
  assert.throws(()=>receiveRelayFixture(q,observation(reply,'2','22',at(2)),at(60)));
  const a=receiveRelayFixture(q,observation(reply,'2','22',at(2)),at(2));assert.equal(a.executionAuthorized,false);
  assert.equal(receiveRelayFixture(a.state,observation(reply,'2','22',at(2)),at(2)).outcome,'duplicate');
  assert.throws(()=>receiveRelayFixture(a.state,observation({...reply,messageId:'MSG-OBS-RESULT2'},'3','22',at(3)),at(3)));
  const ack={...request,schemaVersion:1,kind:'ack',messageId:'MSG-OBS-ACK',replyTo:'MSG-OBS-RESULT',createdAt:at(3)};delete (ack as Record<string,unknown>).request;
  assert.throws(()=>receiveRelayFixture(a.state,observation(ack,'3','11',at(3)),at(3)));
});
test('maximum bounded metadata envelope is below 4 KiB and stale active evidence cannot be forged structurally',()=>{
  const emptyObserved={...unavailable,status:'ok',sources:{observed:1,unknown:0,stale:0,incomplete:0},knownTotal:0,omittedKnown:0,items:[]};
  assert.equal(relayAgentObservationReportSchema.parse(emptyObserved).knownTotal,0);
  const maxReport={...unavailable,status:'ok',sources:{observed:16,unknown:0,stale:0,incomplete:0},knownTotal:1024,omittedKnown:1020,items:Array.from({length:4},(_,n)=>({
    observationRef:'OBS-'+String(n).repeat(32),state:'waiting-for-human',sourceStatus:'observed',sourceObservedAt:at(1),binding:{taskId:'TASK-'+ 'A'.repeat(63),attempt:Number.MAX_SAFE_INTEGER},heartbeatAt:at(1),lastActivityAt:at(1)
  }))};
  assert.equal(relayAgentObservationReportSchema.parse(maxReport).items.length,4);
  const m={...reply,mailboxId:'M'.repeat(64),sessionId:'S'.repeat(64),taskId:'T'.repeat(64),runId:'R'.repeat(64),messageId:'MSG-'+'A'.repeat(59),replyTo:'MSG-'+'B'.repeat(59),attempt:1000,report:maxReport};
  const body=JSON.stringify(m);assert(Buffer.byteLength(body)<4096);assert.equal(parseRelayEnvelope(body).kind,'agent-observation-result');
  for(const bad of [{...maxReport,items:[...maxReport.items,maxReport.items[0]]},{...maxReport,items:maxReport.items.map(v=>({...v,sourceStatus:'stale'}))},
    {...maxReport,observedAt:at(130)},{...maxReport,items:maxReport.items.map(v=>({...v,name:'private text'}))}])assert.throws(()=>relayAgentObservationReportSchema.parse(bad));
});
