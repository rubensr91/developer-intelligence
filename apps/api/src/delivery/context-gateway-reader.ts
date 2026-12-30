import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync, type Stats,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  BLOCKED_REASONS, CONTEXT_GATEWAY_LIMITS, ContextGatewayError, ContextGatewayRequestV1Schema,
  GATEWAY_OPERATIONS, UNAVAILABLE_REASONS, isContextGatewayFragmentAllowed,
  isContextGatewayTextAllowed, sealContextGatewayResponse, splitContextGatewayLines,
  validateContextGatewayConfig, type ContextGatewayBlockedReason,
  type ContextGatewayOperation, type ContextGatewayReason, type ContextGatewayRequestV1,
  type ContextGatewayResponseV1, type ContextGatewaySnapshotFileV1,
  type NormalizedContextGatewayConfig,
} from './context-gateway';
import { isTypeScriptSkeletonPath } from './context-gateway-ast';
import { createSkeletonComputeCache, type SkeletonCacheStats } from './context-gateway-cache';
import { createContextGatewaySearchState, searchRequest } from './context-gateway-search';
import { ContextPathV1Schema } from './context-pack';
import { withinPrefix } from './policy-scope';
import { canonicalDeliveryJson, decodeDeliveryJson } from './snapshots';

const SENSITIVE_ROOT_SEGMENTS = new Set([
  '.git', '.ssh', '.aws', '.gnupg', '.config', '.local', '.kube', '.docker', '.codex', '.opencode', '.claude',
]);
const SYSTEM_ROOTS = ['/etc', '/proc', '/sys', '/dev', '/usr', '/bin', '/sbin'];
const IDENTITY = (stat: Stats) => `${stat.dev}:${stat.ino}`;
const byteLength = (value: string) => Buffer.byteLength(value, 'utf8');
const sha256Hex = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const MAX_CURSOR_STATES = 256;
const PREVIEW_CURSOR = `CUR-${'A'.repeat(32)}`;
const DIR_OPEN_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const FILE_OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const MAX_PROC_READ = 1024 * 1024;
const SEALED_DIR_MODE = 0o500;
const SEALED_FILE_MODE = 0o400;
const MAX_CURSOR_STATES_HARD = MAX_CURSOR_STATES;
/** Operator/library clock dependency; never read from a request. */
export type ContextGatewayClock = { readonly now: () => number };
export type ContextGatewaySealResponse = typeof sealContextGatewayResponse;
const DEFAULT_CLOCK: ContextGatewayClock = { now: () => performance.now() };
type JsonObject = Record<string, unknown>;
const isObject = (value: unknown): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value);

type Failure = { readonly status: 'blocked' | 'unavailable'; readonly reason: ContextGatewayReason };
export type SnapshotLookupResult = { readonly status: 'ok'; readonly file: ContextGatewaySnapshotFileV1 } | Failure;
export type SnapshotReadResult =
  | { readonly status: 'ok'; readonly path: string; readonly bytes: Buffer; readonly text: string; readonly sha256: string; readonly size: number }
  | Failure;

export interface ContextGatewaySnapshot {
  readonly contextRef: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly revision: NormalizedContextGatewayConfig['snapshot']['revision'];
  readonly digest: string;
  readonly allowedPrefixes: readonly string[];
  readonly files: readonly ContextGatewaySnapshotFileV1[];
  readonly caps: NormalizedContextGatewayConfig['caps'];
  lookup(path: unknown): SnapshotLookupResult;
  read(path: unknown, startedAt?: number): SnapshotReadResult;
  assertUnchanged(): boolean;
}

export interface ContextGatewayReader {
  readonly contextRef: string;
  readonly revision: ContextGatewaySnapshot['revision'];
  readonly snapshotDigest: string;
  readonly snapshot: ContextGatewaySnapshot;
  execute(request: unknown): Readonly<ContextGatewayResponseV1>;
  /** Local aggregate compute counters only; not part of model responses. */
  skeletonCacheStats(): SkeletonCacheStats;
}

function closeFds(fds: readonly number[]): void {
  for (const fd of [...fds].reverse()) {
    try { closeSync(fd); } catch { /* already closed */ }
  }
}
function readProcBound(path: string, maxBytes: number): string | null {
  let fd = -1;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const buffer = Buffer.alloc(maxBytes + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (!count) break;
      offset += count;
    }
    if (offset > maxBytes) return null;
    return buffer.subarray(0, offset).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd >= 0) {
      try { closeSync(fd); } catch { /* closed */ }
    }
  }
}

function pathPrefixes(absolute: string): string[] {
  const prefixes = ['/'];
  let current = '/';
  for (const part of absolute.split(sep)) {
    if (!part) continue;
    current = current === '/' ? '/' + part : current + sep + part;
    prefixes.push(current);
  }
  return prefixes;
}

type MountEntry = {
  id: number;
  parent: number;
  dev: string;
  root: string;
  mountPoint: string;
  options: string;
  fstype: string;
  source: string;
  superOptions: string;
};
function decodeMountField(value: string): string {
  return value.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
}
function parseMountInfo(text: string): MountEntry[] | null {
  const entries: MountEntry[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    if (entries.length >= 20_000) return null;
    const parts = line.split(' ');
    const separator = parts.indexOf('-');
    if (separator < 6 || parts.length < separator + 4) return null;
    const id = Number(parts[0]);
    const parent = Number(parts[1]);
    if (!Number.isSafeInteger(id) || !Number.isSafeInteger(parent) || !/^\d+:\d+$/.test(parts[2])) return null;
    entries.push({
      id,
      parent,
      dev: parts[2],
      root: decodeMountField(parts[3]),
      mountPoint: decodeMountField(parts[4]),
      options: parts[5],
      fstype: parts[separator + 1],
      source: decodeMountField(parts[separator + 2]),
      superOptions: parts[separator + 3],
    });
  }
  return entries.length ? entries : null;
}
function withinMountPoint(path: string, mountPoint: string): boolean {
  return mountPoint === '/' || path === mountPoint || path.startsWith(mountPoint + '/');
}
function mountForPath(entries: readonly MountEntry[], path: string): MountEntry | null {
  let best: MountEntry | null = null;
  for (const entry of entries) {
    if (!withinMountPoint(path, entry.mountPoint)) continue;
    if (!best || entry.mountPoint.length > best.mountPoint.length) best = entry;
    else if (entry.mountPoint.length === best.mountPoint.length && entry.mountPoint === best.mountPoint) {
      if (entry.id !== best.id) return null;
    }
  }
  return best;
}
function mountTopologyAllowed(entries: readonly MountEntry[], root: string): MountEntry | null {
  if (!isAbsolute(root) || root === '/' || root !== resolve(root)) return null;
  const rootMount = mountForPath(entries, root);
  if (!rootMount || rootMount.root !== '/') return null;
  // Reject any nested mount or bind inside the snapshot root.
  if (entries.some(entry => entry.mountPoint !== root && withinMountPoint(entry.mountPoint, root))) return null;
  const seenIds = new Set<number>();
  const seenDevs = new Set<string>();
  for (const prefix of pathPrefixes(root)) {
    const mount = mountForPath(entries, prefix);
    if (!mount || mount.root !== '/') return null;
    if (!seenIds.has(mount.id)) {
      if (seenDevs.has(mount.dev)) return null;
      seenIds.add(mount.id);
      seenDevs.add(mount.dev);
    }
  }
  return mountForPath(entries, root)?.id === rootMount.id ? rootMount : null;
}

