import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { type Stats, closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, readlinkSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { acquireDirectoryLock } from './directory-lock.js';
import { autoOpenCodeSessionKey, OPEN_CODE_SESSION_ID } from './opencode-session-key';
import { isAuthorizedOpenCodeAutoSource } from './opencode-observer';
import { canonicalDeliveryJson, decodeDeliveryJson } from './snapshots';

export const MCP_USAGE_EVIDENCE_TTL_MS = 120_000;
export const MCP_USAGE_QUEUE_LIMIT = 16;
export const MCP_USAGE_WORKER_DEADLINE_MS = 1500;

const CONFIG_FILE = 'usage-config.json';
const LEGACY_LOCK_FILE = '.lock';
const MARKER_FILE = /^SESSION-[A-F0-9]{40}\.json$/;
const TEMP_FILE = /^\.tmp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_MARKERS = 64;
const MAX_ENTRIES = 128;
const MAX_FILE_BYTES = 512;
const MAX_REGISTRY_BYTES = 256 * 1024;
const MAX_WORKER_LINE_BYTES = 512;
const LOCK_RETRIES = 100;
const LOCK_RETRY_MS = 2;
const repository = resolve(__dirname, '../../../..');
const localInstance = z.string().regex(/^INSTANCE-[A-Z0-9][A-Z0-9_-]{0,62}$/);
const configSchema = z.strictObject({
  schemaVersion: z.literal(1),
  client: z.literal('opencode'),
  instanceId: localInstance,
});
const utc = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  .refine(value => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
const markerSchema = z.strictObject({ schemaVersion: z.literal(1), observedAt: utc });

type OverlayRoot = { path: string; fd: number; dev: number; ino: number; uid: number };
const invalid = (): never => { throw new Error('Invalid MCP usage evidence overlay'); };
function inside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}
function procDirectory(fd: number): string { return `/proc/self/fd/${fd}`; }
function anchored(root: OverlayRoot, name: string): string {
  if (name !== '' && !/^[A-Za-z0-9._-]{1,220}$/.test(name)) return invalid();
  return name === '' ? procDirectory(root.fd) : `${procDirectory(root.fd)}/${name}`;
}
function openOverlayRoot(path: string): OverlayRoot {
  if (process.platform !== 'linux' || !process.getuid || !isAbsolute(path) || resolve(path) !== path ||
      path.includes('\0') || inside(repository, path) || inside(path, repository)) return invalid();
  const before = lstatSync(path);
  if (!before.isDirectory() || before.isSymbolicLink() || before.uid !== process.getuid() ||
      (before.mode & 0o7777) !== 0o700 || realpathSync(path) !== path) return invalid();
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd);
    if (!opened.isDirectory() || opened.uid !== process.getuid() || (opened.mode & 0o7777) !== 0o700 ||
        opened.dev !== before.dev || opened.ino !== before.ino) return invalid();
    if (readlinkSync(procDirectory(fd)) !== path) return invalid();
    return { path, fd, dev: opened.dev, ino: opened.ino, uid: opened.uid };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}
