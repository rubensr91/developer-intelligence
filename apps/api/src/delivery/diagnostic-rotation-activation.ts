import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, opendirSync,
  readSync, realpathSync, writeFileSync, type BigIntStats,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { acquireDirectoryLocks } from './directory-lock.js';
import {
  DIAGNOSTIC_TRANSITION_MARKER, rotationCompletedPath, rotationPendingPath, rotationPendingRaw,
  rotationCompletedRaw, readRotationPendingBytes, readRotationCompletedBytes, parseRotationPending,
  parseRotationCompleted, assertConfigRotationAbsent,
} from './diagnostic-rotation-markers';
import { localRelayConfig, privateRelayFile } from './relay-local-config';
import { parseRelayBinding } from './relay';
import { canonicalDeliveryJson, decodeDeliveryJson, deliveryDigest } from './snapshots';

const JOURNAL = 'di-relay-diagnostic-journal.json';
const LOCK = 'di-relay-diagnostic-journal.lock';
const RETIRED = 'di-relay-diagnostic-retired.json';
const EPOCH = 'di-relay-diagnostic-epoch.json';
const TRANSITION = DIAGNOSTIC_TRANSITION_MARKER;
const LOCK_PREFIX = 'di-rotation-transition-lock-v1:';
const MAX_RECORD = 32768;
const MAX_MARKER = 4096;

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const uuid = z.string().regex(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
const uint = z.string().regex(/^(0|[1-9][0-9]{0,20})$/);
const utc = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  .refine(v => Number.isFinite(Date.parse(v)) && new Date(Date.parse(v)).toISOString() === v);
const msg = z.string().regex(/^MSG-[A-Z0-9_-]{1,59}$/);
const reservation = z.strictObject({ id: msg, digest: hash });
const uniqueReservations = (a: Array<{ id: string }>) => new Set(a.map(r => r.id)).size === a.length;
const journalBase = {
  bindingDigest: hash, lastFingerprint: hash.nullable(), lastPostAt: utc.nullable(),
  posts: z.number().int().min(0).max(100), requests: z.array(reservation).max(100),
};
const legacyJournalSchema = z.strictObject({
  schemaVersion: z.literal(1), ...journalBase,
}).refine(j => j.requests.length <= j.posts && uniqueReservations(j.requests));
const activatedJournalSchema = z.strictObject({
  schemaVersion: z.literal(2), mode: z.literal('activated-diagnostic-journal'), ...journalBase,
  ancestors: z.array(reservation).max(100),
}).refine(j => j.requests.length <= j.posts && uniqueReservations(j.requests) &&
  uniqueReservations(j.ancestors) && !j.ancestors.some(a => j.requests.some(r => r.id === a.id)));
type ActivatedJournal = z.infer<typeof activatedJournalSchema>;

const planSchema = z.strictObject({
  schemaVersion: z.literal(1), mode: z.literal('offline-first-rotation-plan'), planDigest: hash,
  priorJournalSha256: hash, priorConfigSha256: hash, nextConfigSha256: hash,
  priorBindingDigest: hash, nextBindingDigest: hash,
  priorPosts: z.number().int().min(1).max(100), priorReservedRequests: z.number().int().min(0).max(100),
  priorJournalRetained: z.literal(true), providerVerified: z.literal(false),
  executionAuthorized: z.literal(false), externalNetworkUsed: z.literal(false),
});
const directoryIdentity = z.strictObject({ device: uint, inode: uint, uid: uint });
type DirectoryIdentity = z.infer<typeof directoryIdentity>;
const retiredSchema = z.strictObject({
  schemaVersion: z.literal(1), mode: z.literal('durable-diagnostic-source-retirement'),
  transitionId: uuid, planDigest: hash, consentDigest: hash,
  priorConfigSha256: hash, nextConfigSha256: hash,
  priorBindingDigest: hash, nextBindingDigest: hash,
  priorJournalSha256: hash, priorPosts: z.number().int().min(1).max(100),
  priorReservedRequests: z.number().int().min(0).max(100),
  stateDirectory: directoryIdentity, priorDirectory: directoryIdentity, nextDirectory: directoryIdentity,
  journalRetained: z.literal(true), sourceLockRetained: z.literal(true),
  providerVerified: z.literal(false), executionAuthorized: z.literal(false),
});
const epochBase = {
  schemaVersion: z.literal(1), mode: z.literal('offline-diagnostic-epoch-activation'),
  transitionId: uuid, planDigest: hash, consentDigest: hash,
  directory: directoryIdentity, priorDirectory: directoryIdentity, stateDirectory: directoryIdentity,
  bindingDigest: hash, priorBindingDigest: hash, journalSha256: hash, ancestorsSha256: hash,
  ancestorsCount: z.number().int().min(0).max(100), inheritedLastPostAt: utc, inheritedLastFingerprint: hash,
  priorJournalSha256: hash,
  priorPosts: z.number().int().min(1).max(100), priorReservedRequests: z.number().int().min(0).max(100),
  retirementSha256: hash, sourceLockRetained: z.literal(true), priorJournalRetained: z.literal(true),
  providerVerified: z.literal(false), executionAuthorized: z.literal(false), automaticReplay: z.literal(false),
};
const epochSchema = z.strictObject({ ...epochBase, activationDigest: hash });
type EpochMarker = z.infer<typeof epochSchema>;
const transitionSchema = z.strictObject({
  schemaVersion: z.literal(1), mode: z.literal('offline-diagnostic-transition-pending'),
  transitionId: uuid, planDigest: hash, consentDigest: hash,
  directory: directoryIdentity, priorDirectory: directoryIdentity, stateDirectory: directoryIdentity,
  bindingDigest: hash, priorBindingDigest: hash, journalSha256: hash, ancestorsSha256: hash,
  ancestorsCount: z.number().int().min(0).max(100), retirementSha256: hash, activationDigest: hash,
  priorJournalRetained: z.literal(true), sourceLockRetained: z.literal(true),
  providerVerified: z.literal(false), executionAuthorized: z.literal(false), automaticReplay: z.literal(false),
});
type TransitionMarker = z.infer<typeof transitionSchema>;

const invalid = (): never => { throw new Error('DI diagnostic rotation transition blocked'); };
const uid = () => {
  const value = process.getuid?.();
  if (value === undefined) return invalid();
  return value;
};
const sha256 = (v: Uint8Array | string) => createHash('sha256').update(v).digest('hex');
const bindingDigest = (binding: unknown) => sha256(JSON.stringify(parseRelayBinding(binding)));
type LockRole = 'source' | 'destination' | 'source-send' | 'destination-send';
const lockToken = (transitionId: string, role: LockRole) => `${LOCK_PREFIX}${transitionId}:${role}\n`;
const markerRaw = (value: unknown) => canonicalDeliveryJson(value) + '\n';
const activationDigest = (marker: Omit<EpochMarker, 'activationDigest'>) =>
  deliveryDigest('evidence', { diagnosticRotationActivation: marker });
const sendLockPath = (configPath: string) => `${configPath}.send.lock`;

function canonicalPath(path: string): string {
  if (typeof path !== 'string' || path.length === 0 || path.length > 4096 ||
    [...path].some(c => c.codePointAt(0)! < 32 || c.codePointAt(0) === 127) ||
    !isAbsolute(path) || resolve(path) !== path || realpathSync(path) !== path) return invalid();
  return path;
}
const inside = (root: string, path: string) => {
  const r = relative(root, path);
  return r === '' || (!r.startsWith('../') && r !== '..' && !isAbsolute(r));
};
const disjoint = (a: string, b: string) => !inside(a, b) && !inside(b, a);
const dirIdentity = (s: BigIntStats): DirectoryIdentity =>
  ({ device: String(s.dev), inode: String(s.ino), uid: String(s.uid) });

function privateDirectory(path: string, root: string, modes: readonly number[]): DirectoryIdentity {
  canonicalPath(path);
  if (!disjoint(root, path)) return invalid();
  const s = lstatSync(path, { bigint: true });
  if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== BigInt(uid()) ||
    !modes.includes(Number(s.mode & 0o7777n))) return invalid();
  return dirIdentity(s);
}
function controlDirectory(path: string): { path: string; id: DirectoryIdentity } {
  canonicalPath(path);
  const s = lstatSync(path, { bigint: true });
  if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== BigInt(uid()) ||
    (s.mode & 0o7777n) !== 0o700n) return invalid();
  return { path, id: dirIdentity(s) };
}
function syncDirectory(dir: string, expected: DirectoryIdentity) {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const s = fstatSync(fd, { bigint: true });
    if (!s.isDirectory() || canonicalDeliveryJson(dirIdentity(s)) !== canonicalDeliveryJson(expected)) return invalid();
    fsyncSync(fd);
  } finally { closeSync(fd); }
}
function assertPrivateFile(path: string, max = MAX_RECORD): BigIntStats {
  const s = lstatSync(path, { bigint: true });
  if (!s.isFile() || s.isSymbolicLink() || s.uid !== BigInt(uid()) ||
    (s.mode & 0o7777n) !== 0o600n || s.nlink !== 1n || s.size <= 0n || s.size > BigInt(max)) return invalid();
  return s;
}
function readPrivate(path: string, max = MAX_RECORD): Buffer {
  const before = assertPrivateFile(path, max);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd, { bigint: true });
    if (!s.isFile() || s.dev !== before.dev || s.ino !== before.ino || s.uid !== before.uid ||
      s.mode !== before.mode || s.nlink !== before.nlink || s.size !== before.size) return invalid();
    const out = Buffer.alloc(Number(s.size));
    let read = 0;
    while (read < out.length) {
      const n = readSync(fd, out, read, out.length - read, null);
      if (n === 0) return invalid();
      read += n;
    }
    const after = fstatSync(fd, { bigint: true });
    if (after.size !== s.size || after.mtimeNs !== s.mtimeNs || after.ctimeNs !== s.ctimeNs) return invalid();
    return out;
  } finally { closeSync(fd); }
}
function syncPrivateFile(dir: string, expected: DirectoryIdentity, path: string, max = MAX_RECORD): Buffer {
  const before = assertPrivateFile(path, max);
  const fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.uid !== before.uid ||
      opened.mode !== before.mode || opened.nlink !== before.nlink || opened.size !== before.size) return invalid();
    const out = Buffer.alloc(Number(opened.size));
    let read = 0;
    while (read < out.length) {
      const n = readSync(fd, out, read, out.length - read, null);
      if (n === 0) return invalid();
      read += n;
    }
    const synced = fstatSync(fd, { bigint: true });
    if (synced.dev !== opened.dev || synced.ino !== opened.ino || synced.uid !== opened.uid ||
      synced.mode !== opened.mode || synced.nlink !== opened.nlink || synced.size !== opened.size ||
      synced.mtimeNs !== opened.mtimeNs) return invalid();
    fsyncSync(fd);
    const after = fstatSync(fd, { bigint: true });
    if (after.dev !== synced.dev || after.ino !== synced.ino || after.uid !== synced.uid ||
      after.mode !== synced.mode || after.nlink !== synced.nlink || after.size !== synced.size ||
      after.mtimeNs !== synced.mtimeNs) return invalid();
    const linked = lstatSync(path, { bigint: true });
    if (linked.dev !== after.dev || linked.ino !== after.ino || linked.uid !== after.uid ||
      linked.mode !== after.mode || linked.nlink !== after.nlink || linked.size !== after.size) return invalid();
    syncDirectory(dir, expected);
    return out;
  } finally { closeSync(fd); }
}
function readMarkedJson(path: string, max = MAX_RECORD): { raw: Buffer; value: unknown } {
  const raw = readPrivate(path, max);
  const value = decodeDeliveryJson(raw);
  if (Buffer.from(markerRaw(value), 'utf8').compare(raw) !== 0) return invalid();
  return { raw, value };
}
function syncMarkedJson(dir: string, expected: DirectoryIdentity, path: string, max = MAX_RECORD): { raw: Buffer; value: unknown } {
  const raw = syncPrivateFile(dir, expected, path, max);
  const value = decodeDeliveryJson(raw);
  if (Buffer.from(markerRaw(value), 'utf8').compare(raw) !== 0) return invalid();
  return { raw, value };
}
function writeExclusive(dir: string, expected: DirectoryIdentity, name: string, raw: string, max = MAX_RECORD) {
  const bytes = Buffer.from(raw, 'utf8');
  if (bytes.length === 0 || bytes.length > max) return invalid();
  const path = join(dir, name);
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    const s = fstatSync(fd, { bigint: true });
    if (!s.isFile() || s.uid !== BigInt(uid()) || (s.mode & 0o7777n) !== 0o600n ||
      s.nlink !== 1n || s.size !== BigInt(bytes.length)) return invalid();
    const linked = lstatSync(path, { bigint: true });
    if (linked.ino !== s.ino || linked.dev !== s.dev) return invalid();
    syncDirectory(dir, expected);
  } finally { closeSync(fd); }
}
function assertMissing(path: string) {
  try { lstatSync(path); return invalid(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}
function listNames(dir: string): string[] {
  const d = opendirSync(dir);
  try {
    const names: string[] = [];
    for (let item = d.readSync(); item !== null; item = d.readSync()) {
      names.push(item.name);
      if (names.length > 64) return invalid();
    }
    return names.sort();
  } finally { d.closeSync(); }
}
const fields = ['stateDir', 'priorConfig', 'priorJournalDir', 'nextConfig', 'nextJournalDir'] as const;
type Field = typeof fields[number];
type Input = Record<Field, string>;
function options(input: unknown): Input {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
    Object.getPrototypeOf(input) !== Object.prototype ||
    Object.keys(input).sort().join(',') !== [...fields].sort().join(',')) return invalid();
  const out = {} as Input;
  for (const field of fields) {
    const property = Object.getOwnPropertyDescriptor(input, field);
    if (!property || !Object.hasOwn(property, 'value')) return invalid();
    out[field] = canonicalPath(property.value as string);
  }
  return out;
}
function transitionOptions(input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
    Object.getPrototypeOf(input) !== Object.prototype ||
    Object.keys(input).sort().join(',') !== 'consentDigest,planDigest') return invalid();
  const planDigest = hash.parse((input as Record<string, unknown>).planDigest);
  const consentDigest = hash.parse((input as Record<string, unknown>).consentDigest);
  return { planDigest, consentDigest };
}
function readConfig(path: string, root: string) {
  if (!disjoint(root, path)) return invalid();
  const before = sha256(privateRelayFile(path));
  const cfg = localRelayConfig(path);
  const after = sha256(privateRelayFile(path));
  if (before !== after || !isAbsolute(cfg.privateKeyPath) || resolve(cfg.privateKeyPath) !== cfg.privateKeyPath) return invalid();
  return { cfg, sha256: before };
}
function matchIdentity(previous: ReturnType<typeof readConfig>['cfg'], next: ReturnType<typeof readConfig>['cfg']) {
  const a = previous.github, b = next.github, ab = a.binding, bb = b.binding;
  if (a.repository !== b.repository || a.appId !== b.appId || a.appSlug !== b.appSlug ||
    a.installationId !== b.installationId || previous.privateKeyPath !== next.privateKeyPath ||
    ab.repositoryId !== bb.repositoryId || ab.dotPrincipalId !== bb.dotPrincipalId ||
    ab.agentPrincipalId !== bb.agentPrincipalId || ab.sessionId !== bb.sessionId ||
    ab.taskId !== bb.taskId || ab.runId !== bb.runId || ab.attempt !== bb.attempt ||
    ab.mailboxId === bb.mailboxId || ab.pullRequestNumber === bb.pullRequestNumber) return invalid();
}
function readPriorJournal(dir: string, binding: unknown) {
  const path = join(dir, JOURNAL);
  const raw = privateRelayFile(path);
  if (raw.length > 16384) return invalid();
  const decoded = decodeDeliveryJson(raw);
  const journal = legacyJournalSchema.parse(decoded);
  if (journal.bindingDigest !== bindingDigest(binding) ||
    journal.posts < 1 || journal.lastPostAt === null || journal.lastFingerprint === null ||
    canonicalDeliveryJson(journal) !== canonicalDeliveryJson(decoded)) return invalid();
  const rawSha = sha256(raw);
  if (rawSha !== sha256(privateRelayFile(path))) return invalid();
  return { journal, raw, sha256: rawSha };
}
interface ControlDir {
  path: string;
  id: DirectoryIdentity;
}
interface Prepared {
  input: Input;
  root: string;
  dirs: { state: DirectoryIdentity; prior: DirectoryIdentity; next: DirectoryIdentity };
  control: { prior: ControlDir; next: ControlDir };
  stateDir: string;
  priorDir: string;
  nextDir: string;
  sourceDirs: string[];
  priorCfg: ReturnType<typeof readConfig>;
  nextCfg: ReturnType<typeof readConfig>;
  prior: ReturnType<typeof readPriorJournal>;
  plan: z.infer<typeof planSchema>;
}
function pathLayout(input: unknown, rootInput: string) {
  const o = options(input);
  const root = canonicalPath(rootInput);
  if (!lstatSync(root).isDirectory() || o.priorConfig === o.nextConfig ||
    !disjoint(o.nextJournalDir, o.stateDir) || !disjoint(o.nextJournalDir, o.priorJournalDir) ||
    (o.priorJournalDir !== o.stateDir && !disjoint(o.priorJournalDir, o.stateDir)) ||
    !disjoint(o.nextJournalDir, o.priorConfig) || !disjoint(o.nextJournalDir, o.nextConfig) ||
    [o.priorConfig, o.nextConfig].some(config =>
      [o.stateDir, o.priorJournalDir].some(dir => !disjoint(dir, config)))) return invalid();
  const sourceDirs = [...new Set([o.priorJournalDir, o.stateDir])].sort();
  const control = {
    prior: controlDirectory(dirname(o.priorConfig)),
    next: controlDirectory(dirname(o.nextConfig)),
  };
  return { o, root, sourceDirs, control };
}
function prepare(input: unknown, rootInput: string): Prepared {
  const { o, root, sourceDirs, control } = pathLayout(input, rootInput);
  const dirs = {
    state: privateDirectory(o.stateDir, root, [0o700]),
    prior: privateDirectory(o.priorJournalDir, root, [0o700]),
    next: privateDirectory(o.nextJournalDir, root, [0o700]),
  };
  for (const dir of sourceDirs) {
    assertMissing(join(dir, RETIRED));
    assertMissing(join(dir, EPOCH));
    assertMissing(join(dir, LOCK));
    assertMissing(join(dir, TRANSITION));
  }
  assertMissing(join(o.nextJournalDir, RETIRED));
  assertMissing(join(o.nextJournalDir, EPOCH));
  assertMissing(join(o.nextJournalDir, TRANSITION));
  if (listNames(o.nextJournalDir).length !== 0) return invalid();
  assertMissing(sendLockPath(o.priorConfig));
  assertMissing(sendLockPath(o.nextConfig));
  assertConfigRotationAbsent(o.priorConfig);
  assertConfigRotationAbsent(o.nextConfig);
  const priorCfg = readConfig(o.priorConfig, root);
  const nextCfg = readConfig(o.nextConfig, root);
  matchIdentity(priorCfg.cfg, nextCfg.cfg);
  if (!disjoint(o.nextJournalDir, priorCfg.cfg.privateKeyPath) ||
    !disjoint(o.nextJournalDir, nextCfg.cfg.privateKeyPath)) return invalid();
  const prior = readPriorJournal(o.priorJournalDir, priorCfg.cfg.github.binding);
  const summary = {
    schemaVersion: 1 as const, mode: 'offline-first-rotation-plan' as const,
    priorJournalSha256: prior.sha256, priorConfigSha256: priorCfg.sha256, nextConfigSha256: nextCfg.sha256,
    priorBindingDigest: prior.journal.bindingDigest,
    nextBindingDigest: bindingDigest(nextCfg.cfg.github.binding),
    priorPosts: prior.journal.posts, priorReservedRequests: prior.journal.requests.length,
    priorJournalRetained: true as const, providerVerified: false as const,
    executionAuthorized: false as const, externalNetworkUsed: false as const,
  };
  const planDigest = deliveryDigest('evidence', { diagnosticRotation: { root, paths: o, dirs, summary } });
  return {
    input: o, root, dirs, control, stateDir: o.stateDir, priorDir: o.priorJournalDir,
    nextDir: o.nextJournalDir, sourceDirs, priorCfg, nextCfg, prior,
    plan: planSchema.parse({ ...summary, planDigest }),
  };
}
function buildArtifacts(prepared: Prepared, transitionId: string, consentDigest: string) {
  const nextBinding = parseRelayBinding(prepared.nextCfg.cfg.github.binding);
  const retired = retiredSchema.parse({
    schemaVersion: 1, mode: 'durable-diagnostic-source-retirement', transitionId,
    planDigest: prepared.plan.planDigest, consentDigest,
    priorConfigSha256: prepared.plan.priorConfigSha256, nextConfigSha256: prepared.plan.nextConfigSha256,
    priorBindingDigest: prepared.plan.priorBindingDigest, nextBindingDigest: prepared.plan.nextBindingDigest,
    priorJournalSha256: prepared.plan.priorJournalSha256, priorPosts: prepared.plan.priorPosts,
    priorReservedRequests: prepared.plan.priorReservedRequests,
    stateDirectory: prepared.dirs.state, priorDirectory: prepared.dirs.prior, nextDirectory: prepared.dirs.next,
    journalRetained: true, sourceLockRetained: true, providerVerified: false, executionAuthorized: false,
  });
  const retiredRaw = markerRaw(retired);
  const ancestors = prepared.prior.journal.requests.map(r => ({ id: r.id, digest: r.digest }));
  if (prepared.prior.journal.lastPostAt === null || prepared.prior.journal.lastFingerprint === null) return invalid();
  const inheritedLastPostAt = prepared.prior.journal.lastPostAt;
  const inheritedLastFingerprint = prepared.prior.journal.lastFingerprint;
  const nextJournal: ActivatedJournal = {
    schemaVersion: 2, mode: 'activated-diagnostic-journal', bindingDigest: bindingDigest(nextBinding),
    lastFingerprint: inheritedLastFingerprint, lastPostAt: inheritedLastPostAt,
    posts: 0, requests: [], ancestors,
  };
  if (nextJournal.bindingDigest === prepared.plan.priorBindingDigest) return invalid();
  const journalRaw = markerRaw(nextJournal);
  const ancestorsSha256 = sha256(canonicalDeliveryJson(ancestors));
  const epochBaseValue: Omit<EpochMarker, 'activationDigest'> = {
    schemaVersion: 1, mode: 'offline-diagnostic-epoch-activation', transitionId,
    planDigest: prepared.plan.planDigest, consentDigest,
    directory: prepared.dirs.next, priorDirectory: prepared.dirs.prior, stateDirectory: prepared.dirs.state,
    bindingDigest: nextJournal.bindingDigest, priorBindingDigest: prepared.plan.priorBindingDigest,
    journalSha256: sha256(journalRaw), ancestorsSha256, ancestorsCount: ancestors.length,
    inheritedLastPostAt, inheritedLastFingerprint,
    priorJournalSha256: prepared.plan.priorJournalSha256, priorPosts: prepared.plan.priorPosts,
    priorReservedRequests: prepared.plan.priorReservedRequests, retirementSha256: sha256(retiredRaw),
    sourceLockRetained: true, priorJournalRetained: true,
    providerVerified: false, executionAuthorized: false, automaticReplay: false,
  };
  const epoch = epochSchema.parse({ ...epochBaseValue, activationDigest: activationDigest(epochBaseValue) });
  const transition: TransitionMarker = transitionSchema.parse({
    schemaVersion: 1, mode: 'offline-diagnostic-transition-pending', transitionId,
    planDigest: prepared.plan.planDigest, consentDigest,
    directory: prepared.dirs.next, priorDirectory: prepared.dirs.prior, stateDirectory: prepared.dirs.state,
    bindingDigest: nextJournal.bindingDigest, priorBindingDigest: prepared.plan.priorBindingDigest,
    journalSha256: sha256(journalRaw), ancestorsSha256, ancestorsCount: ancestors.length,
    retirementSha256: sha256(retiredRaw), activationDigest: epoch.activationDigest,
    priorJournalRetained: true, sourceLockRetained: true,
    providerVerified: false, executionAuthorized: false, automaticReplay: false,
  });
  const priorPendingRaw = rotationPendingRaw({
    schemaVersion: 1, mode: 'offline-diagnostic-rotation-pending', transitionId,
    planDigest: prepared.plan.planDigest, consentDigest, role: 'source',
    configSha256: prepared.plan.priorConfigSha256,
  });
  const nextPendingRaw = rotationPendingRaw({
    schemaVersion: 1, mode: 'offline-diagnostic-rotation-pending', transitionId,
    planDigest: prepared.plan.planDigest, consentDigest, role: 'destination',
    configSha256: prepared.plan.nextConfigSha256,
  });
  const nextCompletedRaw = rotationCompletedRaw({
    schemaVersion: 1, mode: 'offline-diagnostic-rotation-completed',
    pendingSha256: sha256(nextPendingRaw),
  });
  return {
    retired, retiredRaw, nextJournal, journalRaw, epoch, epochRaw: markerRaw(epoch),
    transition, transitionRaw: markerRaw(transition), priorPendingRaw, nextPendingRaw, nextCompletedRaw,
  };
}
function sourceDirId(prepared: Prepared, dir: string) {
  return dir === prepared.priorDir ? prepared.dirs.prior : prepared.dirs.state;
}
function sourceRetiredUnchanged(prepared: Prepared, retiredRaw: string) {
  for (const dir of prepared.sourceDirs) {
    const { raw, value } = syncMarkedJson(dir, sourceDirId(prepared, dir), join(dir, RETIRED));
    if (raw.toString('utf8') !== retiredRaw) return invalid();
    retiredSchema.parse(value);
  }
}
function writeRetired(prepared: Prepared, retiredRaw: string) {
  for (const dir of prepared.sourceDirs) {
    const id = sourceDirId(prepared, dir);
    writeExclusive(dir, id, RETIRED, retiredRaw);
  }
}
function protectSourceDirectories(prepared: Prepared) {
  for (const dir of prepared.sourceDirs) {
    const id = sourceDirId(prepared, dir);
    const s = lstatSync(dir, { bigint: true });
    const mode = Number(s.mode & 0o7777n);
    if (mode === 0o700) chmodSync(dir, 0o500);
    else if (mode !== 0o500) return invalid();
    const after = lstatSync(dir, { bigint: true });
    if (!after.isDirectory() || after.uid !== BigInt(uid()) || (after.mode & 0o7777n) !== 0o500n ||
      canonicalDeliveryJson(dirIdentity(after)) !== canonicalDeliveryJson(id)) return invalid();
    syncDirectory(dir, id);
  }
}