/** Pure, deterministic invariant check for the snapshot mount topology. */
export function snapshotMountTopologyAllowed(mountInfoText: string, root: string): boolean {
  const entries = parseMountInfo(mountInfoText);
  return entries !== null && mountTopologyAllowed(entries, root) !== null;
}
function readMountTopology(root: string): { entries: readonly MountEntry[]; rootMount: MountEntry } | null {
  const text = readProcBound('/proc/self/mountinfo', MAX_PROC_READ);
  if (!text) return null;
  const entries = parseMountInfo(text);
  if (!entries) return null;
  const rootMount = mountTopologyAllowed(entries, root);
  return rootMount ? { entries, rootMount } : null;
}
function readFdInfo(fd: number): { mntId: number; ino: number } | null {
  const text = readProcBound(`/proc/self/fdinfo/${fd}`, 4096);
  if (!text) return null;
  const mnt = /^mnt_id:\s+(\d+)\s*$/m.exec(text);
  const ino = /^ino:\s+(\d+)\s*$/m.exec(text);
  if (!mnt || !ino) return null;
  const mntId = Number(mnt[1]);
  const inode = Number(ino[1]);
  return Number.isSafeInteger(mntId) && Number.isSafeInteger(inode) ? { mntId, ino: inode } : null;
}

/** Anchored per-segment open uses Linux /proc/self/fd, fdinfo mount IDs and
 * mountinfo topology. If unavailable, reads fail closed instead of falling
 * back to re-opening mutable paths. */
export function supportsAnchoredNofollowRead(): boolean {
  if (process.platform !== 'linux') return false;
  if (typeof constants.O_NOFOLLOW !== 'number' || typeof constants.O_DIRECTORY !== 'number') return false;
  try {
    if (!statSync('/proc/self/fd').isDirectory()) return false;
    const probeFd = openSync('/proc/self/fd', constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NONBLOCK);
    closeSync(probeFd);
    const mountInfo = readProcBound('/proc/self/mountinfo', MAX_PROC_READ);
    if (!mountInfo || !parseMountInfo(mountInfo)) return false;
    const fd = openSync('/', DIR_OPEN_FLAGS);
    try { return readFdInfo(fd) !== null; } finally { closeSync(fd); }
  } catch {
    return false;
  }
}

function pathFailure(path: unknown): 'invalid-path' | 'sensitive-path' | null {
  if (typeof path !== 'string' || !path || path.length > 240) return 'invalid-path';
  if (path.startsWith('/') || path.includes('\\') || path.split('/').some(part => part === '' || part === '.' || part === '..') ||
      /[?*[\]{}]/.test(path)) return 'invalid-path';
  return ContextPathV1Schema.safeParse(path).success ? null : 'sensitive-path';
}

function upright(stat: Stats): boolean {
  return process.getuid === undefined || stat.uid === process.getuid();
}
function sealedDirectory(stat: Stats): boolean {
  return stat.isDirectory() && !stat.isSymbolicLink() && upright(stat) && (stat.mode & 0o777) === SEALED_DIR_MODE;
}
function sealedRegular(stat: Stats): boolean {
  return stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && upright(stat) &&
    (stat.mode & 0o777) === SEALED_FILE_MODE;
}
function hasGitMarker(prefix: string): boolean {
  try { lstatSync(join(prefix, '.git')); return true; } catch { return false; }
}
function hasAnchoredGitMarker(fd: number): boolean {
  try { lstatSync(`/proc/self/fd/${fd}/.git`); return true; } catch { return false; }
}

type RootIdentity = { readonly id: string; readonly dev: number; readonly ino: number };
function inspectRoot(root: string): RootIdentity {
  try {
    if (!isAbsolute(root) || root !== resolve(root) || realpathSync(root) !== root) throw new Error('root');
    const home = resolve(homedir());
    const rel = relative(root, home);
    if (rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))) throw new Error('root');
    if (root.split(sep).some(part => SENSITIVE_ROOT_SEGMENTS.has(part.toLowerCase()))) throw new Error('root');
    if (SYSTEM_ROOTS.some(dir => root === dir || root.startsWith(dir + sep))) throw new Error('root');
    if (hasGitMarker(root)) throw new Error('root');
    const stat = lstatSync(root);
    if (!sealedDirectory(stat)) throw new Error('root');
    return { id: IDENTITY(stat), dev: stat.dev, ino: stat.ino };
  } catch {
    throw new ContextGatewayError('invalid-config');
  }
}

type ChainEntry = { readonly prefix: string; readonly dev: number; readonly ino: number; readonly mntId: number };
type ChainResult =
  | { readonly ok: true; readonly fd: number; readonly fds: number[]; readonly entries: readonly ChainEntry[] }
  | { readonly ok: false; readonly failure: Failure };
function openFailure(error: unknown): Failure {
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code: unknown }).code) : '';
  return code === 'ENOENT'
    ? { status: 'unavailable', reason: 'stale-source' }
    : { status: 'blocked', reason: 'path-not-allowed' };
}
function openAnchoredChain(root: string): ChainResult {
  const prefixes = pathPrefixes(root);
  const fds: number[] = [];
  const closeAll = () => closeFds(fds);
  try {
    let current = openSync('/', DIR_OPEN_FLAGS);
    fds.push(current);
    const entries: ChainEntry[] = [];
    for (let index = 0; index < prefixes.length; index++) {
      if (index > 0) {
        const parent = prefixes[index - 1];
        const segment = prefixes[index].slice(parent === '/' ? 1 : parent.length + 1);
        let next: number;
        try { next = openSync(`/proc/self/fd/${current}/${segment}`, DIR_OPEN_FLAGS); }
        catch (error) { closeAll(); return { ok: false, failure: openFailure(error) }; }
        fds.push(next);
        current = next;
      }
      const stat = fstatSync(current);
      const info = readFdInfo(current);
      if (!info || info.ino !== stat.ino) {
        closeAll();
        return { ok: false, failure: { status: 'unavailable', reason: 'snapshot-invalid' } };
      }
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        closeAll();
        return { ok: false, failure: { status: 'blocked', reason: 'path-not-allowed' } };
      }
      if (hasAnchoredGitMarker(current)) {
        closeAll();
        return { ok: false, failure: { status: 'blocked', reason: 'snapshot-mutable' } };
      }
      if (index === prefixes.length - 1 && !sealedDirectory(stat)) {
        closeAll();
        return { ok: false, failure: { status: 'blocked', reason: 'snapshot-mutable' } };
      }
      entries.push({ prefix: prefixes[index], dev: stat.dev, ino: stat.ino, mntId: info.mntId });
    }
    return { ok: true, fd: current, fds, entries };
  } catch (error) {
    closeAll();
    return { ok: false, failure: openFailure(error) };
  }
}
function sameChain(a: readonly ChainEntry[], b: readonly ChainEntry[]): boolean {
  return a.length === b.length && a.every((entry, index) =>
    entry.prefix === b[index].prefix && entry.dev === b[index].dev && entry.ino === b[index].ino &&
    entry.mntId === b[index].mntId);
}

