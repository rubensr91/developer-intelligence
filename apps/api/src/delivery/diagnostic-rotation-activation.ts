import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, opendirSync,
  readSync, realpathSync, unlinkSync, writeFileSync, type BigIntStats,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { localRelayConfig, privateRelayFile } from './relay-local-config';
import { parseRelayBinding } from './relay';
import { canonicalDeliveryJson, decodeDeliveryJson, deliveryDigest } from './snapshots';

const JOURNAL = 'di-relay-diagnostic-journal.json';
const LOCK = 'di-relay-diagnostic-journal.lock';
const RETIRED = 'di-relay-diagnostic-retired.json';
const EPOCH = 'di-relay-diagnostic-epoch.json';
const LOCK_PREFIX = 'di-rotation-transition-lock-v1:';
const RECONCILE_LOCK = 'di-relay-diagnostic-reconcile.lock';
const RECONCILE_PREFIX = 'di-rotation-reconcile-lock-v1:';
const MAX_RECORD = 32768;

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
  if (!s.isDirectory() || s.uid !== BigInt(uid()) ||
    !modes.includes(Number(s.mode & 0o7777n))) return invalid();
  return dirIdentity(s);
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
    if (lstatSync(path, { bigint: true }).ino !== s.ino || lstatSync(path, { bigint: true }).dev !== s.dev) return invalid();
    syncDirectory(dir, expected);
  } finally { closeSync(fd); }
}
function readLock(dir: string): string {
  const s = assertPrivateFile(join(dir, LOCK), 160);
  if (s.nlink !== 1n) return invalid();
  return readPrivate(join(dir, LOCK), 160).toString('utf8');
}
function readSyncedLock(dir: string, expected: DirectoryIdentity): string {
  return syncPrivateFile(dir, expected, join(dir, LOCK), 160).toString('utf8');
}
function acquireLock(dir: string, expected: DirectoryIdentity, token: string) {
  const path = join(dir, LOCK);
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, token);
    fsyncSync(fd);
    const s = fstatSync(fd, { bigint: true });
    if (!s.isFile() || s.uid !== BigInt(uid()) || (s.mode & 0o7777n) !== 0o600n ||
      s.nlink !== 1n || s.size !== BigInt(Buffer.byteLength(token))) return invalid();
    syncDirectory(dir, expected);
  } finally { closeSync(fd); }
}
function unlinkOwnedNamedLock(dir: string, expected: DirectoryIdentity, name: string, expectedValue: string, max = 160) {
  const dirFd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const dirStat = fstatSync(dirFd, { bigint: true });
    if (!dirStat.isDirectory() || canonicalDeliveryJson(dirIdentity(dirStat)) !== canonicalDeliveryJson(expected)) return invalid();
    const entry = `/proc/self/fd/${dirFd}/${name}`;
    const before = assertPrivateFile(entry, max);
    const fd = openSync(entry, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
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
      if (out.toString('utf8') !== expectedValue || Buffer.byteLength(expectedValue) !== Number(s.size)) return invalid();
      fsyncSync(fd);
      const after = fstatSync(fd, { bigint: true });
      if (after.dev !== s.dev || after.ino !== s.ino || after.uid !== s.uid || after.mode !== s.mode ||
        after.nlink !== s.nlink || after.size !== s.size || after.mtimeNs !== s.mtimeNs) return invalid();
      const linked = lstatSync(entry, { bigint: true });
      if (linked.dev !== after.dev || linked.ino !== after.ino || linked.uid !== after.uid ||
        linked.mode !== after.mode || linked.nlink !== after.nlink || linked.size !== after.size) return invalid();
    } finally { closeSync(fd); }
    unlinkSync(entry);
    fsyncSync(dirFd);
  } finally { closeSync(dirFd); }
}
function releaseOwnLock(dir: string, expected: DirectoryIdentity, token: string) {
  unlinkOwnedNamedLock(dir, expected, LOCK, token);
}
function acquireNamedLock(dir: string, expected: DirectoryIdentity, name: string, value: string) {
  const path = join(dir, name);
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, value);
    fsyncSync(fd);
    const s = fstatSync(fd, { bigint: true });
    if (!s.isFile() || s.uid !== BigInt(uid()) || (s.mode & 0o7777n) !== 0o600n ||
      s.nlink !== 1n || s.size !== BigInt(Buffer.byteLength(value))) return invalid();
    syncDirectory(dir, expected);
  } finally { closeSync(fd); }
}
interface SendLockInfo { path: string; parent: string; id: DirectoryIdentity; }
function sendLockInfo(configPath: string): SendLockInfo {
  const parent = dirname(configPath);
  canonicalPath(parent);
  const s = lstatSync(parent, { bigint: true });
  if (!s.isDirectory() || s.uid !== BigInt(uid()) || (s.mode & 0o077n) !== 0n) return invalid();
  return { path: configPath + '.send.lock', parent, id: dirIdentity(s) };
}
function sendLockExists(configPath: string): boolean {
  const info = sendLockInfo(configPath);
  try { lstatSync(info.path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}
function readSendLock(configPath: string, sync = false): string {
  const info = sendLockInfo(configPath);
  return (sync ? syncPrivateFile(info.parent, info.id, info.path, 160) : readPrivate(info.path, 160)).toString('utf8');
}
function acquireSendLock(configPath: string, lockValue: string): SendLockInfo {
  const info = sendLockInfo(configPath);
  const fd = openSync(info.path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, lockValue);
    fsyncSync(fd);
    const s = fstatSync(fd, { bigint: true });
    if (!s.isFile() || s.uid !== BigInt(uid()) || (s.mode & 0o7777n) !== 0o600n ||
      s.nlink !== 1n || s.size !== BigInt(Buffer.byteLength(lockValue))) return invalid();
    syncDirectory(info.parent, info.id);
    return info;
  } finally { closeSync(fd); }
}
function releaseOwnSendLock(configPath: string, expected: DirectoryIdentity, lockValue: string) {
  const info = sendLockInfo(configPath);
  if (canonicalDeliveryJson(info.id) !== canonicalDeliveryJson(expected)) return invalid();
  unlinkOwnedNamedLock(info.parent, expected, info.path.slice(info.parent.length + 1), lockValue);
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
interface Prepared {
  input: Input;
  dirs: { state: DirectoryIdentity; prior: DirectoryIdentity; next: DirectoryIdentity };
  stateDir: string;
  priorDir: string;
  nextDir: string;
  sourceDirs: string[];
  priorCfg: ReturnType<typeof readConfig>;
  nextCfg: ReturnType<typeof readConfig>;
  prior: ReturnType<typeof readPriorJournal>;
  plan: z.infer<typeof planSchema>;
}
function prepare(input: unknown, rootInput: string, phase: 'pre' | 'locked', lockState?: {
  transitionId: string;
}): Prepared {
  const o = options(input);
  const root = canonicalPath(rootInput);
  if (!lstatSync(root).isDirectory() || o.priorConfig === o.nextConfig ||
    !disjoint(o.nextJournalDir, o.stateDir) || !disjoint(o.nextJournalDir, o.priorJournalDir) ||
    (o.priorJournalDir !== o.stateDir && !disjoint(o.priorJournalDir, o.stateDir)) ||
    !disjoint(o.nextJournalDir, o.priorConfig) || !disjoint(o.nextJournalDir, o.nextConfig) ||
    [o.priorConfig, o.nextConfig].some(config =>
      [o.stateDir, o.priorJournalDir].some(dir => !disjoint(dir, config)))) return invalid();
  const dirs = {
    state: privateDirectory(o.stateDir, root, [0o700]),
    prior: privateDirectory(o.priorJournalDir, root, [0o700]),
    next: privateDirectory(o.nextJournalDir, root, [0o700]),
  };
  const sourceDirs = [...new Set([o.priorJournalDir, o.stateDir])].sort();
  for (const dir of [o.stateDir, o.priorJournalDir]) {
    assertMissing(join(dir, RETIRED));
    assertMissing(join(dir, EPOCH));
  }
  assertMissing(join(o.nextJournalDir, RETIRED));
  assertMissing(join(o.nextJournalDir, EPOCH));
  const nextNames = listNames(o.nextJournalDir);
  if (phase === 'pre') {
    assertMissing(o.priorConfig + '.send.lock');
    assertMissing(o.nextConfig + '.send.lock');
    assertMissing(join(o.stateDir, LOCK));
    assertMissing(join(o.priorJournalDir, LOCK));
    if (nextNames.length !== 0) return invalid();
  } else {
    if (nextNames.length !== 1 || nextNames[0] !== LOCK) return invalid();
    assertMissing(join(o.nextJournalDir, JOURNAL));
  }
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
  if (phase === 'locked') {
    if (!lockState) return invalid();
    const sourceLockValue = lockToken(lockState.transitionId, 'source');
    const destinationLockValue = lockToken(lockState.transitionId, 'destination');
    for (const dir of sourceDirs) if (readLock(dir) !== sourceLockValue) return invalid();
    if (readLock(o.nextJournalDir) !== destinationLockValue) return invalid();
    if (readSendLock(o.priorConfig) !== lockToken(lockState.transitionId, 'source-send')) return invalid();
    if (readSendLock(o.nextConfig) !== lockToken(lockState.transitionId, 'destination-send')) return invalid();
    if (!listNames(o.priorJournalDir).includes(JOURNAL)) return invalid();
    if (o.stateDir !== o.priorJournalDir) assertMissing(join(o.stateDir, JOURNAL));
  }
  return {
    input: o, dirs, stateDir: o.stateDir, priorDir: o.priorJournalDir, nextDir: o.nextJournalDir,
    sourceDirs, priorCfg, nextCfg, prior, plan: planSchema.parse({ ...summary, planDigest }),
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
  return { retired, retiredRaw, nextJournal, journalRaw, epoch, epochRaw: markerRaw(epoch) };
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
    const id = dir === prepared.priorDir ? prepared.dirs.prior : prepared.dirs.state;
    writeExclusive(dir, id, RETIRED, retiredRaw);
  }
}
function protectSourceDirectories(prepared: Prepared) {
  for (const dir of prepared.sourceDirs) {
    const id = dir === prepared.priorDir ? prepared.dirs.prior : prepared.dirs.state;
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
  try { return Object.freeze(prepare(input, root, 'pre').plan); }
  catch { return invalid(); }
}

/** Offline, explicit local switch over fixture/operator directories.
 * It does not verify a provider, read a signing key, start/stop a worker or
 * send a message. The returned flags never claim operational activation. */
export function activateDiagnosticRotation(input: unknown, root: string, optionInput: unknown) {
  const opts = transitionOptions(optionInput);
  const pre = prepare(input, root, 'pre');
  if (pre.plan.planDigest !== opts.planDigest) return invalid();
  const transitionId = randomUUID();
  const sourceLockValue = lockToken(transitionId, 'source');
  const destinationLockValue = lockToken(transitionId, 'destination');
  const sourceIds = new Map<string, DirectoryIdentity>([
    [pre.priorDir, pre.dirs.prior], [pre.stateDir, pre.dirs.state],
  ]);
  const destinationSendValue = lockToken(transitionId, 'destination-send');
  const sourceSendValue = lockToken(transitionId, 'source-send');
  const sendLocks = [
    { config: pre.input.priorConfig, value: sourceSendValue, role: 'source-send' as const },
    { config: pre.input.nextConfig, value: destinationSendValue, role: 'destination-send' as const },
  ].sort((a, b) => sendLockInfo(a.config).path < sendLockInfo(b.config).path ? -1 :
    sendLockInfo(a.config).path > sendLockInfo(b.config).path ? 1 : 0);
  const acquiredSend: Array<{ config: string; value: string; info: SendLockInfo }> = [];
  const acquired: string[] = [];
  let mutated = false;
  try {
    for (const lock of sendLocks) {
      const info = acquireSendLock(lock.config, lock.value);
      acquiredSend.push({ config: lock.config, value: lock.value, info });
    }
    for (const dir of pre.sourceDirs) {
      acquireLock(dir, sourceIds.get(dir)!, sourceLockValue);
      acquired.push(dir);
    }
    acquireLock(pre.nextDir, pre.dirs.next, destinationLockValue);
    acquired.push(pre.nextDir);
    const locked = prepare(input, root, 'locked', { transitionId });
    if (locked.plan.planDigest !== opts.planDigest ||
      canonicalDeliveryJson(locked.dirs) !== canonicalDeliveryJson(pre.dirs) ||
      canonicalDeliveryJson(locked.plan) !== canonicalDeliveryJson(pre.plan)) return invalid();
    const artifacts = buildArtifacts(locked, transitionId, opts.consentDigest);
    mutated = true;
    writeRetired(locked, artifacts.retiredRaw);
    protectSourceDirectories(locked);
    writeExclusive(locked.nextDir, locked.dirs.next, JOURNAL, artifacts.journalRaw, 16384);
    writeExclusive(locked.nextDir, locked.dirs.next, EPOCH, artifacts.epochRaw);
    // Destination send lock must free before the worker can acquire the journal lock.
    const destSendIndex = acquiredSend.findIndex(lock => lock.config === locked.input.nextConfig);
    if (destSendIndex < 0) return invalid();
    const destSend = acquiredSend[destSendIndex];
    releaseOwnSendLock(locked.input.nextConfig, destSend.info.id, destinationSendValue);
    acquiredSend.splice(destSendIndex, 1);
    releaseOwnLock(locked.nextDir, locked.dirs.next, destinationLockValue);
    acquired.splice(acquired.indexOf(locked.nextDir), 1);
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
  } catch (error) {
    if (!mutated) {
      for (const dir of acquired.reverse()) {
        try {
          const expectedLockValue = dir === pre.nextDir ? destinationLockValue : sourceLockValue;
          const id = dir === pre.nextDir ? pre.dirs.next : sourceIds.get(dir)!;
          releaseOwnLock(dir, id, expectedLockValue);
        } catch { /* Unknown residue remains fail-closed. */ }
      }
      for (const lock of acquiredSend.reverse()) {
        try { releaseOwnSendLock(lock.config, lock.info.id, lock.value); }
        catch { /* Unknown residue remains fail-closed. */ }
      }
    }
    throw error;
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
  const destinationLockValue = lockToken(retired.transitionId, 'destination');
  for (const dir of prepared.sourceDirs) {
    if (readSyncedLock(dir, sourceDirId(prepared, dir)) !== sourceLockValue) return invalid();
    const marker = syncMarkedJson(dir, sourceDirId(prepared, dir), join(dir, RETIRED));
    if (marker.raw.toString('utf8') !== retiredRaw) return invalid();
  }
  const sourceSendValue = lockToken(retired.transitionId, 'source-send');
  if (readSendLock(prepared.input.priorConfig, true) !== sourceSendValue) return invalid();
  if (retired.consentDigest.length !== 64) return invalid();
  return { sourceLockValue, destinationLockValue, sourceSendValue,
    destinationSendValue: lockToken(retired.transitionId, 'destination-send') };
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

/** Reconcile only exact, recognizable crash prefixes. Partial, foreign or
 * ambiguous state is rejected and never repaired or replayed. An independent
 * exclusive reconcile lock serializes concurrent reconcilers; ownership is
 * verified through the opened directory before unlinking any lock. */
export function reconcileDiagnosticRotationTransition(input: unknown, root: string, optionInput: unknown) {
  const opts = transitionOptions(optionInput);
  const o = options(input);
  const canonicalRoot = canonicalPath(root);
  if (!lstatSync(canonicalRoot).isDirectory() || o.priorConfig === o.nextConfig ||
    !disjoint(o.nextJournalDir, o.stateDir) || !disjoint(o.nextJournalDir, o.priorJournalDir) ||
    (o.priorJournalDir !== o.stateDir && !disjoint(o.priorJournalDir, o.stateDir)) ||
    !disjoint(o.nextJournalDir, o.priorConfig) || !disjoint(o.nextJournalDir, o.nextConfig) ||
    [o.priorConfig, o.nextConfig].some(config =>
      [o.stateDir, o.priorJournalDir].some(dir => !disjoint(dir, config)))) return invalid();
  const sourceDirs = [...new Set([o.priorJournalDir, o.stateDir])].sort();
  const stateId = privateDirectory(o.stateDir, canonicalRoot, [0o700, 0o500]);
  const priorId = privateDirectory(o.priorJournalDir, canonicalRoot, [0o700, 0o500]);
  const nextId = privateDirectory(o.nextJournalDir, canonicalRoot, [0o700]);
  const reconcileLockValue = `${RECONCILE_PREFIX}${randomUUID()}\n`;
  let reconcileHeld = false;
  try {
    try { acquireNamedLock(o.nextJournalDir, nextId, RECONCILE_LOCK, reconcileLockValue); }
    catch { return invalid(); }
    reconcileHeld = true;
    const nextNames = listNames(o.nextJournalDir).filter(name => name !== RECONCILE_LOCK);
    if (nextNames.some(name => ![LOCK, JOURNAL, EPOCH].includes(name))) return invalid();
    if (!listNames(o.priorJournalDir).includes(JOURNAL)) return invalid();
    const retiredPresent = sourceDirs.map(dir => {
      try { return lstatSync(join(dir, RETIRED)) ? true : false; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
    });
    if (retiredPresent.every(v => !v)) {
      if (sourceDirs.some(dir => {
        try { lstatSync(join(dir, LOCK)); return true; }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
      }) || nextNames.length > 0 || sendLockExists(o.priorConfig) || sendLockExists(o.nextConfig)) return invalid();
      return Object.freeze({ schemaVersion: 1 as const, mode: 'offline-diagnostic-rotation-reconcile' as const,
        status: 'pristine-not-activated' as const, planDigest: opts.planDigest,
        globalWriterExclusion: false as const, providerVerified: false as const, executionAuthorized: false as const });
    }
    if (retiredPresent.some(v => !v)) return invalid();
    const rootPrep = {
      input: o, dirs: { state: stateId, prior: priorId, next: nextId },
      stateDir: o.stateDir, priorDir: o.priorJournalDir, nextDir: o.nextJournalDir, sourceDirs,
    } as Prepared;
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
      diagnosticRotation: { root: canonicalRoot, paths: o, dirs: { state: stateId, prior: priorId, next: nextId }, summary },
    });
    if (planDigest !== opts.planDigest) return invalid();
    const prepared: Prepared = {
      ...rootPrep, priorCfg, nextCfg, prior, plan: { ...summary, planDigest },
    };
    const retiredRead = syncMarkedJson(o.priorJournalDir, priorId, join(o.priorJournalDir, RETIRED));
    const retired = retiredSchema.parse(retiredRead.value);
    const retiredRaw = retiredRead.raw.toString('utf8');
    if (retired.consentDigest !== opts.consentDigest) return invalid();
    const locks = assertRetiredLocks(prepared, retired, retiredRaw);
    sourceRetiredUnchanged(prepared, retiredRaw);
    const artifacts = buildArtifacts(prepared, retired.transitionId, retired.consentDigest);
    if (artifacts.retiredRaw !== retiredRaw ||
      artifacts.nextJournal.bindingDigest !== prepared.plan.nextBindingDigest) return invalid();
    const expectedAncestors = artifacts.nextJournal.ancestors;
    const epochPath = join(o.nextJournalDir, EPOCH);
    const journalPath = join(o.nextJournalDir, JOURNAL);
    const hasEpoch = nextNames.includes(EPOCH);
    const hasJournal = nextNames.includes(JOURNAL);
    const hasDestLock = nextNames.includes(LOCK);
    const destSendInfo = sendLockInfo(o.nextConfig);
    const destSendPresent = sendLockExists(o.nextConfig);
    if (hasEpoch) {
      const epochRead = syncMarkedJson(o.nextJournalDir, nextId, epochPath);
      const epoch = epochSchema.parse(epochRead.value);
      epochMatches(epoch, prepared, retired, retiredRaw, artifacts.journalRaw, expectedAncestors);
      if (hasDestLock) {
        if (readSyncedLock(o.nextJournalDir, nextId) !== locks.destinationLockValue) return invalid();
        if (destSendPresent) {
          if (readSendLock(o.nextConfig, true) !== locks.destinationSendValue) return invalid();
        }
        const raw = syncPrivateFile(o.nextJournalDir, nextId, journalPath, 16384);
        if (raw.toString('utf8') !== artifacts.journalRaw) return invalid();
        activatedJournalSchema.parse(decodeDeliveryJson(raw));
        protectSourceDirectories(prepared);
        if (destSendPresent) releaseOwnSendLock(o.nextConfig, destSendInfo.id, locks.destinationSendValue);
        releaseOwnLock(o.nextJournalDir, nextId, locks.destinationLockValue);
      } else {
        if (destSendPresent) return invalid();
        const raw = syncPrivateFile(o.nextJournalDir, nextId, journalPath, 16384);
        const current = activatedJournalSchema.parse(decodeDeliveryJson(raw));
        if (current.bindingDigest !== prepared.plan.nextBindingDigest ||
          canonicalDeliveryJson(current.ancestors) !== canonicalDeliveryJson(expectedAncestors)) return invalid();
      }
      return Object.freeze({
        schemaVersion: 1 as const, mode: 'offline-diagnostic-rotation-reconcile' as const,
        status: hasDestLock ? 'reconciled-activated' as const : 'already-activated' as const,
        planDigest, consentDigest: opts.consentDigest, transitionId: epoch.transitionId,
        activationDigest: epoch.activationDigest, globalWriterExclusion: false as const,
        providerVerified: false as const, externalNetworkUsed: false as const,
        executionAuthorized: false as const, automaticReplay: false as const,
      });
    }
    if (!hasDestLock) return invalid();
    if (readSyncedLock(o.nextJournalDir, nextId) !== locks.destinationLockValue) return invalid();
    if (!destSendPresent || readSendLock(o.nextConfig, true) !== locks.destinationSendValue) return invalid();
    if (hasJournal) {
      const raw = syncPrivateFile(o.nextJournalDir, nextId, journalPath, 16384);
      if (raw.toString('utf8') !== artifacts.journalRaw) return invalid();
      activatedJournalSchema.parse(decodeDeliveryJson(raw));
    } else {
      writeExclusive(o.nextJournalDir, nextId, JOURNAL, artifacts.journalRaw, 16384);
    }
    protectSourceDirectories(prepared);
    writeExclusive(o.nextJournalDir, nextId, EPOCH, artifacts.epochRaw);
    activatedJournalSchema.parse(decodeDeliveryJson(Buffer.from(artifacts.journalRaw, 'utf8')));
    releaseOwnSendLock(o.nextConfig, destSendInfo.id, locks.destinationSendValue);
    releaseOwnLock(o.nextJournalDir, nextId, locks.destinationLockValue);
    return Object.freeze({
      schemaVersion: 1 as const, mode: 'offline-diagnostic-rotation-reconcile' as const,
      status: 'reconciled-activated' as const, planDigest, consentDigest: opts.consentDigest,
      transitionId: retired.transitionId, activationDigest: artifacts.epoch.activationDigest,
      globalWriterExclusion: false as const,
      providerVerified: false as const, externalNetworkUsed: false as const,
      executionAuthorized: false as const, automaticReplay: false as const,
    });
  } finally {
    if (reconcileHeld) {
      try { unlinkOwnedNamedLock(o.nextJournalDir, nextId, RECONCILE_LOCK, reconcileLockValue, 160); }
      catch { /* Unknown reconcile-lock residue remains fail-closed. */ }
    }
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
      })) {
        const pre = prepare(input, canonicalRoot, 'pre');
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

/** Runtime gate for a materialized destination journal. Old revisions reject
 * the extra `ancestors` journal member; this verifies the activation marker
 * before a current worker accepts the inherited cooldown/ancestry. */
export function verifyDiagnosticRuntimeActivation(
  dir: string, expectedBindingDigest: string, rawJournal: Buffer, journal: unknown,
  activationPath = EPOCH,
) {
  try {
  const parsed = activatedJournalSchema.parse(decodeDeliveryJson(rawJournal));
  if (canonicalDeliveryJson(parsed) !== canonicalDeliveryJson(journal)) return invalid();
  const s = lstatSync(dir, { bigint: true });
  if (!s.isDirectory() || s.uid !== BigInt(uid()) ||
    (s.mode & 0o7777n) !== 0o700n || realpathSync(dir) !== dir || resolve(dir) !== dir) return invalid();
  const identity = dirIdentity(s);
  const { value } = readMarkedJson(join(dir, activationPath));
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
