import test from 'node:test';
import assert from 'node:assert/strict';
import { recommendModel, type ModelCandidate, type ModelRecommendationInput } from './delivery/model-recommendation';

const now = 1_000_000;
const model = (modelId: string, rate: number, patch: Partial<ModelCandidate> = {}): ModelCandidate => ({
  modelId, capabilities: ['text', 'coding'],
  pricing: { kind: 'flat-uncached-text', inputMicroUsdPerMillion: rate, outputMicroUsdPerMillion: rate },
  quality: { evaluationId: 'offline-v1', taskClass: 'refactor', observedAtMs: now - 1, passed: 9, samples: 10 },
  ...patch,
});
function fixture(models: readonly ModelCandidate[]): ModelRecommendationInput {
  return {
    asOfMs: now,
    task: {
      taskClass: 'refactor', requiredCapabilities: ['coding'], estimatedInputTokens: 1000, estimatedOutputTokens: 500,
      maxListCostMicroUsd: 3000, evaluationId: 'offline-v1', minSamples: 10, minPassRateBps: 9000,
      maxPriceAgeMs: 1000, maxEvidenceAgeMs: 1000,
    },
    priceSnapshot: { version: 'fixture-v1', effectiveAtMs: now - 1, currency: 'USD', models },
  };
}

test('recommends cheapest comparable model, excluding incapable, expensive or below-quality alternatives', () => {
  const belowQuality = model('below', 100, { quality: { ...model('x', 1).quality!, passed: 8 } });
  const result = recommendModel(fixture([
    model('costly', 9_000_000), model('good', 1_000_000), model('cheap', 500_000),
    model('incapable', 1, { capabilities: ['text'], pricing: null }), belowQuality,
  ]));
  assert.equal(result.status, 'recommend');
  if (result.status !== 'recommend') return assert.fail();
  assert.equal(result.recommended.modelId, 'cheap');
  assert.equal(result.recommended.estimatedListCostMicroUsd, 750);
  assert.deepEqual(result.recommended.observedQuality, { passed: 9, samples: 10 });
  assert.equal(result.snapshotVersion, 'fixture-v1');
  assert.equal(result.effectiveAtMs, now - 1);
  assert.deepEqual(result.candidates.filter(c => c.status !== 'eligible').map(c => [c.modelId, c.reason]), [
    ['below', 'quality-below-minimum'], ['costly', 'budget-exceeded'], ['incapable', 'capability-missing'],
  ]);
  assert.equal(result.chargeMicroUsd, null);
  assert.equal(result.allowanceMicroUsd, null);
  assert.equal(result.executionAuthorized, false);
  assert.equal(result.automaticSwitch, false);
});

test('missing, future, stale and non-USD price snapshot abstain explicitly', () => {
  const input = fixture([model('a', 1)]);
  for (const [snapshot, reason] of [
    [null, 'price-snapshot-unknown'],
    [{ ...input.priceSnapshot!, effectiveAtMs: now + 1 }, 'price-snapshot-stale'],
    [{ ...input.priceSnapshot!, effectiveAtMs: now - 1001 }, 'price-snapshot-stale'],
    [{ ...input.priceSnapshot!, currency: 'EUR' }, 'price-snapshot-incomparable'],
  ] as const) {
    const result = recommendModel({ ...input, priceSnapshot: snapshot });
    assert.equal(result.status, 'abstain');
    assert.equal(result.reason, reason);
    assert.deepEqual(result.candidates, []);
  }
});

