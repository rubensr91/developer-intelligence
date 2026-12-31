import { z } from 'zod';
import { dogfoodComparison } from './dogfood-comparison';
import { metricsView } from './metrics';
import { PairedComparisonInputV1Schema } from './paired-comparison';

const id = (prefix: string) => z.string().regex(new RegExp(`^${prefix}-[A-Z0-9][A-Z0-9_-]{0,62}$`));
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const count = z.number().int().min(0).max(1_000_000_000);
const invalid = (): never => { throw new Error('Invalid gateway evaluation input'); };
const evidence = z.strictObject({ reference: id('REF'), digest });
const gold = z.array(id('GOLD')).max(128).refine(rows => new Set(rows).size === rows.length);
const check = z.strictObject({
  result: z.enum(['pass', 'fail', 'unknown']), evidence: evidence.nullable(),
}).refine(value => (value.result === 'unknown') === (value.evidence === null));
const quality = z.strictObject({
  recovered: gold, escapes: count, tests: check, qa: check,
});
const transportFields = {
  promptBytes: count, catalogBytes: count, initializationBytes: count, requestBytes: count, responseBytes: count,
  toolCalls: count, gatewayCalls: count, rereads: count, toolFailures: count, toolWallMs: count.nullable(),
};
const transport = z.strictObject(transportFields).refine(row =>
  Math.max(row.gatewayCalls, row.rereads, row.toolFailures) <= row.toolCalls &&
  (row.toolCalls > 0 || (row.requestBytes === 0 && row.responseBytes === 0 && !row.toolWallMs)));
const attempt = z.strictObject({
  attemptId: id('ATTEMPT'), observationId: id('OBS'),
  transport: transport.nullable(), quality: quality.nullable(),
  usageEvidence: z.strictObject({
    scope: z.literal('attempt'), evidence,
    snapshot: z.strictObject({
      attemptNumber: z.number().int().min(1).max(10_000_000),
      planDigest: digest, history: z.array(z.unknown()).min(1).max(32),
    }).optional(),
  }).nullable(),
});
const evaluation = z.strictObject({
  schemaVersion: z.literal(1), kind: z.enum(['offline-fixture', 'host-observation']),
  mode: z.enum(['gateway-enabled-unused', 'gateway-used']),
  comparison: PairedComparisonInputV1Schema,
  oracles: z.array(z.strictObject({ pairId: id('PAIR'), required: gold.refine(rows => rows.length > 0) })).max(32),
  attempts: z.array(attempt).max(2048),
});
export type GatewayEvaluationInput = z.input<typeof evaluation>;
type Transport = z.output<typeof transport>;
type Arm = GatewayEvaluationInput['comparison']['pairs'][number]['baseline'];
type Measurement = Arm['attempts'][number]['measurements'][number];

function microUsd(value: string) {
  const [mantissa, exponent = '0'] = value.split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  const digits = BigInt(whole + fraction);
  const shift = 6 + Number(exponent) - fraction.length;
  if (shift >= 0) return (digits * 10n ** BigInt(shift)).toString();
  const divisor = 10n ** BigInt(-shift);
  return digits % divisor === 0n ? (digits / divisor).toString() : null;
}
function snapshotMeasurements(receipt: NonNullable<z.output<typeof attempt>['usageEvidence']>,
  arm: Arm, a: Arm['attempts'][number], sourceKeys: Set<string>): Measurement[] {
  if (!receipt.snapshot) return a.measurements;
  const { history, attemptNumber, planDigest } = receipt.snapshot;
  const view = metricsView(history);
  const row = view.rows[0];
  const last = z.looseObject({ snapshotDigest: digest }).parse(history.at(-1));
  if (view.rows.length !== 1 || row.scopeSemantics !== 'explicit-scope-snapshot' || row.binding.scope !== 'attempt'
    || row.binding.taskId !== arm.binding.taskId || row.binding.runId !== arm.runId
    || row.binding.specDigest !== arm.binding.specDigest || row.binding.policyDigest !== arm.binding.policyDigest
    || row.binding.attempt !== attemptNumber || row.binding.planDigest !== planDigest
    || row.startedAt !== a.startedAt || row.finishedAt !== a.finishedAt
    || row.binding.bindingRef !== receipt.evidence.reference || last.snapshotDigest !== receipt.evidence.digest
    || sourceKeys.has(row.source.key)) return invalid();
  const selected = row.streams.find(s => s.stream.id === arm.streamId);
  if (!selected?.linkedCurrent || selected.state !== 'current') return invalid();
  sourceKeys.add(row.source.key);
  const { tokens, money } = selected.stream;
  const values = {
    'uncached-input': tokens.uncachedInput.knownSubtotal,
    'cache-read': tokens.cacheRead.knownSubtotal,
    'cache-write': tokens.cacheWrite.knownSubtotal,
    'output-including-reasoning': tokens.outputIncludingReasoning.knownSubtotal,
    'reasoning-included-in-output': tokens.reasoningIncludedInOutput.knownSubtotal,
    'total-tokens': tokens.totalExcludingDoubleCount.knownSubtotal,
    'estimated-cost': money.estimatedCost.knownSubtotal,
    'list-price': money.listPrice.knownSubtotal,
    'balance-charge': money.balanceCharge.knownSubtotal,
    'allowance-consumption': money.allowanceConsumption.knownSubtotal,
  };
  return a.measurements.map(m => {
    if (m.id === 'attempt-wall') return m;
    if (m.coverage !== 'unknown') return invalid();
    const raw = values[m.id];
    const observedLower = raw === null ? null : typeof raw === 'number' ? String(raw) : microUsd(raw);
    return { ...m, observedLower, coverage: observedLower === null ? 'unknown' : 'partial' };
  });
}