type SnapshotAnchors = {
  readonly entries: readonly ChainEntry[];
  readonly rootMountId: number;
};

/** Operator-configured exact snapshot reader. No model-supplied root or config. */
export function openContextGatewaySnapshot(rawConfig: unknown, clock: ContextGatewayClock = DEFAULT_CLOCK): ContextGatewaySnapshot {
  const config = validateContextGatewayConfig(rawConfig);
  const root = config.snapshot.root;
  inspectRoot(root);
  const files = config.snapshot.files;
  const byPath = new Map(files.map(file => [file.path, file]));
  const anchoredSupported = supportsAnchoredNofollowRead();
  let anchors: SnapshotAnchors | null = null;
  if (anchoredSupported) {
    const topology = readMountTopology(root);
    if (!topology) throw new ContextGatewayError('invalid-config');
    const chain = openAnchoredChain(root);
    if (!chain.ok) throw new ContextGatewayError('invalid-config');
    try {
      if (!chain.entries.every(entry => mountForPath(topology.entries, entry.prefix)?.id === entry.mntId))
        throw new Error('mount');
      anchors = Object.freeze({
        entries: Object.freeze(chain.entries.map(entry => Object.freeze({ ...entry }))),
        rootMountId: topology.rootMount.id,
      });
    } finally {
      closeFds(chain.fds);
    }
  }

  const lookup = (path: unknown): SnapshotLookupResult => {
    const invalid = pathFailure(path);
    if (invalid) return { status: 'blocked', reason: invalid };
    const relativePath = path as string;
    if (!config.scope.allowedPrefixes.some(prefix => withinPrefix(relativePath, prefix)))
      return { status: 'blocked', reason: 'path-not-allowed' };
    const file = byPath.get(relativePath);
    if (!file) return { status: 'unavailable', reason: 'path-not-found' };
    return { status: 'ok', file };
  };

  const assertUnchanged = (): boolean => {
    if (!anchoredSupported || !anchors) return false;
    try {
      const topology = readMountTopology(root);
      if (!topology || topology.rootMount.id !== anchors.rootMountId) return false;
      const chain = openAnchoredChain(root);
      if (!chain.ok) return false;
      try {
        if (!sameChain(chain.entries, anchors.entries)) return false;
        return chain.entries.every(entry => mountForPath(topology.entries, entry.prefix)?.id === entry.mntId);
      } finally {
        closeFds(chain.fds);
      }
    } catch {
      return false;
    }
  };

  const read = (path: unknown, startedAt = clock.now()): SnapshotReadResult => {
    if (!anchoredSupported || !anchors) return { status: 'blocked', reason: 'unsupported-platform' };
    const found = lookup(path);
    if (found.status !== 'ok') return found;
    const relativePath = path as string;
    const entry = found.file;
    const elapsed = () => clock.now() - startedAt;
    if (elapsed() > config.caps.timeoutMs) return { status: 'blocked', reason: 'limit-exceeded' };
    if (entry.size > config.caps.maxFileBytes) return { status: 'blocked', reason: 'file-too-large' };
    if (entry.size > config.caps.maxTotalReadBytes) return { status: 'blocked', reason: 'limit-exceeded' };

    const topology = readMountTopology(root);
    if (!topology) return { status: 'unavailable', reason: 'snapshot-invalid' };
    if (topology.rootMount.id !== anchors.rootMountId) return { status: 'unavailable', reason: 'snapshot-invalid' };
    const chain = openAnchoredChain(root);
    if (!chain.ok) return chain.failure;
    const fds = [...chain.fds];
    try {
      if (!sameChain(chain.entries, anchors.entries)) return { status: 'unavailable', reason: 'stale-source' };
      if (!chain.entries.every(chainEntry => mountForPath(topology.entries, chainEntry.prefix)?.id === chainEntry.mntId))
        return { status: 'unavailable', reason: 'snapshot-invalid' };
      let dirFd = chain.fd;
      const rootMntId = chain.entries[chain.entries.length - 1].mntId;
      const parts = relativePath.split('/');
      for (let index = 0; index < parts.length - 1; index++) {
        if (elapsed() > config.caps.timeoutMs) return { status: 'blocked', reason: 'limit-exceeded' };
        let childFd: number;
        try { childFd = openSync(`/proc/self/fd/${dirFd}/${parts[index]}`, DIR_OPEN_FLAGS); }
        catch (error) { return openFailure(error); }
        fds.push(childFd);
        const stat = fstatSync(childFd);
        const info = readFdInfo(childFd);
        if (!info || info.ino !== stat.ino) return { status: 'unavailable', reason: 'snapshot-invalid' };
        if (info.mntId !== rootMntId) return { status: 'unavailable', reason: 'snapshot-invalid' };
        if (!sealedDirectory(stat)) return { status: 'blocked', reason: 'snapshot-mutable' };
        dirFd = childFd;
      }
      if (elapsed() > config.caps.timeoutMs) return { status: 'blocked', reason: 'limit-exceeded' };
      const finalAnchoredPath = `/proc/self/fd/${dirFd}/${parts[parts.length - 1]}`;
      let fileFd: number;
      try { fileFd = openSync(finalAnchoredPath, FILE_OPEN_FLAGS); }
      catch (error) { return openFailure(error); }
      fds.push(fileFd);
      const openedStat = fstatSync(fileFd);
      const openedInfo = readFdInfo(fileFd);
      if (!openedInfo || openedInfo.ino !== openedStat.ino) return { status: 'unavailable', reason: 'snapshot-invalid' };
      if (openedInfo.mntId !== rootMntId) return { status: 'unavailable', reason: 'snapshot-invalid' };
      if (!sealedRegular(openedStat)) return { status: 'blocked', reason: 'snapshot-mutable' };
      if (openedStat.size !== entry.size) return { status: 'unavailable', reason: 'stale-source' };
      const buffer = Buffer.alloc(entry.size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        if (elapsed() > config.caps.timeoutMs) return { status: 'blocked', reason: 'limit-exceeded' };
        const count = readSync(fileFd, buffer, offset, buffer.length - offset, offset);
        if (!count) break;
        offset += count;
      }
      if (offset !== entry.size) return { status: 'unavailable', reason: 'stale-source' };
      const after = fstatSync(fileFd);
      if (!sealedRegular(after) || after.dev !== openedStat.dev || after.ino !== openedStat.ino ||
          after.size !== entry.size || after.mtimeMs !== openedStat.mtimeMs || after.ctimeMs !== openedStat.ctimeMs)
        return { status: 'unavailable', reason: 'stale-source' };
      let anchoredAfter: Stats;
      try { anchoredAfter = lstatSync(finalAnchoredPath); }
      catch { return { status: 'unavailable', reason: 'stale-source' }; }
      if (!sealedRegular(anchoredAfter) || anchoredAfter.dev !== openedStat.dev ||
          anchoredAfter.ino !== openedStat.ino || anchoredAfter.size !== entry.size)
        return { status: 'unavailable', reason: 'stale-source' };
      const finalTopology = readMountTopology(root);
      if (!finalTopology || finalTopology.rootMount.id !== rootMntId)
        return { status: 'unavailable', reason: 'snapshot-invalid' };
      const afterChain = openAnchoredChain(root);
      if (!afterChain.ok) return afterChain.failure;
      try {
        if (!sameChain(afterChain.entries, anchors.entries))
          return { status: 'unavailable', reason: 'stale-source' };
      } finally {
        closeFds(afterChain.fds);
      }
      const bytes = buffer.subarray(0, entry.size);
      const digest = createHash('sha256').update(bytes).digest('hex');
      if (digest !== entry.sha256) return { status: 'unavailable', reason: 'stale-source' };
      let text: string;
      try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
      catch { return { status: 'blocked', reason: 'unsafe-content' }; }
      if (!Buffer.from(text, 'utf8').equals(bytes) || !isContextGatewayTextAllowed(text, config.caps.maxFileBytes))
        return { status: 'blocked', reason: 'unsafe-content' };
      if (elapsed() > config.caps.timeoutMs) return { status: 'blocked', reason: 'limit-exceeded' };
      return { status: 'ok', path: relativePath, bytes, text, sha256: digest, size: entry.size };
    } finally {
      closeFds(fds);
    }
  };

  return Object.freeze({
    contextRef: config.contextRef,
    projectId: config.projectId,
    sessionId: config.sessionId,
    revision: config.snapshot.revision,
    digest: config.snapshotDigest,
    allowedPrefixes: config.scope.allowedPrefixes,
    files: config.snapshot.files,
    caps: config.caps,
    lookup,
    read,
    assertUnchanged,
  });
}

