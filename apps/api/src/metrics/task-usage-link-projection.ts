import { taskLinkObservationDigest } from '../delivery/task-usage-link';
import type { TaskUsageLinkInventoryView } from '../delivery/task-usage-link-inventory';

export type TaskLinkDeclarationStatus =
  'absent' | 'not-configured' | 'unreadable' | 'expired' | 'revoked' | 'declared' | 'ambiguous';

export interface TaskLinkDeclarationProjection {
  readonly status: TaskLinkDeclarationStatus;
  readonly match: 'observation-digest-only' | null;
  readonly sourceInstanceVerified: false;
  readonly bindingApplied: false;
  readonly attribution: 'none';
}

export interface TaskUsageLinkDeclarationsView {
  readonly status: 'ok' | 'not-configured' | 'remote-disabled' | 'unavailable';
  readonly sourceInstanceVerified: false;
  readonly matchScope: 'observation-digest-only';
  readonly bindingApplied: false;
  readonly attribution: 'none';
}

const boundary = {
  sourceInstanceVerified: false as const,
  bindingApplied: false as const,
  attribution: 'none' as const,
};

export function taskUsageLinkDeclarationsSummary(
  view: TaskUsageLinkInventoryView,
): TaskUsageLinkDeclarationsView {
  return { status: view.status, matchScope: 'observation-digest-only', ...boundary };
}

/**
 * Honest read-only projection of persisted operator declarations onto an
 * imported task aggregate. The inventory digest omits the source instance, so
 * a digest match is never proof that the current source instance is the one
 * declared. This only reports a possible declaration state; it never changes
 * the unlinked binding or attributes usage to an agent.
 */
export function projectTaskLinkDeclaration(
  view: TaskUsageLinkInventoryView,
  adapter: { readonly id: string; readonly version: number },
  observation: string,
): TaskLinkDeclarationProjection {
  if (view.status === 'not-configured' || view.status === 'remote-disabled') {
    return { status: 'not-configured', match: null, ...boundary };
  }
  if (view.status !== 'ok') {
    return { status: 'unreadable', match: null, ...boundary };
  }
  const observationDigest = taskLinkObservationDigest(adapter, observation);
  const matches = view.declarations.filter(
    (item) => item.declaration.sourceObservationDigest === observationDigest,
  );
  const active = matches.filter((item) => item.status === 'active');
  const statuses = new Set(matches.map((item) => item.status));
  const conflictingAttempt = view.conflicts.some((conflict) =>
    conflict.attemptedDeclaration.sourceObservationDigest === observationDigest &&
    active.some((item) => conflict.existingAssociationDigests.includes(item.associationDigest)),
  );
  let status: TaskLinkDeclarationStatus;
  if (active.length > 1 || conflictingAttempt) status = 'ambiguous';
  else if (active.length === 1) status = 'declared';
  else if (matches.length === 0) status = 'absent';
  else if (statuses.size > 1) status = 'ambiguous';
  else if (statuses.has('expired')) status = 'expired';
  else if (statuses.has('revoked')) status = 'revoked';
  else status = 'absent';
  return {
    status,
    match: matches.length > 0 ? 'observation-digest-only' : null,
    ...boundary,
  };
}
