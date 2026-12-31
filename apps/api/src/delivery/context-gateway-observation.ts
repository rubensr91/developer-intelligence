import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readlinkSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync, type Stats } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { z } from 'zod/v4';
import { canonicalDeliveryJson, decodeDeliveryJson } from './snapshots';
import { CONTEXT_GATEWAY_LIMITS, type ContextGatewayResponseV1 } from './context-gateway';
import type { ContextGatewayOutputCompactionResponseV1 } from './context-gateway-output';

const filename = 'gateway-observation.json';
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
type Observation = z.infer<typeof observationSchema>;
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
function read(r: Root): Observation | null {
  check(r);
  const target = anchor(r) + '/' + filename;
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
    const decoded = observationSchema.parse(decodeDeliveryJson(bytes.subarray(0, offset)));
    if (!Buffer.from(canonicalDeliveryJson(decoded)).equals(bytes.subarray(0, offset))) throw invalid();
    return decoded;
  } finally { closeSync(fd); }
}
// The dedicated directory is operator-selected; a same-UID owner can replace
// evidence, so this is not authenticated usage/billing or a security ledger.
function write(r: Root, observation: Observation) {
  read(r); // refuse to overwrite a malformed or foreign file.
  const entries = opendirSync(anchor(r));
  try {
    let n = 0;
    for (let entry = entries.readSync(); entry; entry = entries.readSync()) {
      if (++n >= 16 || (entry.name !== filename && !/^\.tmp-[0-9a-f-]{36}$/.test(entry.name))) throw invalid();
    }
  } finally { entries.closeSync(); }
  const bytes = canonicalDeliveryJson(observationSchema.parse(observation));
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
    renameSync(temp, anchor(r) + '/' + filename);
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
          try { write(r, projectGatewayObservation(response, new Date().toISOString(), computeCache)); } catch { /* non-authoritative telemetry */ }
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
    const observation = withRoot(dir, [], read);
    if (!observation) return empty('missing');
    const age = now - Date.parse(observation.observedAt);
    if (age < 0 || age > ttl) return empty('stale');
    return { ...common, status: 'observed' as const, observation };
  } catch { return empty('unavailable'); }
}
