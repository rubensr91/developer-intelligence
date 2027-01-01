import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { projectLinkedEvaluation, recordLinkedEvaluation, linkedEvaluationView, recordNativeTapObservation, nativeTapObservationView } from './delivery/context-gateway-observation';
import { nativeTapSummary } from './delivery/context-gateway-output';
import { test } from 'node:test';
import { evaluateGatewayAttempts, selectGatewayRoute, type GatewayEvaluationInput } from './delivery/context-gateway-evaluation';
import { catalogFixture } from './delivery/catalog-fixtures';
import { newExecution, reduceExecution } from './delivery/execution';
import { metricSourceKey, projectExplicitUsage, projectTaskMetricsImport, sealUsageSnapshot } from './delivery/metrics';

const digest = (n: number) => n.toString(16).padStart(64, '0');
const time = (n: number) => new Date(n * 1000).toISOString();
const evidence = (n: number) => ({ reference: `REF-${n}`, digest: digest(n) });

function fixture(): GatewayEvaluationInput {
  const binding = { taskId: 'TASK-ONE', base: { algorithm: 'sha1' as const, hash: 'a'.repeat(40) },
    specDigest: digest(1), policyDigest: digest(2), criteriaDigest: digest(3),
    windowDigest: digest(4), environmentDigest: digest(5) };
  const attempt = (n: number, outcome: 'failed' | 'completed' | 'cancelled') => ({
    attemptId: `ATTEMPT-${n}`, observationId: `OBS-${n}`, startedAt: time(n), finishedAt: time(n + 1), outcome,
    rework: 'not-observed' as const, compaction: 'not-observed' as const, evidence: evidence(n),
    measurements: [{ id: 'attempt-wall' as const, unit: 'ms' as const, coverage: 'complete' as const, observedLower: '1000' },
      { id: 'total-tokens' as const, unit: 'tokens' as const, coverage: 'unknown' as const, observedLower: null }],
  });
  const quality = (n: number) => ({
    recovered: ['GOLD-LINE'], escapes: 0, tests: { result: 'pass' as const, evidence: evidence(n + 50) },
    qa: { result: 'pass' as const, evidence: evidence(n + 60) },
  });
  const transport = (n: number, gatewayCalls: number) => ({
    promptBytes: 10, catalogBytes: 100, initializationBytes: 20, requestBytes: 40, responseBytes: n,
    toolCalls: 2, gatewayCalls, rereads: 1, toolFailures: 0, toolWallMs: 21,
  });
  return {
    schemaVersion: 1, kind: 'offline-fixture', mode: 'gateway-used',
    comparison: { schemaVersion: 1, selection: { streamId: 'native', candidateStrategy: 'context-selective',
      dimensions: [{ id: 'attempt-wall', unit: 'ms' }, { id: 'total-tokens', unit: 'tokens' }] },
    pairs: [{ pairId: 'PAIR-ONE',
      baseline: { binding, runId: 'RUN-N', streamId: 'native', strategy: 'baseline', attemptCoverage: 'complete',
        acceptance: { outcome: 'accepted', criteriaDigest: digest(3), evidence: evidence(20) },
        attempts: [attempt(10, 'failed'), attempt(11, 'completed')] },
      candidate: { binding: { ...binding, base: { ...binding.base } }, runId: 'RUN-G', streamId: 'native', strategy: 'context-selective', attemptCoverage: 'complete',
        acceptance: { outcome: 'accepted', criteriaDigest: digest(3), evidence: evidence(21) },
        attempts: [attempt(12, 'cancelled'), attempt(13, 'completed')] },
    }] },
    oracles: [{ pairId: 'PAIR-ONE', required: ['GOLD-LINE'] }],
    attempts: [10, 11, 12, 13].map(n => ({
      attemptId: `ATTEMPT-${n}`, observationId: `OBS-${n}`, usageEvidence: null,
      quality: n % 2 ? quality(n) : null, transport: transport(n * 10, n >= 12 ? 1 : 0),
    })),
  };
}