function closeRoot(root: OverlayRoot) { closeSync(root.fd); }
function checkRoot(root: OverlayRoot) {
  if (process.platform !== 'linux') return invalid();
  const current = lstatSync(root.path);
  const opened = fstatSync(root.fd);
  if (!current.isDirectory() || current.isSymbolicLink() || current.uid !== root.uid ||
      (current.mode & 0o7777) !== 0o700 || current.dev !== root.dev || current.ino !== root.ino ||
      !opened.isDirectory() || opened.uid !== root.uid || (opened.mode & 0o7777) !== 0o700 ||
      opened.dev !== root.dev || opened.ino !== root.ino || readlinkSync(procDirectory(root.fd)) !== root.path)
    return invalid();
}
function withOverlayRoot<T>(path: string, action: (root: OverlayRoot) => T): T {
  const root = openOverlayRoot(path);
  try { return action(root); } finally { closeRoot(root); }
}
function readRootFile(root: OverlayRoot, name: string, maxBytes: number): unknown {
  checkRoot(root);
  const filename = anchored(root, name);
  const safe = (stat: Stats) => stat.isFile() && !stat.isSymbolicLink() && stat.uid === root.uid &&
    (stat.mode & 0o7777) === 0o600 && stat.nlink === 1 && stat.size > 0 && stat.size <= maxBytes;
  const before = lstatSync(filename);
  if (!safe(before)) return invalid();
  const fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (!safe(opened) || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size) return invalid();
    const bytes = Buffer.alloc(opened.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!read) break;
      offset += read;
    }
    const after = fstatSync(fd);
    if (offset !== opened.size || !safe(after) || after.size !== opened.size ||
        after.ctimeMs !== opened.ctimeMs || after.mtimeMs !== opened.mtimeMs) return invalid();
    checkRoot(root);
    return decodeDeliveryJson(bytes.subarray(0, offset));
  } finally { closeSync(fd); }
}
function readOverlayFile(root: OverlayRoot, name: string): unknown {
  if (name !== CONFIG_FILE && !MARKER_FILE.test(name)) return invalid();
  return readRootFile(root, name, MAX_FILE_BYTES);
}
function readConfig(root: OverlayRoot) {
  return configSchema.parse(readOverlayFile(root, CONFIG_FILE));
}
function validateSelection(agentRegistryDirectory: string, instanceId: string) {
  const root = openOverlayRoot(agentRegistryDirectory);
  try {
    const manifest = readRootFile(root, 'registry.json', MAX_REGISTRY_BYTES);
    const selection = readRootFile(root, 'opencode-observer.json', MAX_REGISTRY_BYTES);
    if (!isAuthorizedOpenCodeAutoSource(manifest, selection, instanceId)) return invalid();
  } finally { closeRoot(root); }
}
function authorizedConfig(root: OverlayRoot, agentRegistryDirectory?: string) {
  const config = readConfig(root);
  if (agentRegistryDirectory !== undefined) validateSelection(agentRegistryDirectory, config.instanceId);
  return config;
}
function enumerateBounded(root: OverlayRoot) {
  checkRoot(root);
  const handle = opendirSync(anchored(root, ''));
  const names: string[] = [];
  let overflow = false;
  try {
    for (let item = handle.readSync(); item !== null; item = handle.readSync()) {
      if (names.length >= MAX_ENTRIES) { overflow = true; break; }
      names.push(item.name);
    }
  } finally { handle.closeSync(); }
  checkRoot(root);
  return { names, overflow };
}
function removeAnchored(root: OverlayRoot, name: string) {
  try { unlinkSync(anchored(root, name)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}
function acquireKernelLockSync(root: OverlayRoot): () => void {
  let lastError: unknown;
  for (let attempt = 0; attempt < LOCK_RETRIES; attempt++) {
    try {
      const lock = acquireDirectoryLock(root.path);
      try {
        checkRoot(root);
        if (!lock.matchesIdentity(fstatSync(root.fd, { bigint: true }))) return invalid();
        lock.assertCurrent();
      } catch (error) {
        try { lock.release(); } catch { /* fail closed */ }
        throw error;
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        let failure: unknown;
        try { checkRoot(root); } catch (error) { failure = error; }
        try { lock.release(); } catch (error) { failure = failure ?? error; }
        if (failure) throw failure;
      };
    } catch (error) {
      lastError = error;
      if ((error as { code?: string } | null)?.code === 'DI_EXCLUSION_BUSY') {
        if (attempt + 1 < LOCK_RETRIES) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_RETRY_MS);
          continue;
        }
      }
      throw error;
    }
  }
  throw lastError ?? invalid();
}
function writeMarkerLocked(root: OverlayRoot, sessionId: string, observedAt: string, now: number): boolean {
  const targetName = `${sessionId}.json`;
  if (!MARKER_FILE.test(targetName)) return invalid();
  const observed = Date.parse(observedAt);
  const age = now - observed;
  if (!Number.isFinite(observed) || !Number.isFinite(age) || !Number.isFinite(now) || age < 0 || age > MCP_USAGE_EVIDENCE_TTL_MS)
    return invalid();
  checkRoot(root);
  const { names, overflow } = enumerateBounded(root);
  const markers = new Map<string, number>();
  for (const name of names) {
    if (name === CONFIG_FILE || name === LEGACY_LOCK_FILE) continue;
    if (TEMP_FILE.test(name)) { removeAnchored(root, name); continue; }
    if (!MARKER_FILE.test(name)) continue;
    try {
      const parsed = markerSchema.parse(readOverlayFile(root, name));
      const at = Date.parse(parsed.observedAt);
      const markerAge = now - at;
      if (!Number.isFinite(markerAge)) return invalid();
      if (markerAge < 0 || markerAge > MCP_USAGE_EVIDENCE_TTL_MS) {
        removeAnchored(root, name);
        continue;
      }
      markers.set(name, at);
    } catch {
      removeAnchored(root, name);
    }
  }
  if (overflow) return invalid();
  const existing = markers.get(targetName);
  if (existing !== undefined) {
    if (existing > observed) return false;
    if (existing === observed) return true;
  }
  const evict = () => {
    const candidates = [...markers.entries()].filter(([name]) => name !== targetName)
      .sort((left, right) => left[1] - right[1] || left[0].localeCompare(right[0]));
    const oldest = candidates[0];
    if (!oldest) return invalid();
    removeAnchored(root, oldest[0]);
    markers.delete(oldest[0]);
  };
  while (markers.size > MAX_MARKERS) evict();
  if (!markers.has(targetName) && markers.size >= MAX_MARKERS) evict();
  if (markers.size > MAX_MARKERS || (markers.size === MAX_MARKERS && !markers.has(targetName))) return invalid();
  const temporaryName = `.tmp-${randomUUID()}`;
  const temporaryPath = anchored(root, temporaryName);
  const targetPath = anchored(root, targetName);
  let created = false;
  try {
    const fd = openSync(temporaryPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    created = true;
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== root.uid || (stat.mode & 0o7777) !== 0o600 || stat.nlink !== 1) return invalid();
      writeFileSync(fd, canonicalDeliveryJson({ schemaVersion: 1, observedAt }));
    } finally { closeSync(fd); }
    checkRoot(root);
    renameSync(temporaryPath, targetPath);
    created = false;
    const written = lstatSync(targetPath);
    if (!written.isFile() || written.isSymbolicLink() || written.uid !== root.uid ||
        (written.mode & 0o7777) !== 0o600 || written.nlink !== 1) return invalid();
    checkRoot(root);
  } finally { if (created) removeAnchored(root, temporaryName); }
  return true;
}
function readFreshMarkers(root: OverlayRoot, now: number): Set<string> {
  if (!Number.isFinite(now)) return invalid();
  checkRoot(root);
  const { names, overflow } = enumerateBounded(root);
  if (overflow) return invalid();
  const markers = names.filter(name => MARKER_FILE.test(name));
  if (markers.length > MAX_MARKERS) return invalid();
  const sessionIds = new Set<string>();
  for (const name of markers) {
    try {
      const parsed = markerSchema.parse(readOverlayFile(root, name));
      const at = Date.parse(parsed.observedAt);
      const age = now - at;
      if (!Number.isFinite(age) || age < 0 || age > MCP_USAGE_EVIDENCE_TTL_MS) continue;
      sessionIds.add(name.slice(0, -'.json'.length));
    } catch { continue; }
  }
  return sessionIds;
}

