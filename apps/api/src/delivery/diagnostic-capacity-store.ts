import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, opendirSync,
  readSync, realpathSync, renameSync, unlinkSync, writeFileSync, type BigIntStats } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { CAPACITY_JOURNAL_CANDIDATE as limit } from './diagnostic-capacity-journal';
import { capacitySelectionDigest, inspectCapacitySeals, prepareCapacitySeal, type CapacityPin } from './diagnostic-capacity-seal';
import { canonicalDeliveryJson, decodeDeliveryJson } from './snapshots';
import { inspectPinnedCapacityState, prepareCapacityAnchor, prepareCapacityPost, type CapacityStateInput } from './diagnostic-capacity-pin';
import type { PinCasRequest, PinCasResult, PinRecord, PinState } from './pin-node';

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
        if (names.length > expected.length) return invalid();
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
  removeOwned(name: string, expected: Buffer, max: number) {
    const path = join(this.dir, name), prior = lstatSync(path, { bigint: true });
    if (!this.read(name, max).equals(expected) || !sameFile(prior, lstatSync(path, { bigint: true }))) invalid();
    this.check(); unlinkSync(path); this.sync();
  }
  replaceOwnedLive(previous: Buffer | null, next: Buffer) {
    if (previous === null) {
      this.publish(LIVE, next, limit.maxBytes); // Genesis must not clobber any existing file.
      this.removeOwned(STAGED, next, limit.maxBytes);
      return;
    }
    const source = join(this.dir, STAGED), target = join(this.dir, LIVE);
    const staged = lstatSync(source, { bigint: true }), old = lstatSync(target, { bigint: true });
    if (!this.read(STAGED, limit.maxBytes).equals(next) || !this.read(LIVE, limit.maxBytes).equals(previous) ||
      !sameFile(staged, lstatSync(source, { bigint: true })) || !sameFile(old, lstatSync(target, { bigint: true }))) invalid();
    this.check();
    renameSync(source, target); // Only our staged file over the exact verified live file, under the exclusive lock.
    this.sync();
    if (!same(identity(staged), identity(lstatSync(target, { bigint: true }))) ||
      !this.read(LIVE, limit.maxBytes).equals(next)) invalid();
  }
  writer<T>(fn: (publishing: () => void, verifyOwnLock: () => void) => T): T {
    this.check();
    const path = join(this.dir, LOCK), fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    let lock: BigIntStats | undefined, dirty = false, success = false;
    try {
      writeFileSync(fd, randomUUID() + '\n'); fsyncSync(fd);
      const s = fstatSync(fd, { bigint: true });
      if (!privateFile(s, 128) || !sameFile(s, lstatSync(path, { bigint: true }))) return invalid();
      lock = s; this.sync();
      const verifyOwnLock = () => {
        this.check();
        if (!sameFile(s, fstatSync(fd, { bigint: true })) || !sameFile(s, lstatSync(path, { bigint: true }))) invalid();
      };
      const result = fn(() => { dirty = true; }, verifyOwnLock);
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

// First-epoch-only offline transition. Exact inventories intentionally do
// not accept legacy journals, a sealed chain, or any pending evidence.
const LIVE = 'live.json', STAGED = 'next-live.json', INTENT = 'transition.json';
const livePinSchema = z.strictObject({ selectionDigest: hash, sequence: z.number().int().min(0).max(1 + limit.maxPosts), head: hash.nullable() })
  .refine(p => (p.sequence === 0) === (p.head === null));
const idSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
const recordSchema = z.strictObject({ installationId: idSchema, role: z.enum(['reader', 'writer']), pin: livePinSchema });
const casSchema = z.strictObject({ applied: z.literal(true), idempotent: z.literal(false), pin: livePinSchema });
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** Trusted in-process adapter boundary; implementation must authenticate
 * against an independently retained pin for the selected installation.
 * No transport, enrollment, credentials, retry or provider requests here.
 * A caller-declared adapter is not proof of external authentication. */
export type CapacityLivePinAdapter = {
  readonly installationId: string;
  readPin(): PinRecord;
  casPin(request: PinCasRequest): PinCasResult;
};
function pinAccess(adapter: CapacityLivePinAdapter, writer: boolean) {
  const installationId = idSchema.parse(adapter.installationId);
  const read = adapter.readPin.bind(adapter), cas = adapter.casPin.bind(adapter);
  return {
    installationId,
    read(): PinState {
      const row = recordSchema.parse(copy(read()));
      if (row.installationId !== installationId || (writer && row.role !== 'writer')) return invalid();
      return row.pin;
    },
    cas(request: PinCasRequest, next: PinState) {
      const response = casSchema.parse(copy(cas(request)));
      if (!same(response.pin, next)) return invalid();
    },
  };
}

function liveState(selection: unknown, live: Buffer): CapacityStateInput {
  return { epochPin: { selectionDigest: capacitySelectionDigest(selection), sequence: 0, head: null },
    records: [], artifacts: [], live };
}
function inspectLive(store: Store, selection: unknown, pin: PinState, names: string[], expected?: Buffer) {
  store.requireNames(names);
  const live = store.read(LIVE, limit.maxBytes);
  if (expected && !live.equals(expected)) return invalid();
  const evidence = inspectPinnedCapacityState(selection, pin, liveState(selection, live));
  store.requireNames(names);
  return { live, evidence };
}

/** No automatic bootstrap or reconciliation: only an exact committed first
 * epoch with no lock or intent. Verify two adapter reads and exact local
 * bytes. A concurrent change can only yield a refusal or a past observation;
 * a read result is not a lease for subsequent writes. */
export function inspectCapacityLive(dir: string, root: string, selectionInput: unknown, adapter: CapacityLivePinAdapter) {
  return open(dir, root, store => {
    const selection = copy(selectionInput), pin = pinAccess(adapter, false);
    store.requireNames([LIVE]);
    const before = pin.read(), first = inspectLive(store, selection, before, [LIVE]);
    if (!same(before, pin.read())) return invalid();
    const verified = inspectLive(store, selection, before, [LIVE], first.live);
    return Object.freeze({ ...verified.evidence, storage: 'private-offline-live' as const,
      localPublicationVerified: true, externalPinAuthenticated: false, pinPersistenceVerified: false });
  });
}

/** Commit one offline anchor or post. No relay send is part of this operation.
 * Intent + next bytes are durable before the one CAS. Any uncertainty after
 * staging retains the lock and whatever evidence exists; even an exact
 * idempotent response is rejected. No cleanup/adoption/replay of old intent.
 * Successful candidate publication is not an operational send grant. */
export function commitCapacityLive(dir: string, root: string, selectionInput: unknown, adapter: CapacityLivePinAdapter,
  kind: 'anchor' | 'post', nextInput: Uint8Array) {
  return open(dir, root, store => {
    if (kind !== 'anchor' && kind !== 'post') return invalid();
    const selection = copy(selectionInput), next = bytes(nextInput), pin = pinAccess(adapter, true);
    return store.writer((publishing, verifyOwnLock) => {
      const names = kind === 'anchor' ? [LOCK] : [LIVE, LOCK];
      store.requireNames(names);
      const before = pin.read();
      const previous = kind === 'anchor' ? null : inspectLive(store, selection, before, names).live;
      const proposal = previous === null
        ? prepareCapacityAnchor(selection, before, liveState(selection, next))
        : prepareCapacityPost(selection, before, liveState(selection, previous), next);
      const intent = Buffer.from(canonicalDeliveryJson({
        schemaVersion: 1, mode: 'offline-capacity-live-intent', state: 'prepared', transition: kind,
        installationId: pin.installationId, previousSha256: previous === null ? null : sha256(previous),
        nextSha256: sha256(next), casRequest: proposal.casRequest,
        relayPostAuthorized: false, automaticReplay: false,
      }), 'utf8');
      verifyOwnLock(); store.requireNames(names);
      publishing();
      store.publish(STAGED, next, limit.maxBytes);
      store.publish(INTENT, intent, descriptorMax);
      const prepared = [...names, STAGED, INTENT];
      const checkPrepared = () => {
        verifyOwnLock(); store.requireNames(prepared);
        if (!store.read(STAGED, limit.maxBytes).equals(next) || !store.read(INTENT, descriptorMax).equals(intent) ||
          (previous !== null && !store.read(LIVE, limit.maxBytes).equals(previous))) return invalid();
        verifyOwnLock();
      };
      // The independent adapter must still see the exact old pin immediately
      // before CAS. Preserve staged evidence even when CAS was not attempted.
      if (!same(before, pin.read())) return invalid();
      checkPrepared();
      pin.cas(proposal.casRequest, proposal.nextPinProposal);
      if (!same(proposal.nextPinProposal, pin.read())) return invalid();
      checkPrepared();
      store.replaceOwnedLive(previous, next);
      const committedNames = [LIVE, INTENT, LOCK];
      inspectLive(store, selection, proposal.nextPinProposal, committedNames, next);
      if (!same(proposal.nextPinProposal, pin.read())) return invalid();
      verifyOwnLock();
      const verified = inspectLive(store, selection, proposal.nextPinProposal, committedNames, next);
      store.removeOwned(INTENT, intent, descriptorMax);
      store.requireNames([LIVE, LOCK]); verifyOwnLock();
      return Object.freeze({ ...verified.evidence, storage: 'private-offline-live' as const, transition: kind,
        localPublicationVerified: true, adapterCasReadbackVerified: true, externalPinAuthenticated: false,
        pinPersistenceVerified: false, relayPostAuthorized: false, executionAuthorized: false,
        automaticReplay: false, automaticActivation: false });
    });
  });
}
