import { z } from 'zod';
import { agentBindingSchema, agentManifestSchema, applyAgentSnapshot } from './agent-registry';
import { newExecution, reduceExecution } from './execution';
import { metricSourceKey, projectTaskMetricsImport, sealUsageSnapshot } from './metrics';
import { canonicalDeliveryJson, decodeDeliveryJson, deliveryDigest, type VerifiedPlanBundleV1 } from './snapshots';
import type { MetricsImportV1 } from '../metrics/contract';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const opaque = (prefix: string) => z.string().regex(new RegExp('^'+prefix+'-[A-Z0-9][A-Z0-9_-]{0,62}$'));
const label = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/);
const utc = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  .refine(v => Number.isFinite(Date.parse(v)) && new Date(Date.parse(v)).toISOString() === v);
const MAX_AGE_MS = 120_000;
const MAX_DECLARATION_BYTES = 64 * 1024;
const MAX_EXECUTION_EVENTS = 256;

export const taskLinkSelectionSchema = z.strictObject({
  sourceInstanceId: opaque('SOURCE'),
  sourceObservationId: digest,
  registryInstanceId: opaque('INSTANCE'),
  registryAdapter: label,
  registryVersion: label,
  sessionId: opaque('SESSION'),
  binding: agentBindingSchema,
});
export type TaskLinkSelection = z.infer<typeof taskLinkSelectionSchema>;

export const taskLinkProofSchema = z.strictObject({
  selectionDigest: digest,
  sourceKey: digest,
  // Independent of the selected instance: copying a source task to a second store must not create another link.
  sourceObservationDigest: digest,
  targetTaskDigest: digest,
  sourceEvidenceDigest: digest,
  targetEvidenceDigest: digest,
});
export type TaskLinkProof = z.infer<typeof taskLinkProofSchema>;
export const taskLinkDeclarationSchema = taskLinkProofSchema.extend({
  scope: z.literal('task-only'), kind: z.literal('operator-declared'), confirmed: z.literal(true),
  confirmedAt: utc, expiresAt: utc,
});
export type TaskLinkDeclaration = z.infer<typeof taskLinkDeclarationSchema>;
const declarationsSchema = z.strictObject({
  schemaVersion: z.literal(1), declarations: z.array(taskLinkDeclarationSchema).max(128),
});

export interface TaskLinkContext {
  readonly source: MetricsImportV1;
  readonly sourceReadAt: string;
  readonly bundle: VerifiedPlanBundleV1;
  readonly executionEvents: readonly unknown[];
  readonly registryRegistration: unknown;
  readonly registrySnapshot: unknown;
  readonly now: string;
}
export type TaskLinkReason = 'selection-invalid' | 'source-unavailable' | 'source-stale' | 'source-ambiguous'
  | 'source-omissions' | 'execution-invalid' | 'execution-mismatch' | 'registry-invalid'
  | 'registry-stale' | 'registry-mismatch' | 'declaration-missing' | 'declaration-invalid'
  | 'declaration-conflict' | 'declaration-stale' | 'declaration-mismatch';
type Reason = TaskLinkReason;

export interface TaskLinkBoundary {
  readonly schemaVersion: 1;
  readonly readOnly: true;
  readonly executionAuthorized: false;
  readonly bindingApplied: false;
  readonly sourceProvenAssociation: false;
  readonly sourceFreshness: 'not-observed';
  readonly attribution: 'none';
  readonly runUsage: null;
  readonly actorUsage: null;
  readonly crossStreamTotal: null;
}
type Boundary = TaskLinkBoundary;
type BaseEvidence = Boundary & (
  | { readonly status: 'unlinked'; readonly reason: Reason }
  | { readonly status: 'ready-for-declaration'; readonly proof: TaskLinkProof;
    readonly registryMode: 'external' | 'fixture'; readonly reviewedAt: string; readonly earliestConfirmationAt: string }
);
export type TaskLinkPreview = Boundary & (
  | { readonly status: 'unlinked'; readonly reason: Reason }
  | { readonly status: 'operator-declared-task-link-preview'; readonly associationDigest: string;
    readonly registryMode: 'external' | 'fixture'; readonly proof: TaskLinkProof }
);

