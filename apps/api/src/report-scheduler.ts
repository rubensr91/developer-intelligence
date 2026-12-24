import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, realpath, rmdir, unlink } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { collectRadar, dedupeRadarItems, type RadarItem, type RadarResponse } from './radar';
import { normalizePublishedAt, sanitizePlainText, sanitizePublicUrl } from './radar-metadata';
import { RADAR_SOURCE_CATALOG, type RadarSourceDefinition } from './radar-sources';
import { loadDeploymentConfig } from './deployment-config';

const DAY = 86_400_000;
const LIMIT_BYTES = 256 * 1024;
const MAX_ITEMS = 40;
type Schedule = { daily: number; weekly: { day: number; minute: number }; retryMinutes: number; maxAttempts: number; path: string; sources: RadarSourceDefinition[] };
type Snapshot = { version: 1; day: string; checkedAt: string; status: 'ok' | 'partial' | 'unavailable'; sourceIds: string[]; failedSources: string[]; items: RadarItem[] };
type DailyStatus = 'not-due' | 'already-reported' | 'retry-scheduled' | 'created' | 'partial' | 'exhausted';
type WeeklyStatus = 'already-reported' | 'created';
type TickResult = { status: 'disabled' | 'preview' | 'busy' } | { status: 'completed'; daily: DailyStatus; weekly: WeeklyStatus; date: string; weekEndingBefore: string; attempts: number; nextRetryAt?: string; dailyItems?: number; dailyReportStatus?: Snapshot['status']; dailyFailedSources?: number; weeklyObservedDays?: number };
const error = () => new Error('Invalid scheduler configuration or local state');
const missing = (e: unknown) => (e as NodeJS.ErrnoException)?.code === 'ENOENT';
const exists = (e: unknown) => (e as NodeJS.ErrnoException)?.code === 'EEXIST';
const iso = (ms: number) => new Date(ms).toISOString();
const dayOf = (ms: number) => iso(ms).slice(0, 10);
const startDay = (ms: number) => Math.floor(ms / DAY) * DAY;
const plain = (value: string) => value.replace(/[^\p{L}\p{M}\p{N} ]/gu, char => `&#${char.codePointAt(0)};`);
function minute(raw: string): number {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(raw);
  if (!match) throw error();
  return Number(match[1]) * 60 + Number(match[2]);
}
function integer(raw: string, low: number, high: number): number {
  if (!/^\d+$/.test(raw)) throw error();
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < low || n > high) throw error();
  return n;
}
export function schedulerConfig(env: NodeJS.ProcessEnv): Schedule | null {
  if (!env.REPORT_SCHEDULER_ENABLED || env.REPORT_SCHEDULER_ENABLED === 'false') return null;
  if (env.REPORT_SCHEDULER_ENABLED !== 'true') throw error();
  const path = env.REPORT_STATE_DIR ?? '';
  if (!isAbsolute(path) || path.split(/[\\/]/).includes('..') || path.includes('\0')) throw error();
  const selected = (env.REPORT_RADAR_SOURCES ?? '').split(',').map(value => value.trim());
  if (!selected.length || new Set(selected).size !== selected.length || selected.some(id => !RADAR_SOURCE_CATALOG.some(source => source.id === id))) throw error();
  const weekly = /^([1-7])@(\d{2}:\d{2})$/.exec(env.REPORT_WEEKLY_UTC ?? '1@08:00');
  if (!weekly) throw error();
  return {
    path: resolve(path), daily: minute(env.REPORT_DAILY_UTC ?? '07:00'),
    weekly: { day: Number(weekly[1]) % 7, minute: minute(weekly[2]) },
    retryMinutes: integer(env.REPORT_RETRY_MINUTES ?? '15', 5, 1440),
    maxAttempts: integer(env.REPORT_MAX_ATTEMPTS ?? '3', 1, 5),
    sources: RADAR_SOURCE_CATALOG.filter(source => selected.includes(source.id)),
  };
}

