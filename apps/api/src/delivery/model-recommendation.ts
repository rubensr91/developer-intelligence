/** A pure advisory function. All rates, token estimates and evidence are supplied by the operator. */
export interface ModelRecommendationInput {
  readonly asOfMs: number;
  readonly task: {
    readonly taskClass: string;
    readonly requiredCapabilities: readonly string[];
    readonly estimatedInputTokens: number;
    readonly estimatedOutputTokens: number;
    readonly maxListCostMicroUsd: number;
    readonly evaluationId: string;
    readonly minSamples: number;
    readonly minPassRateBps: number;
    readonly maxPriceAgeMs: number;
    readonly maxEvidenceAgeMs: number;
  };
  readonly priceSnapshot: {
    readonly version: string;
    readonly effectiveAtMs: number;
    readonly currency: string;
    readonly models: readonly ModelCandidate[];
  } | null;
}

export interface ModelCandidate {
  readonly modelId: string;
  readonly capabilities: readonly string[] | null;
  readonly pricing: {
    readonly kind: string;
    readonly inputMicroUsdPerMillion: number;
    readonly outputMicroUsdPerMillion: number;
  } | null;
  readonly quality: {
    readonly evaluationId: string;
    readonly taskClass: string;
    readonly observedAtMs: number;
    readonly samples: number;
    readonly passed: number;
  } | null;
}

type ExcludedReason = 'capability-missing' | 'capabilities-unknown' | 'quality-unknown'
  | 'quality-stale' | 'quality-incomparable' | 'quality-insufficient-samples' | 'quality-below-minimum'
  | 'price-unknown' | 'price-incomparable' | 'estimate-overflow' | 'budget-exceeded';
type AbstainReason = 'invalid-input' | 'price-snapshot-unknown' | 'price-snapshot-stale'
  | 'price-snapshot-incomparable' | 'uncertain-candidates' | 'no-eligible-model';

interface EligibleCandidate {
  readonly modelId: string;
  readonly status: 'eligible';
  readonly estimatedListCostMicroUsd: number;
  readonly observedQuality: { readonly passed: number; readonly samples: number };
}
interface ExcludedCandidate {
  readonly modelId: string;
  readonly status: 'excluded' | 'uncertain';
  readonly reason: ExcludedReason;
}
export type CandidateDecision = EligibleCandidate | ExcludedCandidate;

interface CommonResult {
  readonly executionAuthorized: false;
  readonly automaticSwitch: false;
  readonly chargeMicroUsd: null;
  readonly allowanceMicroUsd: null;
  readonly candidates: readonly CandidateDecision[];
}
export type ModelRecommendation = CommonResult & (
  | { readonly status: 'abstain'; readonly reason: AbstainReason }
  | { readonly status: 'recommend'; readonly reason: 'lowest-estimated-list-cost'; readonly snapshotVersion: string;
    readonly effectiveAtMs: number; readonly recommended: EligibleCandidate }
);

const MICRO_PER_MILLION = 1_000_000n;
const BASE_POINTS = 10_000n;
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const MAX_MODELS = 100;
const MAX_CAPABILITIES = 32;
const validId = (id: unknown): id is string =>
  typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(id);
const nonnegative = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const positive = (value: unknown): value is number => nonnegative(value) && value > 0;
const validIds = (ids: unknown): ids is readonly string[] =>
  Array.isArray(ids) && ids.length <= MAX_CAPABILITIES && [...ids].every(validId) && new Set(ids).size === ids.length;

function compareId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function common(candidates: readonly CandidateDecision[] = []): CommonResult {
  return { executionAuthorized: false, automaticSwitch: false, chargeMicroUsd: null, allowanceMicroUsd: null, candidates };
}

function abstain(reason: AbstainReason, candidates: readonly CandidateDecision[] = []): ModelRecommendation {
  return { ...common(candidates), status: 'abstain', reason };
}

