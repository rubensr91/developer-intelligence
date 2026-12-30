import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, normalize } from 'node:path';
import type { MetricsAdapterV1, MetricsImportV1, ObservedMetricV1, TaskInventoryV1, TaskMetricsV1, TaskOutcome, UsageV1 } from './contract';

// Mirrors the actual myopencode v1 per-event store schema. Strict allowlists
// intentionally reject future schema versions and unrecognized payload fields.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UNKNOWN = 'desconocido';
const SOURCES = ['native', 'go'] as const;
const OUTCOMES = ['completed', 'failed', 'blocked', 'cancelled', 'unknown'] as const;
const MODELS = ['opencode-go/deepseek-v4.1-flash', 'opencode-go/minimax-m3.1-flash', 'opencode-go/minimax-m3.1-flash#high'];
const ROLES = ['orquestador', 'persistente-coder', 'especialista-frontend', 'especialista-backend',
  'especialista-devops', 'especialista-pruebas', 'revisor-cambios', 'general', 'explore', 'build', 'plan'];
const TOKEN_FIELDS = ['input', 'output', 'reasoning', 'cache_read', 'cache_write'];
const MONEY_FIELDS = ['cost', 'list_cost', 'allowance'];
const TYPES = {
  start: ['project', 'branch', 'session', 'role', 'model'],
  delegated: ['session', 'parent', 'role', 'model'],
  'agent-finished': ['session', 'role', 'outcome'],
  blocked: ['session', 'role'],
  retry: ['session', 'role'],
  review: ['session', 'role', 'outcome'],
  validation: ['session', 'role', 'check', 'outcome'],
  pr: ['number', 'status', 'checks', 'branch'],
  finish: ['outcome'],
  usage: ['session', 'role', 'model', 'source', 'kind', ...TOKEN_FIELDS, ...MONEY_FIELDS, 'billing_source'],
};
const MAX_FILE = 4096;
const MAX_ENTRIES = 10_000;
type Row = Record<string, unknown> & { id: string; task: string; type: keyof typeof TYPES; time: string };
type UsageRow = Row & {
  model: string; source: typeof SOURCES[number]; billing_source: string;
  input: number | null; output: number | null; reasoning: number | null;
  cache_read: number | null; cache_write: number | null; cost: number | null;
  list_cost: number | null; allowance: number | null;
};
function token(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
function money(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
}
function choice(value: unknown, allowed: readonly string[]): boolean {
  return typeof value === 'string' && allowed.includes(value);
}
function opaque(value: unknown, kind: string): boolean {
  return value === UNKNOWN || (typeof value === 'string' && new RegExp('^' + kind + '-[0-9a-f]{32}$').test(value));
}
function validEvent(raw: unknown, filename: string): raw is Row {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const e = raw as Record<string, unknown>;
  if (e.version !== 1 || typeof e.id !== 'string' || !UUID.test(e.id) || e.id + '.json' !== filename ||
      typeof e.task !== 'string' || !UUID.test(e.task) || typeof e.type !== 'string' || !Object.hasOwn(TYPES, e.type) ||
      typeof e.time !== 'string' || !Number.isFinite(Date.parse(e.time)) || new Date(e.time).toISOString() !== e.time) return false;
  const fields = TYPES[e.type as keyof typeof TYPES];
  if (Object.keys(e).length !== fields.length + 5 || !fields.every(f => Object.hasOwn(e, f))) return false;
  if (e.type === 'start' && e.id !== e.task) return false;
  return fields.every(field => {
    const value = e[field];
    if (TOKEN_FIELDS.includes(field)) return value === null || token(value);
    if (MONEY_FIELDS.includes(field)) return value === null || money(value);
    switch (field) {
      case 'project': case 'branch': return opaque(value, field);
      case 'session': case 'parent': return opaque(value, 'session');
      case 'role': return choice(value, ROLES) || opaque(value, 'role');
      case 'model': return choice(value, MODELS) || opaque(value, 'model');
      case 'check': return choice(value, ['lint', 'typecheck', 'tests', 'build', 'unknown']);
      case 'outcome': return choice(value, e.type === 'validation' ? ['passed', 'failed', 'skipped', 'unknown'] :
        e.type === 'review' ? ['approved', 'changes-requested', 'commented', 'unknown'] : OUTCOMES);
      case 'status': return choice(value, ['draft', 'open', 'merged', 'closed', 'unknown']);
      case 'checks': return choice(value, ['passed', 'failed', 'pending', 'unknown']);
      case 'source': return choice(value, SOURCES);
      case 'kind': return choice(value, ['primary', 'compaction', 'title', 'generate']);
      case 'billing_source': return choice(value, ['unknown', 'free', 'balance', 'go', 'go-plus', 'byok']);
      case 'number': return value === null || (token(value) && value > 0 && value <= 9_999_999_999);
      default: return false;
    }
  });
}
function privateOwner(stat: { uid: number; mode: number }): boolean {
  return typeof process.getuid === 'function' && process.getuid() === stat.uid && (stat.mode & 0o077) === 0;
}
function readEvent(path: string): unknown {
  // Check before opening (avoid blocking reads from special files), then check
  // the opened file too. No symlink follow, no arbitrary local path traversal.
  const before = lstatSync(path);
  if (!before.isFile() || !privateOwner(before) || before.size > MAX_FILE) throw new Error('invalid event');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || !privateOwner(stat) || stat.size > MAX_FILE ||
        stat.ino !== before.ino || stat.dev !== before.dev) throw new Error('invalid event');
    const buffer = Buffer.alloc(MAX_FILE + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const n = readSync(fd, buffer, offset, buffer.length - offset, null);
      if (!n) break;
      offset += n;
    }
    if (offset > MAX_FILE || offset !== stat.size) throw new Error('invalid event');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, offset)));
  } finally { closeSync(fd); }
}
function summarize(rows: UsageRow[], get: (row: UsageRow) => number | null, valid: (v: unknown) => v is number): ObservedMetricV1 {
  let known = 0, sum = 0;
  for (const row of rows) {
    const n = get(row);
    if (!valid(n)) continue;
    known++;
    sum += n;
  }
  const knownSubtotal = known && valid(sum) ? sum : null;
  return { knownSubtotal, observedValue: known === rows.length ? knownSubtotal : null,
    knownObservations: known, missingObservations: rows.length - known };
}
function usage(rows: UsageRow[]): UsageV1 {
  const count = (get: (row: UsageRow) => number | null) => summarize(rows, get, token);
  const usd = (get: (row: UsageRow) => number | null) => summarize(rows, get, money);
  return {
    observations: rows.length,
    tokens: {
      uncachedInput: count(r => r.input),
      outputIncludingReasoning: count(r => r.output),
      reasoningIncludedInOutput: count(r => r.reasoning !== null && r.output !== null && r.reasoning > r.output ? null : r.reasoning),
      cacheRead: count(r => r.cache_read),
      cacheWrite: count(r => r.cache_write),
      totalExcludingDoubleCount: count(r => {
        const { input, output, cache_read, cache_write } = r;
        return input !== null && output !== null && cache_read !== null && cache_write !== null
          ? input + output + cache_read + cache_write : null;
      }),
    },
    money: {
      currency: 'USD',
      // Upstream explicitly warns that native zero may indicate absent pricing.
      estimatedCost: usd(r => r.source === 'native' && r.cost !== 0 ? r.cost : null),
      listPrice: usd(r => r.source === 'go' ? r.list_cost : null),
      balanceCharge: usd(r => r.source === 'go' && choice(r.billing_source, ['balance', 'free', 'go', 'go-plus']) ? r.cost : null),
      allowanceConsumption: usd(r => r.source === 'go' ? r.allowance : null),
    },
  };
}
function taskMetrics(task: string, rows: Row[]): TaskMetricsV1 {
  rows.sort((a, b) => a.time.localeCompare(b.time) || a.id.localeCompare(b.id));
  const start = rows.find(r => r.type === 'start');
  const finish = rows.filter(r => r.type === 'finish').at(-1);
  const durationMs = start && finish ? Date.parse(finish.time) - Date.parse(start.time) : null;
  const streams = SOURCES.flatMap(id => {
    const sourceRows = rows.filter((r): r is UsageRow => r.type === 'usage' && r.source === id);
    if (!sourceRows.length) return [];
    const models = new Map<string, UsageRow[]>();
    for (const row of sourceRows) {
      const group = models.get(row.model) ?? [];
      group.push(row);
      models.set(row.model, group);
    }
    return [{ id, ...usage(sourceRows), byModel: [...models.entries()].sort(([a],[b]) => a.localeCompare(b))
      .map(([model, group]) => ({ model: model === UNKNOWN ? null : model, usage: usage(group) })) }];
  });
  return {
    taskId: createHash('sha256').update('opencode-v1\0' + task.toLowerCase()).digest('hex'),
    startedAt: start?.time ?? null, finishedAt: finish?.time ?? null,
    durationMs: durationMs !== null && durationMs >= 0 && Number.isSafeInteger(durationMs) ? durationMs : null,
    outcome: finish?.outcome as TaskOutcome ?? 'unknown',
    usageCoverage: streams.length ? 'partial' : 'none', streams,
  };
}

