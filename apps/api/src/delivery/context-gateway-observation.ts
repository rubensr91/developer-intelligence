import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readlinkSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync, type Stats } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod/v4';
import { canonicalDeliveryJson, decodeDeliveryJson } from './snapshots';
import { CONTEXT_GATEWAY_LIMITS, type ContextGatewayResponseV1 } from './context-gateway';
import { evaluateGatewayAttempts } from './context-gateway-evaluation';
import type { ContextGatewayOutputCompactionResponseV1, nativeTapSummary } from './context-gateway-output';

const filename = 'gateway-observation.json';
const nativeFilename = 'native-tap-observation.json';
const evaluationFilename = 'linked-evaluation-observation.json';
const maxBytes = 1024;
const ttl = 120_000;
const repo = resolve(__dirname, '../../../..');
const invalid = () => new Error('Invalid local gateway observation');
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const utc = z.string().refine(value => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
const estimation = z.strictObject({ before: count, after: count, method: z.literal('heuristic-utf8-bytes-div-4-v1') });
const observationFields = {
  observedAt: utc,
  operation: z.enum(['skeleton', 'slice', 'search', 'output']),
  status: z.enum(['ok', 'partial', 'blocked', 'unavailable']),
  selectedCount: count.max(50), omittedCount: count.nullable(),
  sourceBytes: count.nullable(), responseBytes: count.min(1).max(CONTEXT_GATEWAY_LIMITS.maxResponseBytes),
  estimatedTokens: estimation.nullable(), observedTokens: z.null(),
  executionAuthorized: z.literal(false),
};
type BaseObservation = z.infer<z.ZodObject<typeof observationFields>>;
const validObservation = (value: BaseObservation) => {
  const served = value.status === 'ok' || value.status === 'partial';
  return (served ? value.sourceBytes !== null : value.sourceBytes === null && value.selectedCount === 0 && value.omittedCount === null) &&
    (value.status !== 'ok' || value.omittedCount === 0) &&
    (value.operation === 'output' && served ? value.estimatedTokens !== null : value.estimatedTokens === null);
};
const legacyObservationSchema = z.strictObject({ schemaVersion: z.literal(1), ...observationFields }).refine(validObservation);
const payload = z.strictObject({ structuredBytes: count.max(CONTEXT_GATEWAY_LIMITS.maxFileBytes), compactedBytes: count.max(CONTEXT_GATEWAY_LIMITS.maxResponseBytes) });
const cache = z.enum(['hit', 'miss', 'not-observed', 'not-applicable']);
const currentObservationSchema = z.strictObject({ schemaVersion: z.literal(2), ...observationFields, outputPayload: payload.nullable(), computeCache: cache }).refine(value => {
  if (!validObservation(value)) return false;
  const served = value.status === 'ok' || value.status === 'partial';
  const output = value.operation === 'output' && served;
  if (output !== (value.outputPayload !== null)) return false;
  if (value.operation !== 'skeleton') { if (value.computeCache !== 'not-applicable') return false; }
  else if (value.computeCache === 'not-applicable' || !served && value.computeCache !== 'not-observed') return false;
  if (value.outputPayload) {
    const total = value.sourceBytes! + value.outputPayload.structuredBytes;
    if (!Number.isSafeInteger(total) || value.outputPayload.compactedBytes > value.responseBytes ||
      value.estimatedTokens?.before !== Math.ceil(total / 4) || value.estimatedTokens?.after !== Math.ceil(value.outputPayload.compactedBytes / 4)) return false;
  }
  return true;
});
// New readers accept the old last-record shape without inventing fields.
const observationSchema = z.union([legacyObservationSchema, currentObservationSchema]);
export type GatewayComputeCache = z.infer<typeof cache>;

type Response = ContextGatewayResponseV1 | ContextGatewayOutputCompactionResponseV1;
// Only called after the exact response has been serialized and its grant revalidated.
// No text, IDs, paths, digests, cursor, capture, task or client data are persisted.
export function projectGatewayObservation(response: Response, observedAt: string, computeCache?: 'hit' | 'miss'): z.infer<typeof currentObservationSchema> {
  const served = response.status === 'ok' || response.status === 'partial';
  const metrics = response.metrics;
  return currentObservationSchema.parse({
    schemaVersion: 2, observedAt, operation: response.operation, status: response.status,
    selectedCount: response.data.items.length, omittedCount: response.completeness.omittedCount,
    sourceBytes: served ? metrics.sourceBytes : null, responseBytes: metrics.responseBytes,
    estimatedTokens: served && 'estimationMethod' in metrics ?
      { before: metrics.estimatedInputTokensBefore, after: metrics.estimatedInputTokensAfter, method: metrics.estimationMethod } : null,
    outputPayload: served && 'compactedBytes' in metrics ? { structuredBytes: metrics.structuredBytes, compactedBytes: metrics.compactedBytes } : null,
    computeCache: response.operation === 'skeleton' ? (served ? computeCache ?? 'not-observed' : 'not-observed') : 'not-applicable',
    observedTokens: null, executionAuthorized: false,
  });
}

function inside(a: string, b: string) {
  const rel = relative(a, b);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
}
type Identity = { dev: number; ino: number; uid: number };
type Root = Identity & { path: string; fd: number };
const anchor = (r: Root) => '/proc/self/fd/' + r.fd;
function same(a: Identity, b: Identity) { return a.dev === b.dev && a.ino === b.ino && a.uid === b.uid; }
function privateDir(s: Stats) {
  return s.isDirectory() && !s.isSymbolicLink() && s.uid === process.getuid?.() && (s.mode & 0o7777) === 0o700;
}
function privateFile(s: Stats) {
  return s.isFile() && !s.isSymbolicLink() && s.uid === process.getuid?.() && (s.mode & 0o7777) === 0o600 &&
    s.nlink === 1 && s.size > 0 && s.size <= maxBytes;
}
function check(r: Root) {
  const current = lstatSync(r.path), opened = fstatSync(r.fd);
  if (!privateDir(current) || !privateDir(opened) || !same(r, current) || !same(r, opened) ||
    realpathSync(r.path) !== r.path || readlinkSync(anchor(r)) !== r.path) throw invalid();
}
function withRoot<T>(path: string, excluded: readonly string[], action: (root: Root) => T): T {
  if (process.platform !== 'linux' || !process.getuid || !isAbsolute(path) || path !== resolve(path) ||
    [repo, ...excluded].some(other => inside(path, other) || inside(other, path)) ||
    realpathSync(path) !== path) throw invalid();
  const before = lstatSync(path);
  if (!privateDir(before)) throw invalid();
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const r = { path, fd, dev: before.dev, ino: before.ino, uid: before.uid };
    check(r);
    return action(r);
  } finally { closeSync(fd); }
}
type Codec<T> = { parse(value: unknown): T };
function read<T>(r: Root, name: string, schema: Codec<T>): T | null {
  check(r);
  const target = anchor(r) + '/' + name;
  let before: Stats;
  try { before = lstatSync(target); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw invalid(); }
  if (!privateFile(before)) throw invalid();
  const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (!privateFile(opened) || !same(opened, before) || opened.size !== before.size) throw invalid();
    const bytes = Buffer.alloc(opened.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!n) break;
      offset += n;
    }
    const after = fstatSync(fd);
    if (!privateFile(after) || offset !== opened.size || after.size !== opened.size ||
      after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs) throw invalid();
    check(r);
    const decoded = schema.parse(decodeDeliveryJson(bytes.subarray(0, offset)));
    if (!Buffer.from(canonicalDeliveryJson(decoded)).equals(bytes.subarray(0, offset))) throw invalid();
    return decoded;
  } finally { closeSync(fd); }
}
// The dedicated directory is operator-selected; a same-UID owner can replace
// evidence, so this is not authenticated usage/billing or a security ledger.
function write<T>(r: Root, name: string, schema: Codec<T>, observation: T, sibling?: { name: string; schema: Codec<unknown> }) {
  read(r, name, schema); // refuse to overwrite a malformed or foreign file.
  if (sibling) read(r, sibling.name, sibling.schema);
  const entries = opendirSync(anchor(r));
  try {
    let n = 0;
    for (let entry = entries.readSync(); entry; entry = entries.readSync()) {
      if (++n >= 16 || (entry.name !== name && entry.name !== sibling?.name && !/^\.tmp-[0-9a-f-]{36}$/.test(entry.name))) throw invalid();
    }
  } finally { entries.closeSync(); }
  const bytes = canonicalDeliveryJson(schema.parse(observation));
  if (Buffer.byteLength(bytes) > maxBytes) throw invalid();
  const temp = anchor(r) + '/.tmp-' + randomUUID();
  let created = false;
  try {
    const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    created = true;
    try {
      writeFileSync(fd, bytes);
      if (!privateFile(fstatSync(fd))) throw invalid();
    } finally { closeSync(fd); }
    check(r);
    renameSync(temp, anchor(r) + '/' + name);
    created = false;
    check(r);
  } finally { if (created) unlinkSync(temp); }
}

