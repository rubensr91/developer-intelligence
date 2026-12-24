import type { RadarApiResponse } from '../radar';
import { RADAR_SOURCE_CATALOG } from '../radar-sources';
import { estimateCostMicros, type AiConfig } from './config';
import { makeEvidence, reportInput, validateReport, type Evidence, type Report } from './report';
import { type ModelProvider, type Usage } from './providers';

export type AiStatus = 'ok' | 'not-configured' | 'preview' | 'no-evidence' | 'budget-exceeded' | 'provider-error' | 'usage-unknown' | 'invalid-output' | 'refused' | 'incomplete';
export type AiResult = {
  status: AiStatus; provider?: string; model?: string; inputCount?: number; reservedInputTokens?: number;
  maxOutputTokens?: number; estimatedMaxCostUsd?: number; usage: Usage | null;
  estimatedCostUsd: number | null; report: Report | null; evidence: Evidence[];
  radarStatus?: string; checkedAt?: string; failedSources?: string[];
};
const empty = (status: AiStatus): AiResult => ({ status, usage: null, estimatedCostUsd: null, report: null, evidence: [] });

export async function analyzeRadar(config: AiConfig, provider: ModelProvider, radar: RadarApiResponse): Promise<AiResult> {
  const context = { provider: config.provider, model: config.model, radarStatus: radar.status, checkedAt: radar.checkedAt, failedSources: radar.failedSources };
  const approvedSources = new Set(RADAR_SOURCE_CATALOG.filter(source => config.sourceIds.includes(source.id)).map(source => source.source));
  const approvedItems = radar.items.filter(item => approvedSources.has(item.source));
  if (radar.status === 'unavailable' || !approvedItems.length) return { ...empty('no-evidence'), ...context };
  const evidence = makeEvidence(approvedItems);
  const input = reportInput(evidence);
  let inputCount: number;
  try { inputCount = await provider.countInput(input); }
  catch { return { ...empty('provider-error'), ...context }; }
  if (!Number.isSafeInteger(inputCount) || inputCount <= 0 || inputCount > config.maxInputTokens) return { ...empty('budget-exceeded'), ...context };
  // Allow for provider counting vs generation overhead, including schema formatting.
  const reservedInputTokens = inputCount + Math.max(128, Math.ceil(inputCount / 10));
  const maxCost = estimateCostMicros(reservedInputTokens, config.maxOutputTokens, config);
  const preflight = { ...context, inputCount, reservedInputTokens, maxOutputTokens: config.maxOutputTokens, estimatedMaxCostUsd: maxCost / 1_000_000 };
  if (reservedInputTokens > config.maxInputTokens || maxCost > config.maxCostMicros) return { ...empty('budget-exceeded'), ...preflight };
  let response;
  try { response = await provider.generate(input); }
  catch { return { ...empty('provider-error'), ...preflight }; }
  const usage = response.usage;
  if (!usage) return { ...empty('usage-unknown'), ...preflight };
  // No cache writes requested. If the provider nevertheless reports them, pricing is unknown.
  if (usage.cacheWriteTokens) return { ...empty('usage-unknown'), ...preflight, usage };
  let actualCost: number;
  try { actualCost = estimateCostMicros(usage.inputTokens, usage.outputTokens, config); }
  catch { return { ...empty('usage-unknown'), ...preflight, usage }; }
  const observed = { ...preflight, usage, estimatedCostUsd: actualCost / 1_000_000 };
  if (usage.inputTokens > config.maxInputTokens || usage.outputTokens > config.maxOutputTokens || actualCost > config.maxCostMicros) return { ...empty('budget-exceeded'), ...observed };
  if (response.state !== 'ok') return { ...empty(response.state === 'invalid' ? 'invalid-output' : response.state), ...observed };
  const report = response.text ? validateReport(response.text, evidence) : null;
  if (!report) return { ...empty('invalid-output'), ...observed };
  return { ...empty('ok'), ...observed, report, evidence: evidence.filter(item => report.items.some(insight => insight.evidenceId === item.id)) };
}

export function disabledResult(status: 'not-configured' | 'preview'): AiResult { return empty(status); }
