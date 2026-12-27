import { z } from 'zod';
import { decodeDeliveryJson, deliveryDigest } from './snapshots';

const MAX_BYTES = 32 * 1024;
const MAX_AGE_MS = 120_000;
const MAX_TTL_MS = 3_600_000;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const millis = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const revision = millis.min(1);
const version = z.string().regex(/^\d{1,5}\.\d{1,5}\.\d{1,5}(?:-[a-zA-Z0-9.-]{1,32})?$/);
const binding = {
  adapter: z.literal('opencode-v2-fixture'),
  adapterVersion: version,
  engineVersion: version,
  serverDigest: digest,
  port: z.number().int().min(1).max(65535),
  sessionDigest: digest,
  sessionRevision: revision,
};
const selectionSchema = z.strictObject({
  ...binding, selected: z.literal(true), nowMs: millis, maxAgeMs: millis.min(1).max(MAX_AGE_MS),
});
const capabilityStatus = z.enum(['fixture-probed', 'unsupported', 'unverified']);
const capabilitySchema = z.strictObject({
  ...binding, source: z.literal('fixture'), probedAtMs: millis,
  formsMetadata: capabilityStatus, permissionMetadata: capabilityStatus,
});
const rowFields = {
  requestDigest: digest,
  sessionDigest: digest,
  revision,
  createdAtMs: millis.nullable(),
  expiresAtMs: millis.nullable(),
  state: z.enum(['pending', 'unknown']),
};
const formSchema = z.strictObject({
  ...rowFields,
  classification: z.enum(['ordinary', 'unknown']),
  fieldCount: z.number().int().min(1).max(20).nullable(),
  optionCount: z.number().int().min(0).max(6).nullable(),
});
const permissionSchema = z.strictObject({
  ...rowFields,
  scope: z.enum(['request-only', 'session-wide', 'unknown']),
});
function list<T extends z.ZodType>(row: T) {
  return z.strictObject({ coverage: z.enum(['complete', 'partial']), rows: z.array(row).max(16) });
}
const snapshotSchema = z.strictObject({
  ...binding, schemaVersion: z.literal(1), source: z.literal('fixture'), observedAtMs: millis,
  forms: list(formSchema).nullable(), permissions: list(permissionSchema).nullable(),
});
export type QuestionMetadataSelection = z.infer<typeof selectionSchema>;
export type QuestionMetadataCapability = z.infer<typeof capabilitySchema>;
export type QuestionMetadataFixture = z.infer<typeof snapshotSchema>;
type Binding = Pick<QuestionMetadataSelection, keyof typeof binding>;
type Form = z.infer<typeof formSchema>;
type Permission = z.infer<typeof permissionSchema>;
type Row = Form | Permission;
type State = 'pending' | 'expired' | 'unknown';
type Status = 'observed' | 'unknown' | 'unsupported' | 'stale';
type Reason = 'fixture-observed' | 'selection-invalid' | 'version-unverified' | 'capability-unverified'
  | 'capability-stale' | 'identity-mismatch' | 'snapshot-invalid' | 'snapshot-stale'
  | 'missing-snapshot' | 'duplicate-request' | 'invalid-timing' | 'partial-observation';