test('attempt report includes failed/cancelled overhead, exact task totals and independent units', () => {
  const r = evaluateGatewayAttempts(fixture());
  assert.equal(r.provider.comparison.status, 'observed-only');
  assert.equal(r.provider.comparison.baseline?.failed, 1);
  assert.equal(r.provider.comparison.candidate?.cancelled, 1);
  assert.equal(r.provider.comparison.dimensions[1].delta, null);
  assert.equal(r.tasks[0].baseline.totals?.totalBytes, 550);
  assert.equal(r.tasks[0].candidate.totals?.totalBytes, 590);
  assert.equal(r.tasks[0].candidate.totals?.rereads, 2);
  assert.deepEqual(r.byteComparison?.candidatePerAcceptedTask, { numerator: '590', denominator: '1' });
  assert.equal(r.tasks[0].baseline.attempts[1].quality?.mandatoryHits, 1);
  assert.equal(r.independentAcceptanceVerified, false);
  assert.equal(r.executionAuthorized, false);
});

test('unknown telemetry or incomplete attempts suppress byte savings, not attempt history', () => {
  const input = fixture();
  input.attempts[0].transport = null;
  const r = evaluateGatewayAttempts(input);
  assert.equal(r.tasks[0].baseline.attempts.length, 2);
  assert.equal(r.tasks[0].baseline.totals, null);
  assert.equal(r.byteComparison, null);
  const partial = fixture();
  partial.comparison.pairs[0].candidate.attemptCoverage = 'partial';
  assert.equal(evaluateGatewayAttempts(partial).byteComparison, null);
});

test('refuses missing, duplicate and detached observations and acceptance without gates', () => {
  const detached = fixture();
  detached.attempts[0].observationId = 'OBS-OTHER';
  assert.throws(() => evaluateGatewayAttempts(detached));
  const duplicate = fixture();
  duplicate.attempts[2] = duplicate.attempts[0];
  assert.throws(() => evaluateGatewayAttempts(duplicate));
  const untested = fixture();
  untested.attempts[3].quality!.tests = { result: 'unknown', evidence: null };
  assert.throws(() => evaluateGatewayAttempts(untested));
  const wrongGold = fixture();
  wrongGold.attempts[3].quality!.recovered = [];
  assert.throws(() => evaluateGatewayAttempts(wrongGold));
  const escapes = fixture();
  escapes.attempts[3].quality!.escapes = 1;
  assert.throws(() => evaluateGatewayAttempts(escapes));
});

test('provider values need a unique attempt-scoped receipt; fixtures and task totals cannot supply one', () => {
  const input = fixture();
  input.comparison.pairs[0].baseline.attempts[0].measurements[1] =
    { id: 'total-tokens', unit: 'tokens', observedLower: '123', coverage: 'complete' };
  assert.throws(() => evaluateGatewayAttempts(input));
  input.kind = 'host-observation';
  assert.throws(() => evaluateGatewayAttempts(input));
  input.attempts[0].usageEvidence = { scope: 'attempt', evidence: evidence(100) };
  const result = evaluateGatewayAttempts(input);
  assert.equal(result.provider.comparison.dimensions[1].baseline?.knownLowerTotal, '123');
  assert.equal(result.provider.comparison.dimensions[1].perAcceptedTaskDelta, null);
  const aggregate = { ...input, attempts: input.attempts.map((a, i) =>
    i ? a : { ...a, usageEvidence: { ...a.usageEvidence, scope: 'task' } }) };
  assert.throws(() => evaluateGatewayAttempts(aggregate));
  input.comparison.pairs[0].baseline.attempts[1].measurements[1] =
    { id: 'total-tokens', unit: 'tokens', observedLower: '122', coverage: 'complete' };
  input.attempts[1].usageEvidence = input.attempts[0].usageEvidence;
  assert.throws(() => evaluateGatewayAttempts(input));
});