function readGroups(path: string): {groups: Map<string, Row[]>; omittedEvents: number} {
    if (!isAbsolute(path) || normalize(path) !== path || realpathSync(path) !== path) throw new Error('invalid directory');
    const stat = lstatSync(path);
    if (!stat.isDirectory() || !privateOwner(stat)) throw new Error('invalid directory');
    const groups = new Map<string, Row[]>();
    let omittedEvents = 0, entries = 0;
    const directory = opendirSync(path);
    try {
      for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
        if (++entries > MAX_ENTRIES) throw new Error('too many entries');
        if (!entry.name.endsWith('.json') || !UUID.test(entry.name.slice(0, -5))) continue;
        try {
          const event = readEvent(join(path, entry.name));
          if (!validEvent(event, entry.name)) throw new Error('invalid event');
          const rows = groups.get(event.task) ?? [];
          rows.push(event);
          groups.set(event.task, rows);
        } catch { omittedEvents++; }
      }
    } finally { directory.closeSync(); }
    return { groups, omittedEvents };
}

const adapterIdentity = () => ({ id: 'myopencode-events', version: 1 });

export const opencodeMetricsAdapter: MetricsAdapterV1<string> = {
  import(path: string): MetricsImportV1 {
    const { groups, omittedEvents } = readGroups(path);
    const tasks = [...groups].map(([task, rows]) => taskMetrics(task, rows)).sort((a,b) => a.taskId.localeCompare(b.taskId));
    return { schemaVersion: 1, adapter: adapterIdentity(), coverage: 'partial', omittedEvents, tasks };
  },
};

