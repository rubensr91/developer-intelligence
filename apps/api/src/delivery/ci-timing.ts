import { z } from 'zod';
import { canonicalDeliveryJson, decodeDeliveryJson } from './snapshots';

const positive = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const duration = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const instant = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  .refine(value => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
const job = z.strictObject({
  jobId: positive, runAttempt: positive,
  status: z.enum(['queued', 'pending', 'requested', 'waiting', 'in_progress', 'completed']),
  conclusion: z.enum(['success', 'failure', 'cancelled', 'skipped', 'timed_out', 'neutral', 'action_required', 'stale', 'startup_failure']).nullable(),
  createdAt: instant.nullable(), startedAt: instant.nullable(), completedAt: instant.nullable(),
}).refine(value =>
  (value.createdAt === null || value.startedAt === null || value.createdAt <= value.startedAt) &&
  (value.createdAt === null || value.completedAt === null || value.createdAt <= value.completedAt) &&
  (value.startedAt === null || value.completedAt === null || value.startedAt <= value.completedAt) &&
  (value.status === 'completed' ? value.completedAt !== null : value.completedAt === null && value.conclusion === null));
const inputSchema = z.strictObject({
  schemaVersion: z.literal(1), runId: positive, runAttempt: positive,
  link: z.strictObject({ issue: positive.nullable(), pr: positive.nullable(), headSha: z.string().regex(/^[a-f0-9]{40}$/).nullable() }),
  inventoryCoverage: z.enum(['complete', 'partial', 'unknown']),
  jobs: z.array(job).max(512),
  billing: z.strictObject({ billedMs: duration, proofRef: z.string().regex(/^REF-[A-Z0-9][A-Z0-9_-]{0,62}$/) }).nullable(),
});
type Job = z.infer<typeof job>;
const invalid = (): never => { throw new Error('Invalid CI timing input'); };
function metric(values: number[], totalJobs: number, completeInventory: boolean) {
  const sum = values.reduce((total, value) => total + value, 0);
  if (!Number.isSafeInteger(sum)) return invalid();
  const knownSubtotal = values.length ? sum : null;
  return { knownSubtotal, completeTotal: completeInventory && totalJobs > 0 && values.length === totalJobs ? knownSubtotal : null,
    knownJobs: values.length, missingJobs: totalJobs - values.length };
}
function union(intervals: Array<[number, number]>) {
  const sorted = intervals.sort((a, b) => a[0] - b[0]);
  let start = sorted[0][0], end = sorted[0][1], sum = 0;
  for (const [nextStart, nextEnd] of sorted.slice(1)) {
    if (nextStart <= end) end = Math.max(end, nextEnd);
    else { sum += end - start; start = nextStart; end = nextEnd; }
  }
  sum += end - start;
  return Number.isSafeInteger(sum) ? sum : invalid();
}
export function summarizeCiTiming(input: unknown) {
  const parsed = inputSchema.parse(decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(input), 'utf8')));
  const unique = new Map<number, Job>();
  for (const row of parsed.jobs) {
    if (row.runAttempt !== parsed.runAttempt) return invalid();
    const previous = unique.get(row.jobId);
    if (previous && canonicalDeliveryJson(previous) !== canonicalDeliveryJson(row)) return invalid();
    unique.set(row.jobId, row);
  }
  const rows = [...unique.values()], completeInventory = parsed.inventoryCoverage === 'complete';
  const queue = rows.flatMap(row => row.createdAt && row.startedAt ? [Date.parse(row.startedAt) - Date.parse(row.createdAt)] : []);
  const elapsed = rows.flatMap(row => row.startedAt && row.completedAt ? [Date.parse(row.completedAt) - Date.parse(row.startedAt)] : []);
  const queueMs = metric(queue, rows.length, completeInventory);
  const jobElapsedMs = metric(elapsed, rows.length, completeInventory);
  const fullyTimed = jobElapsedMs.completeTotal !== null;
  const allCreated = rows.length > 0 && rows.every(row => row.createdAt !== null);
  const concurrentJobWallMs = fullyTimed ? union(rows.map(row => [Date.parse(row.startedAt!), Date.parse(row.completedAt!)])) : null;
  const firstJobCreatedToLastCompletedMs = fullyTimed && allCreated
    ? Math.max(...rows.map(row => Date.parse(row.completedAt!))) - Math.min(...rows.map(row => Date.parse(row.createdAt!))) : null;
  if (firstJobCreatedToLastCompletedMs !== null && !Number.isSafeInteger(firstJobCreatedToLastCompletedMs)) return invalid();
  return {
    schemaVersion: 1 as const, runId: parsed.runId, runAttempt: parsed.runAttempt, link: parsed.link,
    inventoryCoverage: parsed.inventoryCoverage, trust: 'caller-declared-unverified' as const,
    jobs: { unique: rows.length, duplicateRows: parsed.jobs.length - rows.length,
      completed: rows.filter(row => row.status === 'completed').length,
      failed: rows.filter(row => row.conclusion === 'failure' || row.conclusion === 'timed_out' || row.conclusion === 'startup_failure').length,
      cancelled: rows.filter(row => row.conclusion === 'cancelled').length },
    queueMs, jobElapsedMs, concurrentJobWallMs, firstJobCreatedToLastCompletedMs,
    billing: { billedMs: parsed.billing?.billedMs ?? null, coverage: parsed.billing ? 'reported' as const : 'none' as const },
    executionAuthorized: false as const,
  };
}
