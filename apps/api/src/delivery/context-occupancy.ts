import { z } from 'zod';
import { decodeDeliveryJson } from './snapshots';

/** Normalized fixture format, NOT the unversioned provider HTTP response. */
export const CONTEXT_OCCUPANCY_CAPABILITY = 'context-occupancy-v1' as const;
export const MAX_CONTEXT_FIXTURE_BYTES = 16_384;
const MAX_CONTEXT_TOKENS = 1_000_000_000;
const MAX_AGE_MS = 300_000;

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const millis = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const version = z.string().regex(/^\d{1,5}\.\d{1,5}\.\d{1,5}(?:-[a-zA-Z0-9.-]{1,32})?$/);
const tokens = z.number().int().min(0).max(MAX_CONTEXT_TOKENS);
const identityFields = {
  adapter: z.enum(['opencode-v2', 'portable']),
  serverDigest: digest,
  port: z.number().int().min(1).max(65535),
  version,
  sessionDigest: digest,
  epochDigest: digest,
};
const selectionSchema = z.strictObject({
  ...identityFields,
  selected: z.literal(true),
  nowMs: millis,
  maxAgeMs: z.number().int().min(1).max(MAX_AGE_MS),
});
const capabilitySchema = z.strictObject({
  ...identityFields,
  origin: z.literal('fixture'),
  capability: z.literal(CONTEXT_OCCUPANCY_CAPABILITY),
  supported: z.boolean(),
  probedAtMs: millis,
  includeText: z.literal(false),
});
const bucketsSchema = z.strictObject({
  system: tokens.nullable(),
  tools: tokens.nullable(),
  user: tokens.nullable(),
  assistant: tokens.nullable(),
  toolResults: tokens.nullable(),
  other: tokens.nullable(),
});
const snapshotSchema = z.strictObject({
  ...identityFields,
  schemaVersion: z.literal(1),
  origin: z.literal('fixture'),
  kind: z.literal('active-epoch-context'),
  includeText: z.literal(false),
  observedAtMs: millis,
  coverage: z.enum(['complete', 'partial', 'unknown']),
  capacityTokens: tokens.min(1).nullable(),
  occupiedTokens: tokens.nullable(),
  buckets: bucketsSchema,
});
export type ContextSelection = z.infer<typeof selectionSchema>;
export type ContextCapabilityFixture = z.infer<typeof capabilitySchema>;
export type ContextOccupancyFixture = z.infer<typeof snapshotSchema>;
export type ContextBuckets = z.infer<typeof bucketsSchema>;

type UnavailableReason = 'selection-invalid' | 'capability-unverified' | 'version-unverified'
  | 'identity-mismatch' | 'capability-stale' | 'missing-snapshot' | 'oversize'
  | 'schema-invalid' | 'snapshot-stale' | 'inconsistent-coverage' | 'occupancy-unknown';

interface ResultBase {
  readonly schemaVersion: 1;
  readonly source: 'fixture';
  readonly realObservation: false;
  readonly readOnly: true;
  readonly executionAuthorized: false;
  readonly measure: 'active-epoch-context';
  readonly cumulativeUsageTokens: null;
}
export type ContextOccupancy = ResultBase & (
  | {
    readonly status: 'observed';
    readonly observedAtMs: number;
    readonly coverage: 'complete' | 'partial';
    readonly capacityTokens: number | null;
    readonly occupiedTokens: number | null;
    readonly occupancyBps: number | null;
    readonly buckets: ContextBuckets;
  }
  | {
    readonly status: 'unknown' | 'stale' | 'unsupported';
    readonly reason: UnavailableReason;
    readonly observedAtMs: number | null;
    readonly coverage: 'unknown';
    readonly capacityTokens: null;
    readonly occupiedTokens: null;
    readonly occupancyBps: null;
    readonly buckets: null;
  }
);

function common(): ResultBase {
  return {
    schemaVersion: 1, source: 'fixture', realObservation: false, readOnly: true, executionAuthorized: false,
    measure: 'active-epoch-context', cumulativeUsageTokens: null,
  };
}

function unavailable(
  status: 'unknown' | 'stale' | 'unsupported', reason: UnavailableReason, observedAtMs: number | null = null,
): ContextOccupancy {
  return {
    ...common(), status, reason, observedAtMs, coverage: 'unknown',
    capacityTokens: null, occupiedTokens: null, occupancyBps: null, buckets: null,
  };
}