const byteFields = ['promptBytes', 'catalogBytes', 'initializationBytes', 'requestBytes', 'responseBytes'] as const;
function totalBytes(row: Transport) {
  return byteFields.reduce((total, key) => total + row[key], 0);
}
function sumTransport(rows: Transport[]) {
  const sum = (key: keyof Transport) => rows.reduce((acc, row) => acc + (row[key] ?? 0), 0);
  return {
    promptBytes: sum('promptBytes'), catalogBytes: sum('catalogBytes'), initializationBytes: sum('initializationBytes'),
    requestBytes: sum('requestBytes'), responseBytes: sum('responseBytes'),
    toolCalls: sum('toolCalls'), gatewayCalls: sum('gatewayCalls'), rereads: sum('rereads'),
    toolFailures: sum('toolFailures'), toolWallMs: rows.some(row => row.toolWallMs === null) ? null : sum('toolWallMs'),
    totalBytes: rows.reduce((acc, row) => acc + totalBytes(row), 0),
  };
}
function uniqueMap<T>(rows: T[], key: (row: T) => string) {
  const map = new Map(rows.map(row => [key(row), row]));
  if (map.size !== rows.length) return invalid();
  return map;
}

export function evaluateGatewayAttempts(input: unknown) {
  const parsed = evaluation.safeParse(input);
  if (!parsed.success) return invalid();
  const { kind, mode, comparison } = parsed.data;
  const observations = uniqueMap(parsed.data.attempts, a => a.attemptId);
  const oracles = uniqueMap(parsed.data.oracles, a => a.pairId);
  const usageRefs = new Set<string>();
  const usageDigests = new Set<string>();
  const usageSourceKeys = new Set<string>();

  function reportArm(arm: Arm, required: Set<string>, gatewayAllowed: boolean) {
    const sorted = [...arm.attempts].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    const attempts = sorted.map(a => {
      const row = observations.get(a.attemptId);
      if (!row || row.observationId !== a.observationId) return invalid();
      observations.delete(a.attemptId);
      const hasProviderValues = a.measurements.some(m => m.id !== 'attempt-wall' && m.observedLower !== null);
      const receipt = row.usageEvidence?.evidence;
      if ((!row.usageEvidence?.snapshot && hasProviderValues !== Boolean(receipt)) ||
        (kind === 'offline-fixture' && receipt)) return invalid();
      if (receipt) {
        if (usageRefs.has(receipt.reference) || usageDigests.has(receipt.digest)) return invalid();
        usageRefs.add(receipt.reference);
        usageDigests.add(receipt.digest);
      }
      if (row.usageEvidence?.snapshot) {
        a.measurements = snapshotMeasurements(row.usageEvidence, arm, a, usageSourceKeys);
      }
      if (!gatewayAllowed && row.transport?.gatewayCalls) return invalid();
      const q = row.quality;
      if (q?.recovered.some(hit => !required.has(hit))) return invalid();
      const bytes = row.transport === null ? null : totalBytes(row.transport);
      return {
        attemptId: a.attemptId, observationId: a.observationId, outcome: a.outcome, rework: a.rework,
        transport: row.transport, totalBytes: bytes,
        estimatedInputTokens: bytes === null ? null : Math.ceil(bytes / 4),
        measurements: a.measurements, usageEvidence: receipt ? { scope: 'attempt', evidence: receipt,
          basis: row.usageEvidence?.snapshot ? 'metrics-186-partial' : 'caller-declared' } : null,
        quality: q && { ...q, mandatoryHits: q.recovered.length, mandatoryTotal: required.size },
      };
    });
    const final = attempts.at(-1)!;
    if (arm.acceptance.outcome === 'accepted' && (final.outcome !== 'completed' ||
      final.quality?.mandatoryHits !== required.size || final.quality.escapes !== 0 ||
      final.quality.tests.result !== 'pass' || final.quality.qa.result !== 'pass')) return invalid();
    const rows = attempts.flatMap(a => a.transport === null ? [] : [a.transport]);
    return {
      runId: arm.runId, acceptance: arm.acceptance.outcome, attemptCoverage: arm.attemptCoverage, attempts,
      totals: arm.attemptCoverage === 'complete' && rows.length === attempts.length ? sumTransport(rows) : null,
    };
  }

  const tasks = comparison.pairs.map(pair => {
    const oracle = oracles.get(pair.pairId);
    if (!oracle) return invalid();
    oracles.delete(pair.pairId);
    return {
      pairId: pair.pairId, taskId: pair.baseline.binding.taskId,
      baseline: reportArm(pair.baseline, new Set(oracle.required), false),
      candidate: reportArm(pair.candidate, new Set(oracle.required), mode === 'gateway-used'),
    };
  });
  if (observations.size || oracles.size) return invalid();
  const provider = dogfoodComparison(comparison);
  const totalsAvailable = tasks.length > 0 && tasks.every(t => t.baseline.totals !== null && t.candidate.totals !== null &&
    (mode !== 'gateway-used' || t.candidate.totals.gatewayCalls > 0));
  const rate = (side: 'baseline' | 'candidate') => {
    const accepted = provider.comparison[side]?.acceptedTaskObservations;
    if (!totalsAvailable || !accepted) return null;
    return { numerator: String(tasks.reduce((acc, task) => acc + task[side].totals!.totalBytes, 0)),
      denominator: String(accepted) };
  };
  const baselinePerAcceptedTask = rate('baseline');
  const candidatePerAcceptedTask = rate('candidate');
  const qualityRegression = tasks.some(t => t.baseline.acceptance === 'accepted' && t.candidate.acceptance !== 'accepted');
  return {
    schemaVersion: 1 as const, kind, mode, tasks, provider,
    estimator: 'heuristic-utf8-bytes-div-4-v1' as const,
    byteComparison: !qualityRegression && baselinePerAcceptedTask && candidatePerAcceptedTask
      ? { baselinePerAcceptedTask, candidatePerAcceptedTask } : null,
    qualityRegression,
    independentAcceptanceVerified: false as const, sourceAttributionVerified: false as const,
    executionAuthorized: false as const,
  };
}

