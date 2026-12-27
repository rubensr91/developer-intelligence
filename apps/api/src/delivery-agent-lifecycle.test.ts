import assert from 'node:assert/strict';
import test from 'node:test';
import { AgentLifecycleProjection, LIFECYCLE_RETAINED_EVENTS, type LifecycleConfiguration, type LifecycleEvent, type LifecycleReconciliation } from './delivery/agent-lifecycle';

const base = Date.parse('2026-01-01T12:00:00.000Z');
const at = (n=0) => new Date(base+n).toISOString();
const config:LifecycleConfiguration={stream:{adapter:'opencode',adapterVersion:'2.6.6',mode:'external',instanceId:'INSTANCE-DEMO',
  sessionId:'SESSION-DEMO',executionId:'EXECUTION-DEMO'},capabilities:['lifecycle','steps','tools','retries','compaction','usage']};
const event = (sequence:number,value:LifecycleEvent['event'],observedAt=at(sequence)):LifecycleEvent=>({schemaVersion:1,stream:config.stream,sequence,observedAt,event:value});
const snapshot = (cursor:number,state:LifecycleReconciliation['state']='running',observedAt=at(cursor),cumulative?:LifecycleReconciliation['cumulative']):LifecycleReconciliation =>
  ({schemaVersion:1,stream:config.stream,cursor,observedAt,state,...(cumulative?{cumulative}:{})});
const start = event(1,{kind:'execution-started'});

test('closed lifecycle events and outcomes count only observed facts; usage dimensions are explicit cumulative reports',()=>{
  const projector = new AgentLifecycleProjection(config);
  assert.equal(projector.snapshot().effectiveLifecycle,'unknown');
  assert.equal(projector.snapshot().historyCoverage,'none');
  assert.equal(projector.snapshot().cumulativeUsage.inputTokens,null);
  for(const item of [start,event(2,{kind:'step-finished',outcome:'succeeded'}),event(3,{kind:'tool-finished',outcome:'denied'}),
    event(4,{kind:'retry-observed'}),event(5,{kind:'compaction-observed'}),event(6,{kind:'usage-observed',cumulative:{inputTokens:10,cacheReadTokens:0}}),
    event(7,{kind:'usage-observed',cumulative:{inputTokens:12,outputTokens:3}}),event(8,{kind:'execution-completed'}),
    event(9,{kind:'usage-observed',cumulative:{reportedCostMicroUsd:20}})]) assert.equal(projector.ingest(item),'applied');
  const state = projector.snapshot();
  assert.equal(state.effectiveLifecycle,'completed');
  assert.equal(state.historyCoverage,'contiguous');
  assert.equal(state.observedEventCount,9);
  assert.equal(state.cursor,9);
  assert.equal(state.counts.steps.succeeded,1);
  assert.equal(state.counts.tools.denied,1);
  assert.equal(state.counts.retries,1);
  assert.equal(state.counts.compactions,1);
  assert.deepEqual(state.cumulativeUsage.inputTokens,{value:12,sequence:7,observedAt:at(7)});
  assert.deepEqual(state.cumulativeUsage.outputTokens,{value:3,sequence:7,observedAt:at(7)});
  assert.deepEqual(state.cumulativeUsage.cacheReadTokens,{value:0,sequence:6,observedAt:at(6)});
  assert.equal(state.cumulativeUsage.cacheWriteTokens,null);
  assert.equal(state.cumulativeUsage.reasoningTokens,null);
  assert.equal(state.cumulativeUsage.reportedCostMicroUsd?.value,20);
  assert.equal(state.taskBinding,null);
  assert.equal(state.executionAuthorized,false);
  assert.equal(state.readOnly,true);
  // Projection snapshot is a copy, not mutable capability/observation state.
  state.events.length=0;state.counts.retries=100;
  assert.equal(projector.snapshot().events.length,9);
  assert.equal(projector.snapshot().counts.retries,1);
});

test('identical replay deduplicates; conflicting old sequence and chronological regression require explicit reconciliation',()=>{
  const projector = new AgentLifecycleProjection(config);
  assert.equal(projector.ingest(start),'applied');
  const step = event(2,{kind:'step-finished',outcome:'succeeded'});
  assert.equal(projector.ingest(step),'applied');
  assert.equal(projector.ingest(start),'duplicate');
  assert.equal(projector.ingest(step),'duplicate');
  assert.equal(projector.snapshot().counts.steps.succeeded,1);
  assert.equal(projector.ingest(event(2,{kind:'step-finished',outcome:'failed'},at(3))),'reconciliation-required');
  assert.equal(projector.snapshot().loss,'replay-conflict');
  assert.equal(projector.snapshot().effectiveLifecycle,'unknown');
  assert.equal(projector.ingest(step),'duplicate');
  assert.equal(projector.snapshot().observation,'unknown');
  assert.equal(projector.reconcile(snapshot(2,'running',at(2))),'reconciliation-required');
  assert.equal(projector.reconcile(snapshot(2,'running',at(4))),'reconciled');
  assert.equal(projector.snapshot().historyCoverage,'partial');
  assert.equal(projector.ingest(event(3,{kind:'retry-observed'},at(3))),'reconciliation-required');
  assert.equal(projector.snapshot().loss,'time-regression');
  assert.equal(projector.snapshot().counts.retries,0);
});