export function importOpencodeTaskInventory(path: string): TaskInventoryV1 {
  const { groups, omittedEvents } = readGroups(path);
  const tasks: TaskInventoryV1['tasks'] = [...groups].map(([task, rows]) => {
    const count = (type: Row['type'], outcome?: string) =>
      rows.filter(row => row.type === type && (outcome === undefined || row.outcome === outcome)).length;
    return {
      metrics: taskMetrics(task, rows),
      activity: {
        retries: { observed: count('retry'), coverage: 'partial' },
        blocked: { observed: count('blocked'), coverage: 'partial' },
        reviews: { approved: count('review', 'approved'), changesRequested: count('review', 'changes-requested'),
          commented: count('review', 'commented'), unknown: count('review', 'unknown'), coverage: 'partial' },
        validations: { passed: count('validation', 'passed'), failed: count('validation', 'failed'),
          skipped: count('validation', 'skipped'), unknown: count('validation', 'unknown'), coverage: 'partial' },
      },
      attempts: null, acceptance: null, ciWaitMs: null, activeMs: null, reworkMs: null,
    };
  });
  tasks.sort((a,b) => a.metrics.taskId.localeCompare(b.metrics.taskId));
  return { schemaVersion: 1, adapter: adapterIdentity(), coverage: 'partial', omittedEvents, tasks };
}
