import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { GitRevisionV1Schema, type GitRevisionV1 } from './contracts';
import { ContextPathV1Schema } from './context-pack';

const MAX_METADATA = 20_000;
const MAX_TREE_BYTES = 1024 * 1024;
const MAX_TREE_ENTRIES = 5_000;
const MAX_TREE_DEPTH = 24;
export const CONTEXT_RETRIEVAL_LIMITS = Object.freeze({
  metadataEntries: MAX_METADATA, treeBytes: MAX_TREE_BYTES, treeEntries: MAX_TREE_ENTRIES,
  fileAttempts: 128, blobBytes: 32 * 1024, totalBlobBytes: 512 * 1024, wallMs: 20_000,
});
const GIT_ENV = {
  PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null', GIT_ATTR_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
  GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0',
  GIT_PROTOCOL_FROM_USER: '0', GIT_ALLOW_PROTOCOL: '',
};

export class ContextRetrievalError extends Error {
  constructor(readonly code: 'invalid-input' | 'unsafe-checkout' | 'stale-revision' | 'git-unavailable' | 'invalid-object' | 'scan-limit') {
    super(code);
    this.name = 'ContextRetrievalError';
  }
}
function fail(code: ContextRetrievalError['code']): never {
  throw new ContextRetrievalError(code);
}
export function withinContextPrefix(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(prefix + '/');
}
function utf8(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return fail('invalid-object');
  }
}
function ownedPath(path: string): Stats {
  const stat = lstatSync(path);
  if (process.getuid === undefined || stat.uid !== process.getuid() || (stat.mode & 0o022) !== 0 ||
      stat.isSymbolicLink() || realpathSync(path) !== path) return fail('unsafe-checkout');
  return stat;
}
function boundedConfig(path: string): Buffer {
  const stat = ownedPath(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 64 * 1024) return fail('unsafe-checkout');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = fstatSync(fd);
    if (!current.isFile() || current.ino !== stat.ino || current.dev !== stat.dev || current.size !== stat.size)
      return fail('unsafe-checkout');
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!n) break;
      offset += n;
    }
    const end = fstatSync(fd);
    if (offset !== stat.size || end.size !== stat.size || end.mtimeMs !== stat.mtimeMs) return fail('unsafe-checkout');
    return bytes.subarray(0, offset);
  } finally { closeSync(fd); }
}
// Narrow ordinary standalone checkout configuration profile. Reject all
// includes, filters, alternate/promisor settings and executable helpers before
// launching Git. Unknown keys/grammar do not receive authority.
function safeConfig(raw: Buffer): void {
  const text = utf8(raw);
  if (text.includes('\0') || text.includes('\\')) return fail('unsafe-checkout');
  const keys: Record<string, Set<string>> = {
    core: new Set(['repositoryformatversion', 'filemode', 'bare', 'logallrefupdates', 'ignorecase', 'precomposeunicode', 'symlinks', 'autocrlf', 'eol']),
    extensions: new Set(['objectformat']),
    user: new Set(['name', 'email']),
    remote: new Set(['url', 'fetch', 'pushurl']),
    branch: new Set(['remote', 'merge', 'rebase']),
  };
  let section = '';
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const match = /^\[([a-z][a-z0-9-]*)(?:[ \t]+"[A-Za-z0-9_./-]{1,120}")?\]$/i.exec(line);
    if (match) {
      section = match[1].toLowerCase();
      if (!Object.hasOwn(keys, section) || (['remote', 'branch'].includes(section) !== line.includes('"')))
        return fail('unsafe-checkout');
      continue;
    }
    const pair = /^([a-z][a-z0-9-]*)[ \t]*=[ \t]*(.+)$/i.exec(line);
    const key = pair?.[1].toLowerCase(), value = pair?.[2].trim().toLowerCase();
    if (!key || !Object.hasOwn(keys, section) || !keys[section].has(key) ||
        (section === 'core' && key === 'bare' && value !== 'false') ||
        (section === 'core' && key === 'repositoryformatversion' && value !== '0' && value !== '1') ||
        (section === 'extensions' && value !== 'sha1' && value !== 'sha256'))
      return fail('unsafe-checkout');
  }
}
const identity = (stat: Stats) => stat.dev + ':' + stat.ino;
function guardedCheckout(checkout: string, deadline: () => void): {root: string; configDigest: string; rootIdentity: string; gitIdentity: string} {
  try {
    const home = resolve(homedir());
    const rel = relative(checkout, home);
    const sensitiveRootSegments = new Set(['.git', '.ssh', '.aws', '.gnupg', '.config', '.local', '.kube', '.docker', '.codex', '.opencode', '.claude']);
    const systemRoots = ['/etc', '/proc', '/sys', '/dev', '/usr', '/bin', '/sbin'];
    if (checkout.split(sep).some(part => sensitiveRootSegments.has(part.toLowerCase())) ||
        systemRoots.some(dir => checkout === dir || checkout.startsWith(dir + sep)) ||
        !isAbsolute(checkout) || checkout !== resolve(checkout) ||
        rel === '' || !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep) ||
        !ownedPath(checkout).isDirectory()) return fail('unsafe-checkout');
    const root = checkout, gitDir = join(root, '.git');
    if (!ownedPath(gitDir).isDirectory()) return fail('unsafe-checkout');
    // Metadata only; do not inspect any worktree file. Reject indirect object
    // stores, symlinks/hardlinks, writable-to-others metadata, and huge trees.
    let entries = 0;
    const visit = (dir: string, depth: number) => {
      if (depth > 32) return fail('scan-limit');
      const handle = opendirSync(dir);
      try {
        for (;;) {
          deadline();
          const item = handle.readSync();
          if (!item) break;
          if (++entries > MAX_METADATA) return fail('scan-limit');
          const path = join(dir, item.name), relpath = relative(gitDir, path).split(sep).join('/');
          if (['commondir', 'config.worktree', 'objects/info/alternates', 'objects/info/http-alternates', 'info/grafts', 'refs/replace'].includes(relpath) ||
              relpath.endsWith('.promisor')) return fail('unsafe-checkout');
          const stat = ownedPath(path);
          if (stat.isDirectory()) visit(path, depth + 1);
          else if (!stat.isFile() || stat.nlink !== 1) return fail('unsafe-checkout');
        }
      } finally { handle.closeSync(); }
    };
    visit(gitDir, 0);
    if (!ownedPath(join(gitDir, 'objects')).isDirectory() || !ownedPath(join(gitDir, 'refs')).isDirectory())
      return fail('unsafe-checkout');
    const config = boundedConfig(join(gitDir, 'config'));
    safeConfig(config);
    return { root, configDigest: createHash('sha256').update(config).digest('hex'),
      rootIdentity: identity(ownedPath(root)), gitIdentity: identity(ownedPath(gitDir)) };
  } catch (error) {
    if (error instanceof ContextRetrievalError && error.code === 'scan-limit') throw error;
    return fail('unsafe-checkout');
  }
}