export function periods(now: number, config: Schedule) {
  const today = startDay(now);
  const delta = (new Date(today).getUTCDay() - config.weekly.day + 7) % 7;
  let latestWeekly = today - delta * DAY;
  if (latestWeekly + config.weekly.minute * 60_000 > now) latestWeekly -= 7 * DAY;
  return { today: dayOf(today), dailyDue: now >= today + config.daily * 60_000, weekEnd: dayOf(latestWeekly),
    days: Array.from({ length: 7 }, (_, index) => dayOf(latestWeekly - (7 - index) * DAY)) };
}
function isInside(parent: string, child: string): boolean {
  const r = relative(parent, child);
  return r === '' || (!isAbsolute(r) && r !== '..' && !r.startsWith(`..${sep}`));
}
async function directory(path: string) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(path) !== path || (info.mode & 0o077) !== 0) throw error();
}
async function stateDirectory(path: string): Promise<string> {
  const repo = resolve(__dirname, '../../..');
  if (path === resolve(path, '..') || isInside(repo, path) || isInside(path, repo)) throw error();
  await directory(path);
  const state = join(path, 'di-scheduler-v1');
  try { await mkdir(state, { mode: 0o700 }); } catch (e) { if (!exists(e)) throw e; }
  await directory(state);
  return state;
}
async function read(path: string): Promise<string | null> {
  let info;
  try { info = await lstat(path); } catch (e) { if (missing(e)) return null; throw e; }
  if (!info.isFile() || info.isSymbolicLink() || info.size > LIMIT_BYTES) throw error();
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.ino !== info.ino || stat.dev !== info.dev || stat.size !== info.size) throw error();
    const buffer = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== info.size) throw error();
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, offset));
  } finally { await handle.close(); }
}
async function publish(dir: string, name: string, body: string): Promise<void> {
  if (Buffer.byteLength(body) > LIMIT_BYTES) throw error();
  const dest = join(dir, name);
  const old = await read(dest);
  if (old === body) return;
  if (old !== null) throw error();
  const temp = join(dir, `.di-${randomUUID()}.tmp`);
  const handle = await open(temp, 'wx', 0o600);
  try {
    try { await handle.writeFile(body); await handle.sync(); } finally { await handle.close(); }
    await directory(dir);
    try { await link(temp, dest); } catch (e) { if (!exists(e) || await read(dest) !== body) throw e; }
  } finally { await unlink(temp); }
}

function normalizedItems(items: unknown, sourceIds: string[]): RadarItem[] {
  if (!Array.isArray(items) || items.length > MAX_ITEMS) throw error();
  const result: RadarItem[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') throw error();
    const source = RADAR_SOURCE_CATALOG.find(def => sourceIds.includes(def.id) && def.source === raw.source);
    const title = sanitizePlainText(raw.title, 300), publishedAt = normalizePublishedAt(raw.publishedAt);
    const url = source && sanitizePublicUrl(raw.url, source.publicationHosts);
    if (!source || !url || !title || !publishedAt || !Array.isArray(raw.categories) || raw.categories.length > 20) throw error();
    const parsed = new URL(url);
    if (source.kind === 'github' && !parsed.pathname.startsWith(`/${source.source}/releases/tag/`)) throw error();
    parsed.search = '';
    result.push({ title, publishedAt, url: parsed.href, source: source.source, categories: raw.categories.map((value: unknown) => sanitizePlainText(value, 64)).filter(Boolean) });
  }
  return dedupeRadarItems(result);
}
export function decodeSnapshot(content: string, day: string): Snapshot {
  const value = JSON.parse(content);
  if (!value || value.version !== 1 || value.day !== day || !['ok', 'partial', 'unavailable'].includes(value.status) ||
      typeof value.checkedAt !== 'string' || normalizePublishedAt(value.checkedAt) !== value.checkedAt ||
      !Array.isArray(value.sourceIds) || !value.sourceIds.length || value.sourceIds.some((id: unknown) => !RADAR_SOURCE_CATALOG.some(src => src.id === id)) ||
      new Set(value.sourceIds).size !== value.sourceIds.length || !Array.isArray(value.failedSources) ||
      value.failedSources.some((name: unknown) => !RADAR_SOURCE_CATALOG.some(src => value.sourceIds.includes(src.id) && src.source === name))) throw error();
  const items = normalizedItems(value.items, value.sourceIds);
  if (value.status === 'unavailable' && items.length) throw error();
  return { version: 1, day, checkedAt: value.checkedAt, status: value.status, sourceIds: value.sourceIds, failedSources: value.failedSources, items };
}
function snapshot(day: string, now: number, result: RadarResponse, config: Schedule): Snapshot {
  const value = { version: 1, day, checkedAt: iso(now), status: result.status,
    sourceIds: config.sources.map(src => src.id), failedSources: result.failedSources, items: result.items };
  return decodeSnapshot(JSON.stringify(value), day);
}
function unavailable(day: string, now: number, config: Schedule): Snapshot {
  return snapshot(day, now, { status: 'unavailable', items: [], failedSources: config.sources.map(src => src.source), checkedAt: iso(now) }, config);
}
const itemLines = (items: RadarItem[]) => items.map(item =>
  `- [${plain(item.title)}](<${item.url}>) · ${plain(item.source)} · publicación ${item.publishedAt.slice(0, 10)}`);