function assess(model: ModelCandidate, input: ModelRecommendationInput): CandidateDecision {
  const { task, asOfMs } = input;
  const fail = (status: 'excluded' | 'uncertain', reason: ExcludedReason): ExcludedCandidate =>
    ({ modelId: model.modelId, status, reason });

  if (!validIds(model.capabilities)) return fail('uncertain', 'capabilities-unknown');
  if (task.requiredCapabilities.some(c => !model.capabilities?.includes(c))) return fail('excluded', 'capability-missing');

  const q = model.quality;
  if (!q || !positive(q.samples) || !nonnegative(q.passed) || q.passed > q.samples || !nonnegative(q.observedAtMs)) {
    return fail('uncertain', 'quality-unknown');
  }
  if (q.evaluationId !== task.evaluationId || q.taskClass !== task.taskClass) return fail('uncertain', 'quality-incomparable');
  if (q.observedAtMs > asOfMs || asOfMs - q.observedAtMs > task.maxEvidenceAgeMs) return fail('uncertain', 'quality-stale');
  if (q.samples < task.minSamples) return fail('uncertain', 'quality-insufficient-samples');
  if (BigInt(q.passed) * BASE_POINTS < BigInt(task.minPassRateBps) * BigInt(q.samples)) {
    return fail('excluded', 'quality-below-minimum');
  }

  const p = model.pricing;
  if (!p) return fail('uncertain', 'price-unknown');
  // Flat, uncached text-list rate only. Other pricing schemes may have hidden dimensions.
  if (p.kind !== 'flat-uncached-text') return fail('uncertain', 'price-incomparable');
  if (!nonnegative(p.inputMicroUsdPerMillion) || !nonnegative(p.outputMicroUsdPerMillion)) {
    return fail('uncertain', 'price-unknown');
  }
  const numerator = BigInt(task.estimatedInputTokens) * BigInt(p.inputMicroUsdPerMillion)
    + BigInt(task.estimatedOutputTokens) * BigInt(p.outputMicroUsdPerMillion);
  const ceiling = (numerator + MICRO_PER_MILLION - 1n) / MICRO_PER_MILLION;
  if (ceiling > MAX_SAFE) return fail('uncertain', 'estimate-overflow');
  if (ceiling > BigInt(task.maxListCostMicroUsd)) return fail('excluded', 'budget-exceeded');
  return {
    modelId: model.modelId, status: 'eligible', estimatedListCostMicroUsd: Number(ceiling),
    observedQuality: { passed: q.passed, samples: q.samples },
  };
}

function compareEligible(a: EligibleCandidate, b: EligibleCandidate): number {
  if (a.estimatedListCostMicroUsd !== b.estimatedListCostMicroUsd) {
    return a.estimatedListCostMicroUsd < b.estimatedListCostMicroUsd ? -1 : 1;
  }
  const left = BigInt(a.observedQuality.passed) * BigInt(b.observedQuality.samples);
  const right = BigInt(b.observedQuality.passed) * BigInt(a.observedQuality.samples);
  return left > right ? -1 : left < right ? 1 : compareId(a.modelId, b.modelId);
}

export function rankEligibleCandidates(decisions: readonly CandidateDecision[]): EligibleCandidate[] {
  return decisions.filter((c): c is EligibleCandidate => c.status === 'eligible').sort(compareEligible);
}

export function recommendModel(input: ModelRecommendationInput): ModelRecommendation {
  const task = input?.task;
  if (!task || !nonnegative(input.asOfMs) || !validId(task.taskClass) || !validId(task.evaluationId)
    || !validIds(task.requiredCapabilities) || !nonnegative(task.estimatedInputTokens) || !nonnegative(task.estimatedOutputTokens)
    || (task.estimatedInputTokens === 0 && task.estimatedOutputTokens === 0) || !nonnegative(task.maxListCostMicroUsd)
    || !positive(task.minSamples) || !nonnegative(task.minPassRateBps) || task.minPassRateBps > Number(BASE_POINTS)
    || !positive(task.maxPriceAgeMs) || !positive(task.maxEvidenceAgeMs)) return abstain('invalid-input');

  const snapshot = input.priceSnapshot;
  if (!snapshot) return abstain('price-snapshot-unknown');
  if (!validId(snapshot.version) || !nonnegative(snapshot.effectiveAtMs)
    || !Array.isArray(snapshot.models) || snapshot.models.length > MAX_MODELS) return abstain('invalid-input');
  if (snapshot.currency !== 'USD') return abstain('price-snapshot-incomparable');
  if (snapshot.effectiveAtMs > input.asOfMs || input.asOfMs - snapshot.effectiveAtMs > task.maxPriceAgeMs) {
    return abstain('price-snapshot-stale');
  }
  const ids = new Set<string>();
  for (const model of snapshot.models) {
    if (!model || !validId(model.modelId) || ids.has(model.modelId)) return abstain('invalid-input');
    ids.add(model.modelId);
  }
  const decisions = [...snapshot.models].sort((a, b) => compareId(a.modelId, b.modelId)).map(model => assess(model, input));
  // Do not label a model cheapest if an otherwise possible competitor cannot be compared.
  if (decisions.some(c => c.status === 'uncertain')) return abstain('uncertain-candidates', decisions);
  const eligible = rankEligibleCandidates(decisions);
  if (!eligible.length) return abstain('no-eligible-model', decisions);
  return {
    ...common(decisions), status: 'recommend', reason: 'lowest-estimated-list-cost',
    snapshotVersion: snapshot.version, effectiveAtMs: snapshot.effectiveAtMs, recommended: eligible[0],
  };
}
