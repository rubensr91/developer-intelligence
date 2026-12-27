import { z } from 'zod';
import { decodeDeliveryJson } from './snapshots';

export const OPENCODE_QUESTION_SOURCE_VERSION = '2.6.6';
export const OPENCODE_QUESTION_SOURCE_COMMIT = 'bd15a6c20e7fc1af357e209f5627f184e644c40c';
const MAX_BYTES = 16 * 1024;
const MAX_AGE_MS = 120_000;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const millis = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const binding = {
  sourceCommit: z.literal(OPENCODE_QUESTION_SOURCE_COMMIT),
  engineVersion: z.literal(OPENCODE_QUESTION_SOURCE_VERSION),
  serverDigest: digest,
  port: z.number().int().min(1).max(65535),
  sessionDigest: digest,
  sessionRevision: millis.min(1),
};
const selectionSchema = z.strictObject({
  ...binding, selected: z.literal(true), selectedPermissionDigest: digest.nullable(),
  nowMs: millis, maxAgeMs: millis.min(1).max(MAX_AGE_MS),
});
const sourceMessageSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('known'), digest }),
  z.strictObject({ status: z.literal('absent') }),
  z.strictObject({ status: z.literal('unknown') }),
]);
const permissionRow = z.strictObject({ requestDigest: digest, sessionDigest: digest, sourceMessage: sourceMessageSchema });
const fixtureSchema = z.strictObject({
  ...binding, schemaVersion: z.literal(1), source: z.literal('sanitized-synthetic-fixture'),
  observedAtMs: millis,
  forms: z.strictObject({
    coverage: z.enum(['complete', 'partial']), rowCount: z.number().int().min(0).max(16),
  }).nullable(),
  permissions: z.strictObject({
    coverage: z.enum(['complete', 'partial']),
    instance: z.enum(['live', 'not-live', 'unknown']),
    rows: z.array(permissionRow).max(16),
  }).nullable(),
});
export type OpenCodeQuestionContractSelection = z.infer<typeof selectionSchema>;
export type OpenCodeQuestionContractFixture = z.infer<typeof fixtureSchema>;
type Binding = Pick<OpenCodeQuestionContractSelection, keyof typeof binding>;
type SourceMessage = z.infer<typeof sourceMessageSchema>;
type Reason = 'raw-contract-and-batch-reject-no-go' | 'selection-invalid' | 'fixture-invalid'
  | 'identity-mismatch' | 'stale-fixture' | 'duplicate-request' | 'inconsistent-instance'
  | 'selected-request-unavailable';

interface Descriptive {
  readonly syntheticFormCount: number | null;
  readonly syntheticPermissionCount: number | null;
  /** Same-session, same-source-message batch members excluding the selected request. Not a real-time count. */
  readonly syntheticOtherMatchingRequests: number | null;
}
export interface OpenCodeQuestionContractReview {
  readonly schemaVersion: 1;
  readonly status: 'abstained';
  readonly reason: Reason;
  readonly source: 'synthetic-fixture-review';
  readonly formMetadataOnly: false;
  readonly permissionMetadataOnly: false;
  readonly rejectionScope: 'same-session-source-message-batch';
  readonly requestOnlyDenyProven: false;
  readonly canRespond: false;
  readonly canApprovePermission: false;
  readonly canDenyPermission: false;
  readonly canResolveForm: false;
  readonly realObservation: false;
  readonly executionAuthorized: false;
  readonly readOnly: true;
  readonly descriptive: Descriptive | null;
}
function result(reason: Reason, descriptive: Descriptive | null = null): OpenCodeQuestionContractReview {
  return {
    schemaVersion: 1, status: 'abstained', reason, source: 'synthetic-fixture-review', formMetadataOnly: false,
    permissionMetadataOnly: false, rejectionScope: 'same-session-source-message-batch', requestOnlyDenyProven: false,
    canRespond: false, canApprovePermission: false, canDenyPermission: false, canResolveForm: false,
    realObservation: false, executionAuthorized: false, readOnly: true, descriptive,
  };
}
function sameBinding(a: Binding, b: Binding): boolean {
  return a.sourceCommit === b.sourceCommit && a.engineVersion === b.engineVersion && a.serverDigest === b.serverDigest
    && a.port === b.port && a.sessionDigest === b.sessionDigest && a.sessionRevision === b.sessionRevision;
}
function sameSourceMessage(a: SourceMessage, b: SourceMessage): boolean {
  return a.status === 'absent' && b.status === 'absent'
    || a.status === 'known' && b.status === 'known' && a.digest === b.digest;
}

/**
 * Exact static source review with fabricated, sanitized metadata only. Never feed Form.Info/Detail,
 * Permission.Request, event bodies or provider responses. The service's reject operation cascades across
 * matching pending requests; even a complete fixture listing exactly one request cannot authorize rejection.
 */
export function reviewOpenCodeQuestionContract(
  selection: unknown, fixtureBytes: Uint8Array,
): OpenCodeQuestionContractReview {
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
  const permissions = fixture.permissions;
  if (permissions?.rows.some(row => row.sessionDigest !== s.sessionDigest)) return result('identity-mismatch');
  if (permissions && new Set(permissions.rows.map(row => row.requestDigest)).size !== permissions.rows.length) {
    return result('duplicate-request');
  }
  if (permissions?.instance === 'not-live' && permissions.rows.length > 0) return result('inconsistent-instance');
  const completeLive = permissions?.coverage === 'complete' && permissions.instance === 'live';
  const chosen = s.selectedPermissionDigest === null ? undefined
    : permissions?.rows.find(row => row.requestDigest === s.selectedPermissionDigest);
  if (s.selectedPermissionDigest !== null && !chosen) return result('selected-request-unavailable');

  let other: number | null = null;
  if (completeLive && chosen && chosen.sourceMessage.status !== 'unknown'
    && permissions.rows.every(row => row.sourceMessage.status !== 'unknown')) {
    other = permissions.rows.filter(row => row.requestDigest !== chosen.requestDigest
      && sameSourceMessage(chosen.sourceMessage, row.sourceMessage)).length;
  }
  return result('raw-contract-and-batch-reject-no-go', {
    syntheticFormCount: fixture.forms?.coverage === 'complete' ? fixture.forms.rowCount : null,
    syntheticPermissionCount: completeLive ? permissions.rows.length : null,
    syntheticOtherMatchingRequests: other,
  });
}
