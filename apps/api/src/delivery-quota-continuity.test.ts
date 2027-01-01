import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildContextCheckpoint } from './delivery/context-checkpoint';
import { previewQuotaContinuity } from './delivery/quota-continuity';

const start = Date.UTC(2027, 0, 1, 0);
const hour = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const binding = { provider: 'openai-codex', accountId: 'ACCOUNT-DEMO', poolId: 'POOL-DEMO' };
const expected = { taskId: 'TASK-DEMO', revision: { algorithm: 'sha1', hash: 'a'.repeat(40) } };
const checkpoint = buildContextCheckpoint({
  schemaVersion: 1, ...expected, maxOutputBytes: 4096,
  objective: 'Retomar desde un punto validado.',
  requirements: [{ id: 'REQ-DEMO', text: 'Preservar pruebas completadas.' }],
  restrictions: [], decisions: [], evidence: [], failures: [], openQuestions: [],
  nextStep: { text: 'Continuar paso pendiente.', requirementIds: ['REQ-DEMO'], evidenceIds: [] },
});
const window = (usedPercent: number, windowDurationMins: number, reset: number) =>
  ({ usedPercent, windowDurationMins, resetsAt: reset / 1000 });
function codex(primary: number, secondary: number, options: {
  at?: number; pReset?: number; sReset?: number; partial?: boolean; blocked?: boolean; ordinary?: boolean;
} = {}) {
  const { at = start, pReset = start + hour, sReset = start + 2 * hour, partial, blocked = false, ordinary = true } = options;
  const limits = {
    limitId: 'documented-codex', spendControlReached: blocked, rateLimitReachedType: null,
    primary: window(primary, 60, pReset), secondary: window(secondary, 120, sReset),
  };
  return {
    ...binding, observedAt: iso(at), status: 'ok', retryAfterSeconds: null,
    payload: { ordinaryUsageAllowed: ordinary, ...(partial ? { rateLimits: limits } : { rateLimitsByLimitId: { [limits.limitId]: limits } }) },
  };
}
const request = (observations: unknown[], extras: Record<string, unknown> = {}) =>
  ({ schemaVersion: 1, binding, expected, observations, ...extras });
const initialHold = () => previewQuotaContinuity(request([codex(100, 91)], { checkpoint }), start).hold;

test('evaluates exact thresholds across every applicable window, without dispatch', () => {
  for (const [percent, action] of [[69, 'observe'], [70, 'warn'], [89, 'warn'], [90, 'checkpoint'], [99, 'checkpoint'], [100, 'pause']] as const) {
    const r = previewQuotaContinuity(request([codex(10, percent)]), start);
    assert.equal(r.action, action);
    assert.equal(r.modelCalls, 0);
    assert.equal(r.executionAuthorized, false);
    assert.equal(r.automaticSwitch, false);
    assert.equal(r.capacityVerified, false);
    assert.equal(r.hold?.windows.length ?? 0, percent >= 90 ? 1 : 0);
  }
});

test('unknown, stale, future, incomplete or conflicting data does not turn a pool green', () => {
  const otherPool = { ...codex(0, 0), poolId: 'POOL-OTHER' };
  for (const [rows, at] of [
    [[], start], [[otherPool], start], [[codex(0, 0)], start + 120_001],
    [[codex(0, 0)], start - 1], [[codex(0, 0), codex(10, 0)], start],
    [[codex(0, 0, { partial: true })], start], [[codex(0, 0, { ordinary: false })], start],
  ] as const) {
    const r = previewQuotaContinuity(request([...rows]), at);
    assert.ok(r.action === 'await-evidence' || r.action === 'pause');
    assert.equal(r.resumeCandidate, null);
  }
  assert.equal(previewQuotaContinuity(request([codex(100, 0, { partial: true })]), start).action, 'pause');
});

test('passing a reset, lowering usage in the same epoch or refreshing only one window cannot release a hold', () => {
  const hold = initialHold();
  assert.ok(hold);
  assert.equal(hold.windows.length, 2);
  for (const [rows, at] of [
    [[], start + 2 * hour],
    [[codex(0, 0, { at: start + 1000 })], start + 1000],
    [[codex(0, 25, { at: start + hour, pReset: start + 3 * hour })], start + hour],
    [[codex(0, 0, { at: start + 2 * hour - 1000, pReset: start + 3 * hour, sReset: start + 4 * hour })], start + 2 * hour],
  ] as const) {
    const r = previewQuotaContinuity(request([...rows], { hold, checkpoint }), at);
    assert.equal(r.action, 'pause');
    assert.deepEqual(r.hold, hold);
    assert.equal(r.resumeCandidate, null);
  }
});

test('complete post-reset matching windows and intact checkpoint produce a stable advisory resume reference', () => {
  const hold = initialHold();
  const at = start + 2 * hour;
  const postReset = codex(1, 75, { at, pReset: start + 3 * hour, sReset: start + 4 * hour });
  const missingCheckpoint = previewQuotaContinuity(request([postReset], { hold }), at);
  assert.equal(missingCheckpoint.action, 'checkpoint');
  assert.deepEqual(missingCheckpoint.hold, hold);
  assert.equal(missingCheckpoint.recheckNotBefore, iso(at));
  const r = previewQuotaContinuity(request([postReset], { hold, checkpoint }), at);
  assert.equal(r.action, 'resume-review');
  assert.deepEqual(r.hold, hold);
  assert.equal(r.resumeCandidate?.checkpointDigest, checkpoint.checkpointDigest);
  assert.match(r.resumeCandidate?.reference ?? '', /^[a-f0-9]{64}$/);
  assert.deepEqual(previewQuotaContinuity(request([postReset], { hold, checkpoint }), at + 1000).resumeCandidate, r.resumeCandidate);
  assert.doesNotMatch(JSON.stringify(r), /ACCOUNT-DEMO|POOL-DEMO|Continuar paso/);
});

