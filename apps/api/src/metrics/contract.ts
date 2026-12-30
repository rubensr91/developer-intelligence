// Canonical, adapter-independent read-only import contract. All intervals and
// observations are bounded by the exporter; never infer complete task coverage.
export type TaskOutcome = 'completed' | 'failed' | 'blocked' | 'cancelled' | 'unknown';

export interface ObservedMetricV1 {
  /** Sum of known values only; null if no known values or sum cannot be represented safely. */
  knownSubtotal: number | null;
  /** Sum only if every observed row has a known value. Not a full-task total. */
  observedValue: number | null;
  knownObservations: number;
  missingObservations: number;
}

export interface UsageV1 {
  observations: number;
  tokens: {
    uncachedInput: ObservedMetricV1;
    outputIncludingReasoning: ObservedMetricV1;
    reasoningIncludedInOutput: ObservedMetricV1;
    cacheRead: ObservedMetricV1;
    cacheWrite: ObservedMetricV1;
    totalExcludingDoubleCount: ObservedMetricV1;
  };
  money: {
    currency: 'USD';
    /** Provider/catalog estimate; not billed amount. */
    estimatedCost: ObservedMetricV1;
    listPrice: ObservedMetricV1;
    balanceCharge: ObservedMetricV1;
    /** Consumption valued in USD, not subscription fee. */
    allowanceConsumption: ObservedMetricV1;
  };
}

export interface UsageStreamV1 extends UsageV1 {
  /** Adapter-defined identifier; two streams may observe the same request. Never sum them. */
  id: string;
  byModel: Array<{ model: string | null; usage: UsageV1 }>;
}

export interface TaskMetricsV1 {
  /** Adapter-specific opaque identifier; stable on repeat imports. */
  taskId: string;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  outcome: TaskOutcome;
  usageCoverage: 'partial' | 'none';
  streams: UsageStreamV1[];
}

export interface MetricsImportV1 {
  schemaVersion: 1;
  adapter: { id: string; version: number };
  coverage: 'partial';
  omittedEvents: number;
  tasks: TaskMetricsV1[];
}

export interface TaskInventoryV1 {
  schemaVersion: 1;
  adapter: { id: string; version: number };
  coverage: 'partial';
  omittedEvents: number;
  tasks: Array<{
    metrics: TaskMetricsV1;
    activity: {
      retries: { observed: number; coverage: 'partial' };
      blocked: { observed: number; coverage: 'partial' };
      reviews: { approved: number; changesRequested: number; commented: number; unknown: number; coverage: 'partial' };
      validations: { passed: number; failed: number; skipped: number; unknown: number; coverage: 'partial' };
    };
    attempts: null;
    acceptance: null;
    ciWaitMs: null;
    activeMs: null;
    reworkMs: null;
  }>;
}

/** Implementations read only a caller-selected source. No network or IDE dependency in the contract. */
export interface MetricsAdapterV1<Input> {
  import(input: Input): MetricsImportV1;
}