export type CommittedEntry = Readonly<{path: string; oid: string}>;
type BlobRead = {status: 'read'; bytes: Buffer} | {status: 'oversized' | 'read-limit' | 'byte-limit'};
export type CommittedContextSnapshot = {
  rootTree: string;
  entries: readonly CommittedEntry[];
  skipped: {unsafePath: number; nonRegular: number};
  readBlob: (entry: CommittedEntry) => BlobRead;
  assertUnchanged: () => void;
};

// This function is called only with explicit user-selected root, validated
// revision and literal prefixes. All native Git arguments are fixed except
// canonical root and validated hash, not repository-controlled command text.
export function openCommittedContext(checkout: string, revision: GitRevisionV1, prefixes: readonly string[]): CommittedContextSnapshot {
  if (!GitRevisionV1Schema.safeParse(revision).success || !Array.isArray(prefixes) || !prefixes.length || prefixes.length > 24 ||
      prefixes.some(p => !ContextPathV1Schema.safeParse(p).success)) return fail('invalid-input');
  const started = performance.now();
  const remaining = () => {
    const left = Math.floor(CONTEXT_RETRIEVAL_LIMITS.wallMs - (performance.now() - started));
    if (left <= 0) return fail('scan-limit');
    return left;
  };
  const initial = guardedCheckout(checkout, remaining);
  const root = initial.root;
  const oidBytes = revision.algorithm === 'sha1' ? 20 : 32;
  const oidPattern = oidBytes === 20 ? /^[0-9a-f]{40}$/ : /^[0-9a-f]{64}$/;
  if (!oidPattern.test(revision.hash) || !prefixes.length || prefixes.some(p => !ContextPathV1Schema.safeParse(p).success))
    return fail('invalid-input');
  function assertMetadata(): void {
    try {
      remaining();
      const gitDir = join(root, '.git');
      if (identity(ownedPath(root)) !== initial.rootIdentity || identity(ownedPath(gitDir)) !== initial.gitIdentity)
        return fail('unsafe-checkout');
      const config = boundedConfig(join(gitDir, 'config'));
      if (createHash('sha256').update(config).digest('hex') !== initial.configDigest) return fail('unsafe-checkout');
    } catch (error) {
      if (error instanceof ContextRetrievalError) throw error;
      return fail('unsafe-checkout');
    }
  }
  function git(args: string[], maxBuffer: number): Buffer {
    assertMetadata();
    const left = remaining();
    const result = spawnSync('/usr/bin/git', [
      '--no-optional-locks', '--git-dir=' + join(root, '.git'), '--work-tree=' + root,
      '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.pager=cat',
      ...args,
    ], {cwd: root, env: GIT_ENV, encoding: 'buffer', shell: false, timeout: Math.min(left, 2000), maxBuffer});
    if (result.error || result.status !== 0 || !Buffer.isBuffer(result.stdout) || result.stdout.length > maxBuffer)
      return fail('git-unavailable');
    return result.stdout;
  }
  function assertHead(): void {
    if (utf8(git(['rev-parse', '--show-object-format'], 128)).trim() !== revision.algorithm ||
        utf8(git(['rev-parse', '--verify', 'HEAD'], 128)).trim() !== revision.hash) return fail('stale-revision');
  }
  assertHead();
  function objectSize(oid: string): number {
    if (!oidPattern.test(oid)) return fail('invalid-object');
    const result = utf8(git(['cat-file', '-s', oid], 128));
    if (!/^(?:0|[1-9][0-9]{0,15})\n$/.test(result)) return fail('invalid-object');
    const size = Number(result.trim());
    if (!Number.isSafeInteger(size)) return fail('invalid-object');
    return size;
  }
  function object(type: 'commit' | 'tree' | 'blob', oid: string, size: number): Buffer {
    if (!oidPattern.test(oid)) return fail('invalid-object');
    const bytes = git(['cat-file', type, oid], Math.max(128, size + 1));
    const hash = createHash(revision.algorithm).update(type + ' ' + bytes.length + '\0').update(bytes).digest('hex');
    if (bytes.length !== size || hash !== oid) return fail('invalid-object');
    return bytes;
  }
  const commitSize = objectSize(revision.hash);
  if (commitSize > 64 * 1024) return fail('scan-limit');
  const commit = object('commit', revision.hash, commitSize);
  const end = commit.indexOf(10);
  if (end < 0 || end > 80) return fail('invalid-object');
  const header = utf8(commit.subarray(0, end)), rootTree = header.slice(5);
  if (!header.startsWith('tree ') || !oidPattern.test(rootTree)) return fail('invalid-object');

  const entries: CommittedEntry[] = [], skipped = {unsafePath: 0, nonRegular: 0};
  let treeBytes = 0, treeEntries = 0;
  const inScope = (path: string) => prefixes.some(p => withinContextPrefix(path, p));
  const traversable = (path: string) => inScope(path) || prefixes.some(p => withinContextPrefix(p, path));
  // Read and hash-verify raw tree objects instead of trusting a textual ls-tree
  // result. Only traverse directory objects related to the literal prefixes.
  function walk(oid: string, parent: string, depth: number): void {
    if (depth > MAX_TREE_DEPTH) return fail('scan-limit');
    const size = objectSize(oid);
    treeBytes += size;
    if (treeBytes > MAX_TREE_BYTES) return fail('scan-limit');
    const tree = object('tree', oid, size);
    let position = 0;
    const seen = new Set<string>();
    while (position < tree.length) {
      remaining();
      if (++treeEntries > MAX_TREE_ENTRIES) return fail('scan-limit');
      const space = tree.indexOf(32, position), nul = space < 0 ? -1 : tree.indexOf(0, space + 1);
      if (space < 0 || space - position > 6 || nul <= space + 1 || nul + 1 + oidBytes > tree.length)
        return fail('invalid-object');
      const mode = tree.subarray(position, space).toString('latin1'), nameBytes = tree.subarray(space + 1, nul);
      if (!['40000', '100644', '100755', '120000', '160000'].includes(mode) ||
          nameBytes.includes(47)) return fail('invalid-object');
      const rawName = nameBytes.toString('hex');
      if (seen.has(rawName)) return fail('invalid-object');
      seen.add(rawName);
      const childOid = tree.subarray(nul + 1, nul + 1 + oidBytes).toString('hex');
      position = nul + 1 + oidBytes;
      let name: string;
      try { name = utf8(nameBytes); } catch { if (parent && inScope(parent)) skipped.unsafePath++; continue; }
      if (name === '.' || name === '..' || basename(name) !== name) return fail('invalid-object');
      const path = parent ? parent + '/' + name : name;
      if (!traversable(path)) continue;
      if (!ContextPathV1Schema.safeParse(path).success) { skipped.unsafePath++; continue; }
      if (mode === '40000') { walk(childOid, path, depth + 1); continue; }
      if (!inScope(path)) continue;
      if (mode !== '100644' && mode !== '100755') { skipped.nonRegular++; continue; }
      entries.push(Object.freeze({path, oid: childOid}));
    }
  }
  walk(rootTree, '', 0);
  const allowed = new Set(entries), read = new Set<CommittedEntry>();
  let attempts = 0, total = 0;
  function readBlob(entry: CommittedEntry): BlobRead {
    if (!allowed.has(entry) || read.has(entry)) return fail('invalid-input');
    read.add(entry);
    if (attempts >= CONTEXT_RETRIEVAL_LIMITS.fileAttempts) return {status: 'read-limit'};
    attempts++;
    const size = objectSize(entry.oid);
    if (size > CONTEXT_RETRIEVAL_LIMITS.blobBytes) return {status: 'oversized'};
    if (total + size > CONTEXT_RETRIEVAL_LIMITS.totalBlobBytes) return {status: 'byte-limit'};
    const bytes = object('blob', entry.oid, size);
    total += bytes.length;
    return {status: 'read', bytes};
  }
  return {
    rootTree, entries: Object.freeze(entries), skipped: Object.freeze(skipped), readBlob,
    assertUnchanged() { assertMetadata(); assertHead(); },
  };
}