test('#186 attempt snapshots retain partial coverage and never combine independent streams', () => {
  const input = fixture();
  input.kind = 'host-observation';
  const pair = input.comparison.pairs[0];
  const { bundle } = catalogFixture('backend');
  let state = newExecution(bundle);
  const b = state.binding;
  const add = (data: Record<string, unknown>) => {
    const sequence = state.stateVersion + 1;
    state = reduceExecution(state, { schemaVersion: 1, id: `EVENT-${sequence}`, taskId: b.taskId, projectId: b.projectId,
      specDigest: b.specDigest, planDigest: b.planDigest, policyDigest: b.policyDigest,
      sequence, expectedStateVersion: state.stateVersion, previousEventDigest: state.lastEventDigest,
      at: time(sequence), actorId: 'ACTOR-3', channel: 'local-operator', ...data });
  };
  add({ kind: 'approve-plan', approvalId: 'APPROVAL-1', approvalDigest: digest(30) });
  add({ kind: 'reserve-attempt', runId: 'RUN-N', attempt: 1, reservationRef: 'REF-RESERVE',
    dispatchAuthorizationRef: 'REF-AUTH', implementerActorId: 'ACTOR-0' });
  add({ kind: 'dispatch-manual', runId: 'RUN-N', reservationRef: 'REF-RESERVE' });
  for (const arm of [pair.baseline, pair.candidate])
    Object.assign(arm.binding, { taskId: b.taskId, specDigest: b.specDigest, policyDigest: b.policyDigest });
  const attempt = pair.baseline.attempts[0];
  const metric = (n: number | null) => ({ knownSubtotal: n, observedValue: n,
    knownObservations: n === null ? 0 : 1, missingObservations: n === null ? 1 : 0 });
  const stream = (id: string, total: number) => ({
    id, byModel: [], observations: 1,
    tokens: { uncachedInput: metric(null), cacheRead: metric(null), cacheWrite: metric(null),
      outputIncludingReasoning: metric(null), reasoningIncludedInOutput: metric(null),
      totalExcludingDoubleCount: metric(total) },
    money: { currency: 'USD' as const, estimatedCost: metric(null), listPrice: metric(null),
      balanceCharge: metric(0.000021), allowanceConsumption: metric(null) },
  });
  const source = { adapter: { id: 'fixture-adapter', version: 1 }, instanceId: 'SOURCE-FIXTURE', sourceObservationId: digest(99) };
  const sourceKey = metricSourceKey(source);
  const streams = [stream('native', 123), stream('go', 999)];
  const times = { startedAt: attempt.startedAt, finishedAt: attempt.finishedAt, durationMs: 1000, outcome: 'failed' as const };
  const observation = { ...source, ...times, observedScope: 'attempt', streams };
  const binding = { taskId: b.taskId, projectId: b.projectId, specDigest: b.specDigest, policyDigest: b.policyDigest,
    planDigest: b.planDigest, runId: 'RUN-N', attempt: 1, phase: 'implement', actorId: null, roleId: null,
    bindingRef: 'REF-SNAPSHOT', confirmedAt: time(15), scope: 'attempt', sourceKey };
  const snapshot = sealUsageSnapshot(projectExplicitUsage(observation, binding, state), 1, null, time(16));
  input.comparison.selection.dimensions.push({ id: 'balance-charge', unit: 'microUSD' });
  for (const arm of [pair.baseline, pair.candidate])
    for (const a of arm.attempts)
      a.measurements.push({ id: 'balance-charge', unit: 'microUSD', coverage: 'unknown', observedLower: null });
  const declaration = { attemptNumber: 1, planDigest: b.planDigest, history: [snapshot] as unknown[] };
  input.attempts[0].usageEvidence = { scope: 'attempt', evidence: { reference: 'REF-SNAPSHOT', digest: snapshot.snapshotDigest },
    snapshot: declaration };
  const result = evaluateGatewayAttempts(input);
  assert.equal(result.tasks[0].baseline.attempts[0].measurements[1].coverage, 'partial');
  assert.equal(result.provider.comparison.dimensions[1].baseline?.knownLowerTotal, '123');
  assert.equal(result.provider.comparison.dimensions[2].baseline?.knownLowerTotal, '21');
  assert.equal(result.provider.comparison.dimensions[2].baselinePerAcceptedTask, null);
  assert.equal(result.sourceAttributionVerified, false);
  assert.equal(result.independentAcceptanceVerified, false);
  assert.equal(result.tasks[0].baseline.attempts[0].usageEvidence?.basis, 'metrics-186-partial');
  const projected=projectLinkedEvaluation(input,time(100))!;
  assert.equal(projected.baseline?.linkedPartialAttempts,1);
  assert.equal(projected.candidate?.linkedPartialAttempts,0);
  assert.equal(projected.observedTokens,null);
  assert.equal(projected.actualCost,null);
  assert.doesNotMatch(JSON.stringify(result), /fixture-adapter|"history"/);
  for (const [field, value] of [
    ['taskId', 'TASK-OTHER'], ['specDigest', digest(70)], ['policyDigest', digest(71)],
  ] as const) {
    const baselineBefore = pair.baseline.binding[field];
    const candidateBefore = pair.candidate.binding[field];
    // Keep the paired arms consistent so the receipt binding, not merely
    // dissimilar comparison arms, is what causes rejection.
    Object.assign(pair.baseline.binding, { [field]: value });
    Object.assign(pair.candidate.binding, { [field]: value });
    assert.throws(() => evaluateGatewayAttempts(input), /Invalid gateway evaluation input/);
    Object.assign(pair.baseline.binding, { [field]: baselineBefore });
    Object.assign(pair.candidate.binding, { [field]: candidateBefore });
  }
  const startedAt = attempt.startedAt;
  attempt.startedAt = time(9);
  assert.throws(() => evaluateGatewayAttempts(input));
  attempt.startedAt = startedAt;
  declaration.planDigest = digest(72);
  assert.throws(() => evaluateGatewayAttempts(input));
  declaration.planDigest = b.planDigest;
  input.attempts[0].usageEvidence.evidence.reference = 'REF-OTHER';
  assert.throws(() => evaluateGatewayAttempts(input));
  input.attempts[0].usageEvidence.evidence.reference = 'REF-SNAPSHOT';
  input.attempts[0].usageEvidence.evidence.digest = digest(73);
  assert.throws(() => evaluateGatewayAttempts(input));
  input.attempts[0].usageEvidence.evidence.digest = snapshot.snapshotDigest;
  pair.baseline.streamId = 'go';
  assert.equal(evaluateGatewayAttempts(input).provider.comparison.status, 'not-comparable');
  pair.baseline.streamId = 'native';
  declaration.attemptNumber = 2;
  assert.throws(() => evaluateGatewayAttempts(input));
  declaration.attemptNumber = 1;
  const imported = projectTaskMetricsImport({
    schemaVersion: 1, adapter: source.adapter, coverage: 'partial', omittedEvents: 0,
    tasks: [{ taskId: digest(99), ...times, streams, usageCoverage: 'partial' }],
  }, source.instanceId, [], time(16));
  const aggregate = sealUsageSnapshot(imported.drafts[0], 1, null, time(16));
  declaration.history = [aggregate];
  input.attempts[0].usageEvidence.evidence.digest = aggregate.snapshotDigest;
  assert.throws(() => evaluateGatewayAttempts(input));
});