export interface DiagnosticRotationTransitionOptions {
  readonly planDigest: string;
  readonly consentDigest: string;
}

/** Read-only local preview equivalent to B.1 for the exact transition inputs. */
export function previewDiagnosticRotationActivation(input: unknown, root: string) {
  try { return Object.freeze(prepare(input, root).plan); }
  catch { return invalid(); }
}

/** Offline, explicit local switch over fixture/operator directories.
 * It does not verify a provider, read a signing key, start/stop a worker or
 * send a message. The returned flags never claim operational activation. */
export function activateDiagnosticRotation(input: unknown, root: string, optionInput: unknown) {
  const opts = transitionOptions(optionInput);
  const pre = prepare(input, root);
  if (pre.plan.planDigest !== opts.planDigest) return invalid();
  const transitionId = randomUUID();
  const lockDirs = [...pre.sourceDirs, pre.nextDir, pre.control.prior.path, pre.control.next.path];
  const gate = acquireDirectoryLocks(lockDirs);
  try {
    const locked = prepare(input, root);
    if (locked.plan.planDigest !== opts.planDigest ||
      canonicalDeliveryJson(locked.dirs) !== canonicalDeliveryJson(pre.dirs) ||
      canonicalDeliveryJson(locked.plan) !== canonicalDeliveryJson(pre.plan) ||
      canonicalDeliveryJson(locked.control) !== canonicalDeliveryJson(pre.control)) return invalid();
    const artifacts = buildArtifacts(locked, transitionId, opts.consentDigest);
    writeExclusive(locked.control.next.path, locked.control.next.id,
      basename(rotationPendingPath(locked.input.nextConfig)), artifacts.nextPendingRaw, MAX_MARKER);
    writeExclusive(locked.control.prior.path, locked.control.prior.id,
      basename(rotationPendingPath(locked.input.priorConfig)), artifacts.priorPendingRaw, MAX_MARKER);
    writeExclusive(locked.nextDir, locked.dirs.next, TRANSITION, artifacts.transitionRaw, MAX_MARKER);
    writeExclusive(locked.control.prior.path, locked.control.prior.id,
      basename(sendLockPath(locked.input.priorConfig)), lockToken(transitionId, 'source-send'), 160);
    for (const dir of locked.sourceDirs) {
      writeExclusive(dir, sourceDirId(locked, dir), LOCK, lockToken(transitionId, 'source'), 160);
    }
    writeRetired(locked, artifacts.retiredRaw);
    protectSourceDirectories(locked);
    writeExclusive(locked.nextDir, locked.dirs.next, JOURNAL, artifacts.journalRaw, 16384);
    writeExclusive(locked.nextDir, locked.dirs.next, EPOCH, artifacts.epochRaw, MAX_MARKER);
    writeExclusive(locked.control.next.path, locked.control.next.id,
      basename(rotationCompletedPath(locked.input.nextConfig)), artifacts.nextCompletedRaw, MAX_MARKER);
    return Object.freeze({
      schemaVersion: 1 as const, mode: 'offline-diagnostic-rotation-transition' as const,
      status: 'activated' as const, planDigest: locked.plan.planDigest, consentDigest: opts.consentDigest,
      transitionId, activationDigest: artifacts.epoch.activationDigest,
      priorPosts: locked.plan.priorPosts, priorReservedRequests: locked.plan.priorReservedRequests,
      ancestors: artifacts.nextJournal.ancestors.length,
      sourceRetirementLockRetained: true as const, sourceSendLockRetained: true as const,
      priorJournalRetained: true as const, globalWriterExclusion: false as const,
      providerVerified: false as const, externalNetworkUsed: false as const,
      executionAuthorized: false as const, automaticReplay: false as const,
    });
  } finally {
    gate.releaseAll();
  }
}