type CursorState = {
  readonly projectId: string;
  readonly sessionId: string;
  readonly contextRef: string;
  readonly snapshotDigest: string;
  readonly revision: { readonly algorithm: string; readonly hash: string };
  readonly scopeKey: string;
  readonly capsKey: string;
  readonly path: string;
  readonly fileDigest: string;
  readonly originalStartLine: number;
  readonly originalEndLine: number;
  readonly originalSourceDigest: string | null;
  readonly nextLine: number;
};
type SliceRequest = Extract<ContextGatewayRequestV1, { operation: 'slice' }>;
type LineSliceRequest = SliceRequest & { readonly startLine: number; readonly endLine: number };
type CursorResult =
  | { readonly ok: true; readonly nextLine: number }
  | { readonly ok: false; readonly status: 'blocked'; readonly reason: ContextGatewayBlockedReason };

function cursorStateBase(
  snapshot: ContextGatewaySnapshot, request: LineSliceRequest, entry: ContextGatewaySnapshotFileV1,
): Omit<CursorState, 'nextLine'> {
  return {
    projectId: snapshot.projectId,
    sessionId: snapshot.sessionId,
    contextRef: snapshot.contextRef,
    snapshotDigest: snapshot.digest,
    revision: { algorithm: snapshot.revision.algorithm, hash: snapshot.revision.hash },
    scopeKey: canonicalDeliveryJson(snapshot.allowedPrefixes),
    capsKey: canonicalDeliveryJson(snapshot.caps),
    path: request.path,
    fileDigest: entry.sha256,
    originalStartLine: request.startLine,
    originalEndLine: request.endLine,
    originalSourceDigest: request.sourceDigest ?? null,
  };
}
function newCursorToken(states: ReadonlyMap<string, unknown>): string {
  let token = `CUR-${randomBytes(24).toString('base64url')}`;
  while (states.has(token)) token = `CUR-${randomBytes(24).toString('base64url')}`;
  return token;
}
function rememberCursor(
  states: Map<string, CursorState>, token: string, snapshot: ContextGatewaySnapshot,
  request: LineSliceRequest, entry: ContextGatewaySnapshotFileV1, nextLine: number,
): void {
  if (states.size >= MAX_CURSOR_STATES_HARD) {
    const oldest = states.keys().next().value;
    if (oldest !== undefined) states.delete(oldest);
  }
  states.set(token, Object.freeze({ ...cursorStateBase(snapshot, request, entry), nextLine }));
}
function consumeCursor(
  states: Map<string, CursorState>, cursor: string, snapshot: ContextGatewaySnapshot,
  request: LineSliceRequest, entry: ContextGatewaySnapshotFileV1,
): CursorResult {
  if (!/^CUR-[A-Za-z0-9_-]{16,256}$/.test(cursor)) return { ok: false, status: 'blocked', reason: 'cursor-invalid' };
  const state = states.get(cursor);
  if (!state) return { ok: false, status: 'blocked', reason: 'cursor-invalid' };
  const expected = cursorStateBase(snapshot, request, entry);
  if (state.projectId !== expected.projectId || state.sessionId !== expected.sessionId ||
      state.contextRef !== expected.contextRef || state.snapshotDigest !== expected.snapshotDigest ||
      state.revision.algorithm !== expected.revision.algorithm || state.revision.hash !== expected.revision.hash ||
      state.scopeKey !== expected.scopeKey || state.capsKey !== expected.capsKey ||
      state.path !== expected.path || state.fileDigest !== expected.fileDigest ||
      state.originalStartLine !== expected.originalStartLine || state.originalEndLine !== expected.originalEndLine ||
      state.originalSourceDigest !== expected.originalSourceDigest)
    return { ok: false, status: 'blocked', reason: 'cursor-stale' };
  if (state.nextLine < request.startLine || state.nextLine > request.endLine)
    return { ok: false, status: 'blocked', reason: 'cursor-invalid' };
  return { ok: true, nextLine: state.nextLine };
}

