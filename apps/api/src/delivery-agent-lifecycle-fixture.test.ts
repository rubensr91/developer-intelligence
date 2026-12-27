import assert from 'node:assert/strict';
import test from 'node:test';
import { LifecycleMetadataFixture, LIFECYCLE_FIXTURE_MAX_CHUNK_BYTES, LIFECYCLE_FIXTURE_MAX_FRAME_BYTES,
  LIFECYCLE_FIXTURE_MAX_FRAMES_PER_CHUNK } from './delivery/agent-lifecycle-fixture';
import type { LifecycleConfiguration,LifecycleEvent,LifecycleReconciliation } from './delivery/agent-lifecycle';

const t=Date.parse('2026-01-01T10:00:00.000Z');
const at=(ms:number)=>new Date(t+ms).toISOString();
const config:LifecycleConfiguration={stream:{adapter:'fixture',adapterVersion:'1',mode:'fixture',instanceId:'INSTANCE-DEMO',sessionId:'SESSION-DEMO',
  executionId:'EXECUTION-DEMO'},capabilities:['lifecycle','steps','tools','retries','compaction','usage']};
const hello={schemaVersion:1,kind:'hello',configuration:config};
const event=(sequence:number,value:LifecycleEvent['event'])=>({schemaVersion:1,kind:'event',record:{schemaVersion:1,stream:config.stream,sequence,observedAt:at(sequence),event:value}});
const snapshot=(cursor:number,state:LifecycleReconciliation['state']='running',observedAt=at(cursor),cumulative?:LifecycleReconciliation['cumulative'])=>
  ({schemaVersion:1,kind:'snapshot',record:{schemaVersion:1,stream:config.stream,cursor,observedAt,state,...(cumulative?{cumulative}:{})}});
const bytes=(frame:unknown,end='\n')=>Buffer.from(JSON.stringify(frame)+end,'utf8');
const start=event(1,{kind:'execution-started'});
const error=(fixture:LifecycleMetadataFixture,chunk:unknown,expected:string)=>{
  const output=fixture.push(chunk);assert.equal(output.status,'fault');assert.equal(fixture.snapshot().framingFault,expected);
  assert.equal(fixture.snapshot().pendingBytes,0);assert.equal(fixture.snapshot().projection.effectiveLifecycle,'unknown');
  assert.equal(fixture.snapshot().engineVerified,false);assert.equal(fixture.snapshot().executionAuthorized,false);
};

test('synthetic hello and UTF-8 bytes fragmented at every boundary, LF/CRLF; declared versus exercised fixture capabilities',()=>{
  const fixture=new LifecycleMetadataFixture(config);
  const helloBytes=bytes(hello,'\r\n');
  for(const [i,b] of helloBytes.entries()){
    const result=fixture.push(Uint8Array.of(b));assert.equal(result.status,'accepted');
    if(i<helloBytes.length-1){assert.deepEqual(result.outcomes,[]);assert.equal(fixture.snapshot().framing,'awaiting-hello');}
    else assert.deepEqual(result.outcomes,['hello-accepted']);
  }
  let state=fixture.snapshot();assert.equal(state.pendingBytes,0);assert.equal(state.framing,'ready');
  assert.equal(state.projection.effectiveLifecycle,'unknown');assert.deepEqual(state.fixtureProvenCapabilities,[]);
  const startBytes=bytes(start);
  const split=startBytes.length-1;
  assert.deepEqual(fixture.push(startBytes.subarray(0,split)).outcomes,[]);
  assert.equal(fixture.snapshot().pendingBytes,split);
  assert.equal(fixture.snapshot().projection.observedEventCount,0);
  assert.deepEqual(fixture.push(startBytes.subarray(split)).outcomes,['applied']);
  state=fixture.snapshot();assert.deepEqual(state.fixtureProvenCapabilities,['lifecycle']);
  assert.equal(state.projection.effectiveLifecycle,'running');
  const step=event(2,{kind:'step-finished',outcome:'succeeded'});
  const multi=Buffer.concat([bytes(step),bytes(step),bytes(event(3,{kind:'tool-finished',outcome:'denied'})),bytes(event(4,{kind:'retry-observed'})),
    bytes(event(5,{kind:'compaction-observed'})),bytes(event(6,{kind:'usage-observed',cumulative:{inputTokens:10,cacheReadTokens:0}}))]);
  assert.deepEqual(fixture.push(multi).outcomes,['applied','duplicate','applied','applied','applied','applied']);
  state=fixture.snapshot();
  assert.deepEqual(state.declaredCapabilities,config.capabilities);assert.deepEqual(state.fixtureProvenCapabilities,config.capabilities);
  assert.equal(state.engineVerified,false);assert.equal(state.executionAuthorized,false);assert.equal(state.mode,'fixture');
  assert.equal(state.proofScope,'fixture-history-only');
  assert.equal(state.projection.counts.steps.succeeded,1);assert.equal(state.projection.counts.tools.denied,1);
  assert.equal(state.projection.counts.retries,1);assert.equal(state.projection.counts.compactions,1);
  assert.equal(state.projection.observedEventCount,6);assert.equal(state.projection.cumulativeUsage.inputTokens?.value,10);
  assert.equal(state.projection.cumulativeUsage.cacheReadTokens?.value,0);assert.equal(state.projection.cumulativeUsage.outputTokens,null);
  assert.equal(state.projection.cumulativeUsage.reasoningTokens,null);assert.equal(state.projection.taskBinding,null);
  assert.deepEqual(fixture.push(bytes(event(7,{kind:'execution-completed'}))).outcomes,['applied']);
  assert.equal(fixture.snapshot().projection.effectiveLifecycle,'completed');
  fixture.disconnect();assert.equal(fixture.snapshot().framing,'closed');assert.equal(fixture.snapshot().projection.effectiveLifecycle,'unknown');
  assert.equal(fixture.snapshot().projection.lastReportedLifecycle?.value,'completed');
});

