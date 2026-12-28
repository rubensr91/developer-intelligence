import { taskLinkObservationDigest } from '../delivery/task-usage-link';
import type { TaskUsageLinkInventoryView } from '../delivery/task-usage-link-inventory';

export type TaskLinkDeclarationStatus =
  'absent' | 'not-configured' | 'unreadable' | 'expired' | 'revoked' | 'possible-declaration' | 'ambiguous';

export interface TaskLinkDeclarationProjection {
  readonly status: TaskLinkDeclarationStatus;
  readonly match: 'observation-digest-only' | null;
  readonly declarationPersisted: boolean;
  readonly conflictAttempt: boolean;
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
    return { status: 'not-configured', match: null, declarationPersisted: false, conflictAttempt: false, ...boundary };
  }
  if (view.status !== 'ok') {
    return { status: 'unreadable', match: null, declarationPersisted: false, conflictAttempt: false, ...boundary };
  }
  const observationDigest = taskLinkObservationDigest(adapter, observation);
  const matches = view.declarations.filter(
    (item) => item.declaration.sourceObservationDigest === observationDigest,
  );
  const active = matches.filter((item) => item.status === 'active');
  const statuses = new Set(matches.map((item) => item.status));
  // Any recorded conflict against a matching active declaration is ambiguous,
  // even when the conflict was triggered by another field (target task, source
  // key) and the attempted declaration has a different observation digest.
  const conflictAgainstActive = view.conflicts.some((conflict) =>
    active.some((item) => conflict.existingAssociationDigests.includes(item.associationDigest)),
  );
  // A conflict attempt for this observation without a persisted declaration is
  // not an absent observation; it remains an unresolved ambiguous attempt.
  const attemptedForObservation = view.conflicts.some((conflict) =>
    conflict.attemptedDeclaration.sourceObservationDigest === observationDigest,
  );
  let status: TaskLinkDeclarationStatus;
  if (active.length > 1 || conflictAgainstActive) status = 'ambiguous';
  else if (active.length === 1) status = 'possible-declaration';
  else if (matches.length === 0) status = attemptedForObservation ? 'ambiguous' : 'absent';
  // Mixed historical states (expired and revoked, no active) remain ambiguous
  // instead of hiding part of the persisted history.
  else if (statuses.size > 1) status = 'ambiguous';
  else if (statuses.has('expired')) status = 'expired';
  else if (statuses.has('revoked')) status = 'revoked';
  else status = 'absent';
  return {
    status,
    match: matches.length > 0 || attemptedForObservation ? 'observation-digest-only' : null,
    declarationPersisted: matches.length > 0,
    conflictAttempt: attemptedForObservation,
    ...boundary,
  };
}