test('host bytes and elapsed time never create provider token or cost attribution', () => {
  const input = fixture();
  input.kind = 'host-observation';
  const result = evaluateGatewayAttempts(input);
  for (const arm of [result.tasks[0].baseline, result.tasks[0].candidate]) {
    for (const attempt of arm.attempts) {
      assert.equal(attempt.usageEvidence, null);
      assert.equal(attempt.measurements.find(m => m.id === 'total-tokens')?.observedLower, null);
      assert.equal(attempt.measurements.find(m => m.id === 'total-tokens')?.coverage, 'unknown');
      assert.ok(attempt.estimatedInputTokens !== null);
    }
  }
  assert.equal(result.sourceAttributionVerified, false);
  assert.equal(result.independentAcceptanceVerified, false);
  assert.equal(result.provider.comparison.dimensions.find(d => d.id === 'total-tokens')?.perAcceptedTaskDelta, null);
  assert.equal(result.executionAuthorized, false);
});

test('unused mode tracks idle overhead but rejects invocation and incompatible comparisons', () => {
  const input = fixture();
  input.mode = 'gateway-enabled-unused';
  assert.throws(() => evaluateGatewayAttempts(input));
  for (const a of input.attempts) a.transport!.gatewayCalls = 0;
  assert.equal(evaluateGatewayAttempts(input).mode, 'gateway-enabled-unused');
  input.comparison.pairs[0].candidate.streamId = 'go';
  assert.equal(evaluateGatewayAttempts(input).byteComparison, null);
});

