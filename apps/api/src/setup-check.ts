import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { loadDeploymentConfig } from './deployment-config';
import { securityConfig } from './security';
import { loadSkillsProfile } from './skills-profile';
import { getDatabaseConfig } from './db/config';
import { parseLeverSourceSelection } from './lever-sources';
import { loadAiConfig } from './ai/config';
import { schedulerConfig } from './report-scheduler';

function checkDirectory(path: string, privateDirectory = false): void {
  if (!isAbsolute(path) || path.split(/[\\/]/).includes('..')) throw new Error();
  const canonical = resolve(path);
  const repo = resolve(__dirname, '../../..');
  const rel = relative(repo, canonical), reverse = relative(canonical, repo);
  const inside = (value: string) => value === '' || (!isAbsolute(value) && value !== '..' && !value.startsWith(`..${sep}`));
  if (inside(rel) || inside(reverse) || realpathSync(canonical) !== canonical) throw new Error();
  const info = lstatSync(canonical);
  if (!info.isDirectory() || (privateDirectory && process.platform !== 'win32' && (info.mode & 0o077) !== 0)) throw new Error();
}

type Check = { status: 'ready' | 'disabled' | 'invalid'; count?: number; mode?: string };
type CheckResult = { status: 'ready' | 'invalid'; configuration: 'file' | 'environment' | 'invalid'; checks: Record<string, Check> };

/** Read-only diagnostic: validates config and filesystem, never connects to network, providers or DB. */
export function setupCheck(input: NodeJS.ProcessEnv = process.env): CheckResult {
  let config;
  try { config = loadDeploymentConfig(input); }
  catch { return { status: 'invalid', configuration: 'invalid', checks: {} }; }
  const env = config.env;
  const checks: Record<string, Check> = {};
  const validate = (name: string, run: () => Check) => {
    try { checks[name] = run(); } catch { checks[name] = { status: 'invalid' }; }
  };
  validate('access', () => ({ status: 'ready', mode: securityConfig(env).mode }));
  validate('radar', () => ({ status: config.public.radarSourceIds.length ? 'ready' : 'disabled', count: config.public.radarSourceIds.length }));
  validate('jobs', () => {
    const count = parseLeverSourceSelection(env.JOBS_LEVER_SOURCES).length;
    return { status: count ? 'ready' : 'disabled', count };
  });
  validate('profile', () => ({ status: loadSkillsProfile(env.SKILLS_PROFILE_PATH) !== null ? 'ready' : 'disabled' }));
  validate('database', () => ({ status: getDatabaseConfig(env) ? 'ready' : 'disabled' }));
  validate('ai', () => ({ status: loadAiConfig(env) ? 'ready' : 'disabled' }));
  validate('obsidian', () => {
    if (!env.OBSIDIAN_VAULT_PATH) return { status: 'disabled' };
    checkDirectory(env.OBSIDIAN_VAULT_PATH);
    return { status: 'ready' };
  });
  validate('scheduler', () => {
    const schedule = schedulerConfig(env);
    if (!schedule) return { status: 'disabled' };
    checkDirectory(schedule.path, true);
    return { status: 'ready' };
  });
  return { status: Object.values(checks).some(check => check.status === 'invalid') ? 'invalid' : 'ready', configuration: config.configured ? 'file' : 'environment', checks };
}