test('unknown or incomparable competitor blocks a recommendation, despite known eligible options', () => {
  const base = model('a', 100);
  const variants = [
    [model('b', 1, { capabilities: null }), 'capabilities-unknown'],
    [model('b', 1, { pricing: null }), 'price-unknown'],
    [model('b', 1, { pricing: { ...base.pricing!, kind: 'subscription' } }), 'price-incomparable'],
    [model('b', 1, { pricing: { ...base.pricing!, inputMicroUsdPerMillion: 0.1 } }), 'price-unknown'],
    [model('b', 1, { quality: null }), 'quality-unknown'],
    [model('b', 1, { quality: { ...base.quality!, observedAtMs: now - 1001 } }), 'quality-stale'],
    [model('b', 1, { quality: { ...base.quality!, observedAtMs: now + 1 } }), 'quality-stale'],
    [model('b', 1, { quality: { ...base.quality!, samples: 9, passed: 9 } }), 'quality-insufficient-samples'],
    [model('b', 1, { quality: { ...base.quality!, taskClass: 'review' } }), 'quality-incomparable'],
    [model('b', 1, { quality: { ...base.quality!, evaluationId: 'other-v2' } }), 'quality-incomparable'],
    [model('b', 1, { quality: { ...base.quality!, passed: 11 } }), 'quality-unknown'],
  ] as const;
  for (const [alternative, reason] of variants) {
    const output = recommendModel(fixture([base, alternative]));
    assert.equal(output.status, 'abstain');
    assert.equal(output.reason, 'uncertain-candidates');
    assert.deepEqual(output.candidates[1], { modelId: 'b', status: 'uncertain', reason });
  }
});

test('exact arithmetic rounds list estimate upward once and enforces budget and overflow safely', () => {
  const input = fixture([model('tiny', 1)]);
  const task = { ...input.task, estimatedInputTokens: 1, estimatedOutputTokens: 1, maxListCostMicroUsd: 1 };
  const yes = recommendModel({ ...input, task });
  assert.equal(yes.status, 'recommend');
  if (yes.status !== 'recommend') return assert.fail();
  assert.equal(yes.recommended.estimatedListCostMicroUsd, 1);
  const no = recommendModel({ ...input, task: { ...task, maxListCostMicroUsd: 0 } });
  assert.equal(no.reason, 'no-eligible-model');
  assert.deepEqual(no.candidates[0], { modelId: 'tiny', status: 'excluded', reason: 'budget-exceeded' });
  const extreme = fixture([model('extreme', Number.MAX_SAFE_INTEGER)]);
  const overflow = recommendModel({ ...extreme, task: {
    ...extreme.task, estimatedInputTokens: Number.MAX_SAFE_INTEGER, maxListCostMicroUsd: Number.MAX_SAFE_INTEGER,
  } });
  assert.equal(overflow.reason, 'uncertain-candidates');
  assert.deepEqual(overflow.candidates[0], { modelId: 'extreme', status: 'uncertain', reason: 'estimate-overflow' });
});

test('ties use observed pass fraction then binary model ID, independent of input order', () => {
  const all = [model('c', 100), model('b', 100, { quality: { ...model('x', 1).quality!, passed: 19, samples: 20 } }),
    model('a', 100, { quality: { ...model('x', 1).quality!, passed: 38, samples: 40 } })];
  const result = recommendModel(fixture(all));
  assert.deepEqual(result, recommendModel(fixture([...all].reverse())));
  assert.equal(result.status, 'recommend');
  if (result.status !== 'recommend') return assert.fail();
  assert.equal(result.recommended.modelId, 'a');
});

test('invalid input, duplicate IDs and bounded collection sizes fail closed without echoing input', () => {
  const input = fixture([model('a', 1)]);
  for (const invalid of [
    { ...input, task: { ...input.task, estimatedInputTokens: -1 } },
    { ...input, task: { ...input.task, minPassRateBps: 10001 } },
    { ...input, task: { ...input.task, minSamples: 0 } },
    fixture([model('a', 1), model('a', 1)]),
    fixture([model('private text rejected', 1)]),
    fixture(Array.from({ length: 101 }, (_, i) => model('m' + i, 1))),
  ]) {
    const actual = recommendModel(invalid);
    assert.equal(actual.reason, 'invalid-input');
    assert.deepEqual(actual.candidates, []);
    assert.equal(Object.keys(actual).includes('recommended'), false);
  }
  assert.equal(recommendModel(fixture([])).reason, 'no-eligible-model');
});