test('gap and duplicate on a valid framed stream require explicit matching cursor snapshot, no inferred terminal or repair of counts',()=>{
  const fixture=new LifecycleMetadataFixture(config);
  fixture.push(Buffer.concat([bytes(hello),bytes(start)]));
  assert.deepEqual(fixture.push(bytes(event(3,{kind:'execution-completed'}))).outcomes,['reconciliation-required']);
  assert.equal(fixture.snapshot().projection.highestSeenCursor,3);assert.equal(fixture.snapshot().projection.cursor,1);
  assert.equal(fixture.snapshot().projection.effectiveLifecycle,'unknown');assert.equal(fixture.snapshot().projection.lastReportedLifecycle?.value,'running');
  assert.deepEqual(fixture.push(bytes(start)).outcomes,['duplicate']);
  assert.deepEqual(fixture.push(bytes(event(2,{kind:'step-finished',outcome:'failed'}))).outcomes,['reconciliation-required']);
  assert.deepEqual(fixture.push(bytes(snapshot(2))).outcomes,['reconciliation-required']);
  assert.deepEqual(fixture.push(bytes(snapshot(3,'running',at(4),{outputTokens:20}))).outcomes,['reconciled']);
  let state=fixture.snapshot();assert.equal(state.projection.effectiveLifecycle,'running');assert.equal(state.projection.historyCoverage,'partial');
  assert.equal(state.projection.observedEventCount,1);assert.equal(state.projection.counts.steps.failed,0);
  assert.equal(state.projection.cumulativeUsage.outputTokens?.value,20);assert.equal(state.projection.cumulativeUsage.inputTokens,null);
  assert.deepEqual(state.fixtureProvenCapabilities,['lifecycle','usage']);
  assert.deepEqual(fixture.push(bytes(event(4,{kind:'execution-interrupted'}))).outcomes,['applied']);
  state=fixture.snapshot();assert.equal(state.projection.effectiveLifecycle,'interrupted');assert.equal(state.projection.historyCoverage,'partial');
});

test('incomplete frame and disconnect discard bytes, reconnect hello cannot revive state without fresh explicit snapshot',()=>{
  const fixture=new LifecycleMetadataFixture(config);
  fixture.push(Buffer.concat([bytes(hello),bytes(start),bytes(event(2,{kind:'tool-finished',outcome:'succeeded'}))]));
  const terminal=bytes(event(3,{kind:'execution-failed'}));fixture.push(terminal.subarray(0,terminal.length-1));
  assert.equal(fixture.snapshot().pendingBytes,terminal.length-1);fixture.disconnect();
  assert.equal(fixture.snapshot().framingFault,'incomplete-frame');assert.equal(fixture.snapshot().pendingBytes,0);
  assert.equal(fixture.snapshot().projection.effectiveLifecycle,'unknown');assert.equal(fixture.snapshot().projection.lastReportedLifecycle?.value,'running');
  assert.equal(fixture.push(terminal.subarray(terminal.length-1)).status,'not-connected');
  assert.equal(fixture.reconnect(),true);assert.equal(fixture.reconnect(),false);
  assert.deepEqual(fixture.push(bytes(hello)).outcomes,['hello-accepted']);
  assert.equal(fixture.snapshot().projection.effectiveLifecycle,'unknown');
  assert.deepEqual(fixture.push(bytes(start)).outcomes,['duplicate']);
  assert.deepEqual(fixture.push(bytes(snapshot(2,'running',at(2)))).outcomes,['reconciliation-required']);
  assert.deepEqual(fixture.push(bytes(snapshot(2,'running',at(3)))).outcomes,['reconciled']);
  assert.equal(fixture.snapshot().projection.counts.tools.succeeded,1);
  assert.equal(fixture.snapshot().projection.historyCoverage,'partial');
  assert.deepEqual(fixture.push(terminal).outcomes,['applied']);
  assert.equal(fixture.snapshot().projection.effectiveLifecycle,'failed');
  fixture.disconnect();assert.equal(fixture.snapshot().framing,'closed');assert.equal(fixture.snapshot().projection.effectiveLifecycle,'unknown');
  assert.equal(fixture.snapshot().projection.lastReportedLifecycle?.value,'failed');
});