test('sequence gap waits for matching current cursor and never reconstructs skipped event counts',()=>{
  const projector = new AgentLifecycleProjection(config);
  projector.ingest(start);
  assert.equal(projector.ingest(event(4,{kind:'execution-completed'})),'reconciliation-required');
  assert.equal(projector.snapshot().cursor,1);
  assert.equal(projector.snapshot().highestSeenCursor,4);
  assert.equal(projector.snapshot().effectiveLifecycle,'unknown');
  assert.equal(projector.snapshot().lastReportedLifecycle?.value,'running');
  assert.equal(projector.ingest(event(2,{kind:'tool-finished',outcome:'succeeded'})),'reconciliation-required');
  assert.equal(projector.ingest(event(5,{kind:'retry-observed'})),'reconciliation-required');
  assert.equal(projector.reconcile(snapshot(4,'completed',at(5))),'reconciliation-required');
  assert.equal(projector.reconcile({...snapshot(5),stream:{...config.stream,sessionId:'SESSION-OTHER'}}),'reconciliation-required');
  assert.equal(projector.reconcile(snapshot(5,'running',at(5),{inputTokens:40})),'reconciled');
  let state = projector.snapshot();
  assert.equal(state.effectiveLifecycle,'running');
  assert.equal(state.historyCoverage,'partial');
  assert.equal(state.observedEventCount,1);
  assert.equal(state.counts.tools.succeeded,0);
  assert.equal(state.counts.retries,0);
  assert.equal(state.cumulativeUsage.inputTokens?.value,40);
  assert.equal(projector.ingest(event(6,{kind:'tool-finished',outcome:'failed'})),'applied');
  assert.equal(projector.ingest(event(7,{kind:'execution-interrupted'})),'applied');
  state=projector.snapshot();
  assert.equal(state.effectiveLifecycle,'interrupted');
  assert.equal(state.counts.tools.failed,1);
  assert.equal(state.historyCoverage,'partial');
  assert.equal(projector.reconcile(snapshot(8,'running')),'reconciliation-required');
  assert.equal(projector.snapshot().lastReportedLifecycle?.value,'interrupted');
});

test('disconnect, incomplete frame and overflow retain historical facts without assuming stop; fresh explicit snapshots recover',()=>{
  for(const loss of ['disconnect','incomplete-frame','overflow']) {
    const projector = new AgentLifecycleProjection(config);
    projector.ingest(start);
    const saved = snapshot(1,'running',at(1));
    assert.equal(projector.reconcile(saved),'reconciled');
    assert.equal(projector.markLoss(loss),'reconciliation-required');
    assert.equal(projector.snapshot().loss,loss);
    assert.equal(projector.snapshot().effectiveLifecycle,'unknown');
    assert.equal(projector.snapshot().lastReportedLifecycle?.value,'running');
    assert.equal(projector.reconcile(saved),'duplicate');
    assert.equal(projector.snapshot().observation,'unknown');
    assert.equal(projector.reconcile(snapshot(1,'running',at(2))),'reconciled');
    assert.equal(projector.snapshot().effectiveLifecycle,'running');
    assert.equal(projector.snapshot().historyCoverage,'partial');
    assert.equal(projector.ingest(event(2,{kind:'execution-failed'},at(3))),'applied');
    projector.markLoss('disconnect');
    assert.equal(projector.snapshot().effectiveLifecycle,'unknown');
    assert.equal(projector.snapshot().lastReportedLifecycle?.value,'failed');
    assert.equal(projector.reconcile(snapshot(2,'failed',at(4))),'reconciled');
    assert.equal(projector.snapshot().effectiveLifecycle,'failed');
  }
  const late = new AgentLifecycleProjection(config);
  assert.equal(late.reconcile(snapshot(500,'completed')),'reconciled');
  assert.equal(late.snapshot().historyCoverage,'partial');
  assert.equal(late.snapshot().observedEventCount,0);
  assert.equal(late.snapshot().effectiveLifecycle,'completed'); // Explicit report, not absence.
});

test('bounded timeline retains latest 64 observed events; replay outside retention becomes uncertain, not double counted',()=>{
  const projector = new AgentLifecycleProjection(config);
  projector.ingest(start);
  for(let i=2;i<=LIFECYCLE_RETAINED_EVENTS+10;i++) assert.equal(projector.ingest(event(i,{kind:'step-finished',outcome:'succeeded'})),'applied');
  const before = projector.snapshot();
  assert.equal(before.events.length,LIFECYCLE_RETAINED_EVENTS);
  assert.equal(before.omittedRetainedEvents,10);
  assert.equal(before.observedEventCount,LIFECYCLE_RETAINED_EVENTS+10);
  assert.equal(before.counts.steps.succeeded,LIFECYCLE_RETAINED_EVENTS+9);
  assert.equal(projector.ingest(event(before.cursor,{kind:'step-finished',outcome:'succeeded'})),'duplicate');
  assert.equal(projector.ingest(start),'reconciliation-required');
  assert.equal(projector.snapshot().loss,'replay-conflict');
  assert.equal(projector.snapshot().observedEventCount,before.observedEventCount);
  assert.equal(projector.snapshot().events.length,LIFECYCLE_RETAINED_EVENTS);
});