const routeInput = z.strictObject({
  task: z.enum(['small-or-known-range', 'large-source', 'large-output']),
  grant: z.enum(['none', 'source', 'output', 'both']),
  nativeTotalBytes: count.nullable(), gatewayTotalBytes: count.nullable(),
  mandatoryEvidencePreserved: z.boolean().nullable(),
});
export function selectGatewayRoute(input: unknown) {
  const parsed = routeInput.safeParse(input);
  if (!parsed.success) return invalid();
  const { task, grant, nativeTotalBytes, gatewayTotalBytes, mandatoryEvidencePreserved } = parsed.data;
  const reason = task === 'small-or-known-range' ? 'small-or-known-range'
    : grant !== 'both' && !(grant === 'source' && task === 'large-source') && !(grant === 'output' && task === 'large-output') ? 'grant-not-observed'
    : mandatoryEvidencePreserved !== true ? 'mandatory-evidence-unconfirmed'
    : nativeTotalBytes === null || nativeTotalBytes === 0 || gatewayTotalBytes === null || gatewayTotalBytes === 0 ? 'byte-comparison-unavailable'
    : gatewayTotalBytes * 10 > nativeTotalBytes * 7 ? 'insufficient-byte-advantage'
    : 'fixture-byte-advantage';
  return {
    route: reason !== 'fixture-byte-advantage' ? 'native' : task === 'large-output' ? 'gateway-output' : 'gateway-search-slice',
    reason, trust: 'caller-declared-unverified' as const, executionAuthorized: false as const,
  };
}
