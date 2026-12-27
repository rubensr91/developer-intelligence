import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const entry = join(__dirname, 'model-recommendation-cli.ts');
function cli(args: string[], input: string | Buffer = '') {
  return spawnSync(process.execPath, ['--import', 'tsx', entry, ...args], { input, encoding: 'utf8', timeout: 5000 });
}
const now = 1000000;
const model = (modelId: string, rate: number) => ({
  modelId, capabilities: ['coding'],
  pricing: { kind: 'flat-uncached-text', inputMicroUsdPerMillion: rate, outputMicroUsdPerMillion: rate },
  quality: { evaluationId: 'offline-v1', taskClass: 'refactor', observedAtMs: now-1, passed: 9, samples: 10 },
});
const fixture = {
  schemaVersion: 1, asOfMs: now,
  task: {
    taskClass: 'refactor', requiredCapabilities: ['coding'], estimatedInputTokens: 1000, estimatedOutputTokens: 500,
    maxListCostMicroUsd: 3000, evaluationId: 'offline-v1', minSamples: 10, minPassRateBps: 9000,
    maxPriceAgeMs: 1000, maxEvidenceAgeMs: 1000,
  },
  priceSnapshot: { version: 'fixture-v1', effectiveAtMs: now-1, currency: 'USD',
    models: [model('c', 1_000_000), model('b', 500_000), model('a', 500_000)] },
};
const run = (input: unknown) => cli(['--stdin'], JSON.stringify(input));

test('CLI is preview by default and help never reads invalid stdin', () => {
  for (const args of [[], ['--help']]) {
    const result = cli(args, 'not JSON');
    assert.equal(result.status, 0);
    const out = JSON.parse(result.stdout);
    assert.equal(out.mode, 'preview');
    assert.equal(out.executionAuthorized, false);
    assert.equal(out.automaticSwitch, false);
    assert.equal(result.stderr, '');
  }
});

test('actual CLI produces deterministic ranked shortlist and explicit provenance, no billing or automatic routing', () => {
  const result = run(fixture);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  const out = JSON.parse(result.stdout);
  assert.equal(out.status, 'recommend');
  assert.equal(out.evidence, 'operator-supplied-unverified');
  assert.equal(out.costSemantics, 'estimated-list-cost-only');
  assert.equal(out.chargeEvidence, 'not-observed');
  assert.equal(out.allowanceEvidence, 'not-observed');
  assert.equal(out.chargeMicroUsd, null);
  assert.equal(out.allowanceMicroUsd, null);
  assert.equal(out.executionAuthorized, false);
  assert.equal(out.automaticSwitch, false);
  assert.equal(out.recommended.modelId, 'a');
  assert.deepEqual(out.shortlist.map((row: { modelId: string }) => row.modelId), ['a','b','c']);
  assert.equal(out.shortlist[0].estimatedListCostMicroUsd, 750);
  const reversed = run({ ...fixture, priceSnapshot: { ...fixture.priceSnapshot, models: [...fixture.priceSnapshot.models].reverse() } });
  assert.equal(reversed.stdout, result.stdout);
});

test('valid unknown, stale, incomparable or budget-exhausted inputs abstain without a shortlist', () => {
  for (const [priceSnapshot, reason] of [
    [null, 'price-snapshot-unknown'],
    [{ ...fixture.priceSnapshot, effectiveAtMs: now-1001 }, 'price-snapshot-stale'],
    [{ ...fixture.priceSnapshot, currency: 'EUR' }, 'price-snapshot-incomparable'],
    [{ ...fixture.priceSnapshot, models: [model('known', 1), { ...model('unknown', 1), quality: null }] }, 'uncertain-candidates'],
    [{ ...fixture.priceSnapshot, models: [model('expensive', 9_000_000)] }, 'no-eligible-model'],
  ] as const) {
    const result = run({ ...fixture, priceSnapshot });
    assert.equal(result.status, 0);
    const out = JSON.parse(result.stdout);
    assert.equal(out.status, 'abstain');
    assert.equal(out.reason, reason);
    assert.deepEqual(out.shortlist, []);
    assert.equal(out.recommended, undefined);
    assert.equal(out.executionAuthorized, false);
    assert.equal(out.automaticSwitch, false);
  }
});

test('closed versioned schema rejects content, duplicate keys, unsafe integers and oversized stdin without echo', () => {
  const malformed = [
    run({ ...fixture, schemaVersion: 2 }),
    run({ ...fixture, privatePrompt: 'SECRET_MARKER' }),
    run({ ...fixture, priceSnapshot: { ...fixture.priceSnapshot,
      models: [{ ...model('a', 1), privatePath: 'SECRET_MARKER' }] } }),
    run({ ...fixture, task: { ...fixture.task, estimatedInputTokens: Number.MAX_SAFE_INTEGER+1 } }),
    run({ ...fixture, priceSnapshot: { ...fixture.priceSnapshot, models: [model('a', 1), model('a', 1)] } }),
    cli(['--stdin'], '{"schemaVersion":1,"schemaVersion":1}'),
    cli(['--stdin'], Buffer.alloc(65537, 'x')),
    cli(['--stdin'], 'SECRET_MARKER'),
    cli(['--SECRET_MARKER']),
  ];
  for (const result of malformed) {
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr.includes('SECRET_MARKER'), false);
    assert.deepEqual(JSON.parse(result.stderr), {
      schemaVersion: 1, status: 'blocked', reason: 'invalid-input', executionAuthorized: false, automaticSwitch: false,
    });
  }
});
