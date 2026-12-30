import { test } from 'node:test';
import assert from 'node:assert/strict';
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
      measurements: [{ id: 'list-price', unit: 'microUSD', observedLower: value, coverage: 'complete' }],
    })),
  };
}
function fixture(): PairedComparisonInputV1 {
  return { schemaVersion: 1, selection: { streamId: 'native', candidateStrategy: 'context-selective',
    dimensions: [{ id: 'list-price', unit: 'microUSD' }] },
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