function assertRetiredLocks(prepared: Prepared, retired: z.infer<typeof retiredSchema>, retiredRaw: string) {
  if (retired.planDigest !== prepared.plan.planDigest ||
    retired.priorJournalSha256 !== prepared.plan.priorJournalSha256 ||
    retired.priorBindingDigest !== prepared.plan.priorBindingDigest ||
    retired.nextBindingDigest !== prepared.plan.nextBindingDigest ||
    retired.nextConfigSha256 !== prepared.plan.nextConfigSha256 ||
    retired.stateDirectory.device !== prepared.dirs.state.device ||
    retired.stateDirectory.inode !== prepared.dirs.state.inode ||
    retired.priorDirectory.device !== prepared.dirs.prior.device ||
    retired.priorDirectory.inode !== prepared.dirs.prior.inode ||
    retired.nextDirectory.device !== prepared.dirs.next.device ||
    retired.nextDirectory.inode !== prepared.dirs.next.inode ||
    retired.priorPosts !== prepared.plan.priorPosts ||
    retired.priorReservedRequests !== prepared.plan.priorReservedRequests) return invalid();
  const sourceLockValue = lockToken(retired.transitionId, 'source');
  for (const dir of prepared.sourceDirs) {
    const id = sourceDirId(prepared, dir);
    const lock = syncPrivateFile(dir, id, join(dir, LOCK), 160).toString('utf8');
    if (lock !== sourceLockValue) return invalid();
    const marker = syncMarkedJson(dir, id, join(dir, RETIRED));
    if (marker.raw.toString('utf8') !== retiredRaw) return invalid();
  }
  const sourceSendValue = lockToken(retired.transitionId, 'source-send');
  const sourceSend = syncPrivateFile(prepared.control.prior.path, prepared.control.prior.id,
    sendLockPath(prepared.input.priorConfig), 160).toString('utf8');
  if (sourceSend !== sourceSendValue) return invalid();
  if (retired.consentDigest.length !== 64) return invalid();
  return { sourceLockValue, sourceSendValue };
}
function epochMatches(epoch: EpochMarker, prepared: Prepared, retired: z.infer<typeof retiredSchema>,
  retiredRaw: string, expectedJournalRaw: string, expectedAncestors: Array<{ id: string; digest: string }>) {
  const { activationDigest: actual, ...base } = epoch;
  if (activationDigest(base) !== actual || epoch.transitionId !== retired.transitionId ||
    epoch.planDigest !== prepared.plan.planDigest || epoch.consentDigest !== retired.consentDigest ||
    canonicalDeliveryJson(epoch.directory) !== canonicalDeliveryJson(prepared.dirs.next) ||
    canonicalDeliveryJson(epoch.priorDirectory) !== canonicalDeliveryJson(prepared.dirs.prior) ||
    canonicalDeliveryJson(epoch.stateDirectory) !== canonicalDeliveryJson(prepared.dirs.state) ||
    epoch.bindingDigest !== prepared.plan.nextBindingDigest ||
    epoch.priorBindingDigest !== prepared.plan.priorBindingDigest ||
    epoch.journalSha256 !== sha256(expectedJournalRaw) ||
    epoch.ancestorsSha256 !== sha256(canonicalDeliveryJson(expectedAncestors)) ||
    epoch.ancestorsCount !== expectedAncestors.length ||
    epoch.inheritedLastPostAt !== prepared.prior.journal.lastPostAt ||
    epoch.inheritedLastFingerprint !== prepared.prior.journal.lastFingerprint ||
    epoch.retirementSha256 !== sha256(retiredRaw) ||
    epoch.priorJournalSha256 !== prepared.plan.priorJournalSha256 ||
    epoch.priorPosts !== prepared.plan.priorPosts ||
    epoch.priorReservedRequests !== prepared.plan.priorReservedRequests) return invalid();
}
function transitionMatches(transition: TransitionMarker, artifacts: ReturnType<typeof buildArtifacts>) {
  if (transition.activationDigest !== artifacts.epoch.activationDigest ||
    transition.transitionId !== artifacts.epoch.transitionId ||
    transition.planDigest !== artifacts.epoch.planDigest ||
    transition.consentDigest !== artifacts.epoch.consentDigest ||
    canonicalDeliveryJson(transition.directory) !== canonicalDeliveryJson(artifacts.epoch.directory) ||
    canonicalDeliveryJson(transition.priorDirectory) !== canonicalDeliveryJson(artifacts.epoch.priorDirectory) ||
    canonicalDeliveryJson(transition.stateDirectory) !== canonicalDeliveryJson(artifacts.epoch.stateDirectory) ||
    transition.bindingDigest !== artifacts.epoch.bindingDigest ||
    transition.priorBindingDigest !== artifacts.epoch.priorBindingDigest ||
    transition.journalSha256 !== artifacts.epoch.journalSha256 ||
    transition.ancestorsSha256 !== artifacts.epoch.ancestorsSha256 ||
    transition.ancestorsCount !== artifacts.epoch.ancestorsCount ||
    transition.retirementSha256 !== artifacts.epoch.retirementSha256) return invalid();
}
function syncExactMarker(dir: string, id: DirectoryIdentity, path: string, expectedRaw: string,
  kind: 'pending' | 'completed') {
  const raw = syncPrivateFile(dir, id, path, MAX_MARKER);
  if (kind === 'pending') parseRotationPending(raw);
  else parseRotationCompleted(raw);
  if (raw.toString('utf8') !== expectedRaw) return invalid();
}