type Identity = Pick<ContextSelection, keyof typeof identityFields>;
function sameIdentity(a: Identity, b: Identity): boolean {
  return a.adapter === b.adapter && a.serverDigest === b.serverDigest && a.port === b.port
    && a.version === b.version && a.sessionDigest === b.sessionDigest && a.epochDigest === b.epochDigest;
}
function fresh(time: number, selected: ContextSelection): boolean {
  return time <= selected.nowMs && selected.nowMs - time <= selected.maxAgeMs;
}

/**
 * Strictly consume a normalized synthetic fixture. No HTTP, IO, runtime probing, provider-specific wire translation,
 * or claim that a real adapter is supported. Digests bind selection; never returned. Unknown fields fail closed.
 */
export function projectContextOccupancy(
  selection: unknown, capability: unknown, fixtureJson: string | null,
): ContextOccupancy {
  const parsedSelection = selectionSchema.safeParse(selection);
  if (!parsedSelection.success) return unavailable('unknown', 'selection-invalid');
  const selected = parsedSelection.data;
  // This version is currently observed only for a different API; its context capability is not verified.
  if (selected.adapter === 'opencode-v2' && selected.version === '2.6.6') {
    return unavailable('unsupported', 'version-unverified');
  }

  const parsedCapability = capabilitySchema.safeParse(capability);
  if (!parsedCapability.success) return unavailable('unsupported', 'capability-unverified');
  const probe = parsedCapability.data;
  if (!sameIdentity(selected, probe)) return unavailable('unsupported', 'identity-mismatch');
  if (!probe.supported) return unavailable('unsupported', 'capability-unverified');
  if (!fresh(probe.probedAtMs, selected)) return unavailable('stale', 'capability-stale');

  if (fixtureJson === null) return unavailable('unknown', 'missing-snapshot');
  if (typeof fixtureJson !== 'string') return unavailable('unknown', 'schema-invalid');
  if (fixtureJson.length > MAX_CONTEXT_FIXTURE_BYTES || Buffer.byteLength(fixtureJson, 'utf8') > MAX_CONTEXT_FIXTURE_BYTES) {
    return unavailable('unknown', 'oversize');
  }
  let raw: unknown;
  try {
    raw = decodeDeliveryJson(Buffer.from(fixtureJson, 'utf8'));
  } catch {
    return unavailable('unknown', 'schema-invalid');
  }
  const parsed = snapshotSchema.safeParse(raw);
  if (!parsed.success) return unavailable('unknown', 'schema-invalid');
  const snapshot = parsed.data;
  if (!sameIdentity(selected, snapshot)) return unavailable('unknown', 'identity-mismatch');
  if (!fresh(snapshot.observedAtMs, selected)) {
    return unavailable('stale', 'snapshot-stale', snapshot.observedAtMs > selected.nowMs ? null : snapshot.observedAtMs);
  }
  if (snapshot.observedAtMs < probe.probedAtMs) return unavailable('unknown', 'capability-unverified');
  const { buckets, coverage, occupiedTokens, capacityTokens } = snapshot;
  const counts = Object.values(buckets);
  const known = counts.filter((v): v is number => v !== null);
  const subtotal = known.reduce((sum, value) => sum + value, 0);
  // Only additive normalized buckets are accepted. Unknown partial accounting is not padded with zeros.
  if (subtotal > MAX_CONTEXT_TOKENS
    || (occupiedTokens !== null && subtotal > occupiedTokens)
    || (capacityTokens !== null && (occupiedTokens !== null && occupiedTokens > capacityTokens || subtotal > capacityTokens))
    || (coverage === 'complete' && (known.length !== counts.length || occupiedTokens === null || subtotal !== occupiedTokens))
    || (coverage === 'unknown' && (known.length !== 0 || occupiedTokens !== null))
    || (coverage === 'partial' && known.length === counts.length && subtotal === occupiedTokens)) {
    return unavailable('unknown', 'inconsistent-coverage');
  }
  if (coverage === 'unknown' || (occupiedTokens === null && known.length === 0)) {
    return unavailable('unknown', 'occupancy-unknown', snapshot.observedAtMs);
  }
  return {
    ...common(), status: 'observed', observedAtMs: snapshot.observedAtMs, coverage,
    occupiedTokens, capacityTokens,
    occupancyBps: occupiedTokens === null || capacityTokens === null
      ? null : Number(BigInt(occupiedTokens) * 10_000n / BigInt(capacityTokens)),
    buckets,
  };
}
