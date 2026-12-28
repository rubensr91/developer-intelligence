import { z } from 'zod';
import { securityConfig } from '../security';
import { canonicalDeliveryJson } from '../delivery/snapshots';
import {
  emptyTaskUsageLinkInventoryView, readTaskUsageLinkInventory, withTaskUsageLinkInventory,
  type TaskUsageLinkInventoryView,
} from '../delivery/task-usage-link-inventory';
import {
  prepareTaskLinkEvidence, previewTaskUsageLink, taskLinkDeclarationSchema, taskLinkSelectionSchema,
  taskLinkUnlinked,
} from '../delivery/task-usage-link';
import { loadTaskUsageLinkContext, type TaskUsageLinkSourceConfig } from './task-usage-link-sources';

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
]);
export type TaskUsageLinkActionRequest = z.infer<typeof taskUsageLinkActionSchema>;
export type TaskUsageLinkSnapshot = TaskUsageLinkInventoryView & { readonly checkedAt: string };
export type TaskUsageLinkActionResult =
  | { readonly ok: true; readonly action: 'preview'; readonly result: ReturnType<typeof prepareTaskLinkEvidence> }
  | { readonly ok: true; readonly action: 'confirm'; readonly status: 'recorded' | 'unchanged';
    readonly associationDigest: string; readonly revision: string }
  | { readonly ok: true; readonly action: 'revoke'; readonly status: 'revoked' | 'unchanged';
    readonly associationDigest: string; readonly revision: string }
  | { readonly ok: false; readonly action: 'preview' | 'confirm' | 'revoke' | 'invalid'; readonly reason: string };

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
    return { ...readTaskUsageLinkInventory(directory, root), checkedAt };
  };
  const act = (body: unknown): TaskUsageLinkActionResult => {
    const parsed = taskUsageLinkActionSchema.safeParse(body);
    if (!parsed.success) return { ok: false, action: 'invalid', reason: 'invalid-request' };
    const request = parsed.data;
    if (remote) return { ok: false, action: request.action, reason: 'remote-disabled' };
    if (directory === undefined) return { ok: false, action: request.action, reason: 'not-configured' };
    const now = clock().toISOString();

    if (request.action === 'preview') {
      try {
        const loaded = loadTaskUsageLinkContext(request.selection, sourceConfig(env), root, now);
        if (!loaded.ok) return { ok: true, action: 'preview', result: taskLinkUnlinked(loaded.reason) };
        return { ok: true, action: 'preview', result: prepareTaskLinkEvidence(request.selection, loaded.context) };
      } catch { return { ok: true, action: 'preview', result: taskLinkUnlinked('source-unavailable') }; }
    }

    if (request.action === 'confirm') {
      try {
        const outcome = withTaskUsageLinkInventory(directory, root, now, (transaction) => {
          const loaded = loadTaskUsageLinkContext(
            request.selection, sourceConfig(env), root, now, request.sourceReadAt,
          );
          if (!loaded.ok) return { ok: false, reason: loaded.reason } as const;
          const declarationBytes = Buffer.from(canonicalDeliveryJson({
            schemaVersion: 1, declarations: [request.declaration],
          }), 'utf8');
          const preview = previewTaskUsageLink(request.selection, loaded.context, declarationBytes);
          if (preview.status !== 'operator-declared-task-link-preview') {
            return { ok: false, reason: preview.reason } as const;
          }
          if (preview.registryMode !== 'external') return { ok: false, reason: 'fixture-not-allowed' } as const;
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
      } catch { return { ok: false, action: 'confirm', reason: 'inventory-unavailable' }; }
    }

    try {
      const outcome = withTaskUsageLinkInventory(directory, root, now, (transaction) =>
        transaction.revoke(request.expectedRevision, request.associationDigest));
      if (outcome.status === 'rejected') return { ok: false, action: 'revoke', reason: outcome.reason };
      return { ok: true, action: 'revoke', status: outcome.status,
        associationDigest: outcome.associationDigest, revision: outcome.revision };
    } catch { return { ok: false, action: 'revoke', reason: 'inventory-unavailable' }; }
  };
  return { snapshot, act };
}