type SkeletonRequest = Extract<ContextGatewayRequestV1, { operation: 'skeleton' }>;
type SkeletonCursorState = {
  readonly projectId: string;
  readonly sessionId: string;
  readonly contextRef: string;
  readonly snapshotDigest: string;
  readonly revision: { readonly algorithm: string; readonly hash: string };
  readonly scopeKey: string;
  readonly capsKey: string;
  readonly path: string;
  readonly fileDigest: string;
  readonly includeDocs: boolean;
  readonly nextIndex: number;
};
type SkeletonCursorResult =
  | { readonly ok: true; readonly nextIndex: number }
  | { readonly ok: false; readonly status: 'blocked'; readonly reason: ContextGatewayBlockedReason };

function skeletonCursorStateBase(
  snapshot: ContextGatewaySnapshot, request: SkeletonRequest, entry: ContextGatewaySnapshotFileV1,
): Omit<SkeletonCursorState, 'nextIndex'> {
  return {
    projectId: snapshot.projectId,
    sessionId: snapshot.sessionId,
    contextRef: snapshot.contextRef,
    snapshotDigest: snapshot.digest,
    revision: { algorithm: snapshot.revision.algorithm, hash: snapshot.revision.hash },
    scopeKey: canonicalDeliveryJson(snapshot.allowedPrefixes),
    capsKey: canonicalDeliveryJson(snapshot.caps),
    path: request.path,
    fileDigest: entry.sha256,
    includeDocs: request.includeDocs ?? false,
  };
}
function rememberSkeletonCursor(
  states: Map<string, SkeletonCursorState>, token: string, snapshot: ContextGatewaySnapshot,
  request: SkeletonRequest, entry: ContextGatewaySnapshotFileV1, nextIndex: number,
): void {
  if (states.size >= MAX_CURSOR_STATES_HARD) {
    const oldest = states.keys().next().value;
    if (oldest !== undefined) states.delete(oldest);
  }
  states.set(token, Object.freeze({ ...skeletonCursorStateBase(snapshot, request, entry), nextIndex }));
}
function consumeSkeletonCursor(
  states: Map<string, SkeletonCursorState>, cursor: string, snapshot: ContextGatewaySnapshot,
  request: SkeletonRequest, entry: ContextGatewaySnapshotFileV1,
): SkeletonCursorResult {
  if (!/^CUR-[A-Za-z0-9_-]{16,256}$/.test(cursor)) return { ok: false, status: 'blocked', reason: 'cursor-invalid' };
  const state = states.get(cursor);
  if (!state) return { ok: false, status: 'blocked', reason: 'cursor-invalid' };
  const expected = skeletonCursorStateBase(snapshot, request, entry);
  if (state.projectId !== expected.projectId || state.sessionId !== expected.sessionId ||
      state.contextRef !== expected.contextRef || state.snapshotDigest !== expected.snapshotDigest ||
      state.revision.algorithm !== expected.revision.algorithm || state.revision.hash !== expected.revision.hash ||
      state.scopeKey !== expected.scopeKey || state.capsKey !== expected.capsKey ||
      state.path !== expected.path || state.fileDigest !== expected.fileDigest ||
      state.includeDocs !== expected.includeDocs)
    return { ok: false, status: 'blocked', reason: 'cursor-stale' };
  if (!Number.isSafeInteger(state.nextIndex) || state.nextIndex < 0)
    return { ok: false, status: 'blocked', reason: 'cursor-invalid' };
  return { ok: true, nextIndex: state.nextIndex };
}

function sourceOf(snapshot: ContextGatewaySnapshot) {
  return { contextRef: snapshot.contextRef, revision: { ...snapshot.revision }, digest: snapshot.digest };
}
function failureDraft(
  snapshot: ContextGatewaySnapshot, operation: ContextGatewayOperation, status: 'blocked' | 'unavailable',
  reason: ContextGatewayReason, sourceBytes: number, maxResponseBytes: number,
  sealResponse: ContextGatewaySealResponse = sealContextGatewayResponse,
): Readonly<ContextGatewayResponseV1> {
  const budget = Math.min(maxResponseBytes, snapshot.caps.maxResponseBytes);
  const allowed = status === 'blocked' ? BLOCKED_REASONS : UNAVAILABLE_REASONS;
  if (!(allowed as readonly string[]).includes(reason)) throw new ContextGatewayError('invalid-input');
  const redactSource = status === 'unavailable' && reason === 'context-unavailable';
  return sealResponse({
    schemaVersion: 1,
    operation,
    status,
    source: redactSource ? null : sourceOf(snapshot),
    completeness: { complete: false, omittedCount: null, reason },
    data: { items: [] },
    metrics: { sourceBytes, estimatedInputTokensBefore: null, estimatedInputTokensAfter: null, tokenizer: null },
    executionAuthorized: false,
    networkAuthorized: false,
    nextCursor: null,
  } as Parameters<typeof sealContextGatewayResponse>[0], budget);
}

function readBudget(raw: unknown): number | null {
  if (!isObject(raw) || !isObject(raw.budget)) return null;
  const value = raw.budget.maxResponseBytes;
  return typeof value === 'number' && Number.isSafeInteger(value) &&
    value >= CONTEXT_GATEWAY_LIMITS.minResponseBytes && value <= CONTEXT_GATEWAY_LIMITS.maxResponseBytes ? value : null;
}