export function openCodeSessionIdFromMeta(meta: unknown): string | null {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;
  const descriptor = Object.getOwnPropertyDescriptor(meta, 'ai.opencode/sessionID');
  if (!descriptor || !('value' in descriptor)) return null;
  const raw = descriptor.value;
  if (typeof raw !== 'string' || raw.length > 99 || !OPEN_CODE_SESSION_ID.test(raw)) return null;
  return raw;
}

function messageTimestamp(input: unknown): number {
  if (typeof input !== 'string' || !utc.safeParse(input).success) return invalid();
  const timestamp = Date.parse(input);
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) return invalid();
  return timestamp;
}

export function persistOverlayMarker(evidenceDirectory: string, agentRegistryDirectory: string, instanceId: string,
                                     sessionId: string, observedAt: string, clock: () => number = Date.now): boolean {
  let root: OverlayRoot | undefined;
  try {
    const stamp = messageTimestamp(observedAt);
    root = openOverlayRoot(evidenceDirectory);
    const initial = authorizedConfig(root, agentRegistryDirectory);
    if (initial.instanceId !== instanceId) return false;
    const release = acquireKernelLockSync(root);
    try {
      checkRoot(root);
      const current = authorizedConfig(root, agentRegistryDirectory);
      if (current.instanceId !== instanceId) return false;
      const now = clock();
      if (!Number.isFinite(now) || !Number.isSafeInteger(now) || now < 0) return false;
      const age = now - stamp;
      if (age < 0 || age > MCP_USAGE_EVIDENCE_TTL_MS) return false;
      return writeMarkerLocked(root, sessionId, observedAt, now);
    } finally { release(); }
  } catch { return false; }
  finally { if (root) closeRoot(root); }
}