interface MetadataRow {
  readonly opaqueRequestId: string;
  readonly correlationDigest: string;
  readonly revision: number;
  readonly state: State;
  readonly createdAtMs: number | null;
  readonly expiresAtMs: number | null;
  readonly canRespond: false;
  readonly reviewIntent: 'answer-question' | 'deny-permission-only' | null;
}
interface FormRow extends MetadataRow {
  readonly kind: 'ordinary' | 'unknown-form';
  readonly fieldCount: number | null;
  readonly optionCount: number | null;
}
interface PermissionRow extends MetadataRow {
  readonly kind: 'permission';
  readonly scope: Permission['scope'];
}
interface Channel<T> {
  readonly status: Status;
  readonly reason: Reason;
  readonly coverage: 'complete' | 'partial' | 'unknown';
  readonly totalRequests: number | null;
  readonly rows: readonly T[];
}
export interface QuestionMetadataReport {
  readonly schemaVersion: 1;
  readonly source: 'fixture';
  readonly realObservation: false;
  readonly readOnly: true;
  readonly executionAuthorized: false;
  readonly canRespond: false;
  readonly canApprovePermission: false;
  readonly observedAtMs: number | null;
  readonly forms: Channel<FormRow>;
  readonly permissions: Channel<PermissionRow>;
}
function emptyChannel<T>(status: Status, reason: Reason): Channel<T> {
  return { status, reason, coverage: 'unknown', totalRequests: null, rows: [] };
}
function report(forms: Channel<FormRow>, permissions: Channel<PermissionRow>, observedAtMs: number | null): QuestionMetadataReport {
  return {
    schemaVersion: 1, source: 'fixture', realObservation: false, readOnly: true, executionAuthorized: false,
    canRespond: false, canApprovePermission: false, observedAtMs, forms, permissions,
  };
}
function unavailable(status: Status, reason: Reason): QuestionMetadataReport {
  return report(emptyChannel(status, reason), emptyChannel(status, reason), null);
}
function sameIdentity(a: Binding, b: Binding): boolean {
  return a.adapter === b.adapter && a.adapterVersion === b.adapterVersion && a.engineVersion === b.engineVersion
    && a.serverDigest === b.serverDigest && a.port === b.port && a.sessionDigest === b.sessionDigest
    && a.sessionRevision === b.sessionRevision;
}
function fresh(at: number, selected: QuestionMetadataSelection): boolean {
  return at <= selected.nowMs && selected.nowMs - at <= selected.maxAgeMs;
}
function coherent(row: Row, observedAtMs: number): boolean {
  if (row.createdAtMs !== null && row.createdAtMs > observedAtMs) return false;
  if (row.expiresAtMs !== null && row.createdAtMs !== null
    && (row.expiresAtMs <= row.createdAtMs || row.expiresAtMs - row.createdAtMs > MAX_TTL_MS)) return false;
  return true;
}
function state(row: Row, selected: QuestionMetadataSelection): State {
  if (row.state === 'unknown' || row.expiresAtMs === null || row.createdAtMs === null) return 'unknown';
  return row.expiresAtMs <= selected.nowMs ? 'expired' : 'pending';
}
function projectRow(row: Row, selected: QuestionMetadataSelection, kind: 'form' | 'permission'): MetadataRow {
  const opaqueRequestId = deliveryDigest('evidence', { questionMetadata: {
    adapter: selected.adapter, server: selected.serverDigest, port: selected.port,
    session: selected.sessionDigest, request: row.requestDigest, kind,
  } });
  // Entire closed metadata row and exact selected revision; no answer, tool args, or raw ID is returned.
  const correlationDigest = deliveryDigest('evidence', { questionMetadataCorrelation: {
    opaqueRequestId, adapterVersion: selected.adapterVersion, engineVersion: selected.engineVersion,
    sessionRevision: selected.sessionRevision, row,
  } });
  return { opaqueRequestId, correlationDigest, revision: row.revision, state: state(row, selected),
    createdAtMs: row.createdAtMs, expiresAtMs: row.expiresAtMs, canRespond: false, reviewIntent: null };
}
function projectChannel<T extends Row, R extends MetadataRow>(
  capability: z.infer<typeof capabilityStatus>, snapshot: { coverage: 'complete' | 'partial'; rows: T[] } | null,
  observedAtMs: number, selected: QuestionMetadataSelection, project: (row: T) => R,
): Channel<R> {
  if (capability !== 'fixture-probed') return emptyChannel('unsupported', 'capability-unverified');
  if (snapshot === null) return emptyChannel('unknown', 'missing-snapshot');
  if (snapshot.rows.some(row => row.sessionDigest !== selected.sessionDigest)) return emptyChannel('unknown', 'identity-mismatch');
  if (new Set(snapshot.rows.map(row => row.requestDigest)).size !== snapshot.rows.length) {
    return emptyChannel('unknown', 'duplicate-request');
  }
  if (snapshot.rows.some(row => !coherent(row, observedAtMs))) return emptyChannel('unknown', 'invalid-timing');
  const rows = snapshot.rows.map(project).sort((a, b) => a.opaqueRequestId < b.opaqueRequestId ? -1 : a.opaqueRequestId > b.opaqueRequestId ? 1 : 0);
  return {
    status: 'observed', reason: snapshot.coverage === 'complete' ? 'fixture-observed' : 'partial-observation',
    coverage: snapshot.coverage, totalRequests: snapshot.coverage === 'complete' ? rows.length : null, rows,
  };
}

