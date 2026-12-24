import { RadarService } from '../radar-service';
import { loadDeploymentConfig } from '../deployment-config';
import { loadAiConfig } from './config';
import { createProvider } from './providers';
import { analyzeRadar, disabledResult, type AiResult } from './service';

// Local, one-shot explicit CLI: no HTTP endpoint, scheduler, retries, or remote tools.
export async function runAiRadar(args: string[], env: NodeJS.ProcessEnv = process.env, fetcher: typeof fetch = fetch): Promise<AiResult> {
  if (args.length > 1 || (args[0] !== undefined && args[0] !== '--execute')) throw new Error('Usage: ai:radar [--execute]');
  const config = loadAiConfig(loadDeploymentConfig(env).env);
  if (!config) return disabledResult('not-configured');
  if (args[0] !== '--execute') return { ...disabledResult('preview'), provider: config.provider, model: config.model, maxOutputTokens: config.maxOutputTokens };
  const radar = new RadarService({ env: { RADAR_SOURCES: config.sourceIds.join(',') }, pool: null, fetcher });
  try {
    const collection = await radar.getRadar({ limit: 5 });
    return await analyzeRadar(config, createProvider(config, fetcher), collection);
  } finally { await radar.close(); }
}