function dailyNote(value: Snapshot): string {
  return ['<!-- developer-intelligence:scheduler:v1 -->', `# AI Radar diario — ${value.day} UTC`, '',
    `- Consulta iniciada: ${value.checkedAt}`, `- Estado: ${value.status}`, `- Fuentes fallidas: ${value.failedSources.length}`,
    `- Elementos observados: ${value.items.length}`, '',
    'Metadatos observados de fuentes configuradas, no análisis IA ni un listado completo de publicaciones del día.',
    ...(value.items.length ? ['', ...itemLines(value.items)] : ['', value.status === 'unavailable' ? 'Fuentes no disponibles; no hay datos verificados.' : 'No se observaron elementos.']), ''].join('\n');
}
function weeklyNote(days: string[], snapshots: Snapshot[]): string {
  const observed = snapshots.filter(value => value.status !== 'unavailable');
  const items = dedupeRadarItems(observed.flatMap(value => value.items));
  return ['<!-- developer-intelligence:scheduler:v1 -->', `# AI Radar semanal — ${days[0]} a ${days.at(-1)} UTC`, '',
    `- Días con consulta válida: ${observed.length}/7 (parciales: ${observed.filter(value => value.status === 'partial').length})`,
    `- Días sin consulta compatible: ${7 - snapshots.length}; no disponibles: ${snapshots.length - observed.length}`,
    `- Elementos únicos observados: ${items.length}; se muestran hasta 50.`, '',
    'Agregación de observaciones diarias; no es una consulta nueva, una medida del mercado ni un análisis IA.',
    '', ...days.map(day => `- ${day}: ${snapshots.find(value => value.day === day)?.status ?? 'sin datos'}`),
    '', ...itemLines(items.slice(0, 50)), ''].join('\n');
}