test('invalid payloads, unbound identities, undeclared capabilities and numeric regressions fail closed without content disclosure',()=>{
  const invalid = [
    {...start,schemaVersion:2},{...start,prompt:'fixture private text'}, {...start,stream:{...config.stream,adapterVersion:'9.0.0'}},
    {...start,stream:{...config.stream,executionId:'EXECUTION-OTHER'}},{...start,stream:{...config.stream,adapter:'other'}},
    {...start,stream:{...config.stream,mode:'fixture'}},{...start,stream:{...config.stream,sessionId:'ses_raw'}},
    {...start,observedAt:'not a date'}, {...start,sequence:Number.MAX_SAFE_INTEGER+1}, {...start,sequence:0},
    {...start,event:{kind:'execution-interruption-ack'}},{...start,event:{kind:'execution-started',command:'example /tmp/private'}},
    event(1,{kind:'usage-observed',cumulative:{inputTokens:5}}),
    {...event(2,{kind:'usage-observed',cumulative:{inputTokens:5}}),event:{kind:'usage-observed',cumulative:{inputTokens:-1}}},
    {...event(2,{kind:'usage-observed',cumulative:{inputTokens:5}}),event:{kind:'usage-observed',cumulative:{inputTokens:5,outputTokens:undefined}}},
    {...event(2,{kind:'usage-observed',cumulative:{inputTokens:5}}),event:{kind:'usage-observed',cumulative:{reasoning:'example private'}}},
    {...event(2,{kind:'usage-observed',cumulative:{inputTokens:5}}),event:{kind:'usage-observed',cumulative:{}}}
  ];
  for(const bad of invalid) {
    const projector = new AgentLifecycleProjection(config);
    assert.equal(projector.ingest(bad),'reconciliation-required');
    const state = projector.snapshot();
    assert.equal(state.observation,'unknown');assert.equal(state.historyCoverage,'partial');assert.equal(state.observedEventCount,0);
    assert.deepEqual(state.events,[]);
    assert.doesNotMatch(JSON.stringify(state),/fixture private|example \/tmp|example private|ses_raw/);
  }
  const restricted = new AgentLifecycleProjection({...config,capabilities:['lifecycle']});
  restricted.ingest(start);
  assert.equal(restricted.ingest(event(2,{kind:'tool-finished',outcome:'succeeded'})),'reconciliation-required');
  assert.equal(restricted.snapshot().loss,'unsupported-kind');
  assert.equal(restricted.reconcile(snapshot(2,'running',at(2),{inputTokens:1})),'reconciliation-required');
  const usage = new AgentLifecycleProjection(config);usage.ingest(start);
  usage.ingest(event(2,{kind:'usage-observed',cumulative:{inputTokens:10}}));
  assert.equal(usage.ingest(event(3,{kind:'usage-observed',cumulative:{inputTokens:9}})),'reconciliation-required');
  assert.equal(usage.snapshot().cumulativeUsage.inputTokens?.value,10);
  assert.equal(usage.snapshot().loss,'usage-regression');
  assert.equal(usage.reconcile(snapshot(3,'running',at(3),{inputTokens:9})),'reconciliation-required');
  assert.equal(usage.reconcile(snapshot(3,'running',at(4),{inputTokens:11})),'reconciled');
  assert.equal(usage.snapshot().cumulativeUsage.inputTokens?.value,11);
  assert.equal(usage.reconcile({...snapshot(4),cumulative:undefined}),'reconciliation-required');
});

test('adapter portability and mode separation require explicit exact configured binding',()=>{
  assert.throws(()=>new AgentLifecycleProjection({...config,capabilities:['usage']}),/Invalid lifecycle projection binding/);
  assert.throws(()=>new AgentLifecycleProjection({...config,stream:{...config.stream,adapter:'fixture'}}),/Invalid lifecycle projection binding/);
  assert.throws(()=>new AgentLifecycleProjection({...config,stream:{...config.stream,adapterVersion:'some arbitrary version'}}),/Invalid lifecycle projection binding/);
  for(const adapter of ['acp','codex','opencode','fixture'] as const) {
    const fixture = {...config,stream:{...config.stream,adapter,adapterVersion:'1',mode:'fixture' as const}};
    const projector = new AgentLifecycleProjection(fixture);
    assert.equal(projector.ingest({...start,stream:fixture.stream}),'applied');
    assert.equal(projector.snapshot().stream.mode,'fixture');
    assert.equal(projector.snapshot().stream.adapter,adapter);
    assert.equal(projector.ingest(event(2,{kind:'execution-completed'})),'reconciliation-required');
    assert.equal(projector.snapshot().loss,'identity-mismatch');
    assert.equal(projector.snapshot().effectiveLifecycle,'unknown');
  }
});
