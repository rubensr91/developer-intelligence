import { RADAR_SOURCE_CATALOG } from '../radar-sources';

export type ProviderName = 'openai' | 'anthropic';
export type AiConfig = {
  provider: ProviderName; model: string; credential: string; sourceIds: string[];
  maxInputTokens: number; maxOutputTokens: number; maxCostMicros: number;
  inputRateMicros: number; outputRateMicros: number;
};

// Parse decimal USD to integer microdollars, without binary floating point rounding.
function micros(raw: string | undefined, field: string, maximum: number): number {
  if (!raw || !/^\d{1,4}(?:\.\d{1,6})?$/.test(raw)) throw new Error(`Invalid ${field}`);
  const [whole, fraction = ''] = raw.split('.');
  const value = Number(whole) * 1_000_000 + Number(fraction.padEnd(6, '0'));
  if (value <= 0 || value > maximum) throw new Error(`Invalid ${field}`);
  return value;
}
function integer(raw: string | undefined, field: string, min: number, max: number): number {
  if (!raw || !/^\d{1,6}$/.test(raw)) throw new Error(`Invalid ${field}`);
  const value = Number(raw);
  if (value < min || value > max) throw new Error(`Invalid ${field}`);
  return value;
}

export function loadAiConfig(env: NodeJS.ProcessEnv): AiConfig | null {
  const provider = env.AI_PROVIDER;
  if (!provider || provider === 'none') return null;
  if (provider !== 'openai' && provider !== 'anthropic') throw new Error('Invalid AI_PROVIDER');
  const model = env.AI_MODEL ?? '';
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(model)) throw new Error('Invalid AI_MODEL');
  const keyName = provider === 'openai' ? 'OPENAI_API_KEY' : 'ANTHROPIC_API_KEY';
  const credential = env[keyName];
  if (!credential || !/^[\x21-\x7e]{1,2048}$/.test(credential)) throw new Error('Missing or invalid provider credential');
  const sourceIds = env.AI_RADAR_SOURCES?.split(',').map(s => s.trim()) ?? [];
  if (!sourceIds.length || new Set(sourceIds).size !== sourceIds.length || sourceIds.some(id => !RADAR_SOURCE_CATALOG.some(source => source.id === id))) {
    throw new Error('Invalid AI_RADAR_SOURCES; explicitly select approved catalog sources');
  }
  return {
    provider, model, credential, sourceIds,
    maxInputTokens: integer(env.AI_MAX_INPUT_TOKENS, 'AI_MAX_INPUT_TOKENS', 256, 100000),
    maxOutputTokens: integer(env.AI_MAX_OUTPUT_TOKENS, 'AI_MAX_OUTPUT_TOKENS', 128, 8192),
    maxCostMicros: micros(env.AI_MAX_COST_USD, 'AI_MAX_COST_USD', 10_000_000),
    inputRateMicros: micros(env.AI_INPUT_USD_PER_MILLION, 'AI_INPUT_USD_PER_MILLION', 1_000_000_000),
    outputRateMicros: micros(env.AI_OUTPUT_USD_PER_MILLION, 'AI_OUTPUT_USD_PER_MILLION', 1_000_000_000),
  };
}

export function estimateCostMicros(input: number, output: number, config: Pick<AiConfig, 'inputRateMicros' | 'outputRateMicros'>): number {
  if (![input, output].every(value => Number.isSafeInteger(value) && value >= 0)) throw new Error('Invalid token usage');
  const sum = BigInt(input) * BigInt(config.inputRateMicros) + BigInt(output) * BigInt(config.outputRateMicros);
  const rounded = (sum + 999_999n) / 1_000_000n;
  if (rounded > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Token cost out of range');
  return Number(rounded);
}
