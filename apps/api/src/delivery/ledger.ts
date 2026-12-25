import { z } from 'zod';
import type { BudgetLimitsV1 } from './contracts';
import {
  type ExecutionStateV1, executionBinding, newExecution, parseExecutionEvent, reduceExecution,
} from './execution';
import { canonicalDeliveryJson, decodeDeliveryJson, type VerifiedPlanBundleV1 } from './snapshots';

const amount = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const positive = amount.min(1);
const ref = z.string().regex(/^REF-[A-Z0-9][A-Z0-9_-]{0,62}$/);
const generation = positive.max(10_000);
const keys = ['requests', 'tokens', 'costMicroUsd', 'wallMs'] as const;
const AmountV1Schema = z.strictObject({ requests: amount, tokens: amount, costMicroUsd: amount, wallMs: amount });
const ObservationV1Schema = z.strictObject({ requests: amount.nullable(), tokens: amount.nullable(),
  costMicroUsd: amount.nullable(), wallMs: amount.nullable() });
export type ResourceAmountsV1 = z.infer<typeof AmountV1Schema>;
export type ObservedAmountsV1 = z.infer<typeof ObservationV1Schema>;
export const LedgerOperationV1Schema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('none') }),
  z.strictObject({ kind: z.literal('reserve'), reservationRef: ref, expectedGeneration: amount.max(10_000),
    maximum: AmountV1Schema.refine((m) => m.wallMs > 0) }),
  z.strictObject({ kind: z.literal('dispatch'), reservationRef: ref, generation }),
  z.strictObject({ kind: z.literal('observe-unknown'), reservationRef: ref, generation, observed: ObservationV1Schema }),
  z.strictObject({ kind: z.literal('settle'), reservationRef: ref, generation, settlementRef: ref, actual: AmountV1Schema }),
]);
export type LedgerOperationV1 = z.infer<typeof LedgerOperationV1Schema>;
export interface ReservationV1 {
  ref: string; generation: number; runId: string; planDigest: string;
  operation: 'implementation' | 'validation' | 'audit';
  ownerActorId: string; reservedAt: string; expiresAt: string;
  maximum: ResourceAmountsV1; observed: ObservedAmountsV1;
  status: 'reserved' | 'dispatched' | 'unknown' | 'settled';
  settlementRef: string | null; actual: ResourceAmountsV1 | null; overrun: boolean;
}
export interface ExecutionLedgerV1 {
  schemaVersion: 1; execution: ExecutionStateV1;
  generation: number; taskStartAt: string | null;
  reservations: ReservationV1[];
  committed: ResourceAmountsV1; retained: ResourceAmountsV1;
  activeReservationRef: string | null; overrun: boolean;
}
const zero = (): ResourceAmountsV1 => ({ requests: 0, tokens: 0, costMicroUsd: 0, wallMs: 0 });
const unknown = (): ObservedAmountsV1 => ({ requests: null, tokens: null, costMicroUsd: null, wallMs: null });
const deny = (): never => { throw new Error('Ledger admission or correlation denied'); };
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') { for (const child of Object.values(value)) freeze(child); Object.freeze(value); }
  return value;
}
const same = (a: unknown, b: unknown) => canonicalDeliveryJson(a) === canonicalDeliveryJson(b);
function add(a: ResourceAmountsV1, b: ResourceAmountsV1): ResourceAmountsV1 {
  const sums = zero();
  for (const k of keys) {
    sums[k] = a[k] + b[k];
    if (!Number.isSafeInteger(sums[k])) deny();
  }
  return sums;
}
function exceeds(a: ResourceAmountsV1, b: ResourceAmountsV1): boolean {
  return keys.some((k) => a[k] > b[k]);
}
function limits(budget: BudgetLimitsV1): ResourceAmountsV1 | null {
  if (budget.maxRequests === null || budget.maxTokens === null || budget.maxCostMicroUsd === null) return null;
  return { requests: budget.maxRequests, tokens: budget.maxTokens, costMicroUsd: budget.maxCostMicroUsd, wallMs: budget.maxTaskWallMs };
}
function effectiveRetained(r: ReservationV1): ResourceAmountsV1 {
  const value = { ...r.maximum };
  for (const k of keys) if (r.observed[k] !== null) value[k] = Math.max(value[k], r.observed[k]!);
  return value;
}
export function parseLedgerOperation(input: unknown): LedgerOperationV1 {
  const safe = decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(input), 'utf8'));
  const check = LedgerOperationV1Schema.safeParse(safe);
  if (!check.success) return deny();
  return check.data;
}
export function startLedger(bundle: VerifiedPlanBundleV1): ExecutionLedgerV1 {
  return freeze({ schemaVersion: 1, execution: newExecution(bundle), generation: 0, taskStartAt: null,
    reservations: [], committed: zero(), retained: zero(), activeReservationRef: null, overrun: false });
}
function knownSettlement(state: ExecutionLedgerV1, runId: string | null, settlementRef: string): boolean {
  return !!runId && state.reservations.filter((r) => r.runId === runId && r.status === 'settled').at(-1)?.settlementRef === settlementRef;
}
export function applyLedgerTransition(
  prior: ExecutionLedgerV1, eventInput: unknown, operationInput: unknown,
  currentBundle: VerifiedPlanBundleV1, nextBundle?: VerifiedPlanBundleV1,
): ExecutionLedgerV1 {
  const event = parseExecutionEvent(eventInput);
  const op = parseLedgerOperation(operationInput);
  // Replay/idempotence is validated by the durable store against BOTH objects;
  // the pure transition itself must never reserve or commit an event twice.
  if (prior.execution.applied.some((r) => r.id === event.id) ||
      !same(executionBinding(currentBundle), prior.execution.binding)) return deny();
  if (event.kind === 'replace-plan' && (!nextBundle || !same(executionBinding(nextBundle), event.next))) deny();
  if (event.kind !== 'replace-plan' && nextBundle) deny();
  const nextExecution = reduceExecution(prior.execution, event);
  const state = structuredClone(prior);
  state.execution = nextExecution;
  if (state.taskStartAt === null) state.taskStartAt = event.at;
  const budget = currentBundle.plan.budget;
  const cap = limits(budget);
  const active = (): ReservationV1 => {
    const r = state.reservations.at(-1);
    if (!r || r.ref !== state.activeReservationRef || r.status === 'settled') return deny();
    return r;
  };
  const expectedLease = (refValue: string, gen: number): ReservationV1 => {
    const r = active();
    if (r.ref !== refValue || r.generation !== gen || state.generation !== gen ||
        r.planDigest !== event.planDigest) return deny();
    return r;
  };
  const reserveEvent = event.kind === 'reserve-attempt' || event.kind === 'begin-validation' || event.kind === 'begin-audit';
  const settlementEvent = event.kind === 'freeze-candidate' || event.kind === 'record-validation' ||
    event.kind === 'record-audit' || event.kind === 'confirm-stop' || event.kind === 'reconcile-unknown';
  const unknownEvent = event.kind === 'mark-unknown' || (event.kind === 'record-receipt' && event.receipt.status === 'unknown');

  if (reserveEvent) {
    if (op.kind !== 'reserve' || state.activeReservationRef !== null || state.overrun || !cap ||
      op.expectedGeneration !== state.generation || op.reservationRef !== event.reservationRef ||
      state.reservations.some((r) => r.ref === op.reservationRef) ||
      exceeds(add(add(state.committed, state.retained), op.maximum), cap)) return deny();
    const operation = event.kind === 'reserve-attempt' ? 'implementation' : event.kind === 'begin-validation' ? 'validation' : 'audit';
    if (operation === 'implementation' && op.maximum.wallMs > budget.maxAttemptWallMs) return deny();
    if (operation !== 'implementation') {
      const previous = state.reservations.filter((r) => r.runId === event.runId && r.operation === operation).length;
      if (previous >= budget.maxVerificationsPerCandidate) return deny();
    }
    const now = Date.parse(event.at), end = now + op.maximum.wallMs, taskEnd = Date.parse(state.taskStartAt) + budget.maxTaskWallMs;
    if (!Number.isSafeInteger(end) || end > Date.parse(budget.expiresAt) || end > taskEnd ||
      end <= now || !Number.isFinite(new Date(end).getTime())) return deny();
    const r: ReservationV1 = { ref: op.reservationRef, generation: ++state.generation, runId: event.runId,
      planDigest: event.planDigest, operation, ownerActorId: event.actorId, reservedAt: event.at,
      expiresAt: new Date(end).toISOString(), maximum: { ...op.maximum }, observed: unknown(),
      status: operation === 'implementation' ? 'reserved' : 'dispatched', settlementRef: null, actual: null, overrun: false };
    state.reservations.push(r); state.activeReservationRef = r.ref; state.retained = effectiveRetained(r);
  } else if (event.kind === 'dispatch-manual') {
    if (op.kind !== 'dispatch') return deny();
    const r = expectedLease(op.reservationRef, op.generation);
    if (r.operation !== 'implementation' || r.runId !== event.runId || r.ref !== event.reservationRef ||
      r.ownerActorId !== event.actorId || r.status !== 'reserved' || event.at >= r.expiresAt) return deny();
    r.status = 'dispatched';
  } else if (unknownEvent) {
    if (state.activeReservationRef === null) {
      // Uncertainty after all operations settled can still block the task,
      // but does not manufacture a resource reservation.
      if (op.kind !== 'none') return deny();
    } else {
      if (op.kind !== 'observe-unknown') return deny();
      const r = expectedLease(op.reservationRef, op.generation);
      const runId = event.kind === 'mark-unknown' ? event.runId : event.receipt.runId;
      if (r.runId !== runId) return deny();
      for (const k of keys) {
        const observed = op.observed[k];
        if (observed !== null) r.observed[k] = Math.max(r.observed[k] ?? observed, observed);
      }
      r.status = 'unknown';
      state.retained = effectiveRetained(r);
      r.overrun = exceeds(state.retained, r.maximum);
      state.overrun ||= r.overrun;
    }
  } else if (settlementEvent) {
    if (state.activeReservationRef === null) {
      if (op.kind !== 'none' || !knownSettlement(state, event.runId, event.settlementRef) ||
        (event.kind !== 'confirm-stop' && event.kind !== 'reconcile-unknown')) return deny();
    } else {
      if (op.kind !== 'settle') return deny();
      const r = expectedLease(op.reservationRef, op.generation);
      if (r.runId !== event.runId || op.settlementRef !== event.settlementRef ||
        state.reservations.some((x) => x.settlementRef === op.settlementRef) ||
        keys.some((k) => r.observed[k] !== null && op.actual[k] < r.observed[k]!)) return deny();
      const wanted = event.kind === 'freeze-candidate' ? 'implementation' :
        event.kind === 'record-validation' ? 'validation' : event.kind === 'record-audit' ? 'audit' : null;
      if (wanted && (r.operation !== wanted || r.status !== 'dispatched' || event.at >= r.expiresAt)) return deny();
      const overrun = exceeds(op.actual, r.maximum) || r.overrun;
      // Preserve an uncertain/overrun operation, never allow a green completion
      // to release it. Record mark-unknown with the observation first; a later
      // reconciliation may settle overrun but the task remains blocked.
      if (overrun && (event.kind !== 'reconcile-unknown' || r.status !== 'unknown')) return deny();
      state.committed = add(state.committed, op.actual);
      state.retained = zero(); state.activeReservationRef = null;
      r.actual = { ...op.actual }; r.observed = { ...op.actual }; r.status = 'settled';
      r.settlementRef = op.settlementRef; r.overrun = overrun; state.overrun ||= overrun;
    }
  } else {
    if (op.kind !== 'none') return deny();
    if (event.kind === 'approve-review' || event.kind === 'propose-correction') {
      if (state.activeReservationRef !== null || state.overrun || !knownSettlement(state, event.runId, event.settlementRef)) return deny();
    }
    if ((event.kind === 'invalidate' || event.kind === 'block') && previousActiveClosed(prior, nextExecution)) {
      if (state.activeReservationRef !== null || !event.settlementRef ||
        !knownSettlement(state, prior.execution.activeRunId, event.settlementRef)) return deny();
    }
    if (event.kind === 'replace-plan') {
      if (state.activeReservationRef !== null || !nextBundle) return deny();
      const nextCap = limits(nextBundle.plan.budget);
      // A replacement may not reset consumed resources or make unknown a
      // finite observed zero. Expired/overrun tasks cannot reserve again.
      if (nextCap && exceeds(state.committed, nextCap)) return deny();
    }
  }
  if (nextExecution.activeRunId === null && state.activeReservationRef !== null) return deny();
  return freeze(state);
}
function previousActiveClosed(prior: ExecutionLedgerV1, next: ExecutionStateV1): boolean {
  return prior.execution.activeRunId !== null && next.activeRunId === null;
}