test('malformed, unsupported version/identity, missing or repeated hello reject without raw payload or accidental capability proof',()=>{
  assert.throws(()=>new LifecycleMetadataFixture({...config,stream:{...config.stream,adapter:'opencode',adapterVersion:'2.6.6'}}),/Unsupported lifecycle metadata fixture/);
  assert.throws(()=>new LifecycleMetadataFixture({...config,stream:{...config.stream,mode:'external'}}),/Unsupported lifecycle metadata fixture/);
  assert.throws(()=>new LifecycleMetadataFixture({...config,stream:{...config.stream,adapterVersion:'2'}}),/Unsupported lifecycle metadata fixture/);
  const invalidCases:[unknown,string,boolean][]=[
    [bytes(start),'hello-required',false], [bytes({...hello,schemaVersion:2}),'unsupported-version',false],
    [bytes({...hello,configuration:{...config,stream:{...config.stream,adapterVersion:'2'}}}),'unsupported-version',false],
    [bytes({...hello,configuration:{...config,stream:{...config.stream,sessionId:'SESSION-OTHER'}}}),'identity-mismatch',false],
    [bytes({...hello,configuration:{...config,capabilities:['lifecycle']}}),'identity-mismatch',false],
    [bytes({...hello,configuration:{...config,stream:{...config.stream,mode:'external'}}}),'invalid-frame',false],
    [bytes(hello),'unexpected-hello',true],
    [bytes({...start,record:{...start.record,schemaVersion:2}}),'unsupported-version',true],
    [bytes({...start,record:{...start.record,stream:{...config.stream,adapterVersion:'2'}}}),'unsupported-version',true],
    [bytes({...start,record:{...start.record,stream:{...config.stream,executionId:'EXECUTION-OTHER'}}}),'identity-mismatch',true],
    [Buffer.from('{"schemaVersion":1,"schemaVersion":1,"kind":"hello"}\n'),'invalid-frame',false],
    [Buffer.from([0xff,0x0a]),'invalid-frame',false], [Buffer.from('\n'),'invalid-frame',false],
    [Buffer.from('{"private":"example private payload /tmp/path"}\n'),'unsupported-version',false],
    [bytes({...start,record:{...start.record,event:{kind:'execution-started',prompt:'example private payload'}}}),'invalid-frame',true],
    [bytes({...start,record:{...start.record,event:{kind:'tool-finished',outcome:'succeeded',result:'example private result',args:['/tmp/path']}}}),'invalid-frame',true],
    [bytes({...start,record:{...start.record,event:{kind:'execution-paused'}}}),'invalid-frame',true],
    [bytes({...start,record:{...start.record,event:{kind:'execution-interruption-ack'}}}),'invalid-frame',true],
    [bytes({...start,record:{...start.record,event:{kind:'usage-observed',cumulative:{'opencode-input-output':50000}}}}),'invalid-frame',true],
    [bytes({...start,record:{...start.record,event:{kind:'usage-observed',cumulative:{totalTokens:50000}}}}),'invalid-frame',true],
    ['not bytes','invalid-frame',false]
  ];
  for(const [chunk,reason,withHello] of invalidCases){
    const fixture=new LifecycleMetadataFixture(config);if(withHello)fixture.push(bytes(hello));
    error(fixture,chunk,reason);
    const state=fixture.snapshot();assert.equal(state.projection.observedEventCount,0);assert.deepEqual(state.fixtureProvenCapabilities,[]);
    assert.doesNotMatch(JSON.stringify(state),/example private|\/tmp\/path|execution-paused|interruption-ack|opencode-input-output/);
    assert.equal(fixture.push(bytes(start)).status,'not-connected');assert.equal(fixture.reconnect(),true);
    assert.deepEqual(fixture.push(bytes(hello)).outcomes,['hello-accepted']);assert.equal(fixture.snapshot().projection.effectiveLifecycle,'unknown');
    assert.deepEqual(fixture.push(bytes(snapshot(0))).outcomes,['reconciled']);assert.equal(fixture.snapshot().projection.effectiveLifecycle,'running');
    assert.equal(fixture.snapshot().projection.observedEventCount,0);
  }
});