type PendingMarker = { sessionId: string; observedAt: string };
type PendingResponse = { id: number; cycle: number; resolve: (ok: boolean) => void; timer: ReturnType<typeof setTimeout> };
const WORKER_SOURCE = `
const readline = require('node:readline');
const [modulePath, evidenceDirectory, agentRegistryDirectory, instanceId] = process.argv.slice(1);
const { persistOverlayMarker } = require(modulePath);
const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', line => {
  let response = { id: null, ok: false };
  try {
    const job = JSON.parse(line);
    const ok = persistOverlayMarker(evidenceDirectory, agentRegistryDirectory, instanceId,
      job.sessionId, job.observedAt);
    response = { id: job.id, ok: Boolean(ok) };
  } catch { /* Soft failure: keep worker alive for the next job. */ }
  process.stdout.write(JSON.stringify(response) + '\\n');
});
input.on('close', () => process.exit(0));
`;
export class McpUsageWriter {
  private readonly queue: PendingMarker[] = [];
  private readonly idleWaiters: Array<() => void> = [];
  private worker: ChildProcess | undefined;
  private workerCycle = 0;
  private stdoutBuffer = '';
  private pending: PendingResponse | undefined;
  private draining = false;
  private nextId = 0;

  private constructor(private readonly evidenceDirectory: string, private readonly agentRegistryDirectory: string,
                      readonly instanceId: string, private readonly clock: () => number = Date.now) {}

  static open(evidenceDirectory: string | undefined, agentRegistryDirectory: string | undefined,
              clock: () => number = Date.now): McpUsageWriter | null {
    if (!evidenceDirectory || !agentRegistryDirectory) return null;
    try {
      return withOverlayRoot(evidenceDirectory, root => {
        const config = authorizedConfig(root, agentRegistryDirectory);
        return new McpUsageWriter(evidenceDirectory, agentRegistryDirectory, config.instanceId, clock);
      });
    } catch { return null; }
  }

  record(meta: unknown): boolean {
    try {
      const raw = openCodeSessionIdFromMeta(meta);
      if (raw === null) return false;
      const now = this.clock();
      if (!Number.isFinite(now) || !Number.isSafeInteger(now) || now < 0) return false;
      const observedAt = new Date(now).toISOString();
      if (Date.parse(observedAt) !== now) return false;
      if (this.queue.length + (this.pending ? 1 : 0) >= MCP_USAGE_QUEUE_LIMIT) return false;
      this.queue.push({ sessionId: autoOpenCodeSessionKey(this.instanceId, raw), observedAt });
      this.schedule();
      return true;
    } catch { return false; }
  }

  flush(): Promise<void> {
    if (!this.draining && this.queue.length === 0) return Promise.resolve();
    return new Promise(resolveFlush => this.idleWaiters.push(resolveFlush));
  }

  private schedule() {
    if (this.draining) return;
    this.draining = true;
    void this.drain();
  }

