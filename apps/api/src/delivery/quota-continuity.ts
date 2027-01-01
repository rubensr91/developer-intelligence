import { z } from 'zod';
import { inspectContextCheckpoint } from './context-checkpoint';
import { GitRevisionV1Schema, sha256 } from './contracts';
import { previewQuotaObservation } from './quota-observation';
import { canonicalDeliveryJson, decodeDeliveryJson, deliveryDigest } from './snapshots';

const alias = (prefix: string) => z.string().regex(new RegExp(`^${prefix}-[A-Z0-9][A-Z0-9_-]{0,62}$`));
const iso = z.iso.datetime({ precision: 3 }).refine(value =>
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
const binding = z.strictObject({
  provider: z.enum(['opencode-go', 'openai-codex']),
  accountId: alias('ACCOUNT'),
  poolId: alias('POOL'),
});
const window = z.strictObject({
  bucketDigest: sha256,
  kind: z.enum(['rolling', 'weekly', 'monthly', 'primary', 'secondary']),
  durationMins: z.number().int().min(1).max(525600).nullable(),
  resetsAt: iso,
});
type Window = z.infer<typeof window>;
const windowKey = (value: Pick<Window, 'bucketDigest' | 'kind'>) => `${value.bucketDigest}:${value.kind}`;
const coverageKey = (value: Pick<Window, 'bucketDigest' | 'kind' | 'durationMins'>) =>
  `${windowKey(value)}:${value.durationMins ?? 'unknown'}`;
const holdFields = {
  schemaVersion: z.literal(1),
  bindingDigest: sha256,
  level: z.enum(['checkpoint', 'exhausted']),
  observedAt: iso,
  operatorRequired: z.boolean(),
  checkpointDigest: sha256.nullable(),
  coverage: z.array(z.string().regex(/^[a-f0-9]{64}:(rolling|weekly|monthly|primary|secondary):([1-9]\d{0,5}|unknown)$/)).max(32),
  windows: z.array(window).max(32),
};
const holdSchema = z.strictObject({ ...holdFields, digest: sha256 }).refine(hold =>
  (hold.operatorRequired || hold.windows.length > 0) &&
  new Set(hold.coverage).size === hold.coverage.length &&
  new Set(hold.windows.map(windowKey)).size === hold.windows.length &&
  hold.windows.every(value => hold.coverage.includes(coverageKey(value))));
type Hold = z.infer<typeof holdSchema>;
type Action = 'observe' | 'warn' | 'checkpoint' | 'pause' | 'await-evidence' | 'resume-review';
const inputSchema = z.strictObject({
  schemaVersion: z.literal(1),
  binding,
  expected: z.strictObject({ taskId: alias('TASK'), revision: GitRevisionV1Schema }),
  observations: z.array(z.unknown()).max(32),
  hold: holdSchema.nullish(),
  checkpoint: z.unknown().optional(),
});
const invalid = () => new Error('Invalid quota continuity input');

function sealHold(fields: Omit<Hold, 'digest'>): Hold {
  return { ...fields, digest: deliveryDigest('evidence', { quotaContinuityHold: fields }) };
}

function inspectHold({ digest, ...fields }: Hold, bindingDigest: string): Omit<Hold, 'digest'> {
  if (bindingDigest !== fields.bindingDigest || sealHold(fields).digest !== digest) throw invalid();
  return fields;
}

function compareWindows(a: Window, b: Window): number {
  return windowKey(a).localeCompare(windowKey(b));
}

export function previewQuotaContinuity(input: unknown, now = Date.now()) {
  try {
    const request = inputSchema.parse(decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(input))));
    const { expected, observations } = request;
    const { provider, accountId, poolId } = request.binding;
    const bindingDigest = deliveryDigest('evidence', { quotaContinuityBinding: { expected, ...request.binding } });
    const prior = request.hold ?? null;
    const priorFields = prior ? inspectHold(prior, bindingDigest) : null;

    const checkpointDigest = request.checkpoint === undefined ? null :
      inspectContextCheckpoint(request.checkpoint, expected).checkpointDigest;
    if (prior?.checkpointDigest && checkpointDigest && prior.checkpointDigest !== checkpointDigest) throw invalid();

    const quota = previewQuotaObservation({ schemaVersion: 1, observations }, now).pools
      .find(pool => pool.provider === provider && pool.accountId === accountId && pool.poolId === poolId);
    const currentWindows = new Map(quota?.windows.map(value => [windowKey(value), value]));
    const currentCoverage = new Set(quota?.windows.map(coverageKey));
    const complete = quota?.state === 'fresh-complete' &&
      (provider !== 'openai-codex' || quota.ordinaryUsageAllowed === true && quota.providerBlocked === false);
    const hardBlock = quota?.providerBlocked === true || quota?.reportedLevel === 'exhausted';
    const level = hardBlock ? 'exhausted' : quota?.reportedLevel === 'checkpoint' ? 'checkpoint' : null;
    let hold = prior;
    if (level && quota && (!prior || Date.parse(quota.observedAt) >= Date.parse(prior.observedAt))) {
      const windows = new Map(prior?.windows.map(entry => [windowKey(entry), entry]));
      const critical = quota.windows.filter(value => value.reportedLevel === 'checkpoint' || value.reportedLevel === 'exhausted');
      let operatorRequired = prior?.operatorRequired === true || quota.providerBlocked === true ||
        (level === 'exhausted' && !critical.some(value => value.reportedLevel === 'exhausted'));
      for (const { bucketDigest, kind, durationMins, resetsAt } of critical) {
        const key = windowKey({ bucketDigest, kind });
        const previous = windows.get(key);
        if (!resetsAt || (previous && previous.durationMins !== durationMins)) {
          operatorRequired = true;
          continue;
        }
        if (!previous || Date.parse(resetsAt) > Date.parse(previous.resetsAt)) {
          if (!previous && windows.size >= 32) operatorRequired = true;
          else windows.set(key, { bucketDigest, kind, durationMins, resetsAt });
        }
      }
      const coverage = [...new Set([...(prior?.coverage ?? []), ...currentCoverage])].sort();
      if (coverage.length > 32) operatorRequired = true;
      hold = sealHold({
        schemaVersion: 1, bindingDigest,
        level: prior?.level === 'exhausted' ? prior.level : level,
        observedAt: quota.observedAt, operatorRequired,
        checkpointDigest: prior?.checkpointDigest ?? checkpointDigest,
        coverage: coverage.length > 32 ? prior?.coverage ?? [] : coverage,
        windows: coverage.length > 32 ? prior?.windows ?? [] : [...windows.values()].sort(compareWindows),
      });
    } else if (priorFields && !priorFields.checkpointDigest && checkpointDigest) {
      hold = sealHold({ ...priorFields, checkpointDigest });
    }

    let action: Action;
    let resumeCandidate: { checkpointDigest: string; reference: string } | null = null;
    if (hold) {
      const renewed = !hold.operatorRequired && !level && complete && quota &&
        Date.parse(quota.observedAt) > Date.parse(hold.observedAt) &&
        hold.coverage.every(key => currentCoverage.has(key)) && hold.windows.every(previous => {
          const current = currentWindows.get(windowKey(previous));
          const oldReset = Date.parse(previous.resetsAt);
          return current?.resetsAt && current.durationMins === previous.durationMins &&
            Date.parse(quota.observedAt) >= oldReset && Date.parse(current.resetsAt) > oldReset;
        });
      if (renewed && checkpointDigest) {
        action = 'resume-review';
        resumeCandidate = { checkpointDigest, reference: deliveryDigest('evidence', { quotaContinuityResume: hold.digest }) };
      } else {
        action = renewed || hold.level === 'checkpoint' && !hardBlock ? 'checkpoint' : 'pause';
      }
    } else {
      action = hardBlock ? 'pause' : !complete ? 'await-evidence' : quota?.reportedLevel === 'warning' ? 'warn' : 'observe';
    }
    return {
      schemaVersion: 1, mode: 'read-only-quota-continuity-preview', trust: 'caller-declared-unverified',
      action, hold, resumeCandidate, observationState: quota?.state ?? 'missing',
      observedAt: quota?.observedAt ?? null, providerRetryAt: quota?.retryAt ?? null,
      recheckNotBefore: hold && !hold.operatorRequired ? hold.windows
        .reduce<string | null>((latest, value) => latest === null || Date.parse(value.resetsAt) > Date.parse(latest) ? value.resetsAt : latest, null) : null,
      capacityVerified: false, executionAuthorized: false, automaticSwitch: false, networkUsed: false, modelCalls: 0,
    } as const;
  } catch {
    throw invalid();
  }
}
