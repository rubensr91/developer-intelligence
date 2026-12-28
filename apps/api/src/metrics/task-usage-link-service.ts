import { z } from 'zod';
import { securityConfig } from '../security';
import { canonicalDeliveryJson } from '../delivery/snapshots';
import {
  emptyTaskUsageLinkInventoryView, readTaskUsageLinkInventory, recoverTaskUsageLinkInventory,
  TaskUsageLinkInventoryError, withTaskUsageLinkInventory, type TaskUsageLinkInventoryView,
  type TaskUsageLinkRecoveryResult,
} from '../delivery/task-usage-link-inventory';
import {
  prepareTaskLinkEvidence, previewTaskUsageLink, taskLinkDeclarationSchema, taskLinkSelectionSchema,
  taskLinkUnlinked, type TaskLinkPreview,
} from '../delivery/task-usage-link';
import {
  loadTaskUsageLinkContext, type TaskUsageLinkContextLoad, type TaskUsageLinkSourceConfig,
} from './task-usage-link-sources';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const utc = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  .refine((value) => Number.isFinite(Date.parse(value)) && new Date(Date.parse(value)).toISOString() === value);
export const taskUsageLinkActionSchema = z.discriminatedUnion('action', [
  z.strictObject({ schemaVersion: z.literal(1), action: z.literal('preview'), selection: taskLinkSelectionSchema }),
  z.strictObject({
    schemaVersion: z.literal(1), action: z.literal('confirm'),
    confirmation: z.literal('confirm-task-usage-link'), expectedRevision: digest.nullable(),
    sourceReadAt: utc, selection: taskLinkSelectionSchema, declaration: taskLinkDeclarationSchema,
  }),
  z.strictObject({
    schemaVersion: z.literal(1), action: z.literal('revoke'),
    confirmation: z.literal('revoke-task-usage-link'), expectedRevision: digest.nullable(), associationDigest: digest,
  }),
  z.strictObject({
    schemaVersion: z.literal(1), action: z.literal('recover'),
    confirmation: z.literal('recover-task-usage-link-inventory'),
  }),
]);
export type TaskUsageLinkActionRequest = z.infer<typeof taskUsageLinkActionSchema>;
export type TaskUsageLinkSnapshot = TaskUsageLinkInventoryView & { readonly checkedAt: string };
export type TaskUsageLinkActionResult =
  | { readonly ok: true; readonly action: 'preview'; readonly result: ReturnType<typeof prepareTaskLinkEvidence> }
  | { readonly ok: true; readonly action: 'confirm'; readonly status: 'recorded' | 'unchanged';
    readonly associationDigest: string; readonly revision: string }
  | { readonly ok: true; readonly action: 'revoke'; readonly status: 'revoked' | 'unchanged';
    readonly associationDigest: string; readonly revision: string }
  | { readonly ok: true; readonly action: 'recover'; readonly status: TaskUsageLinkRecoveryResult['status'];
    readonly recoveryAction: TaskUsageLinkRecoveryResult['action'];
    readonly revision: string | null; readonly sequence: number }
  | { readonly ok: false; readonly action: 'preview' | 'confirm' | 'revoke' | 'recover' | 'invalid';
    readonly reason: string };

export interface TaskUsageLinkService {
  snapshot(): TaskUsageLinkSnapshot;
  act(body: unknown): TaskUsageLinkActionResult;
}

function sourceConfig(env: NodeJS.ProcessEnv): TaskUsageLinkSourceConfig {
  return {
    metricsDir: env.DI_TASK_METRICS_DIR || undefined,
    registryDir: env.DI_AGENT_REGISTRY_DIR || undefined,
    deliveryDataDir: env.DI_DELIVERY_DATA_DIR || undefined,
    deliveryAuthorityDir: env.DI_DELIVERY_AUTHORITY_DIR || undefined,
  };
}
function inventoryFailure(error: unknown): string {
  return error instanceof TaskUsageLinkInventoryError && error.code === 'full'
    ? 'inventory-full' : 'inventory-unavailable';
}

/**
 * Local authenticated operator action for persistent, explicit task-only link
 * declarations. It never applies a binding to measurements, never exposes
 * private source identities and never changes the unlinked task-usage view.
 */