async function daily(dir: string, day: string, now: number, due: boolean, config: Schedule, collect: () => Promise<RadarResponse>): Promise<{ daily: DailyStatus; attempts: number; nextRetryAt?: string; dailyItems?: number; dailyReportStatus?: Snapshot['status']; dailyFailedSources?: number }> {
  const finalName = `daily-${day}.json`;
  const prior = await read(join(dir, finalName));
  const attempts = [];
  for (let i = 1; i <= 5; i++) {
    const raw = await read(join(dir, `attempt-${day}-${i}.json`));
    if (raw === null) continue;
    const value = JSON.parse(raw);
    if (value?.version !== 1 || value?.attempt !== i || typeof value?.startedAt !== 'string' ||
      normalizePublishedAt(value.startedAt) !== value.startedAt || dayOf(Date.parse(value.startedAt)) !== day || attempts.length !== i - 1) throw error();
    attempts.push(Date.parse(value.startedAt));
  }
  if (prior !== null) {
    const value = decodeSnapshot(prior, day);
    await publish(dir, `daily-${day}.md`, dailyNote(value));
    return { daily: 'already-reported', attempts: attempts.length, dailyItems: value.items.length, dailyReportStatus: value.status, dailyFailedSources: value.failedSources.length };
  }
  if (!due) return { daily: 'not-due', attempts: attempts.length };
  const last = attempts.at(-1);
  const retryAt = last === undefined ? now : last + config.retryMinutes * 60_000;
  if (now < retryAt) return { daily: 'retry-scheduled', attempts: attempts.length, nextRetryAt: iso(retryAt) };
  let value: Snapshot;
  if (attempts.length >= config.maxAttempts) value = unavailable(day, now, config);
  else {
    const number = attempts.length + 1;
    // Reserve BEFORE GET. A crash consumes an attempt, preventing unlimited retries.
    await publish(dir, `attempt-${day}-${number}.json`, JSON.stringify({ version: 1, attempt: number, startedAt: iso(now) }));
    attempts.push(now);
    let result: RadarResponse;
    try { result = await collect(); } catch { result = { status: 'unavailable', failedSources: config.sources.map(src => src.source), items: [], checkedAt: iso(now) }; }
    value = snapshot(day, now, result, config);
    if (value.status === 'unavailable' && attempts.length < config.maxAttempts) return { daily: 'retry-scheduled', attempts: attempts.length, nextRetryAt: iso(now + config.retryMinutes * 60_000), dailyFailedSources: value.failedSources.length };
  }
  await publish(dir, finalName, JSON.stringify(value));
  await publish(dir, `daily-${day}.md`, dailyNote(value));
  return { daily: value.status === 'unavailable' ? 'exhausted' : value.status === 'partial' ? 'partial' : 'created', attempts: attempts.length, dailyItems: value.items.length, dailyReportStatus: value.status, dailyFailedSources: value.failedSources.length };
}

async function weekly(dir: string, weekEnd: string, days: string[], config: Schedule): Promise<{ weekly: WeeklyStatus; weeklyObservedDays?: number }> {
  const name = `weekly-before-${weekEnd}.md`;
  const old = await read(join(dir, name));
  if (old !== null) {
    if (!old.startsWith('<!-- developer-intelligence:scheduler:v1 -->\n# AI Radar semanal')) throw error();
    return { weekly: 'already-reported' };
  }
  const snapshots = [];
  for (const day of days) {
    const raw = await read(join(dir, `daily-${day}.json`));
    if (raw !== null) {
      const value = decodeSnapshot(raw, day);
      if (value.sourceIds.join(',') === config.sources.map(src => src.id).join(',')) snapshots.push(value);
    }
  }
  await publish(dir, name, weeklyNote(days, snapshots));
  return { weekly: 'created', weeklyObservedDays: snapshots.filter(value => value.status !== 'unavailable').length };
}

export async function runReportTick(args: string[], env: NodeJS.ProcessEnv = process.env, options: { now?: number; fetcher?: typeof fetch } = {}): Promise<TickResult> {
  if (args.length > 1 || (args[0] !== undefined && args[0] !== '--execute')) throw error();
  const config = schedulerConfig(loadDeploymentConfig(env).env);
  if (!config) return { status: 'disabled' };
  if (!args.length) return { status: 'preview' };
  const now = options.now ?? Date.now();
  const period = periods(now, config);
  const dir = await stateDirectory(config.path);
  const lock = join(dir, '.lock');
  try { await mkdir(lock, { mode: 0o700 }); } catch (e) { if (exists(e)) return { status: 'busy' }; throw e; }
  try {
    // Only the explicit source catalog; no database, AI provider, skill profile or jobs.
    const d = await daily(dir, period.today, now, period.dailyDue, config, () => collectRadar(options.fetcher ?? fetch, config.sources));
    const w = await weekly(dir, period.weekEnd, period.days, config);
    return { status: 'completed', date: period.today, weekEndingBefore: period.weekEnd, ...d, ...w };
  } finally { await rmdir(lock); }
}