function common(): Boundary {
  return {
    schemaVersion: 1, readOnly: true, executionAuthorized: false, bindingApplied: false,
    sourceProvenAssociation: false, sourceFreshness: 'not-observed', attribution: 'none',
    runUsage: null, actorUsage: null, crossStreamTotal: null,
  };
}
function unlinked(reason: Reason): Boundary & { status: 'unlinked'; reason: Reason } {
  return { ...common(), status: 'unlinked', reason };
}
export function taskLinkUnlinked(reason: TaskLinkReason): TaskLinkBoundary & { status: 'unlinked'; reason: TaskLinkReason } {
  return unlinked(reason);
}

function validFresh(at: string, now: string): boolean {
  return utc.safeParse(at).success && utc.safeParse(now).success && at <= now
    && Date.parse(now) - Date.parse(at) <= MAX_AGE_MS;
}
function identityDigest(value: unknown): string {
  return deliveryDigest('evidence', { taskUsageLinkV1: value });
}
export function taskLinkObservationDigest(
  adapter: { readonly id: string; readonly version: number }, observation: string,
): string {
  return identityDigest({ adapter, observation });
}
export function taskLinkAssociationDigest(declaration: unknown): string {
  return identityDigest(taskLinkDeclarationSchema.parse(declaration));
}
function strictCopy(value: unknown): unknown {
  return decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(value), 'utf8'));
}

/**
 * Pure preparation from caller-selected local observations. Replays a DI plan journal and validates the registry
 * envelope, but cannot authenticate their origin. No task link is written, and a source task aggregate is never
 * promoted to run/actor usage. The caller must not treat a successful preview as source-proven identity.
 */
export function prepareTaskLinkEvidence(selection: unknown, context: TaskLinkContext): BaseEvidence {
  const parsed = taskLinkSelectionSchema.safeParse(selection);
  if (!parsed.success) return unlinked('selection-invalid');
  const selected = parsed.data;
  if (!validFresh(context.sourceReadAt, context.now)) return unlinked('source-stale');

  let sourceKey: string;
  let sourceObservationDigest: string;
  let sourceEvidenceDigest: string;
  try {
    if (context.source.adapter.id !== 'myopencode-events' || context.source.adapter.version !== 1) return unlinked('source-unavailable');
    const imported = projectTaskMetricsImport(context.source, selected.sourceInstanceId, [], context.sourceReadAt);
    if (imported.presence.omittedEvents !== 0) return unlinked('source-omissions');
    sourceKey = metricSourceKey({ adapter: context.source.adapter, instanceId: selected.sourceInstanceId,
      sourceObservationId: selected.sourceObservationId });
    const row = imported.drafts.find(draft => draft.source.key === sourceKey);
    if (!row || row.binding.scope !== 'unlinked' || row.scopeSemantics !== 'aggregate-only' || row.coverage === 'none') {
      return unlinked('source-unavailable');
    }
    const sealed = sealUsageSnapshot(row, 1, null, context.sourceReadAt);
    sourceObservationDigest = taskLinkObservationDigest(context.source.adapter, selected.sourceObservationId);
    sourceEvidenceDigest = identityDigest({ sourceKey, payloadDigest: sealed.payloadDigest, asOf: sealed.asOf });
  } catch {
    // Includes duplicate source identity, malformed import, overflow or inconsistent metric observations.
    return unlinked('source-ambiguous');
  }

  let state;
  try {
    if (!Array.isArray(context.executionEvents) || context.executionEvents.length > MAX_EXECUTION_EVENTS) {
      return unlinked('execution-invalid');
    }
    state = newExecution(context.bundle);
    for (const event of context.executionEvents) state = reduceExecution(state, event);
  } catch {
    return unlinked('execution-invalid');
  }
  const b = selected.binding;
  const attempt = state.attempts.find(a => a.runId === b.runId && a.number === b.attempt);
  if (state.binding.taskId !== b.taskId || state.binding.projectId !== b.projectId
    || !attempt || attempt.planDigest !== state.binding.planDigest || !attempt.dispatchedAt
    || !state.lastAt || state.lastAt > context.now || !state.lastEventDigest
    || state.phase === 'unknown' || state.reason === 'scope-changed' || state.reason === 'policy-changed' || state.reason === 'revoked') {
    return unlinked('execution-mismatch');
  }

  try {
    const registration = agentManifestSchema.parse({ schemaVersion: 1, sources: [strictCopy(context.registryRegistration)] }).sources[0];
    if (registration.instanceId !== selected.registryInstanceId || registration.adapter !== selected.registryAdapter
      || registration.version !== selected.registryVersion) return unlinked('registry-mismatch');
    const observed = applyAgentSnapshot(registration, undefined, strictCopy(context.registrySnapshot), new Date(context.now));
    const row = observed.sessions.get(selected.sessionId);
    if (!row || !observed.present.has(selected.sessionId) || !row.binding
      || canonicalDeliveryJson(row.binding) !== canonicalDeliveryJson(b)
      || !row.probedCapabilities.includes('observe') || row.state === 'unknown'
      || row.heartbeatAt < attempt.dispatchedAt || observed.last.observedAt < state.lastAt) {
      return unlinked('registry-mismatch');
    }
    if (!validFresh(row.heartbeatAt, context.now) || !validFresh(observed.last.observedAt, context.now)) {
      return unlinked('registry-stale');
    }
    const proof: TaskLinkProof = {
      selectionDigest: identityDigest(selected),
      sourceKey, sourceObservationDigest, sourceEvidenceDigest,
      targetTaskDigest: identityDigest({ taskId: b.taskId, projectId: b.projectId }),
      targetEvidenceDigest: identityDigest({
        task: state.binding, stateVersion: state.stateVersion, lastEventDigest: state.lastEventDigest,
        runId: attempt.runId, attempt: attempt.number, registration, binding: row.binding,
        sessionId: row.sessionId, registrySequence: observed.last.sequence, registryObservedAt: observed.last.observedAt,
        sessionRevision: row.revision, sessionHeartbeat: row.heartbeatAt, sessionState: row.state,
      }),
    };
    return {
      ...common(), status: 'ready-for-declaration', proof, registryMode: registration.mode, reviewedAt: context.now,
      earliestConfirmationAt: context.sourceReadAt > observed.last.observedAt ? context.sourceReadAt : observed.last.observedAt,
    };
  } catch {
    return unlinked('registry-invalid');
  }
}