function lineSliceRequest(
  snapshot: ContextGatewaySnapshot, request: LineSliceRequest, startedAt: number,
  cursorStates: Map<string, CursorState>, clock: ContextGatewayClock,
  sealResponse: ContextGatewaySealResponse,
): Readonly<ContextGatewayResponseV1> {
  const budget = Math.min(request.budget.maxResponseBytes, snapshot.caps.maxResponseBytes);
  const fail = (status: 'blocked' | 'unavailable', reason: ContextGatewayReason, sourceBytes = 0) =>
    failureDraft(snapshot, 'slice', status, reason, sourceBytes, budget, sealResponse);
  const timedOut = () => clock.now() - startedAt > snapshot.caps.timeoutMs;
  if (timedOut()) return fail('blocked', 'limit-exceeded');
  const lookup = snapshot.lookup(request.path);
  if (lookup.status !== 'ok') return fail(lookup.status, lookup.reason);
  const entry = lookup.file;
  if (request.sourceDigest !== undefined && request.sourceDigest !== entry.sha256)
    return fail('unavailable', 'stale-source');
  let effectiveStart = request.startLine;
  if (request.cursor !== undefined) {
    const cursor = consumeCursor(cursorStates, request.cursor, snapshot, request, entry);
    if (!cursor.ok) return fail('blocked', cursor.reason);
    effectiveStart = cursor.nextLine;
  }
  const read = snapshot.read(request.path, startedAt);
  if (read.status !== 'ok') return fail(read.status, read.reason);
  if (timedOut()) return fail('blocked', 'limit-exceeded', read.size);
  const lines = splitContextGatewayLines(read.text);
  if (timedOut()) return fail('blocked', 'limit-exceeded', read.size);
  if (lines.length === 0 || request.startLine > lines.length || request.endLine > lines.length || effectiveStart > request.endLine)
    return fail('blocked', 'invalid-range', read.size);
  const requestedEnd = request.endLine;
  const cappedEnd = Math.min(requestedEnd, effectiveStart + snapshot.caps.maxSliceLines - 1);
  const capped = cappedEnd < requestedEnd;

  const contentFor = (end: number) => lines.slice(effectiveStart - 1, end).join('');
  const draftFor = (end: number, sourceBytes: number, content: string, nextCursor: string | null) => {
    const complete = end === requestedEnd;
    const reason = complete ? null : end === cappedEnd && capped ? 'range-limit' as const : 'budget' as const;
    const item = {
      path: request.path,
      fileDigest: entry.sha256,
      contentSha256: sha256Hex(content),
      startLine: effectiveStart,
      endLine: end,
      content,
      trust: 'untrusted-data' as const,
    };
    if (complete) {
      return sealResponse({
        schemaVersion: 1, operation: 'slice', status: 'ok', source: sourceOf(snapshot),
        completeness: { complete: true, omittedCount: 0, reason: null },
        data: { items: [item] },
        metrics: { sourceBytes, estimatedInputTokensBefore: null, estimatedInputTokensAfter: null, tokenizer: null },
        executionAuthorized: false, networkAuthorized: false, nextCursor: null,
      } as Parameters<typeof sealContextGatewayResponse>[0], budget);
    }
    return sealResponse({
      schemaVersion: 1, operation: 'slice', status: 'partial', source: sourceOf(snapshot),
      completeness: { complete: false, omittedCount: requestedEnd - end, reason },
      data: { items: [item] },
      metrics: { sourceBytes, estimatedInputTokensBefore: null, estimatedInputTokensAfter: null, tokenizer: null },
      executionAuthorized: false, networkAuthorized: false, nextCursor: nextCursor ?? PREVIEW_CURSOR,
    } as Parameters<typeof sealContextGatewayResponse>[0], budget);
  };
  const attempt = (end: number, token: string | null): Readonly<ContextGatewayResponseV1> | null => {
    const content = contentFor(end);
    if (byteLength(content) > budget) return null;
    try { return draftFor(end, read.size, content, token); }
    catch (error) {
      if (error instanceof ContextGatewayError && error.code === 'over-budget') return null;
      throw error;
    }
  };
  // Try the complete requested range first: without nextCursor it can be
  // lighter than a partial prefix that carries cursor metadata.
  if (!capped) {
    const full = attempt(requestedEnd, null);
    if (timedOut()) return fail('blocked', 'limit-exceeded', read.size);
    if (full) return full;
  }
  let low = effectiveStart - 1;
  let high = capped || requestedEnd > cappedEnd ? cappedEnd : requestedEnd - 1;
  let best: Readonly<ContextGatewayResponseV1> | null = null;
  while (low < high) {
    if (timedOut()) return fail('blocked', 'limit-exceeded', read.size);
    const middle = Math.floor((low + high + 1) / 2);
    const candidate = attempt(middle, null);
    if (timedOut()) return fail('blocked', 'limit-exceeded', read.size);
    if (candidate) { low = middle; best = candidate; }
    else high = middle - 1;
  }
  if (low < effectiveStart || !best) return fail('blocked', 'budget-too-small', read.size);
  if (timedOut()) return fail('blocked', 'limit-exceeded', read.size);
  if (low === requestedEnd) return best;
  const continuation = newCursorToken(cursorStates);
  const finalResponse = draftFor(low, read.size, contentFor(low), continuation);
  // Revalidate the per-request deadline after sealing and before exposing the
  // response or storing/reserving the cursor state.
  if (timedOut()) return fail('blocked', 'limit-exceeded', read.size);
  rememberCursor(cursorStates, continuation, snapshot, request, entry, low + 1);
  return finalResponse;
}

function offsetSliceRequest(
  snapshot: ContextGatewaySnapshot, request: SliceRequest, startedAt: number,
  clock: ContextGatewayClock, sealResponse: ContextGatewaySealResponse,
): Readonly<ContextGatewayResponseV1> {
  const budget = Math.min(request.budget.maxResponseBytes, snapshot.caps.maxResponseBytes);
  const fail = (status: 'blocked' | 'unavailable', reason: ContextGatewayReason, sourceBytes = 0) =>
    failureDraft(snapshot, 'slice', status, reason, sourceBytes, budget, sealResponse);
  const timedOut = () => clock.now() - startedAt > snapshot.caps.timeoutMs;
  if (timedOut()) return fail('blocked', 'limit-exceeded');
  const lookup = snapshot.lookup(request.path);
  if (lookup.status !== 'ok') return fail(lookup.status, lookup.reason);
  const entry = lookup.file;
  if (request.sourceDigest === undefined || request.sourceDigest !== entry.sha256)
    return fail('unavailable', 'stale-source');
  const startOffset = request.startOffset;
  const endOffset = request.endOffset;
  if (startOffset === undefined || endOffset === undefined || startOffset >= endOffset)
    return fail('blocked', 'invalid-range');
  const read = snapshot.read(request.path, startedAt);
  if (read.status !== 'ok') return fail(read.status, read.reason);
  if (timedOut()) return fail('blocked', 'limit-exceeded', read.size);
  if (endOffset > read.bytes.length) return fail('blocked', 'invalid-range', read.size);
  const isBoundary = (offset: number): boolean => offset === read.bytes.length ||
    (read.bytes[offset]! & 0xc0) !== 0x80;
  if (!isBoundary(startOffset) || !isBoundary(endOffset))
    return fail('blocked', 'invalid-range', read.size);
  const chunk = read.bytes.subarray(startOffset, endOffset);
  const content = chunk.toString('utf8');
  if (!Buffer.from(content, 'utf8').equals(chunk) ||
      !isContextGatewayFragmentAllowed(content, CONTEXT_GATEWAY_LIMITS.maxFileBytes))
    return fail('blocked', 'unsafe-content', read.size);
  const lines = splitContextGatewayLines(read.text);
  const lineByteEnds: number[] = [];
  let cumulative = 0;
  for (const line of lines) {
    cumulative += byteLength(line);
    lineByteEnds.push(cumulative);
  }
  const lineContaining = (byteOffset: number, endExclusive: boolean): number => {
    const target = endExclusive ? byteOffset - 1 : byteOffset;
    for (let index = 0; index < lineByteEnds.length; index++) {
      if (lineByteEnds[index] > target) return index + 1;
    }
    return lineByteEnds.length;
  };
  const startLine = lineContaining(startOffset, false);
  const endLine = lineContaining(endOffset, true);
  if (endLine - startLine + 1 > snapshot.caps.maxSliceLines)
    return fail('blocked', 'limit-exceeded', read.size);
  if (timedOut()) return fail('blocked', 'limit-exceeded', read.size);
  let response: Readonly<ContextGatewayResponseV1>;
  try {
    response = sealResponse({
      schemaVersion: 1, operation: 'slice', status: 'ok', source: sourceOf(snapshot),
      completeness: { complete: true, omittedCount: 0, reason: null },
      data: { items: [{
        path: request.path,
        fileDigest: entry.sha256,
        contentSha256: sha256Hex(content),
        startLine,
        endLine,
        startOffset,
        endOffset,
        content,
        trust: 'untrusted-data' as const,
      }] },
      metrics: { sourceBytes: read.size, estimatedInputTokensBefore: null, estimatedInputTokensAfter: null, tokenizer: null },
      executionAuthorized: false, networkAuthorized: false, nextCursor: null,
    } as Parameters<typeof sealContextGatewayResponse>[0], budget);
  } catch (error) {
    if (error instanceof ContextGatewayError && error.code === 'over-budget')
      return fail('blocked', 'budget-too-small', read.size);
    if (error instanceof ContextGatewayError && error.code === 'invalid-response')
      return fail('blocked', 'unsafe-content', read.size);
    throw error;
  }
  if (timedOut()) return fail('blocked', 'limit-exceeded', read.size);
  return response;
}