test('a later snapshot may not omit a previously reported window, even one below checkpoint', () => {
  const hold = previewQuotaContinuity(request([codex(100, 25)], { checkpoint }), start).hold;
  assert.ok(hold);
  const at = start + hour;
  const next = codex(0, 0, { at, pReset: start + 3 * hour });
  assert.ok('rateLimitsByLimitId' in next.payload && next.payload.rateLimitsByLimitId);
  const buckets = next.payload.rateLimitsByLimitId;
  const id = 'documented-codex';
  const missing = { ...next, payload: { ...next.payload, rateLimitsByLimitId: {
    [id]: { ...buckets[id], secondary: null },
  } } };
  const r = previewQuotaContinuity(request([missing], { hold, checkpoint }), at);
  assert.equal(r.observationState, 'fresh-complete');
  assert.equal(r.action, 'pause');
  assert.equal(r.resumeCandidate, null);
});

test('synthetic rolling, weekly and monthly windows share one hold and the last critical reset', () => {
  const goBinding = { ...binding, provider: 'opencode-go' };
  const meter = (percent: number, reset: number) => ({ status: 'ok', percent, resetsAt: iso(reset) });
  const row = { ...goBinding, observedAt: iso(start), status: 'ok', retryAfterSeconds: null,
    payload: { usage: { rolling: meter(91, start + hour), weekly: meter(75, start + 2 * hour), monthly: meter(100, start + 3 * hour) } } };
  const r = previewQuotaContinuity(request([row], { binding: goBinding }), start);
  assert.equal(r.action, 'pause');
  assert.deepEqual(r.hold?.windows.map(value => value.kind).sort(), ['monthly', 'rolling']);
  assert.equal(r.hold?.coverage.length, 3);
  assert.equal(r.recheckNotBefore, iso(start + 3 * hour));
  assert.equal(r.executionAuthorized, false);
});

test('checkpoint can be bound after pausing; other tasks, pools, revisions and altered artifacts are rejected', () => {
  const hold = previewQuotaContinuity(request([codex(8, 100)]), start).hold;
  assert.ok(hold);
  const saved = previewQuotaContinuity(request([codex(8, 100)], { hold, checkpoint }), start).hold;
  assert.equal(saved?.checkpointDigest, checkpoint.checkpointDigest);
  for (const extras of [
    { binding: { ...binding, poolId: 'POOL-OTHER' }, hold: saved },
    { expected: { ...expected, taskId: 'TASK-DIFFERENT' }, hold: saved },
    { expected: { ...expected, revision: { ...expected.revision, hash: 'b'.repeat(40) } }, hold: saved },
    { hold: saved, checkpoint: { ...checkpoint, objective: 'Alterado' } },
    { hold: { ...saved, windows: [] } },
    { hold: saved, checkpoint: buildContextCheckpoint({ ...expected, schemaVersion: 1, maxOutputBytes: 4096,
      objective: 'Otro objetivo.', requirements: checkpoint.requirements, restrictions: [], decisions: [], evidence: [], failures: [],
      openQuestions: [], nextStep: checkpoint.nextStep }) },
    { binding: { ...binding, provider: 'openai-api' } },
    { model: 'gpt-demo' },
  ]) assert.throws(() => previewQuotaContinuity(request([], extras), start), /Invalid quota continuity input/);
});

test('a later blocking window is retained; provider spend block without a proven reset is never released by the clock', () => {
  const at = start + hour;
  const hold = previewQuotaContinuity(request([codex(95, 10)], { checkpoint }), start).hold;
  const blocked = previewQuotaContinuity(request([codex(0, 100, { at, pReset: start + 3 * hour })], { hold, checkpoint }), at);
  assert.equal(blocked.action, 'pause');
  assert.equal(blocked.hold?.windows.length, 2);
  const providerBlock = previewQuotaContinuity(request([codex(12, 14, { blocked: true })], { checkpoint }), start);
  assert.equal(providerBlock.action, 'pause');
  assert.equal(providerBlock.hold?.operatorRequired, true);
  const later = previewQuotaContinuity(request([codex(0, 0, { at, pReset: start + 3 * hour })], { hold: providerBlock.hold, checkpoint }), at);
  assert.equal(later.action, 'pause');
  assert.equal(later.resumeCandidate, null);
});

test('CLI is bounded read-only and rejects execute or payment/model flags', () => {
  const cli = join(__dirname, 'delivery-cli.ts');
  const run = (input: string, ...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', cli, 'quota-continuity-preview', ...args], { input, encoding: 'utf8' });
  const result = run(JSON.stringify(request([])));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).action, 'await-evidence');
  assert.notEqual(run('{}', '--execute').status, 0);
  assert.notEqual(run('{}', '--model', 'gpt-demo').status, 0);
  assert.notEqual(run('{"schemaVersion":1,"schemaVersion":1}').status, 0);
});