export function createTaskUsageLinkService(
  env: NodeJS.ProcessEnv, root: string, clock: () => Date = () => new Date(),
): TaskUsageLinkService {
  const config = securityConfig(env);
  const remote = config.mode === 'single-user' && config.origin !== null;
  const authenticated = config.mode === 'single-user' && config.origin === null;
  const directory = authenticated && env.DI_TASK_USAGE_LINK_DIR ? env.DI_TASK_USAGE_LINK_DIR : undefined;
  const snapshot = (): TaskUsageLinkSnapshot => {
    const checkedAt = clock().toISOString();
    if (remote) return { ...emptyTaskUsageLinkInventoryView('remote-disabled'), checkedAt };
    if (directory === undefined) return { ...emptyTaskUsageLinkInventoryView('not-configured'), checkedAt };
    return { ...readTaskUsageLinkInventory(directory, root, checkedAt), checkedAt };
  };
  const act = (body: unknown): TaskUsageLinkActionResult => {
    const parsed = taskUsageLinkActionSchema.safeParse(body);
    if (!parsed.success) return { ok: false, action: 'invalid', reason: 'invalid-request' };
    const request = parsed.data;
    if (remote) return { ok: false, action: request.action, reason: 'remote-disabled' };
    if (directory === undefined) return { ok: false, action: request.action, reason: 'not-configured' };

    if (request.action === 'preview') {
      const now = clock().toISOString();
      try {
        const loaded = loadTaskUsageLinkContext(request.selection, sourceConfig(env), root, now);
        if (!loaded.ok) return { ok: true, action: 'preview', result: taskLinkUnlinked(loaded.reason) };
        return { ok: true, action: 'preview', result: prepareTaskLinkEvidence(request.selection, loaded.context) };
      } catch { return { ok: true, action: 'preview', result: taskLinkUnlinked('source-unavailable') }; }
    }

    if (request.action === 'confirm') {
      // Read/verify protected sources outside the inventory lock so slow
      // imports do not block reads. The proof binds the exact snapshot seen
      // here; sources are not locked and are never claimed as fresh.
      const readAt = clock().toISOString();
      let loaded: TaskUsageLinkContextLoad;
      try {
        loaded = loadTaskUsageLinkContext(
          request.selection, sourceConfig(env), root, readAt, request.sourceReadAt,
        );
      } catch { return { ok: false, action: 'confirm', reason: 'source-unavailable' }; }
      if (!loaded.ok) return { ok: false, action: 'confirm', reason: loaded.reason };
      let preview: TaskLinkPreview;
      try {
        const declarationBytes = Buffer.from(canonicalDeliveryJson({
          schemaVersion: 1, declarations: [request.declaration],
        }), 'utf8');
        preview = previewTaskUsageLink(request.selection, loaded.context, declarationBytes);
      } catch { return { ok: false, action: 'confirm', reason: 'declaration-invalid' }; }
      if (preview.status !== 'operator-declared-task-link-preview') {
        return { ok: false, action: 'confirm', reason: preview.reason };
      }
      if (preview.registryMode !== 'external') {
        return { ok: false, action: 'confirm', reason: 'fixture-not-allowed' };
      }
      const writeAt = clock().toISOString();
      try {
        const outcome = withTaskUsageLinkInventory(directory, root, writeAt, (transaction) => {
          const confirmed = transaction.confirm(
            request.expectedRevision, preview.associationDigest, request.declaration,
          );
          if (confirmed.status === 'rejected') return { ok: false, reason: confirmed.reason } as const;
          if (confirmed.status === 'conflict') return { ok: false, reason: 'declaration-conflict' } as const;
          return {
            ok: true, status: confirmed.status, associationDigest: confirmed.associationDigest,
            revision: confirmed.revision,
          } as const;
        });
        if (!outcome.ok) return { ok: false, action: 'confirm', reason: outcome.reason };
        return { ok: true, action: 'confirm', status: outcome.status,
          associationDigest: outcome.associationDigest, revision: outcome.revision };
      } catch (error) {
        return { ok: false, action: 'confirm', reason: inventoryFailure(error) };
      }
    }

    if (request.action === 'recover') {
      try {
        const recovered = recoverTaskUsageLinkInventory(directory, root, request.confirmation);
        return {
          ok: true, action: 'recover', status: recovered.status,
          recoveryAction: recovered.action, revision: recovered.revision, sequence: recovered.sequence,
        };
      } catch {
        return { ok: false, action: 'recover', reason: 'inventory-recovery-rejected' };
      }
    }

    const now = clock().toISOString();
    try {
      const outcome = withTaskUsageLinkInventory(directory, root, now, (transaction) =>
        transaction.revoke(request.expectedRevision, request.associationDigest));
      if (outcome.status === 'rejected') return { ok: false, action: 'revoke', reason: outcome.reason };
      return { ok: true, action: 'revoke', status: outcome.status,
        associationDigest: outcome.associationDigest, revision: outcome.revision };
    } catch (error) {
      return { ok: false, action: 'revoke', reason: inventoryFailure(error) };
    }
  };
  return { snapshot, act };
}