/** Reconcile only exact, recognizable crash prefixes. Partial, foreign or
 * ambiguous state is rejected and never repaired or replayed. Directory
 * inodes are locked exclusively with a kernel lock shared by activation and
 * reconciliation; a live transition is rejected, while an abrupt termination
 * releases the kernel lock for explicit reconciliation. No lock is unlinked. */
export function reconcileDiagnosticRotationTransition(input: unknown, root: string, optionInput: unknown) {
  const opts = transitionOptions(optionInput);
  const { o, root: canonicalRoot, sourceDirs, control } = pathLayout(input, root);
  const stateId = privateDirectory(o.stateDir, canonicalRoot, [0o700, 0o500]);
  const priorId = privateDirectory(o.priorJournalDir, canonicalRoot, [0o700, 0o500]);
  const nextId = privateDirectory(o.nextJournalDir, canonicalRoot, [0o700]);
  const gate = acquireDirectoryLocks([...sourceDirs, o.nextJournalDir, control.prior.path, control.next.path]);
  try {
    const rechecked = pathLayout(input, root);
    if (canonicalDeliveryJson(rechecked.o) !== canonicalDeliveryJson(o) ||
      canonicalDeliveryJson(rechecked.control) !== canonicalDeliveryJson(control)) return invalid();
    const dirs = {
      state: privateDirectory(o.stateDir, canonicalRoot, [0o700, 0o500]),
      prior: privateDirectory(o.priorJournalDir, canonicalRoot, [0o700, 0o500]),
      next: privateDirectory(o.nextJournalDir, canonicalRoot, [0o700]),
    };
    if (canonicalDeliveryJson(dirs.state) !== canonicalDeliveryJson(stateId) ||
      canonicalDeliveryJson(dirs.prior) !== canonicalDeliveryJson(priorId) ||
      canonicalDeliveryJson(dirs.next) !== canonicalDeliveryJson(nextId)) return invalid();
    const nextNames = listNames(o.nextJournalDir);
    if (!listNames(o.priorJournalDir).includes(JOURNAL)) return invalid();
    const retiredPresent = sourceDirs.map(dir => {
      try { return lstatSync(join(dir, RETIRED)) ? true : false; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
    });
    if (retiredPresent.every(v => !v)) {
      if (nextNames.length > 0 || sourceDirs.some(dir => {
        try { lstatSync(join(dir, LOCK)); return true; }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
      }) || sourceDirs.some(dir => {
        try { lstatSync(join(dir, EPOCH)); return true; }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
      })) return invalid();
      assertMissing(sendLockPath(o.priorConfig));
      assertMissing(sendLockPath(o.nextConfig));
      assertConfigRotationAbsent(o.priorConfig);
      assertConfigRotationAbsent(o.nextConfig);
      const pristine = prepare(input, root);
      if (pristine.plan.planDigest !== opts.planDigest) return invalid();
      return Object.freeze({
        schemaVersion: 1 as const, mode: 'offline-diagnostic-rotation-reconcile' as const,
        status: 'pristine-not-activated' as const, planDigest: opts.planDigest,
        globalWriterExclusion: false as const, providerVerified: false as const, executionAuthorized: false as const,
      });
    }
    if (retiredPresent.some(v => !v)) return invalid();
    const retiredRead = syncMarkedJson(o.priorJournalDir, priorId, join(o.priorJournalDir, RETIRED));
    const retired = retiredSchema.parse(retiredRead.value);
    const retiredRaw = retiredRead.raw.toString('utf8');
    if (retired.consentDigest !== opts.consentDigest) return invalid();
    const priorCfg = readConfig(o.priorConfig, canonicalRoot);
    const nextCfg = readConfig(o.nextConfig, canonicalRoot);
    matchIdentity(priorCfg.cfg, nextCfg.cfg);
    if (!disjoint(o.nextJournalDir, priorCfg.cfg.privateKeyPath) ||
      !disjoint(o.nextJournalDir, nextCfg.cfg.privateKeyPath)) return invalid();
    const prior = readPriorJournal(o.priorJournalDir, priorCfg.cfg.github.binding);
    const summary = {
      schemaVersion: 1 as const, mode: 'offline-first-rotation-plan' as const,
      priorJournalSha256: prior.sha256, priorConfigSha256: priorCfg.sha256, nextConfigSha256: nextCfg.sha256,
      priorBindingDigest: prior.journal.bindingDigest,
      nextBindingDigest: bindingDigest(nextCfg.cfg.github.binding),
      priorPosts: prior.journal.posts, priorReservedRequests: prior.journal.requests.length,
      priorJournalRetained: true as const, providerVerified: false as const,
      executionAuthorized: false as const, externalNetworkUsed: false as const,
    };
    const planDigest = deliveryDigest('evidence', {
      diagnosticRotation: { root: canonicalRoot, paths: o, dirs, summary },
    });
    if (planDigest !== opts.planDigest) return invalid();
    const prepared: Prepared = {
      input: o, root: canonicalRoot, dirs, control, stateDir: o.stateDir, priorDir: o.priorJournalDir,
      nextDir: o.nextJournalDir, sourceDirs, priorCfg, nextCfg, prior,
      plan: { ...summary, planDigest },
    };
    assertRetiredLocks(prepared, retired, retiredRaw);
    sourceRetiredUnchanged(prepared, retiredRaw);
    const artifacts = buildArtifacts(prepared, retired.transitionId, retired.consentDigest);
    if (artifacts.retiredRaw !== retiredRaw ||
      artifacts.nextJournal.bindingDigest !== prepared.plan.nextBindingDigest) return invalid();
    const expectedAncestors = artifacts.nextJournal.ancestors;
    const priorPendingPath = rotationPendingPath(o.priorConfig);
    const nextPendingPath = rotationPendingPath(o.nextConfig);
    const nextCompletedPath = rotationCompletedPath(o.nextConfig);
    syncExactMarker(control.prior.path, control.prior.id, priorPendingPath, artifacts.priorPendingRaw, 'pending');
    assertMissing(rotationCompletedPath(o.priorConfig));
    syncExactMarker(control.next.path, control.next.id, nextPendingPath, artifacts.nextPendingRaw, 'pending');
    if (nextNames.some(name => ![TRANSITION, JOURNAL, EPOCH].includes(name))) return invalid();
    if (!nextNames.includes(TRANSITION)) return invalid();
    const transitionRead = syncMarkedJson(o.nextJournalDir, nextId, join(o.nextJournalDir, TRANSITION), MAX_MARKER);
    if (transitionRead.raw.toString('utf8') !== artifacts.transitionRaw) return invalid();
    transitionMatches(transitionSchema.parse(transitionRead.value), artifacts);
    const hasEpoch = nextNames.includes(EPOCH);
    const hasJournal = nextNames.includes(JOURNAL);
    const epochPath = join(o.nextJournalDir, EPOCH);
    const journalPath = join(o.nextJournalDir, JOURNAL);
    const completedExists = (() => {
      const raw = readRotationCompletedBytes(nextCompletedPath);
      if (raw === null) return false;
      syncExactMarker(control.next.path, control.next.id, nextCompletedPath, artifacts.nextCompletedRaw, 'completed');
      return true;
    })();
    if (hasEpoch) {
      const epochRead = syncMarkedJson(o.nextJournalDir, nextId, epochPath, MAX_MARKER);
      const epoch = epochSchema.parse(epochRead.value);
      epochMatches(epoch, prepared, retired, retiredRaw, artifacts.journalRaw, expectedAncestors);
      if (!hasJournal) return invalid();
      if (completedExists) {
        const raw = syncPrivateFile(o.nextJournalDir, nextId, journalPath, 16384);
        const current = activatedJournalSchema.parse(decodeDeliveryJson(raw));
        if (current.bindingDigest !== prepared.plan.nextBindingDigest ||
          canonicalDeliveryJson(current.ancestors) !== canonicalDeliveryJson(expectedAncestors)) return invalid();
        if (current.posts === 0) {
          if (raw.toString('utf8') !== artifacts.journalRaw) return invalid();
        } else if (current.lastPostAt === null ||
          Date.parse(current.lastPostAt) <= Date.parse(epoch.inheritedLastPostAt)) return invalid();
        protectSourceDirectories(prepared);
        return Object.freeze({
          schemaVersion: 1 as const, mode: 'offline-diagnostic-rotation-reconcile' as const,
          status: 'already-activated' as const, planDigest, consentDigest: opts.consentDigest,
          transitionId: epoch.transitionId, activationDigest: epoch.activationDigest,
          globalWriterExclusion: false as const, providerVerified: false as const,
          externalNetworkUsed: false as const, executionAuthorized: false as const, automaticReplay: false as const,
        });
      }
      const raw = syncPrivateFile(o.nextJournalDir, nextId, journalPath, 16384);
      if (raw.toString('utf8') !== artifacts.journalRaw) return invalid();
      activatedJournalSchema.parse(decodeDeliveryJson(raw));
      protectSourceDirectories(prepared);
      writeExclusive(control.next.path, control.next.id, basename(nextCompletedPath),
        artifacts.nextCompletedRaw, MAX_MARKER);
      return Object.freeze({
        schemaVersion: 1 as const, mode: 'offline-diagnostic-rotation-reconcile' as const,
        status: 'reconciled-activated' as const, planDigest, consentDigest: opts.consentDigest,
        transitionId: epoch.transitionId, activationDigest: epoch.activationDigest,
        globalWriterExclusion: false as const, providerVerified: false as const,
        externalNetworkUsed: false as const, executionAuthorized: false as const, automaticReplay: false as const,
      });
    }
    if (completedExists) return invalid();
    if (hasJournal) {
      const raw = syncPrivateFile(o.nextJournalDir, nextId, journalPath, 16384);
      if (raw.toString('utf8') !== artifacts.journalRaw) return invalid();
      activatedJournalSchema.parse(decodeDeliveryJson(raw));
    } else {
      writeExclusive(o.nextJournalDir, nextId, JOURNAL, artifacts.journalRaw, 16384);
    }
    protectSourceDirectories(prepared);
    writeExclusive(o.nextJournalDir, nextId, EPOCH, artifacts.epochRaw, MAX_MARKER);
    activatedJournalSchema.parse(decodeDeliveryJson(Buffer.from(artifacts.journalRaw, 'utf8')));
    writeExclusive(control.next.path, control.next.id, basename(nextCompletedPath),
      artifacts.nextCompletedRaw, MAX_MARKER);
    return Object.freeze({
      schemaVersion: 1 as const, mode: 'offline-diagnostic-rotation-reconcile' as const,
      status: 'reconciled-activated' as const, planDigest, consentDigest: opts.consentDigest,
      transitionId: retired.transitionId, activationDigest: artifacts.epoch.activationDigest,
      globalWriterExclusion: false as const, providerVerified: false as const,
      externalNetworkUsed: false as const, executionAuthorized: false as const, automaticReplay: false as const,
    });
  } finally {
    gate.releaseAll();
  }
}

/** Read-only local observation of whether a transition can be started or
 * awaits explicit reconciliation. It never changes files or locks. */
export function inspectDiagnosticRotationTransition(input: unknown, root: string, expectedPlanDigest: unknown) {
  try {
    const digest = hash.parse(expectedPlanDigest);
    const o = options(input);
    const canonicalRoot = canonicalPath(root);
    const sourceDirs = [...new Set([o.priorJournalDir, o.stateDir])].sort();
    const retired = sourceDirs.map(dir => {
      try { return lstatSync(join(dir, RETIRED)) ? true : false; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
    });
    const nextNames = listNames(o.nextJournalDir);
    if (!retired.some(Boolean)) {
      if (nextNames.length === 0 && sourceDirs.every(dir => {
        try { lstatSync(join(dir, LOCK)); return false; } catch { return true; }
      }) && sourceDirs.every(dir => {
        try { lstatSync(join(dir, EPOCH)); return false; } catch { return true; }
      })) {
        assertMissing(sendLockPath(o.priorConfig));
        assertMissing(sendLockPath(o.nextConfig));
        assertConfigRotationAbsent(o.priorConfig);
        assertConfigRotationAbsent(o.nextConfig);
        const pre = prepare(input, canonicalRoot);
        if (pre.plan.planDigest !== digest) return invalid();
        return Object.freeze({ schemaVersion: 1 as const, status: 'pristine' as const, planDigest: digest,
          automaticReplay: false as const, executionAuthorized: false as const });
      }
      return invalid();
    }
    const retirement = readMarkedJson(join(o.priorJournalDir, RETIRED));
    const schema = retiredSchema.parse(retirement.value);
    if (schema.planDigest !== digest) return invalid();
    const epoch = nextNames.includes(EPOCH);
    return Object.freeze({
      schemaVersion: 1 as const,
      status: epoch ? 'activated-marker-observed' as const : 'retirement-observed',
      planDigest: digest, transitionId: schema.transitionId,
      reconciliationMayBeRequired: true as const,
      automaticReplay: false as const, executionAuthorized: false as const,
    });
  } catch { return invalid(); }
}

function transitionMatchesEpoch(transition: TransitionMarker, epoch: EpochMarker, actual: string) {
  return transition.activationDigest === actual &&
    transition.transitionId === epoch.transitionId &&
    transition.planDigest === epoch.planDigest &&
    transition.consentDigest === epoch.consentDigest &&
    canonicalDeliveryJson(transition.directory) === canonicalDeliveryJson(epoch.directory) &&
    canonicalDeliveryJson(transition.priorDirectory) === canonicalDeliveryJson(epoch.priorDirectory) &&
    canonicalDeliveryJson(transition.stateDirectory) === canonicalDeliveryJson(epoch.stateDirectory) &&
    transition.bindingDigest === epoch.bindingDigest &&
    transition.priorBindingDigest === epoch.priorBindingDigest &&
    transition.journalSha256 === epoch.journalSha256 &&
    transition.ancestorsSha256 === epoch.ancestorsSha256 &&
    transition.ancestorsCount === epoch.ancestorsCount &&
    transition.retirementSha256 === epoch.retirementSha256;
}

/** Worker startup preflight executed while the journal directory lock is
 * already held. It rejects draft/partial states and requires the exact
 * destination config pending+completed handoff before any journal write or
 * transport creation. It only reads private markers; it never mutates. */
export function assertDiagnosticRuntimeHandoff(dir: string, configPath: string) {
  try {
    assertMissing(sendLockPath(configPath));
    assertMissing(join(dir, LOCK));
    const hasEpoch = hasDiagnosticRuntimeEpochMarker(dir);
    const hasTransition = hasDiagnosticRuntimeTransitionMarker(dir);
    if (!hasEpoch && !hasTransition) {
      assertConfigRotationAbsent(configPath);
      return Object.freeze({
        schemaVersion: 1 as const, status: 'offline-runtime-handoff-legacy' as const,
        providerVerified: false as const, executionAuthorized: false as const, automaticReplay: false as const,
      });
    }
    if (!hasEpoch || !hasTransition) return invalid();
    const s = lstatSync(dir, { bigint: true });
    if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== BigInt(uid()) ||
      (s.mode & 0o7777n) !== 0o700n || realpathSync(dir) !== dir || resolve(dir) !== dir) return invalid();
    const identity = dirIdentity(s);
    const configRaw = privateRelayFile(configPath);
    const epochRead = readMarkedJson(join(dir, EPOCH), MAX_MARKER);
    const epoch = epochSchema.parse(epochRead.value);
    const { activationDigest: actual, ...base } = epoch;
    if (activationDigest(base) !== actual ||
      canonicalDeliveryJson(epoch.directory) !== canonicalDeliveryJson(identity)) return invalid();
    const transitionRead = readMarkedJson(join(dir, TRANSITION), MAX_MARKER);
    const transition = transitionSchema.parse(transitionRead.value);
    if (!transitionMatchesEpoch(transition, epoch, actual)) return invalid();
    const pendingRaw = readRotationPendingBytes(rotationPendingPath(configPath));
    if (pendingRaw === null) return invalid();
    const pending = parseRotationPending(pendingRaw);
    const completedRaw = readRotationCompletedBytes(rotationCompletedPath(configPath));
    if (completedRaw === null) return invalid();
    const completed = parseRotationCompleted(completedRaw);
    if (completed.pendingSha256 !== sha256(pendingRaw) ||
      pending.role !== 'destination' ||
      pending.transitionId !== epoch.transitionId ||
      pending.planDigest !== epoch.planDigest ||
      pending.consentDigest !== epoch.consentDigest ||
      pending.configSha256 !== sha256(configRaw)) return invalid();
    return Object.freeze({
      schemaVersion: 1 as const, status: 'offline-runtime-handoff-verified' as const,
      activationDigest: actual, transitionId: epoch.transitionId,
      providerVerified: false as const, executionAuthorized: false as const, automaticReplay: false as const,
    });
  } catch { return invalid(); }
}

/** Runtime gate for a materialized destination journal. Old revisions reject
 * the extra `ancestors` journal member; this verifies the activation marker
 * and durable transition marker before a current worker accepts the inherited
 * cooldown/ancestry. */
export function verifyDiagnosticRuntimeActivation(
  dir: string, expectedBindingDigest: string, rawJournal: Buffer, journal: unknown,
  activationPath = EPOCH,
) {
  try {
    const parsed = activatedJournalSchema.parse(decodeDeliveryJson(rawJournal));
    if (canonicalDeliveryJson(parsed) !== canonicalDeliveryJson(journal)) return invalid();
    const s = lstatSync(dir, { bigint: true });
    if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== BigInt(uid()) ||
      (s.mode & 0o7777n) !== 0o700n || realpathSync(dir) !== dir || resolve(dir) !== dir) return invalid();
    const identity = dirIdentity(s);
    const { value } = readMarkedJson(join(dir, activationPath), MAX_MARKER);
    const epoch = epochSchema.parse(value);
    const { activationDigest: actual, ...base } = epoch;
    if (activationDigest(base) !== actual ||
      canonicalDeliveryJson(epoch.directory) !== canonicalDeliveryJson(identity) ||
      epoch.bindingDigest !== expectedBindingDigest ||
      epoch.ancestorsSha256 !== sha256(canonicalDeliveryJson(parsed.ancestors)) ||
      epoch.ancestorsCount !== parsed.ancestors.length ||
      parsed.lastFingerprint === null || parsed.lastPostAt === null) return invalid();
    if (parsed.posts === 0) {
      if (epoch.journalSha256 !== sha256(rawJournal) ||
        parsed.lastPostAt !== epoch.inheritedLastPostAt ||
        parsed.lastFingerprint !== epoch.inheritedLastFingerprint) return invalid();
    } else if (Date.parse(parsed.lastPostAt) <= Date.parse(epoch.inheritedLastPostAt)) return invalid();
    const transitionRead = readMarkedJson(join(dir, TRANSITION), MAX_MARKER);
    const transition = transitionSchema.parse(transitionRead.value);
    if (!transitionMatchesEpoch(transition, epoch, actual)) return invalid();
    return Object.freeze({
      schemaVersion: 1 as const, status: 'offline-epoch-marker-verified' as const,
      activationDigest: actual, ancestorsCount: parsed.ancestors.length,
      providerVerified: false as const, executionAuthorized: false as const, automaticReplay: false as const,
    });
  } catch { return invalid(); }
}

/** Reject any worker startup in a directory carrying a retirement marker,
 * regardless of whether an older lock happened to be removed externally. */
export function assertDiagnosticRuntimeNotRetired(dir: string) {
  try {
    lstatSync(join(dir, RETIRED));
    return invalid();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    return invalid();
  }
}

/** Presence check for an activation marker; errors other than ENOENT fail
 * closed so a worker can never silently create a legacy journal beside it. */
export function hasDiagnosticRuntimeEpochMarker(dir: string) {
  try {
    lstatSync(join(dir, EPOCH));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    return invalid();
  }
}

/** Presence check for the durable pending transition marker; an existing
 * marker without a valid epoch blocks worker startup and journal creation. */
export function hasDiagnosticRuntimeTransitionMarker(dir: string) {
  try {
    lstatSync(join(dir, TRANSITION));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    return invalid();
  }
}