function sliceRequest(
  snapshot: ContextGatewaySnapshot, request: SliceRequest, startedAt: number,
  cursorStates: Map<string, CursorState>, clock: ContextGatewayClock,
  sealResponse: ContextGatewaySealResponse,
): Readonly<ContextGatewayResponseV1> {
  if (request.startOffset !== undefined || request.endOffset !== undefined) {
    return offsetSliceRequest(snapshot, request, startedAt, clock, sealResponse);
  }
  if (request.startLine === undefined || request.endLine === undefined) {
    const budget = Math.min(request.budget.maxResponseBytes, snapshot.caps.maxResponseBytes);
    return failureDraft(snapshot, 'slice', 'blocked', 'invalid-request', 0, budget, sealResponse);
  }
  return lineSliceRequest(snapshot, request as LineSliceRequest, startedAt, cursorStates, clock, sealResponse);
}

const MAX_SKELETON_SYMBOLS_PER_PAGE = 256;

function skeletonRequest(
  snapshot: ContextGatewaySnapshot, request: SkeletonRequest, startedAt: number,
  cursorStates: Map<string, SkeletonCursorState>, clock: ContextGatewayClock,
  sealResponse: ContextGatewaySealResponse, cache: ReturnType<typeof createSkeletonComputeCache>,
): Readonly<ContextGatewayResponseV1> {
  const budget = Math.min(request.budget.maxResponseBytes, snapshot.caps.maxResponseBytes);
  const fail = (status: 'blocked' | 'unavailable', reason: ContextGatewayReason, sourceBytes = 0) =>
    failureDraft(snapshot, 'skeleton', status, reason, sourceBytes, budget, sealResponse);
  const timedOut = () => clock.now() - startedAt > snapshot.caps.timeoutMs;
  if (timedOut()) return fail('blocked', 'limit-exceeded');
  const lookup = snapshot.lookup(request.path);
  if (lookup.status !== 'ok') return fail(lookup.status, lookup.reason);
  const entry = lookup.file;
  if (!isTypeScriptSkeletonPath(request.path)) return fail('unavailable', 'unsupported-language');
  let startIndex = 0;
  if (request.cursor !== undefined) {
    const cursor = consumeSkeletonCursor(cursorStates, request.cursor, snapshot, request, entry);
    if (!cursor.ok) return fail('blocked', cursor.reason);
    startIndex = cursor.nextIndex;
  }
  const read = snapshot.read(request.path, startedAt);
  if (read.status !== 'ok') {
    cache.clear();
    return fail(read.status, read.reason);
  }
  if (timedOut()) return fail('blocked', 'limit-exceeded', read.size);
  const { extraction, commit } = cache.compute(read, request.includeDocs ?? false, timedOut);
  if (!extraction.ok) return fail(extraction.status, extraction.reason, read.size);
  if (timedOut()) return fail('blocked', 'limit-exceeded', read.size);
  const symbols = extraction.symbols;
  const overflow = extraction.overflow;
  const hasTruncation = extraction.truncatedSignatures > 0;
  if (startIndex > symbols.length || (request.cursor !== undefined && startIndex >= symbols.length))
    return fail('blocked', 'cursor-invalid', read.size);
  const remaining = symbols.length - startIndex;
  if (remaining === 0) {
    const sealed = (overflow || hasTruncation)
      ? sealResponse({
        schemaVersion: 1, operation: 'skeleton', status: 'partial', source: sourceOf(snapshot),
        completeness: { complete: false, omittedCount: null, reason: 'result-limit' },
        data: { items: [{ path: request.path, fileDigest: entry.sha256, symbols: [], trust: 'untrusted-data' }] },
        metrics: { sourceBytes: read.size, estimatedInputTokensBefore: null, estimatedInputTokensAfter: null, tokenizer: null },
        executionAuthorized: false, networkAuthorized: false, nextCursor: null,
      } as Parameters<typeof sealContextGatewayResponse>[0], budget)
      : sealResponse({
        schemaVersion: 1, operation: 'skeleton', status: 'ok', source: sourceOf(snapshot),
        completeness: { complete: true, omittedCount: 0, reason: null },
        data: { items: [{ path: request.path, fileDigest: entry.sha256, symbols: [], trust: 'untrusted-data' }] },
        metrics: { sourceBytes: read.size, estimatedInputTokensBefore: null, estimatedInputTokensAfter: null, tokenizer: null },
        executionAuthorized: false, networkAuthorized: false, nextCursor: null,
      } as Parameters<typeof sealContextGatewayResponse>[0], budget);
    if (timedOut()) return fail('blocked', 'limit-exceeded', read.size);
    commit();
    if (timedOut()) { cache.clear(); return fail('blocked', 'limit-exceeded', read.size); }
    return sealed;
  }
  const maxCount = Math.min(MAX_SKELETON_SYMBOLS_PER_PAGE, remaining);
  const draftFor = (count: number, token: string | null): Readonly<ContextGatewayResponseV1> => {
    const reachedEnd = startIndex + count >= symbols.length;
    const complete = reachedEnd && !overflow && !hasTruncation;
    const item = {
      path: request.path,
      fileDigest: entry.sha256,
      symbols: symbols.slice(startIndex, startIndex + count),
      trust: 'untrusted-data' as const,
    };
    if (complete) {
      return sealResponse({
        schemaVersion: 1, operation: 'skeleton', status: 'ok', source: sourceOf(snapshot),
        completeness: { complete: true, omittedCount: 0, reason: null },
        data: { items: [item] },
        metrics: { sourceBytes: read.size, estimatedInputTokensBefore: null, estimatedInputTokensAfter: null, tokenizer: null },
        executionAuthorized: false, networkAuthorized: false, nextCursor: null,
      } as Parameters<typeof sealContextGatewayResponse>[0], budget);
    }
    const needsCursor = !reachedEnd;
    const heterogeneous = overflow || hasTruncation;
    const knownOmitted = heterogeneous
      ? null
      : (needsCursor ? symbols.length - (startIndex + count) : null);
    const reason = needsCursor
      ? (count >= MAX_SKELETON_SYMBOLS_PER_PAGE ? 'result-limit' as const : 'budget' as const)
      : 'result-limit' as const;
    return sealResponse({
      schemaVersion: 1, operation: 'skeleton', status: 'partial', source: sourceOf(snapshot),
      completeness: { complete: false, omittedCount: knownOmitted, reason },
      data: { items: [item] },
      metrics: { sourceBytes: read.size, estimatedInputTokensBefore: null, estimatedInputTokensAfter: null, tokenizer: null },
      executionAuthorized: false, networkAuthorized: false,
      nextCursor: needsCursor ? token ?? PREVIEW_CURSOR : null,
    } as Parameters<typeof sealContextGatewayResponse>[0], budget);
  };
  const attempt = (count: number): Readonly<ContextGatewayResponseV1> | null => {
    try { return draftFor(count, null); }
    catch (error) {
      if (error instanceof ContextGatewayError && error.code === 'over-budget') return null;
      throw error;
    }
  };
  let low = 0;
  let high = maxCount;
  while (low < high) {
    if (timedOut()) return fail('blocked', 'limit-exceeded', read.size);
    const middle = Math.floor((low + high + 1) / 2);
    const candidate = attempt(middle);
    if (timedOut()) return fail('blocked', 'limit-exceeded', read.size);
    if (candidate) low = middle; else high = middle - 1;
  }
  if (low === 0) return fail('blocked', 'budget-too-small', read.size);
  if (timedOut()) return fail('blocked', 'limit-exceeded', read.size);
  const reachedEnd = startIndex + low >= symbols.length;
  const needsCursor = !reachedEnd;
  const continuation = needsCursor ? newCursorToken(cursorStates) : null;
  const finalResponse = draftFor(low, continuation);
  if (timedOut()) return fail('blocked', 'limit-exceeded', read.size);
  commit();
  if (timedOut()) { cache.clear(); return fail('blocked', 'limit-exceeded', read.size); }
  if (needsCursor && continuation !== null) {
    rememberSkeletonCursor(cursorStates, continuation, snapshot, request, entry, startIndex + low);
  }
  return finalResponse;
}

