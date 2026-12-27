import { readSync } from 'node:fs';
import { z } from 'zod';
import { decodeDeliveryJson } from './delivery/snapshots';
import { rankEligibleCandidates, recommendModel } from './delivery/model-recommendation';

const MAX_BYTES = 64 * 1024;
const label = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/);
const integer = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const positive = integer.min(1);
const labels = z.array(label).max(32).refine(items => new Set(items).size === items.length);
const candidate = z.strictObject({
  modelId: label,
  capabilities: labels.nullable(),
  pricing: z.strictObject({
    kind: label,
    inputMicroUsdPerMillion: integer,
    outputMicroUsdPerMillion: integer,
  }).nullable(),
  quality: z.strictObject({
    evaluationId: label, taskClass: label,
    observedAtMs: integer, samples: positive, passed: integer,
  }).refine(q => q.passed <= q.samples).nullable(),
});
const schema = z.strictObject({
  schemaVersion: z.literal(1),
  asOfMs: integer,
  task: z.strictObject({
    taskClass: label, requiredCapabilities: labels, estimatedInputTokens: integer, estimatedOutputTokens: integer,
    maxListCostMicroUsd: integer, evaluationId: label, minSamples: positive, minPassRateBps: integer.max(10_000),
    maxPriceAgeMs: positive, maxEvidenceAgeMs: positive,
  }).refine(task => task.estimatedInputTokens > 0 || task.estimatedOutputTokens > 0),
  priceSnapshot: z.strictObject({
    version: label, effectiveAtMs: integer, currency: z.string().regex(/^[A-Z]{3}$/),
    models: z.array(candidate).max(100).refine(models => new Set(models.map(model => model.modelId)).size === models.length),
  }).nullable(),
});

function stdin(): Buffer {
  const chunks: Buffer[] = [];
  let total = 0;
  while (true) {
    const chunk = Buffer.alloc(Math.min(4096, MAX_BYTES - total + 1));
    const size = readSync(0, chunk, 0, chunk.length, null);
    if (!size) return Buffer.concat(chunks, total);
    total += size;
    if (total > MAX_BYTES) throw new Error('Invalid model advice input');
    chunks.push(chunk.subarray(0, size));
  }
}

function main() {
  const args = process.argv.slice(2);
  if (!args.length || args.length === 1 && args[0] === '--help') {
    process.stdout.write(JSON.stringify({
      mode: 'preview', usage: 'model-recommendation-cli --stdin (explicit versioned private JSON on stdin)',
      executionAuthorized: false, automaticSwitch: false,
    }) + '\n');
    return;
  }
  if (args.length !== 1 || args[0] !== '--stdin') throw new Error('Invalid model advice input');
  const input = schema.parse(decodeDeliveryJson(stdin()));
  const result = recommendModel(input);
  if (result.reason === 'invalid-input') throw new Error('Invalid model advice input');
  // A shortlist is only a recommendation if all potentially eligible alternatives could be compared.
  const shortlist = result.status === 'recommend' ? rankEligibleCandidates(result.candidates) : [];
  process.stdout.write(JSON.stringify({
    ...result,
    schemaVersion: 1,
    evidence: 'operator-supplied-unverified',
    costSemantics: 'estimated-list-cost-only',
    chargeEvidence: 'not-observed',
    allowanceEvidence: 'not-observed',
    shortlist,
  }) + '\n');
}

try {
  main();
} catch {
  // Never echo exception details, arguments, malformed input, source paths or arbitrary text.
  process.stderr.write(JSON.stringify({
    schemaVersion: 1, status: 'blocked', reason: 'invalid-input', executionAuthorized: false, automaticSwitch: false,
  }) + '\n');
  process.exitCode = 1;
}