/** Recompute current evidence and compare a bounded operator declaration. Never persist or expose a real link. */
export function previewTaskUsageLink(
  selection: unknown, context: TaskLinkContext, declarationBytes: Uint8Array | null,
): TaskLinkPreview {
  const evidence = prepareTaskLinkEvidence(selection, context);
  if (evidence.status === 'unlinked') return evidence;
  if (declarationBytes === null) return unlinked('declaration-missing');
  if (!(declarationBytes instanceof Uint8Array) || declarationBytes.byteLength > MAX_DECLARATION_BYTES) {
    return unlinked('declaration-invalid');
  }
  let declarations: z.infer<typeof declarationsSchema>['declarations'];
  try { declarations = declarationsSchema.parse(decodeDeliveryJson(declarationBytes)).declarations; }
  catch { return unlinked('declaration-invalid'); }
  const proof = evidence.proof;
  const related = declarations.filter(d => d.sourceKey === proof.sourceKey
    || d.sourceObservationDigest === proof.sourceObservationDigest || d.targetTaskDigest === proof.targetTaskDigest);
  // One-to-one within the declaration set; even duplicate identical declarations are ambiguous.
  if (related.length > 1) return unlinked('declaration-conflict');
  if (!related.length) return unlinked('declaration-missing');
  const d = related[0];
  if (!Object.entries(proof).every(([key, value]) => d[key as keyof TaskLinkProof] === value)) {
    return unlinked('declaration-mismatch');
  }
  if (!validFresh(d.confirmedAt, context.now) || d.confirmedAt < evidence.earliestConfirmationAt
    || d.expiresAt <= context.now || Date.parse(d.expiresAt) - Date.parse(d.confirmedAt) > MAX_AGE_MS) {
    return unlinked('declaration-stale');
  }
  return {
    ...common(), status: 'operator-declared-task-link-preview', proof,
    registryMode: evidence.registryMode, associationDigest: identityDigest(d),
  };
}