export function openGatewayObservationWriter(dir: string | undefined, exclusions: readonly string[]) {
  if (!dir) return null;
  try {
    const identity = withRoot(dir, exclusions, r => ({ dev: r.dev, ino: r.ino, uid: r.uid }));
    let disabled = false;
    return Object.freeze({ record(response: Response, computeCache?: 'hit' | 'miss') {
      if (disabled) return;
      try {
        withRoot(dir, exclusions, r => {
          if (!same(r, identity)) throw invalid();
          // A concurrent atomic replacement can make a previously opened file
          // disappear. Drop this measurement, not the next valid measurement.
          try { write(r, filename, observationSchema, projectGatewayObservation(response, new Date().toISOString(), computeCache)); } catch { /* non-authoritative telemetry */ }
          check(r);
        });
      } catch { disabled = true; } // root identity failure is latched; no private path exposed.
    } });
  } catch { return null; }
}

const common = { schemaVersion: 1, readOnly: true, executionAuthorized: false, coverage: 'last-record-only' } as const;
export function gatewayObservationView(dir: string | undefined, local: boolean, now = Date.now()) {
  const empty = (status: 'not-configured' | 'remote-disabled' | 'missing' | 'stale' | 'unavailable') => ({ ...common, status, observation: null });
  if (!local) return empty('remote-disabled');
  if (dir === undefined) return empty('not-configured');
  try {
    const observation = withRoot(dir, [], r => read(r, filename, observationSchema));
    if (!observation) return empty('missing');
    const age = now - Date.parse(observation.observedAt);
    if (age < 0 || age > ttl) return empty('stale');
    return { ...common, status: 'observed' as const, observation };
  } catch { return empty('unavailable'); }
}