test('chunk, accumulated line and frame count overflows fail before applying any frame in the overflowing chunk',()=>{
  for(const oversized of [Buffer.alloc(LIFECYCLE_FIXTURE_MAX_CHUNK_BYTES+1,32),Buffer.alloc(LIFECYCLE_FIXTURE_MAX_FRAME_BYTES+1,32),
    Buffer.concat([bytes(hello),...Array.from({length:LIFECYCLE_FIXTURE_MAX_FRAMES_PER_CHUNK},()=>bytes(start))]),
    Buffer.concat([bytes(hello),Buffer.alloc(LIFECYCLE_FIXTURE_MAX_FRAME_BYTES+1,32)])]){
    const fixture=new LifecycleMetadataFixture(config);error(fixture,oversized,'overflow');
    assert.equal(fixture.snapshot().projection.observedEventCount,0);assert.deepEqual(fixture.snapshot().fixtureProvenCapabilities,[]);
  }
  const fixture=new LifecycleMetadataFixture(config);
  fixture.push(bytes(hello));fixture.push(Buffer.alloc(LIFECYCLE_FIXTURE_MAX_FRAME_BYTES,32));
  assert.equal(fixture.snapshot().pendingBytes,LIFECYCLE_FIXTURE_MAX_FRAME_BYTES);
  error(fixture,Uint8Array.of(32),'overflow');assert.equal(fixture.snapshot().projection.observedEventCount,0);
});

test('capability proof is fixture-only and requires exercised admitted event, not declaration or unsupported event',()=>{
  const restricted={...config,capabilities:['lifecycle','tools'] as LifecycleConfiguration['capabilities']};
  const fixture=new LifecycleMetadataFixture(restricted);
  fixture.push(Buffer.concat([bytes({...hello,configuration:restricted}),bytes(start)]));
  assert.deepEqual(fixture.snapshot().declaredCapabilities,['lifecycle','tools']);assert.deepEqual(fixture.snapshot().fixtureProvenCapabilities,['lifecycle']);
  assert.deepEqual(fixture.push(bytes(event(2,{kind:'step-finished',outcome:'succeeded'}))).outcomes,['reconciliation-required']);
  assert.equal(fixture.snapshot().projection.counts.steps.succeeded,0);assert.deepEqual(fixture.snapshot().fixtureProvenCapabilities,['lifecycle']);
  assert.deepEqual(fixture.push(bytes(snapshot(2,'running',at(3)))).outcomes,['reconciled']);
  assert.deepEqual(fixture.push(bytes({...event(3,{kind:'tool-finished',outcome:'unknown'})})).outcomes,['applied']);
  assert.deepEqual(fixture.snapshot().fixtureProvenCapabilities,['lifecycle','tools']);
  assert.equal(fixture.snapshot().projection.counts.tools.unknown,1);assert.equal(fixture.snapshot().engineVerified,false);
});


test('malformed frame in a chunk preserves only preceding validated history and drops remaining frames, including a split forbidden UTF-8 field',()=>{
  const fixture=new LifecycleMetadataFixture(config);
  fixture.push(bytes(hello));
  const invalid=bytes({...event(2,{kind:'step-finished',outcome:'succeeded'}),record:{...event(2,{kind:'step-finished',outcome:'succeeded'}).record,
    event:{kind:'step-finished',outcome:'succeeded',result:'contexto privado ñ /tmp/fixture'}}});
  const middle=invalid.indexOf(Buffer.from('ñ'))+1;
  const first=fixture.push(Buffer.concat([bytes(start),invalid.subarray(0,middle)]));
  assert.deepEqual(first.outcomes,['applied']);assert.equal(fixture.snapshot().pendingBytes,middle);
  assert.doesNotMatch(JSON.stringify(fixture.snapshot()),/contexto privado|\/tmp\/fixture/);
  error(fixture,Buffer.concat([invalid.subarray(middle),bytes(event(3,{kind:'execution-completed'}))]),'invalid-frame');
  const after=fixture.snapshot();assert.equal(after.projection.observedEventCount,1);
  assert.equal(after.projection.lastReportedLifecycle?.value,'running');assert.equal(after.projection.counts.steps.succeeded,0);
  assert.doesNotMatch(JSON.stringify(after),/contexto privado|\/tmp\/fixture/);
});