/** A closed normalized fixture parser, NOT an implementation of any raw OpenCode form/permission HTTP response. */
export function projectOpenCodeQuestionMetadata(
  selection: unknown, capability: unknown, fixtureBytes: Uint8Array | null,
): QuestionMetadataReport {
  const selected = selectionSchema.safeParse(selection);
  if (!selected.success) return unavailable('unknown', 'selection-invalid');
  const s = selected.data;
  // Version 2.6.6 observed by the existing registry adapter is not evidence that these list schemas are supported.
  if (s.engineVersion === '2.6.6') return unavailable('unsupported', 'version-unverified');
  const cap = capabilitySchema.safeParse(capability);
  if (!cap.success) return unavailable('unsupported', 'capability-unverified');
  if (!sameIdentity(s, cap.data)) return unavailable('unsupported', 'identity-mismatch');
  if (!fresh(cap.data.probedAtMs, s)) return unavailable('stale', 'capability-stale');
  if (fixtureBytes === null) return unavailable('unknown', 'missing-snapshot');
  if (!(fixtureBytes instanceof Uint8Array) || fixtureBytes.byteLength > MAX_BYTES) return unavailable('unknown', 'snapshot-invalid');
  let raw: unknown;
  try { raw = decodeDeliveryJson(fixtureBytes); }
  catch { return unavailable('unknown', 'snapshot-invalid'); }
  const parsed = snapshotSchema.safeParse(raw);
  if (!parsed.success) return unavailable('unknown', 'snapshot-invalid');
  const snapshot = parsed.data;
  if (!sameIdentity(s, snapshot)) return unavailable('unknown', 'identity-mismatch');
  if (!fresh(snapshot.observedAtMs, s)) return unavailable('stale', 'snapshot-stale');
  if (snapshot.observedAtMs < cap.data.probedAtMs) return unavailable('unknown', 'capability-unverified');
  // Do not conflate an opaque request listed under both kinds.
  if (snapshot.forms?.rows.some(f => snapshot.permissions?.rows.some(p => p.requestDigest === f.requestDigest))) {
    return unavailable('unknown', 'duplicate-request');
  }
  const forms = projectChannel(cap.data.formsMetadata, snapshot.forms, snapshot.observedAtMs, s, (row): FormRow => {
    const base = projectRow(row, s, 'form');
    const known = row.classification === 'ordinary';
    return { ...base, kind: known ? 'ordinary' : 'unknown-form', fieldCount: known ? row.fieldCount : null,
      optionCount: known ? row.optionCount : null, state: known ? base.state : 'unknown',
      reviewIntent: known && base.state === 'pending' ? 'answer-question' : null };
  });
  const permissions = projectChannel(cap.data.permissionMetadata, snapshot.permissions, snapshot.observedAtMs, s, (row): PermissionRow => {
    const base = projectRow(row, s, 'permission');
    return { ...base, kind: 'permission', scope: row.scope,
      state: row.scope === 'unknown' ? 'unknown' : base.state,
      reviewIntent: row.scope === 'request-only' && base.state === 'pending' ? 'deny-permission-only' : null };
  });
  return report(forms, permissions, snapshot.observedAtMs);
}
