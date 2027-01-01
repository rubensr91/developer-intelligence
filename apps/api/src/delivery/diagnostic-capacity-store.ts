import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, opendirSync,
  readSync, realpathSync, unlinkSync, writeFileSync, type BigIntStats } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { CAPACITY_JOURNAL_CANDIDATE as limit } from './diagnostic-capacity-journal';
import { inspectCapacitySeals, prepareCapacitySeal, type CapacityPin } from './diagnostic-capacity-seal';
import { canonicalDeliveryJson, decodeDeliveryJson } from './snapshots';

const LOCK = 'writer.lock';
const descriptorMax = 2048;
const invalid = (): never => { throw new Error('Offline capacity evidence store blocked; do not reset or replay'); };
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const pinSchema = z.strictObject({ selectionDigest: hash, sequence: z.number().int().min(0).max(limit.retainedEpochs), head: hash.nullable() })
  .refine(p => (p.sequence === 0) === (p.head === null));
const sealName = (n: number) => 'seal-' + String(n).padStart(4, '0') + '.json';
const artifactName = (n: number) => 'artifact-' + String(n).padStart(4, '0') + '.json';
const copy = (v: unknown) => decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(v), 'utf8'));
const same = (a: unknown, b: unknown) => canonicalDeliveryJson(a) === canonicalDeliveryJson(b);
const canonical = (path: string) => {
  if (typeof path !== 'string' || path.length === 0 || path.length > 4096 ||
    [...path].some(c => c.codePointAt(0)! < 32 || c.codePointAt(0) === 127) ||
    !isAbsolute(path) || resolve(path) !== path || realpathSync(path) !== path) return invalid();
};
const inside = (root: string, path: string) => {
  const r = relative(root, path); return r === '' || (!r.startsWith('../') && r !== '..' && !isAbsolute(r));
};
const identity = (s: BigIntStats) => ({ dev: String(s.dev), ino: String(s.ino), uid: String(s.uid) });
const sameFile = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino && a.uid === b.uid &&
  a.mode === b.mode && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
function privateDirectory(s: BigIntStats) {
  return s.isDirectory() && process.getuid !== undefined && s.uid === BigInt(process.getuid()) && (s.mode & 0o7777n) === 0o700n;
}
function privateFile(s: BigIntStats, maximum: number) {
  return s.isFile() && process.getuid !== undefined && s.uid === BigInt(process.getuid()) &&
    (s.mode & 0o7777n) === 0o600n && s.nlink === 1n && s.size > 0n && s.size <= BigInt(maximum);
}
const expectedNames = (pin: CapacityPin, locked: boolean) => [
  ...Array.from({ length: pin.sequence }, (_, i) => [artifactName(i + 1), sealName(i + 1)]).flat(),
  ...(locked ? [LOCK] : []),
];

// Separate candidate storage: the legacy rotation evidence store retains its
// small format and limits. POSIX private directory and fsync/link semantics
// required. The application cannot protect against malicious same-UID writes;
// independent pin authentication and live monotonicity remain separate work.
class Store {
  readonly fd: number;
  readonly id: ReturnType<typeof identity>;
  constructor(readonly dir: string, root: string) {
    canonical(dir); canonical(root);
    if (!lstatSync(root).isDirectory() || inside(root, dir) || inside(dir, root)) invalid();
    const before = lstatSync(dir, { bigint: true });
    if (!privateDirectory(before)) invalid();
    this.id = identity(before);
    this.fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { this.check(); } catch { closeSync(this.fd); invalid(); }
  }
  check() {
    canonical(this.dir);
    const current = lstatSync(this.dir, { bigint: true }), opened = fstatSync(this.fd, { bigint: true });
    if (!privateDirectory(current) || !privateDirectory(opened) ||
      !same(this.id, identity(current)) || !same(this.id, identity(opened))) return invalid();
  }
  close() { closeSync(this.fd); }
  sync() { this.check(); fsyncSync(this.fd); this.check(); }
  requireNames(expected: string[]) {
    this.check();
    const d = opendirSync(this.dir), names: string[] = [];
    try {
      for (let item = d.readSync(); item !== null; item = d.readSync()) {
        names.push(item.name);
        if (names.length > limit.retainedEpochs * 2 + 1) return invalid();
      }
    } finally { d.closeSync(); }
    this.check();
    if (!same(names.sort(), [...expected].sort())) return invalid();
  }
  read(name: string, max: number): Buffer {
    this.check();
    const path = join(this.dir, name), before = lstatSync(path, { bigint: true });
    if (!privateFile(before, max)) return invalid();
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const s = fstatSync(fd, { bigint: true });
      if (!privateFile(s, max) || !sameFile(before, s)) return invalid();
      const bytes = Buffer.alloc(Number(s.size)); let offset = 0;
      while (offset < bytes.length) {
        const n = readSync(fd, bytes, offset, bytes.length - offset, null);
        if (n === 0) return invalid();
        offset += n;
      }
      if (!sameFile(s, fstatSync(fd, { bigint: true })) || !sameFile(s, lstatSync(path, { bigint: true }))) return invalid();
      this.check();
      return bytes;
    } finally { closeSync(fd); }
  }
  publish(name: string, bytes: Buffer, max: number) {
    if (bytes.length === 0 || bytes.length > max) return invalid();
    this.check();
    const temp = join(this.dir, '.pending-' + randomUUID()), target = join(this.dir, name);
    const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      writeFileSync(fd, bytes); fsyncSync(fd);
      const s = fstatSync(fd, { bigint: true });
      if (!privateFile(s, max) || s.size !== BigInt(bytes.length) || !sameFile(s, lstatSync(temp, { bigint: true }))) return invalid();
      this.check();
      linkSync(temp, target); // Atomic no-clobber; existing names are never replaced.
      const linked = fstatSync(fd, { bigint: true });
      if (linked.nlink !== 2n || !sameFile(linked, lstatSync(target, { bigint: true })) ||
        !sameFile(linked, lstatSync(temp, { bigint: true }))) return invalid();
      this.sync();
      if (!sameFile(linked, lstatSync(temp, { bigint: true })) || !sameFile(linked, lstatSync(target, { bigint: true }))) return invalid();
      unlinkSync(temp); this.sync();
      if (!privateFile(fstatSync(fd, { bigint: true }), max) || !this.read(name, max).equals(bytes)) return invalid();
    } finally { closeSync(fd); }
  }
  writer<T>(fn: (publishing: () => void) => T): T {
    this.check();
    const path = join(this.dir, LOCK), fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    let lock: BigIntStats | undefined, dirty = false, success = false;
    try {
      writeFileSync(fd, randomUUID() + '\n'); fsyncSync(fd);
      const s = fstatSync(fd, { bigint: true });
      if (!privateFile(s, 128) || !sameFile(s, lstatSync(path, { bigint: true }))) return invalid();
      lock = s; this.sync();
      const result = fn(() => { dirty = true; });
      success = true;
      return result;
    } finally {
      try {
        // Once any publication could have begun, failed operations preserve
        // their lock and all uncertain evidence. No recovery or replay here.
        if (lock && (success || !dirty)) {
          this.check();
          if (!sameFile(lock, lstatSync(path, { bigint: true }))) invalid();
          unlinkSync(path); this.sync();
        }
      } finally { closeSync(fd); }
    }
  }
}