  private spawnWorker(cycle: number): ChildProcess | undefined {
    let child: ChildProcess;
    try {
      const loader = __filename.endsWith('.ts') ? ['--import', 'tsx'] : [];
      child = spawn(process.execPath, [...loader, '-e', WORKER_SOURCE,
        __filename, this.evidenceDirectory, this.agentRegistryDirectory, this.instanceId], {
        stdio: ['pipe', 'pipe', 'ignore'],
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LC_ALL: 'C' },
      });
    } catch { return undefined; }
    this.stdoutBuffer = '';
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => {
      if (this.worker !== child || this.workerCycle !== cycle) return;
      this.stdoutBuffer += chunk;
      if (Buffer.byteLength(this.stdoutBuffer, 'utf8') > MAX_WORKER_LINE_BYTES) {
        this.retireWorker(child, cycle, true);
        return;
      }
      const newline = this.stdoutBuffer.indexOf('\n');
      if (newline < 0) return;
      const line = this.stdoutBuffer.slice(0, newline);
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      let value: { id?: unknown; ok?: unknown } | undefined;
      try { value = JSON.parse(line) as { id?: unknown; ok?: unknown }; } catch { value = undefined; }
      const pending = this.pending;
      if (!value || typeof value.id !== 'number' || typeof value.ok !== 'boolean' ||
          !pending || pending.id !== value.id || pending.cycle !== cycle || this.stdoutBuffer.includes('\n')) {
        this.retireWorker(child, cycle, true);
        return;
      }
      this.pending = undefined;
      clearTimeout(pending.timer);
      pending.resolve(value.ok === true);
    });
    child.stdout!.on('error', () => {
      if (this.worker === child && this.workerCycle === cycle) this.retireWorker(child, cycle, true);
    });
    child.stdout!.on('close', () => {
      if (this.worker === child && this.workerCycle === cycle) this.retireWorker(child, cycle, true);
    });
    child.stdin!.on('error', () => {
      if (this.worker === child && this.workerCycle === cycle) this.retireWorker(child, cycle, true);
    });
    child.stdin!.on('close', () => {
      if (this.worker === child && this.workerCycle === cycle) this.retireWorker(child, cycle, true);
    });
    child.on('error', () => {
      if (this.worker === child && this.workerCycle === cycle) this.retireWorker(child, cycle, true);
    });
    child.on('exit', () => {
      if (this.worker === child && this.workerCycle === cycle) this.retireWorker(child, cycle, false);
    });
    return child;
  }

  private retireWorker(child: ChildProcess, cycle: number, kill: boolean) {
    if (this.worker !== child || this.workerCycle !== cycle) return;
    this.worker = undefined;
    this.stdoutBuffer = '';
    const pending = this.pending;
    this.pending = undefined;
    if (pending) {
      clearTimeout(pending.timer);
      pending.resolve(false);
    }
    try { child.stdin?.destroy(); } catch { /* fail closed */ }
    try { child.stdout?.destroy(); } catch { /* fail closed */ }
    if (kill && child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch { /* owned worker already gone */ }
    }
  }

  private sendJob(job: PendingMarker): Promise<boolean> {
    return new Promise(resolve => {
      if (!this.worker) {
        const cycle = ++this.workerCycle;
        this.worker = this.spawnWorker(cycle);
      }
      const worker = this.worker;
      const cycle = this.workerCycle;
      if (!worker) { resolve(false); return; }
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        if (!this.pending || this.pending.id !== id || this.pending.cycle !== cycle ||
            this.worker !== worker || this.workerCycle !== cycle) return;
        this.retireWorker(worker, cycle, true);
      }, MCP_USAGE_WORKER_DEADLINE_MS);
      this.pending = { id, cycle, resolve, timer };
      try {
        worker.stdin!.write(JSON.stringify({ id, sessionId: job.sessionId, observedAt: job.observedAt }) + '\n');
      } catch { this.retireWorker(worker, cycle, true); }
    });
  }

  private async endWorker(): Promise<void> {
    const worker = this.worker;
    this.worker = undefined;
    this.stdoutBuffer = '';
    if (!worker) return;
    const pending = this.pending;
    this.pending = undefined;
    if (pending) {
      clearTimeout(pending.timer);
      pending.resolve(false);
    }
    if (worker.exitCode !== null || worker.signalCode !== null) return;
    try { worker.stdin?.end(); } catch { /* already closed */ }
    worker.unref();
    const stdin = worker.stdin as { unref?: () => void } | null;
    const stdout = worker.stdout as { unref?: () => void } | null;
    try { stdin?.unref?.(); stdout?.unref?.(); } catch { /* best effort */ }
    await new Promise<void>(resolve => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(killTimer);
        clearTimeout(hardTimer);
        resolve();
      };
      const killTimer = setTimeout(() => { try { worker.kill('SIGKILL'); } catch { /* already gone */ } }, 250);
      const hardTimer = setTimeout(finish, 1000);
      worker.once('exit', finish);
      if (worker.exitCode !== null || worker.signalCode !== null) finish();
    });
  }

  private async drain() {
    try {
      while (this.queue.length) {
        const job = this.queue.shift()!;
        await this.sendJob(job);
      }
    } finally {
      await this.endWorker();
      this.draining = false;
      if (this.queue.length) this.schedule();
      else for (const resolveFlush of this.idleWaiters.splice(0)) resolveFlush();
    }
  }
}

export class McpUsageEvidence {
  constructor(private readonly directory: string | undefined,
              private readonly clock: () => number = Date.now,
              private readonly agentRegistryDirectory?: string) {}

  get enabled(): boolean {
    if (!this.directory) return false;
    try { return withOverlayRoot(this.directory, root => Boolean(authorizedConfig(root, this.agentRegistryDirectory))); }
    catch { return false; }
  }

  fresh(): { instanceId: string; sessionIds: Set<string> } | null {
    if (!this.directory) return null;
    try {
      return withOverlayRoot(this.directory, root => {
        const config = authorizedConfig(root, this.agentRegistryDirectory);
        try {
          return { instanceId: config.instanceId, sessionIds: readFreshMarkers(root, this.clock()) };
        } catch {
          return { instanceId: config.instanceId, sessionIds: new Set() };
        }
      });
    } catch { return null; }
  }
}