test('selective route requires matched byte evidence and explicit grant and favors known ranges', () => {
  const large = { task: 'large-output' as const, grant: 'output' as const, nativeTotalBytes: 10_000,
    gatewayTotalBytes: 5000, mandatoryEvidencePreserved: true };
  assert.equal(selectGatewayRoute(large).route, 'gateway-output');
  assert.equal(selectGatewayRoute({ ...large, task: 'small-or-known-range' }).route, 'native');
  assert.equal(selectGatewayRoute({ ...large, grant: 'none' }).route, 'native');
  assert.equal(selectGatewayRoute({ ...large, mandatoryEvidencePreserved: false }).route, 'native');
  assert.equal(selectGatewayRoute({ ...large, gatewayTotalBytes: 7001 }).route, 'native');
  assert.equal(selectGatewayRoute({ ...large, gatewayTotalBytes: 7000 }).route, 'gateway-output');
  assert.equal(selectGatewayRoute({ ...large, gatewayTotalBytes: null }).route, 'native');
  assert.equal(selectGatewayRoute({ ...large, task: 'large-source', grant: 'source' }).route, 'gateway-search-slice');
  assert.equal(selectGatewayRoute(large).executionAuthorized, false);
});

test('CLI reports via stdin and does not echo invalid content', () => {
  const run = (command: string, input: unknown) => spawnSync(process.execPath,
    ['--import', 'tsx', join(__dirname, 'delivery-cli.ts'), command], { input: JSON.stringify(input), encoding: 'utf8' });
  const evaluation = run('gateway-evaluation', fixture());
  assert.equal(evaluation.status, 0, evaluation.stderr);
  assert.equal(JSON.parse(evaluation.stdout).byteComparison.baselinePerAcceptedTask.numerator, '550');
  const invalid = run('gateway-evaluation', { ...fixture(), prompt: 'private-marker' });
  assert.notEqual(invalid.status, 0);
  assert.doesNotMatch(invalid.stdout + invalid.stderr, /private-marker/);
  const policy = run('gateway-route', { task: 'large-source', grant: 'none', nativeTotalBytes: null,
    gatewayTotalBytes: null, mandatoryEvidencePreserved: null });
  assert.equal(policy.status, 0, policy.stderr);
  assert.equal(JSON.parse(policy.stdout).route, 'native');
});

