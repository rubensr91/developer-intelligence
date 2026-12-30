import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { dogfoodComparison } from './delivery/dogfood-comparison';
import type { PairedComparisonInputV1 } from './delivery/paired-comparison';

const hash = (n: number) => n.toString(16).padStart(64, '0');
const time = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();
type Arm = PairedComparisonInputV1['pairs'][number]['baseline'];
function arm(n: number, strategy: Arm['strategy'], values: string[]): Arm {
  return {
    runId: 'RUN-' + n, strategy, streamId: 'native', attemptCoverage: 'complete',
    binding: { taskId: 'TASK-A', base: { algorithm: 'sha1', hash: 'a'.repeat(40) }, specDigest: hash(1),
      policyDigest: hash(2), criteriaDigest: hash(3), windowDigest: hash(4), environmentDigest: hash(5) },
    acceptance: { outcome: 'accepted', criteriaDigest: hash(3), evidence: { reference: 'REF-GATE-' + n, digest: hash(200 + n) } },
    attempts: values.map((value, i) => ({
      attemptId: 'ATTEMPT-' + n + '-' + i, observationId: 'OBS-' + n + '-' + i,
      startedAt: time(n * 10 + i), finishedAt: time(n * 10 + i + 1),
      outcome: i ? 'failed' : 'completed', rework: 'not-observed', compaction: 'not-observed',
      evidence: { reference: 'REF-ATTEMPT-' + n + '-' + i, digest: hash(100 + n * 10 + i) },
      measurements: [{ id: 'list-price', unit: 'microUSD', observedLower: value, coverage: 'complete' },
        { id: 'attempt-wall', unit: 'ms', observedLower: '1000', coverage: 'complete' }],
    })),
  };
}
function fixture(): PairedComparisonInputV1 {
  return { schemaVersion: 1, selection: { streamId: 'native', candidateStrategy: 'context-selective',
    dimensions: [{ id: 'list-price', unit: 'microUSD' }, { id: 'attempt-wall', unit: 'ms' }] },
  pairs: [{ pairId: 'PAIR-1', baseline: arm(1, 'baseline', ['30', '10']), candidate: arm(2, 'context-selective', ['20']) }] };
}

test('paired report counts failed attempts and supplies exact distribution per declared accepted task', () => {
  const result = dogfoodComparison(fixture());
  assert.equal(result.comparison.status, 'compared');
  assert.equal(result.comparison.baseline?.failed, 1);
  assert.equal(result.distributions[0].baseline.n, 1);
  assert.deepEqual(result.distributions[0].baseline.median, { numerator: '40', denominator: '1' });
  assert.equal(result.distributions[0].baseline.min, '40');
  assert.equal(result.distributions[0].candidate.max, '20');
  assert.equal(result.recommendation.action, 'maintain');
  assert.equal(result.independentAcceptanceVerified, false);
  assert.equal(result.causalInference, false);
});

test('regression, incomplete observations, mismatched streams and zero denominators fail closed', () => {
  const regression = fixture();
  regression.pairs[0].candidate.acceptance.outcome = 'not-accepted';
  const bad = dogfoodComparison(regression);
  assert.equal(bad.recommendation.action, 'disable');
  assert.equal(bad.distributions[0].candidate.n, 0);
  assert.equal(bad.distributions[0].candidate.median, null);
  const partial = fixture();
  partial.pairs[0].candidate.attempts[0].measurements[0].coverage = 'partial';
  assert.equal(dogfoodComparison(partial).recommendation.action, 'insufficient-evidence');
  const mismatch = fixture();
  mismatch.pairs[0].candidate.streamId = 'go';
  const blocked = dogfoodComparison(mismatch);
  assert.equal(blocked.comparison.status, 'not-comparable');
  assert.equal(blocked.recommendation.action, 'insufficient-evidence');
  assert.equal(blocked.distributions.length, 0);
});

test('even-sized medians remain exact and missing time prevents a maintain recommendation', () => {
  const f = fixture();
  const baseline = arm(3, 'baseline', ['5']);
  const candidate = arm(4, 'context-selective', ['3']);
  baseline.binding.taskId = 'TASK-B';
  candidate.binding.taskId = 'TASK-B';
  f.pairs.push({ pairId: 'PAIR-2', baseline, candidate });
  const result = dogfoodComparison(f);
  assert.deepEqual(result.distributions[0].baseline.median, { numerator: '45', denominator: '2' });
  assert.equal(result.distributions[0].baseline.denominator, 2);
  const missingTime = fixture();
  missingTime.selection.dimensions.pop();
  for (const a of [missingTime.pairs[0].baseline, missingTime.pairs[0].candidate])
    for (const attempt of a.attempts) attempt.measurements.pop();
  assert.equal(dogfoodComparison(missingTime).recommendation.action, 'insufficient-evidence');
});

test('one quality regression cannot be hidden by acceptance on a different pair', () => {
  const f = fixture();
  f.pairs[0].candidate.acceptance.outcome = 'not-accepted';
  const baseline = arm(3, 'baseline', ['5']);
  const candidate = arm(4, 'context-selective', ['3']);
  baseline.binding.taskId = 'TASK-B';
  candidate.binding.taskId = 'TASK-B';
  baseline.acceptance.outcome = 'not-accepted';
  f.pairs.push({ pairId: 'PAIR-2', baseline, candidate });
  assert.equal(dogfoodComparison(f).recommendation.action, 'disable');
});

test('CLI computes only explicit input and rejects extra private content without echo', () => {
  const run = (input: unknown) => spawnSync(process.execPath, ['--import', 'tsx', join(__dirname, 'delivery-cli.ts'), 'dogfood-comparison'],
    { input: JSON.stringify(input), encoding: 'utf8' });
  const ok = run(fixture());
  assert.equal(ok.status, 0);
  assert.equal(JSON.parse(ok.stdout).recommendation.action, 'maintain');
  const invalid = run({ ...fixture(), prompt: 'private-marker' });
  assert.notEqual(invalid.status, 0);
  assert.doesNotMatch(invalid.stderr + invalid.stdout, /private-marker/);
});
