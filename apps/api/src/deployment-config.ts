import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { parseRadarSourceSelection, RADAR_SOURCE_CATALOG } from './radar-sources';
import { parseJobSources, PUBLIC_JOB_SOURCES } from './job-sources';

const MAX_BYTES = 32 * 1024;
const ROLES = ['general', 'frontend', 'backend', 'full-stack', 'mobile', 'data', 'platform', 'devops', 'qa', 'security', 'ai-engineering', 'other'] as const;
type ProfessionalRole = typeof ROLES[number];
export type Preferences = { role: ProfessionalRole; technologies: string[]; languages: string[]; regions: string[] };
export type PublicConfig = { version: 1; preferences: Preferences; radarSourceIds: string[] };
export type DeploymentConfig = { configured: boolean; env: NodeJS.ProcessEnv; public: PublicConfig };
const defaults = (): Preferences => ({ role: 'general', technologies: [], languages: [], regions: ['ES', 'EU'] });
const invalid = () => new Error('Invalid DI_CONFIG_PATH or version 1 configuration');
const has = (obj: object, key: string) => Object.prototype.hasOwnProperty.call(obj, key);
function object(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) throw invalid();
  return value as Record<string, unknown>;
}
function list(value: unknown, max: number, pattern: RegExp): string[] {
  if (!Array.isArray(value) || value.length > max || !value.every(item => typeof item === 'string' && pattern.test(item) && item.trim() === item)) throw invalid();
  const values = value as string[];
  if (new Set(values.map(value => value.toLowerCase())).size !== values.length) throw invalid();
  return [...values];
}
function catalogIds(value: unknown): string[] {
  const values = list(value, RADAR_SOURCE_CATALOG.length, /^[a-z0-9-]{1,50}$/);
  if (values.some(id => !RADAR_SOURCE_CATALOG.some(src => src.id === id))) throw invalid();
  return values;
}
function preferences(value: unknown): Preferences {
  if (value === undefined) return defaults();
  const input = object(value, ['role', 'technologies', 'languages', 'regions']);
  const result = defaults();
  if (has(input, 'role')) {
    if (!ROLES.includes(input.role as ProfessionalRole)) throw invalid();
    result.role = input.role as ProfessionalRole;
  }
  // Interests are labels, not private CV/skills or a free-form profile. Do not send them to providers.
  if (has(input, 'technologies')) result.technologies = list(input.technologies, 20, /^[\p{L}\p{N}][\p{L}\p{N} .+#_-]{0,39}$/u);
  if (has(input, 'languages')) {
    result.languages = list(input.languages, 10, /^[a-z]{2}$/);
    const names = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' });
    if (result.languages.some(code => !names.of(code))) throw invalid();
  }
  if (has(input, 'regions')) {
    result.regions = list(input.regions, 20, /^[A-Z]{2}$/);
    const names = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' });
    if (result.regions.some(code => code === 'ZZ' || !names.of(code))) throw invalid();
  }
  return result;
}
const selection = (ids: string[]) => ids.length ? ids.join(',') : 'none';

export function parseDeploymentFile(value: unknown): { preferences: Preferences; env: NodeJS.ProcessEnv } {
  const root = object(value, ['version', 'preferences', 'radarSources', 'leverSources', 'jobSources', 'ai', 'reportSources']);
  if (root.version !== 1) throw invalid();
  const env: NodeJS.ProcessEnv = {
    RADAR_SOURCES: selection(catalogIds(has(root, 'radarSources') ? root.radarSources : [])),
    JOBS_LEVER_SOURCES: selection(list(has(root, 'leverSources') ? root.leverSources : [], 5, /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?@(global|eu)$/)),
    JOBS_PUBLIC_SOURCES: selection(list(has(root, 'jobSources') ? root.jobSources : [], PUBLIC_JOB_SOURCES.length, /^[a-z0-9-]{1,50}$/)),
    AI_PROVIDER: 'none',
  };
  parseJobSources(env);
  if (has(root, 'reportSources')) env.REPORT_RADAR_SOURCES = selection(catalogIds(root.reportSources));
  if (has(root, 'ai')) {
    const ai = object(root.ai, ['provider', 'model', 'sources', 'maxInputTokens', 'maxOutputTokens', 'maxCostUsd', 'inputUsdPerMillion', 'outputUsdPerMillion']);
    if (ai.provider !== 'none' && ai.provider !== 'openai' && ai.provider !== 'anthropic') throw invalid();
    if (ai.provider === 'none' && Object.keys(ai).length !== 1) throw invalid();
    env.AI_PROVIDER = ai.provider;
    if (has(ai, 'model')) {
      if (typeof ai.model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(ai.model)) throw invalid();
      env.AI_MODEL = ai.model;
    }
    if (has(ai, 'sources')) env.AI_RADAR_SOURCES = selection(catalogIds(ai.sources));
    for (const [field, key, min, max] of [
      ['maxInputTokens', 'AI_MAX_INPUT_TOKENS', 256, 100000], ['maxOutputTokens', 'AI_MAX_OUTPUT_TOKENS', 128, 8192],
    ] as const) {
      if (has(ai, field)) {
        const number = ai[field];
        if (typeof number !== 'number' || !Number.isInteger(number) || number < min || number > max) throw invalid();
        env[key] = String(number);
      }
    }
    for (const [field, key, max] of [
      ['maxCostUsd', 'AI_MAX_COST_USD', 10], ['inputUsdPerMillion', 'AI_INPUT_USD_PER_MILLION', 1000], ['outputUsdPerMillion', 'AI_OUTPUT_USD_PER_MILLION', 1000],
    ] as const) {
      if (has(ai, field)) {
        const amount = ai[field];
        if (typeof amount !== 'string' || !/^\d{1,4}(?:\.\d{1,6})?$/.test(amount) || Number(amount) <= 0 || Number(amount) > max) throw invalid();
        env[key] = amount;
      }
    }
  }
  return { preferences: preferences(root.preferences), env };
}

function readFile(path: string): unknown {
  let fd: number | undefined;
  try {
    if (!isAbsolute(path) || path.split(/[\\/]/).includes('..')) throw invalid();
    const canonical = resolve(path);
    const repo = resolve(__dirname, '../../..');
    const rel = relative(repo, canonical);
    if (rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)) || realpathSync(canonical) !== canonical) throw invalid();
    fd = openSync(canonical, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > MAX_BYTES || (process.platform !== 'win32' && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()))) throw invalid();
    const bytes = Buffer.alloc(MAX_BYTES + 1);
    let read = 0;
    while (read < bytes.length) {
      const n = readSync(fd, bytes, read, bytes.length - read, null);
      if (n === 0) break;
      read += n;
    }
    if (read > MAX_BYTES) throw invalid();
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, read)));
  } catch { throw invalid(); }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** Merge explicit environment overrides over validated nonsecret file. Never mutate process.env. */
export function loadDeploymentConfig(env: NodeJS.ProcessEnv = process.env): DeploymentConfig {
  const path = env.DI_CONFIG_PATH;
  if (path === '') throw invalid();
  const file = path === undefined ? { preferences: defaults(), env: {} } : parseDeploymentFile(readFile(path));
  const merged: NodeJS.ProcessEnv = { ...file.env };
  for (const [key, value] of Object.entries(env)) if (value !== undefined) merged[key] = value;
  // Empty override must not quietly enable the entire catalogue when a file explicitly opted out.
  if (path !== undefined && merged.RADAR_SOURCES?.trim() === '') throw invalid();
  const radarSourceIds = parseRadarSourceSelection(merged.RADAR_SOURCES).map(source => source.id);
  parseJobSources(merged);
  return { configured: path !== undefined, env: merged, public: { version: 1, preferences: file.preferences, radarSourceIds } };
}