export function createContextGatewayReader(
  rawConfig: unknown, clock: ContextGatewayClock = DEFAULT_CLOCK,
  sealResponse: ContextGatewaySealResponse = sealContextGatewayResponse,
): ContextGatewayReader {
  const snapshot = openContextGatewaySnapshot(rawConfig, clock);
  const cursorStates = new Map<string, CursorState>();
  const skeletonCursorStates = new Map<string, SkeletonCursorState>();
  const skeletonCache = createSkeletonComputeCache();
  const searchState = createContextGatewaySearchState();
  const execute = (rawRequest: unknown): Readonly<ContextGatewayResponseV1> => {
    const requestStarted = clock.now();
    let decoded: unknown;
    try { decoded = decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(rawRequest), 'utf8')); }
    catch { throw new ContextGatewayError('invalid-input'); }
    const parsed = ContextGatewayRequestV1Schema.safeParse(decoded);
    if (!parsed.success) {
      const operation = isObject(decoded) && typeof decoded.operation === 'string' &&
        (GATEWAY_OPERATIONS as readonly string[]).includes(decoded.operation)
        ? decoded.operation as ContextGatewayOperation : null;
      const budget = readBudget(decoded);
      if (!operation || budget === null) throw new ContextGatewayError('invalid-input');
      const rawContextRef = isObject(decoded) ? decoded.contextRef : undefined;
      if (typeof rawContextRef !== 'string' || rawContextRef !== snapshot.contextRef)
        return failureDraft(snapshot, operation, 'unavailable', 'context-unavailable', 0, budget, sealResponse);
      const rawPath = isObject(decoded) ? decoded.path : undefined;
      const rawPathFilter = isObject(decoded) && decoded.operation === 'search' ? decoded.pathFilter : undefined;
      const pathReason = rawPath !== undefined ? pathFailure(rawPath)
        : rawPathFilter !== undefined ? pathFailure(rawPathFilter) : null;
      return failureDraft(snapshot, operation, 'blocked', pathReason ?? 'invalid-request', 0, budget, sealResponse);
    }
    const request = parsed.data;
    if (request.contextRef !== snapshot.contextRef)
      return failureDraft(snapshot, request.operation, 'unavailable', 'context-unavailable', 0, request.budget.maxResponseBytes, sealResponse);
    if (request.operation === 'slice')
      return sliceRequest(snapshot, request, requestStarted, cursorStates, clock, sealResponse);
    if (request.operation === 'skeleton')
      return skeletonRequest(snapshot, request, requestStarted, skeletonCursorStates, clock, sealResponse, skeletonCache);
    if (request.operation === 'search')
      return searchRequest(snapshot, request, requestStarted, searchState, clock, sealResponse);
    return failureDraft(snapshot, request.operation, 'unavailable', 'operation-unavailable', 0, request.budget.maxResponseBytes, sealResponse);
  };
  return Object.freeze({ contextRef: snapshot.contextRef, revision: snapshot.revision, snapshotDigest: snapshot.digest, snapshot, execute, skeletonCacheStats: skeletonCache.stats });
}

/** Offline fixture CLI/domain convenience: operator config stays separate from model request. */
export function executeContextGatewayFixture(rawConfig: unknown, rawRequest: unknown): Readonly<ContextGatewayResponseV1> {
  return createContextGatewayReader(rawConfig).execute(rawRequest);
}

/** JSON-bytes entry point mirroring CLI fixture decoding; malformed JSON throws
 * a safe invalid-input error without metadata or path leaks. */
export function executeContextGatewayFromJson(rawConfig: unknown, requestBytes: Uint8Array): Readonly<ContextGatewayResponseV1> {
  let decoded: unknown;
  try { decoded = decodeDeliveryJson(requestBytes); }
  catch { throw new ContextGatewayError('invalid-input'); }
  return createContextGatewayReader(rawConfig).execute(decoded);
}

export function sortedSnapshotFiles(files: readonly ContextGatewaySnapshotFileV1[]): readonly ContextGatewaySnapshotFileV1[] {
  return [...files].sort((a, b) => compare(a.path, b.path));
}