// A separate private root preserves compatibility with existing Gateway
// writers and prevents unrelated CLI output from replacing their evidence.
const nativeSummary = z.strictObject({ total: count.min(1).max(4096), passed: count.max(4096), failed: count.max(32) });
const nativeObservationSchema = z.strictObject({
  schemaVersion: z.literal(1), observedAt: utc, source: z.literal('native-tap-summary'),
  trust: z.literal('caller-supplied-unverified'),
  status: z.enum(['reported-pass','reported-fail','unavailable']),
  reason: z.enum(['unsupported-tap','unsafe-content','limit-exceeded']).nullable(),
  sourceBytes: count.min(1).max(CONTEXT_GATEWAY_LIMITS.maxFileBytes).nullable(),
  responseBytes: count.min(1).max(CONTEXT_GATEWAY_LIMITS.maxResponseBytes + 1),
  summary: nativeSummary.nullable(), observedTokens: z.null(), actualCost: z.null(),
  taskAcceptance: z.null(), processExitCode: z.null(), executionAuthorized: z.literal(false),
}).refine(value => {
  if (value.status === 'unavailable') return value.reason !== null && value.summary === null && value.sourceBytes === null;
  return value.reason === null && value.sourceBytes !== null && value.summary !== null &&
    value.summary.passed + value.summary.failed === value.summary.total &&
    (value.status === 'reported-pass' ? value.summary.failed === 0 : value.summary.failed > 0);
});
type NativeResult = ReturnType<typeof nativeTapSummary>;
export function projectNativeTapObservation(result: NativeResult, observedAt: string) {
  const served = result.status !== 'unavailable';
  return nativeObservationSchema.parse({
    schemaVersion: 1, observedAt, source: 'native-tap-summary', trust: 'caller-supplied-unverified',
    status: result.status, reason: served ? null : result.reason,
    sourceBytes: served ? result.sourceBytes : null,
    responseBytes: Buffer.byteLength(JSON.stringify(result) + '\n'),
    summary: served ? result.summary : null, observedTokens: null, actualCost: null,
    taskAcceptance: null, processExitCode: null, executionAuthorized: false,
  });
}
function nativeRoot<T>(dir: string, exclusions: readonly string[], action: (root: Root) => T): T {
  return withRoot(dir, exclusions, r => {
    // Refuse directories in other checkouts too, including Git worktrees.
    for (let candidate = dir; ; candidate = dirname(candidate)) {
      try { lstatSync(join(candidate, '.git')); throw invalid(); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      if (dirname(candidate) === candidate) break;
    }
    check(r);
    return action(r);
  });
}
export function nativeTapObservationExclusions(env: NodeJS.ProcessEnv): string[] {
  return [env.DI_MCP_GATEWAY_OBSERVATION_DIR, env.DI_QUOTA_CACHE_DIR, env.DI_TASK_METRICS_DIR,
    env.DI_AGENT_REGISTRY_DIR, env.DI_RELAY_HISTORY_DIR, env.DI_MCP_USAGE_EVIDENCE_DIR,
    env.DI_TASK_USAGE_LINK_DIR, env.DI_CV_PROFILE_DIR].filter((value): value is string => !!value);
}
/** Deliberately opt-in; caller-supplied TAP is not evidence of process or task
 * acceptance. Failed observation writes never affect extraction itself. */
export function recordNativeTapObservation(dir: string | undefined, exclusions: readonly string[], result: NativeResult) {
  if (!dir) return 'not-configured' as const;
  try {
    nativeRoot(dir, exclusions, r => write(r, nativeFilename, nativeObservationSchema,
      projectNativeTapObservation(result, new Date().toISOString()), { name: evaluationFilename, schema: evaluationObservationSchema }));
    return 'recorded' as const;
  } catch { return 'unavailable' as const; }
}
export function nativeTapObservationView(dir: string | undefined, local: boolean, exclusions: readonly string[], now = Date.now()) {
  const empty = (status: 'not-configured' | 'remote-disabled' | 'missing' | 'stale' | 'unavailable') => ({ ...common, status, observation: null });
  if (!local) return empty('remote-disabled');
  if (dir === undefined) return empty('not-configured');
  try {
    const observation = nativeRoot(dir, exclusions, r => read(r, nativeFilename, nativeObservationSchema));
    if (!observation) return empty('missing');
    const age = now - Date.parse(observation.observedAt);
    if (age < 0 || age > ttl) return empty('stale');
    return { ...common, status: 'observed' as const, observation };
  } catch { return empty('unavailable'); }
}

// The evaluator validates exact pairing, quality gates and coverage before this
// deliberately lossy local projection. Never persist its IDs or receipts.
const representation = z.strictObject({
  totalBytes: count, catalogBytes: count, initializationBytes: count,
  toolCalls: count, rereads: count, toolFailures: count,
}).refine(v => v.catalogBytes + v.initializationBytes <= v.totalBytes &&
  Number.isSafeInteger(v.catalogBytes + v.initializationBytes) && v.rereads <= v.toolCalls && v.toolFailures <= v.toolCalls);
const armProjection = z.strictObject({
  attempts: count.min(1).max(1024), nonCompleted: count.max(1024), accepted: count.max(32).nullable(),
  linkedPartialAttempts: count.max(1024), representation: representation.nullable(),
}).refine(v => v.nonCompleted <= v.attempts && v.linkedPartialAttempts <= v.attempts &&
  (v.accepted === null || v.accepted <= v.attempts - v.nonCompleted));
const evaluationObservationSchema = z.strictObject({
  schemaVersion: z.literal(1), observedAt: utc, source: z.literal('linked-gateway-evaluation'),
  trust: z.literal('caller-declared-unverified'), mode: z.enum(['gateway-enabled-unused','gateway-used']),
  status: z.enum(['compared','observed-only','not-comparable']),
  pairs: count.max(32), qualityRegression: z.boolean().nullable(),
  baseline: armProjection.nullable(), candidate: armProjection.nullable(),
  observedTokens: z.null(), actualCost: z.null(), independentAcceptanceVerified: z.literal(false),
  executionAuthorized: z.literal(false),
}).refine(v => {
  if (v.status === 'not-comparable') return v.baseline === null && v.candidate === null && v.qualityRegression === null;
  if (!v.baseline || !v.candidate || v.qualityRegression === null || !v.pairs) return false;
  const b = v.baseline, c = v.candidate;
  return b.attempts >= v.pairs && c.attempts >= v.pairs &&
    (b.accepted === null || b.accepted <= v.pairs) && (c.accepted === null || c.accepted <= v.pairs) &&
    (b.representation === null) === (c.representation === null) &&
    (b.representation === null || (!v.qualityRegression && !!b.accepted && !!c.accepted));
});
export function projectLinkedEvaluation(input: unknown, observedAt: string) {
  const evaluation = evaluateGatewayAttempts(input);
  if (evaluation.kind !== 'host-observation') return null;
  const c = evaluation.provider.comparison;
  const projectArm = (side: 'baseline' | 'candidate') => {
    const arm = c[side];
    if (!arm || c.status === 'not-comparable') return null;
    const runs = evaluation.tasks.map(t => t[side]);
    const sum = (field: keyof NonNullable<typeof runs[number]['totals']>) =>
      runs.reduce((n, r) => n + (r.totals?.[field] ?? 0), 0);
    return {
      attempts: arm.attempts, nonCompleted: arm.attempts - arm.completed,
      accepted: arm.acceptedTaskObservations,
      linkedPartialAttempts: runs.flatMap(r => r.attempts).filter(a => a.usageEvidence?.basis === 'metrics-186-partial').length,
      representation: evaluation.byteComparison ? {
        totalBytes: sum('totalBytes'), catalogBytes: sum('catalogBytes'), initializationBytes: sum('initializationBytes'),
        toolCalls: sum('toolCalls'), rereads: sum('rereads'), toolFailures: sum('toolFailures'),
      } : null,
    };
  };
  return evaluationObservationSchema.parse({
    schemaVersion: 1, observedAt, source: 'linked-gateway-evaluation', trust: 'caller-declared-unverified',
    mode: evaluation.mode, status: c.status, pairs: c.suppliedPairs,
    qualityRegression: c.status === 'not-comparable' ? null : evaluation.qualityRegression,
    baseline: projectArm('baseline'), candidate: projectArm('candidate'),
    observedTokens: null, actualCost: null, independentAcceptanceVerified: false, executionAuthorized: false,
  });
}
export function recordLinkedEvaluation(dir: string | undefined, exclusions: readonly string[], input: unknown) {
  const observation = projectLinkedEvaluation(input, new Date().toISOString());
  if (!observation) return 'fixture-refused' as const;
  if (!dir) return 'not-configured' as const;
  try {
    nativeRoot(dir, exclusions, r => write(r, evaluationFilename, evaluationObservationSchema, observation,
      { name: nativeFilename, schema: nativeObservationSchema }));
    return 'recorded' as const;
  } catch { return 'unavailable' as const; }
}
export function linkedEvaluationView(dir: string | undefined, local: boolean, exclusions: readonly string[], now = Date.now()) {
  const empty = (status: 'not-configured' | 'remote-disabled' | 'missing' | 'stale' | 'unavailable') => ({ ...common, status, observation: null });
  if (!local) return empty('remote-disabled');
  if (dir === undefined) return empty('not-configured');
  try {
    const observation = nativeRoot(dir, exclusions, r => read(r, evaluationFilename, evaluationObservationSchema));
    if (!observation) return empty('missing');
    const age = now - Date.parse(observation.observedAt);
    if (age < 0 || age > ttl) return empty('stale');
    return { ...common, status: 'observed' as const, observation };
  } catch { return empty('unavailable'); }
}