test('linked projection drops private evidence, refuses fixtures and suppresses incomparable or incomplete representation', () => {
  const input = fixture();
  assert.equal(projectLinkedEvaluation(input,time(100)),null);
  input.kind = 'host-observation';
  const p = projectLinkedEvaluation(input,time(100))!;
  assert.equal(p.status,'observed-only');
  assert.equal(p.baseline?.representation?.totalBytes,550);
  assert.equal(p.candidate?.representation?.totalBytes,590);
  assert.equal(p.candidate?.representation?.catalogBytes,200);
  assert.equal(p.candidate?.representation?.rereads,2);
  assert.equal(p.baseline?.nonCompleted,1);
  assert.equal(p.candidate?.accepted,1);
  assert.equal(p.observedTokens,null); assert.equal(p.actualCost,null);
  assert.equal(p.independentAcceptanceVerified,false);
  assert.equal(p.baseline?.linkedPartialAttempts,0);
  assert.doesNotMatch(JSON.stringify(p),/TASK-ONE|PAIR-ONE|RUN-G|ATTEMPT-|REF-|GOLD-|digest|receipt|native"/);
  assert.ok(Buffer.byteLength(JSON.stringify(p))<=1024);
  const incomplete=structuredClone(input); incomplete.attempts[0].transport=null;
  assert.equal(projectLinkedEvaluation(incomplete,time(100))?.baseline?.representation,null);
  const mismatch=structuredClone(input); mismatch.comparison.pairs[0].candidate.binding.windowDigest=digest(99);
  const blocked=projectLinkedEvaluation(mismatch,time(100))!;
  assert.equal(blocked.status,'not-comparable');assert.equal(blocked.baseline,null);assert.equal(blocked.candidate,null);
  const regression=structuredClone(input);
  regression.comparison.pairs[0].candidate.acceptance.outcome='not-accepted';
  assert.equal(projectLinkedEvaluation(regression,time(100))?.qualityRegression,true);
  assert.equal(projectLinkedEvaluation(regression,time(100))?.candidate?.representation,null);
});
test('linked and native metadata coexist without rewriting each other; explicit CLI refuses fixture, foreign and stale evidence',t=>{
  const parent=mkdtempSync(join(tmpdir(),'di-linked-evaluation-'));
  const dir=join(parent,'observations');mkdirSync(dir,{mode:0o700});
  t.after(()=>rmSync(parent,{recursive:true,force:true}));
  const cli=(input:unknown,args:string[])=>spawnSync(process.execPath,['--import','tsx',join(__dirname,'delivery-cli.ts'),...args],{
    env:{...process.env,DI_NATIVE_TAP_OBSERVATION_DIR:dir},encoding:'utf8',input:JSON.stringify(input),timeout:10000});
  assert.equal(recordLinkedEvaluation(dir,[],fixture()),'fixture-refused');
  const synthetic=cli(fixture(),['gateway-evaluation-observe','--execute']);
  assert.equal(synthetic.status,1); assert.match(synthetic.stdout,/"fixture-refused"/);
  assert.deepEqual(readdirSync(dir),[]);
  const input=fixture();input.kind='host-observation';
  assert.notEqual(cli(input,['gateway-evaluation-observe']).status,0);
  assert.deepEqual(readdirSync(dir),[]);
  const native=nativeTapSummary(Buffer.from('TAP version 13\nok 1 - case\n1..1\n# tests 1\n# pass 1\n# fail 0\n'));
  assert.equal(recordNativeTapObservation(dir,[],native),'recorded');
  const nativeFile=join(dir,'native-tap-observation.json'),first=readFileSync(nativeFile);
  const result=cli(input,['gateway-evaluation-observe','--execute']);
  assert.equal(result.status,0); assert.match(result.stdout,/"recorded"/);
  assert.deepEqual(readFileSync(nativeFile),first);
  const view=linkedEvaluationView(dir,true,[]);
  assert.equal(view.status,'observed');assert.equal(view.observation?.baseline?.representation?.totalBytes,550);
  assert.equal(view.observation?.observedTokens,null);
  assert.equal(linkedEvaluationView(dir,false,[]).status,'remote-disabled');
  assert.equal(linkedEvaluationView(dir,true,[dir]).status,'unavailable');
  assert.equal(linkedEvaluationView(dir,true,[],Date.parse(view.observation!.observedAt)+120001).status,'stale');
  const file=join(dir,'linked-evaluation-observation.json'),saved=readFileSync(file);
  assert.equal(recordNativeTapObservation(dir,[],native),'recorded');
  assert.deepEqual(readFileSync(file),saved);
  assert.equal(nativeTapObservationView(dir,true,[]).status,'observed');
  writeFileSync(join(dir,'foreign.json'),'{}',{mode:0o600});
  assert.equal(recordLinkedEvaluation(dir,[],input),'unavailable');
  assert.deepEqual(readFileSync(file),saved);
  rmSync(join(dir,'foreign.json'));
  writeFileSync(file,'{}',{mode:0o600});
  assert.equal(recordNativeTapObservation(dir,[],native),'unavailable');
  assert.equal(linkedEvaluationView(dir,true,[]).status,'unavailable');
});