function readPinned(store: Store, pinInput: unknown, locked: boolean) {
  const pin = pinSchema.parse(copy(pinInput)), expected = expectedNames(pin, locked);
  store.requireNames(expected);
  const records: unknown[] = [], artifacts: Buffer[] = [];
  let total = 0;
  for (let i = 1; i <= pin.sequence; i++) {
    const raw = store.read(sealName(i), descriptorMax);
    const record = decodeDeliveryJson(raw);
    if (!Buffer.from(canonicalDeliveryJson(record), 'utf8').equals(raw)) return invalid();
    const artifact = store.read(artifactName(i), limit.maxBytes);
    total += artifact.length;
    if (total > limit.retainedEpochs * limit.maxBytes) return invalid();
    records.push(record); artifacts.push(artifact);
  }
  store.requireNames(expected);
  return { pin, records, artifacts };
}
function open<T>(dir: string, root: string, fn: (store: Store) => T): T {
  try {
    const store = new Store(dir, root);
    try { return fn(store); } finally { store.close(); }
  } catch { return invalid(); }
}
function bytes(input: Uint8Array) {
  if (!(input instanceof Uint8Array) || input.length === 0 || input.length > limit.maxBytes) return invalid();
  return Buffer.from(input);
}

/** Read-only: an independently supplied pin and live diary are mandatory.
 * A pending lock/file, missing pair, extra pair or mismatching exact bytes
 * blocks inspection. No local discovery of a replacement pin. */
export function inspectCapacityStore(dir: string, root: string, selection: unknown, pinInput: unknown, liveInput: Uint8Array) {
  return open(dir, root, store => {
    const live = bytes(liveInput), pinned = readPinned(store, pinInput, false);
    const result = inspectCapacitySeals(selection, pinned.pin, pinned.records, pinned.artifacts, live);
    store.requireNames(expectedNames(pinned.pin, false));
    return Object.freeze({ ...result, storage: 'private-offline-evidence' as const, pinPersistenceVerified: false });
  });
}

/** Only an existing operator-selected empty directory and an explicit
 * sequence-zero pin can begin a chain. Reopen using the exact current pin.
 * Publish the exact old diary and canonical descriptor, sync and re-read
 * under one exclusive lock. This does not update the independently retained
 * pin, stage the next live diary, or authorize an operational writer. */
export function appendCapacityStore(dir: string, root: string, selectionInput: unknown, pinInput: unknown,
  sourceInput: Uint8Array, stagedNextInput: Uint8Array) {
  return open(dir, root, store => {
    const selection = copy(selectionInput), pin = pinSchema.parse(copy(pinInput));
    const source = bytes(sourceInput), next = bytes(stagedNextInput);
    return store.writer(publishing => {
      const current = readPinned(store, pin, true);
      const proposal = prepareCapacitySeal(selection, current.pin, current.records, current.artifacts, source, next);
      const nextPin = proposal.nextPinProposal, descriptor = Buffer.from(canonicalDeliveryJson(proposal.record), 'utf8');
      publishing();
      store.publish(artifactName(nextPin.sequence), source, limit.maxBytes);
      store.publish(sealName(nextPin.sequence), descriptor, descriptorMax);
      const checked = readPinned(store, nextPin, true);
      const evidence = inspectCapacitySeals(selection, nextPin, checked.records, checked.artifacts, next);
      store.requireNames(expectedNames(nextPin, true));
      return Object.freeze({ ...proposal, nextPinProposal: Object.freeze(nextPin), evidence,
        storage: 'private-offline-evidence' as const, localPublicationVerified: true as const });
    });
  });
}
