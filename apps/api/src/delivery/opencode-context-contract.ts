import { z } from 'zod';
import { decodeDeliveryJson } from './snapshots';

/** Static source review only. The actual HTTP response is not a content-free surface. */
export const OPENCODE_CONTEXT_VERSION = '2.6.6';
export const OPENCODE_CONTEXT_SOURCE_COMMIT = 'bd15a6c20e7fc1af357e209f5627f184e644c40c';
const MAX_BYTES = 16 * 1024;
const MAX_TOKENS = 1_000_000_000;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const millis = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const sequence = millis;
const tokens = z.number().int().min(0).max(MAX_TOKENS);
const buckets = [
  'codemode', 'files', 'shell', 'agents', 'media', 'compaction', 'notices', 'skills',
  'agents_global', 'agents_local', 'mcp', 'cm_catalog', 'baseline', 'reasoning', 'chat',
] as const;
const binding = {
  sourceCommit: z.literal(OPENCODE_CONTEXT_SOURCE_COMMIT),
  engineVersion: z.literal(OPENCODE_CONTEXT_VERSION),
  serverDigest: digest,
  port: z.number().int().min(1).max(65535),
  sessionDigest: digest,
  // Supplied by synthetic evidence; throughSeq and compactionCount do not prove an epoch ID.
  epochDigest: digest,
};
const selectionSchema = z.strictObject({
  ...binding, selected: z.literal(true), nowMs: millis, maxAgeMs: millis.min(1).max(300_000),
});
const fixtureSchema = z.strictObject({
  ...binding, schemaVersion: z.literal(1), source: z.literal('sanitized-synthetic-fixture'),
  includeText: z.literal(false), observedAtMs: millis, throughSeq: sequence,
  lastStepSeq: sequence.nullable(), compactionCount: sequence,
  window: z.strictObject({ measured: tokens, limit: tokens }),
  estimatedTotal: tokens,
  buckets: z.array(z.strictObject({ id: z.enum(buckets), tokens: tokens.min(1) })).max(buckets.length),
});
export type OpenCodeContextSelection = z.infer<typeof selectionSchema>;
export type OpenCodeContextNumericFixture = z.infer<typeof fixtureSchema>;
type Binding = Pick<OpenCodeContextSelection, keyof typeof binding>;

type Reason = 'raw-contract-not-metadata-only' | 'selection-invalid' | 'fixture-invalid'
  | 'identity-mismatch' | 'stale-fixture' | 'inconsistent-numeric-metadata';
interface Descriptive {
  readonly lastPositiveRecordedPromptTokens: number | null;
  readonly configuredInputWindowTokens: number | null;
  readonly estimatedBucketSubtotalTokens: number;
  readonly estimatedBuckets: readonly { readonly id: typeof buckets[number]; readonly tokens: number }[];
}
export interface OpenCodeContextReview {
  readonly schemaVersion: 1;
  readonly status: 'abstained';
  readonly reason: Reason;
  readonly source: 'synthetic-fixture-review';
  readonly realObservation: false;
  readonly executionAuthorized: false;
  readonly readOnly: true;
  readonly endpointMetadataOnly: false;
  readonly currentOccupancyTokens: null;
  readonly currentCapacityTokens: null;
  readonly occupancyBps: null;
  readonly normalizedBuckets: null;
  readonly cumulativeUsageTokens: null;
  readonly billedUsageTokens: null;
  readonly descriptive: Descriptive | null;
}
function result(reason: Reason, descriptive: Descriptive | null = null): OpenCodeContextReview {
  return {
    schemaVersion: 1, status: 'abstained', reason, source: 'synthetic-fixture-review', realObservation: false,
    executionAuthorized: false, readOnly: true, endpointMetadataOnly: false,
    currentOccupancyTokens: null, currentCapacityTokens: null, occupancyBps: null, normalizedBuckets: null,
    cumulativeUsageTokens: null, billedUsageTokens: null, descriptive,
  };
}
function sameBinding(a: Binding, b: Binding): boolean {
  return a.sourceCommit === b.sourceCommit && a.engineVersion === b.engineVersion && a.serverDigest === b.serverDigest
    && a.port === b.port && a.sessionDigest === b.sessionDigest && a.epochDigest === b.epochDigest;
}

/**
 * Review only a hand-prepared numeric fixture reflecting selected fields of the exact published source.
 * Do NOT feed actual provider responses here: even includeText=false carries prompt-derived labels and references.
 * Never produce portable occupancy because last measured request and selected model window are not a fresh bound pair.
 */
export function reviewOpenCodeContextFixture(selection: unknown, fixtureBytes: Uint8Array): OpenCodeContextReview {
  const selected = selectionSchema.safeParse(selection);
  if (!selected.success) return result('selection-invalid');
  if (!(fixtureBytes instanceof Uint8Array) || fixtureBytes.byteLength > MAX_BYTES) return result('fixture-invalid');
  let raw: unknown;
  try { raw = decodeDeliveryJson(fixtureBytes); }
  catch { return result('fixture-invalid'); }
  const parsed = fixtureSchema.safeParse(raw);
  if (!parsed.success) return result('fixture-invalid');
  const s = selected.data, fixture = parsed.data;
  if (!sameBinding(s, fixture)) return result('identity-mismatch');
  if (fixture.observedAtMs > s.nowMs || s.nowMs - fixture.observedAtMs > s.maxAgeMs) return result('stale-fixture');

  const estimate = fixture.buckets.reduce((sum, bucket) => sum + bucket.tokens, 0);
  if (new Set(fixture.buckets.map(bucket => bucket.id)).size !== fixture.buckets.length
    || estimate > MAX_TOKENS || estimate !== fixture.estimatedTotal
    || (fixture.window.measured > 0) !== (fixture.lastStepSeq !== null)
    || (fixture.lastStepSeq !== null && fixture.lastStepSeq > fixture.throughSeq)) {
    return result('inconsistent-numeric-metadata');
  }
  // Zero measured means no positive step, and zero limit is unknown by the reviewed source.
  // Nonzero limit is a configured/catalog-derived input window, not a contemporaneous capacity measurement.
  return result('raw-contract-not-metadata-only', {
    lastPositiveRecordedPromptTokens: fixture.window.measured || null,
    configuredInputWindowTokens: fixture.window.limit || null,
    estimatedBucketSubtotalTokens: estimate,
    estimatedBuckets: [...fixture.buckets].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  });
}
