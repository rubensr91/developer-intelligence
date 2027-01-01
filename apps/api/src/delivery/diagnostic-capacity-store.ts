import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, opendirSync,
  readSync, realpathSync, renameSync, unlinkSync, writeFileSync, type BigIntStats } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { CAPACITY_JOURNAL_CANDIDATE as limit, decodeCapacityJournal, encodeCapacityJournal } from './diagnostic-capacity-journal';
import { capacitySelectionDigest, inspectCapacitySeals, prepareCapacitySeal, type CapacityPin, type CapacityMigrationEvidence } from './diagnostic-capacity-seal';
import { canonicalDeliveryJson, decodeDeliveryJson } from './snapshots';
import { observeGitHubRelayCapacityHistory, sendCapacityDiagnosticFixture } from './relay-github';
import { diagnosticStatusProjection } from './relay-diagnostics';
import { projectCapacityConversationHistory } from './relay-conversation-history';
import { CAPACITY_HISTORY_CODEC, encodeCapacityConversationHistory, decodeCapacityConversationHistory } from './relay-capacity-history-codec';
import { inspectPinnedCapacityState, prepareCapacityAnchor, prepareCapacityMigrationAnchor, prepareCapacityPost, prepareCapacityRotation, type CapacityStateInput } from './diagnostic-capacity-pin';
import { prepareDiagnosticCapacityMigration } from './diagnostic-rotation-transaction';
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
  replaceOwned(name: string, stagedName: string, previous: Buffer | null, next: Buffer, max: number) {
    if (previous === null) {
      this.publish(name, next, max); // Genesis must not clobber any existing file.
      this.removeOwned(stagedName, next, max);
      return;
    }
    const source = join(this.dir, stagedName), target = join(this.dir, name);
    const staged = lstatSync(source, { bigint: true }), old = lstatSync(target, { bigint: true });
    if (!this.read(stagedName, max).equals(next) || !this.read(name, max).equals(previous) ||
      !sameFile(staged, lstatSync(source, { bigint: true })) || !sameFile(old, lstatSync(target, { bigint: true }))) invalid();
    this.check();
    renameSync(source, target); // Only our staged file over the exact verified live file, under the exclusive lock.
    this.sync();
    if (!same(identity(staged), identity(lstatSync(target, { bigint: true }))) ||
      !this.read(name, max).equals(next)) invalid();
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

function readPinned(store: Store, pinInput: unknown, locked: boolean, extras: string[] = []) {
  const pin = pinSchema.parse(copy(pinInput)), expected = [...expectedNames(pin, locked), ...extras];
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

// Offline joint transition. Exact inventories intentionally do not accept
// legacy journals, rotation-only stores, or abandoned pending evidence.
const LIVE = 'live.json', STAGED = 'next-live.json', INTENT = 'transition.json';
const EPOCH = 'epoch.json', NEXT_EPOCH = 'next-epoch.json', NEXT_SEAL = 'next-seal.json', NEXT_ARTIFACT = 'next-artifact.json';
const livePinSchema = z.strictObject({ selectionDigest: hash, sequence: z.number().int().min(0).max(1 + limit.retainedEpochs * (limit.maxPosts + 1) + limit.maxPosts), head: hash.nullable() })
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

function liveState(selection: unknown, live: Buffer, migration?: CapacityMigrationEvidence): CapacityStateInput {
  return { epochPin: { selectionDigest: capacitySelectionDigest(selection, migration), sequence: 0, head: null },
    records: [], artifacts: [], live, ...(migration === undefined ? {} : { migration }) };
}
const jsonBytes = (v: unknown) => Buffer.from(canonicalDeliveryJson(v), 'utf8');
// Keep the exact legacy storage format and bounds: canonical record plus
// newline, up to 32 records / 64 KiB each / 256 KiB combined. The original
// store (including genesis) is not modified or authenticated by this copy.
const MIGRATION_SOURCE = 'migration-source.json', LEGACY_LIVE = 'legacy-live.json';
const migrationDescriptorMax = 8192, legacyRecordMax = 65536, legacyRecordsMax = 256 * 1024, legacyLiveMax = 16384;
const legacyRecordName = (n: number) => 'legacy-record-' + String(n).padStart(4, '0') + '.json';
const migrationDescriptorSchema = z.strictObject({
  schemaVersion: z.literal(1), mode: z.literal('offline-capacity-migration-source-copy'),
  binding: z.unknown(), source: z.unknown(), liveSha256: hash, recordSha256: z.array(hash).max(32),
});
type MigrationFile = { name: string; bytes: Buffer; max: number };
export type CapacityMigrationSourceBytes = {
  readonly records: readonly Uint8Array[];
  readonly binding: unknown;
  readonly live: Uint8Array;
  readonly source: unknown;
};
function sourceBytes(input: Uint8Array, max: number) {
  if (!(input instanceof Uint8Array) || input.length === 0 || input.length > max) return invalid();
  return Buffer.from(input);
}
function captureMigration(input: CapacityMigrationSourceBytes) {
  if (!Array.isArray(input.records) || input.records.length > 32) return invalid();
  const live = sourceBytes(input.live, legacyLiveMax), records: unknown[] = [], files: MigrationFile[] = [];
  let total = 0;
  for (const raw of input.records) {
    const bytes = sourceBytes(raw, legacyRecordMax); total += bytes.length;
    if (total > legacyRecordsMax) return invalid();
    const record = decodeDeliveryJson(bytes);
    if (!Buffer.from(canonicalDeliveryJson(record) + '\n', 'utf8').equals(bytes)) return invalid();
    records.push(record); files.push({ name: legacyRecordName(records.length), bytes, max: legacyRecordMax });
  }
  const binding = copy(input.binding), source = copy(input.source);
  const projection = prepareDiagnosticCapacityMigration(records, binding, live, source);
  const descriptor = jsonBytes(migrationDescriptorSchema.parse({ schemaVersion: 1, mode: 'offline-capacity-migration-source-copy',
    binding, source, liveSha256: sha256(live), recordSha256: files.map(f => sha256(f.bytes)) }));
  if (descriptor.length > migrationDescriptorMax) return invalid();
  const evidence: CapacityMigrationEvidence = { records, binding, live, source };
  return { evidence, projection, descriptor, files: [
    { name: MIGRATION_SOURCE, bytes: descriptor, max: migrationDescriptorMax },
    { name: LEGACY_LIVE, bytes: live, max: legacyLiveMax }, ...files,
  ] };
}
function readMigration(store: Store) {
  const descriptor = store.read(MIGRATION_SOURCE, migrationDescriptorMax);
  const parsed = migrationDescriptorSchema.parse(decodeDeliveryJson(descriptor));
  if (!jsonBytes(parsed).equals(descriptor)) return invalid();
  let total = 0;
  const records = parsed.recordSha256.map((digest, i) => {
    const raw = store.read(legacyRecordName(i + 1), legacyRecordMax); total += raw.length;
    if (total > legacyRecordsMax || sha256(raw) !== digest) return invalid();
    return raw;
  });
  const live = store.read(LEGACY_LIVE, legacyLiveMax);
  if (sha256(live) !== parsed.liveSha256) return invalid();
  const archive = captureMigration({ records, binding: parsed.binding, live, source: parsed.source });
  if (!archive.descriptor.equals(descriptor)) return invalid();
  return archive;
}
function verifyMigrationFiles(store: Store, archive: ReturnType<typeof captureMigration>) {
  for (const file of archive.files) if (!store.read(file.name, file.max).equals(file.bytes)) return invalid();
}
function epochBytes(store: Store): Buffer | null {
  store.check();
  try { lstatSync(join(store.dir, EPOCH)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return invalid();
  }
  return store.read(EPOCH, descriptorMax);
}
function inspectLive(store: Store, selection: unknown, pin: PinState, extras: string[], expected?: Buffer, migrated = false) {
  const archive = migrated ? readMigration(store) : null, migration = archive?.evidence;
  const ref = epochBytes(store);
  const epoch = ref === null ? { selectionDigest: capacitySelectionDigest(selection, migration), sequence: 0, head: null }
    : pinSchema.parse(decodeDeliveryJson(ref));
  if (ref !== null && (epoch.sequence === 0 || !jsonBytes(epoch).equals(ref))) return invalid();
  const names = [LIVE, ...(ref === null ? [] : [EPOCH]), ...(archive?.files.map(f => f.name) ?? []), ...extras];
  const chain = readPinned(store, epoch, false, names);
  const live = store.read(LIVE, limit.maxBytes);
  if (expected && !live.equals(expected)) return invalid();
  const state: CapacityStateInput = { epochPin: chain.pin, records: chain.records, artifacts: chain.artifacts, live, ...(migration === undefined ? {} : { migration }) };
  const evidence = inspectPinnedCapacityState(selection, pin, state);
  const currentRef = epochBytes(store);
  if (ref === null ? currentRef !== null : currentRef === null || !ref.equals(currentRef)) return invalid();
  if (archive !== null) verifyMigrationFiles(store, archive);
  store.requireNames([...expectedNames(chain.pin, false), ...names]);
  return { live, ref, evidence, state, archive, names: [...expectedNames(chain.pin, false), ...names] };
}

/** No automatic bootstrap or reconciliation: only an exact committed
 * state with no lock or intent. Verify two adapter reads and exact local
 * bytes. A concurrent change can only yield a refusal or a past observation;
 * a read result is not a lease for subsequent writes. */
function inspectJointLive(dir: string, root: string, selectionInput: unknown, adapter: CapacityLivePinAdapter, migrated: boolean) {
  return open(dir, root, store => {
    const selection = copy(selectionInput), pin = pinAccess(adapter, false);
    const before = pin.read(), first = inspectLive(store, selection, before, [], undefined, migrated);
    if (!same(before, pin.read())) return invalid();
    const verified = inspectLive(store, selection, before, [], first.live, migrated);
    return Object.freeze({ ...verified.evidence, storage: 'private-offline-live' as const,
      localPublicationVerified: true, externalPinAuthenticated: false, pinPersistenceVerified: false });
  });
}

export function inspectCapacityLive(dir: string, root: string, selectionInput: unknown, adapter: CapacityLivePinAdapter) {
  return inspectJointLive(dir, root, selectionInput, adapter, false);
}
export function inspectCapacityMigratedLive(dir: string, root: string, selectionInput: unknown, adapter: CapacityLivePinAdapter) {
  return inspectJointLive(dir, root, selectionInput, adapter, true);
}

/** Commit one offline anchor, post or rotation. No relay send is part of this operation.
 * Intent + next bytes are durable before the one CAS. Any uncertainty after
 * staging retains the lock and whatever evidence exists; even an exact
 * idempotent response is rejected. No cleanup/adoption/replay of old intent.
 * Successful candidate publication is not an operational send grant. */
function commitJointLive(dir: string, root: string, selectionInput: unknown, adapter: CapacityLivePinAdapter,
  kind: 'anchor' | 'migration-anchor' | 'post' | 'rotation', nextInput: Uint8Array | null, migrated: boolean,
  migrationInput?: CapacityMigrationSourceBytes, derived?:{
    assertCurrent:()=>void;
    next:(current:NonNullable<ReturnType<typeof inspectLive>>, before:PinState)=>Uint8Array;
  }) {
  return open(dir, root, store => {
    const importing = kind === 'migration-anchor', genesis = kind === 'anchor' || importing;
    if ((!genesis && kind !== 'post' && kind !== 'rotation') ||
      (importing !== (migrationInput !== undefined)) || (importing && (!migrated || nextInput !== null)) ||
      (kind === 'anchor' && migrated) || (!importing && nextInput === null && derived===undefined) ||
      (derived!==undefined&&(kind!=='post'||nextInput!==null))) return invalid();
    const selection = copy(selectionInput), pin = pinAccess(adapter, true);
    const imported = importing ? captureMigration(migrationInput!) : null;
    const supplied = derived===undefined?(imported === null ? bytes(nextInput!) : imported.projection.candidate):null;
    return store.writer((publishing, verifyOwnLock) => {
      if (genesis) store.requireNames([LOCK]);
      const before = pin.read();
      const current = genesis ? null : inspectLive(store, selection, before, [LOCK], undefined, migrated);
      derived?.assertCurrent();
      const next = supplied ?? bytes(derived!.next(current!,before));
      derived?.assertCurrent();
      const archive = imported ?? current?.archive ?? null;
      const names = current?.names ?? [LOCK], previous = current?.live ?? null;
      const rotation = kind === 'rotation' && current !== null
        ? prepareCapacityRotation(selection, before, current.state, next) : null;
      const proposal = rotation ?? (current === null
        ? (imported === null ? prepareCapacityAnchor(selection, before, liveState(selection, next))
          : prepareCapacityMigrationAnchor(selection, before, liveState(selection, next, imported.evidence)))
        : prepareCapacityPost(selection, before, current.state, next));
      const stagedRotation = rotation === null ? [] : [
        { name: NEXT_ARTIFACT, bytes: previous!, max: limit.maxBytes },
        { name: NEXT_SEAL, bytes: jsonBytes(rotation.sealProposal.record), max: descriptorMax },
        { name: NEXT_EPOCH, bytes: jsonBytes(rotation.nextEpochPin), max: descriptorMax },
      ];
      const intent = jsonBytes({
        schemaVersion: 1, mode: 'offline-capacity-live-intent', state: 'prepared', transition: kind,
        installationId: pin.installationId, previousSha256: previous === null ? null : sha256(previous),
        nextSha256: sha256(next), casRequest: proposal.casRequest,
        ...(archive === null ? {} : { migrationSourceSha256: sha256(archive.descriptor) }),
        ...(rotation === null ? {} : { previousEpochSha256: current!.ref === null ? null : sha256(current!.ref),
          nextEpochSha256: sha256(stagedRotation[2].bytes), artifactSha256: sha256(stagedRotation[0].bytes),
          sealSha256: sha256(stagedRotation[1].bytes) }),
        relayPostAuthorized: false, automaticReplay: false,
      });
      derived?.assertCurrent(); verifyOwnLock(); store.requireNames(names);
      publishing();
      // Publish the original source copies before staging or attempting any
      // external CAS. A failure from this point preserves the lock/evidence.
      if (imported !== null) {
        for (const file of imported.files) store.publish(file.name, file.bytes, file.max);
        names.push(...imported.files.map(file => file.name));
        verifyMigrationFiles(store, imported);
      }
      store.publish(STAGED, next, limit.maxBytes);
      for (const stage of stagedRotation) store.publish(stage.name, stage.bytes, stage.max);
      store.publish(INTENT, intent, descriptorMax);
      const pending = [STAGED, ...stagedRotation.map(stage => stage.name), INTENT];
      const checkPrepared = () => {
        verifyOwnLock(); store.requireNames([...names, ...pending]);
        if (!store.read(STAGED, limit.maxBytes).equals(next) || !store.read(INTENT, descriptorMax).equals(intent) ||
          stagedRotation.some(stage => !store.read(stage.name, stage.max).equals(stage.bytes))) return invalid();
        if (archive !== null) verifyMigrationFiles(store, archive);
        // Reverify every byte of the already validated joint commitment,
        // without reparsing the entire historical chain on each readback.
        if (current !== null) {
          if (!store.read(LIVE, limit.maxBytes).equals(current.live) ||
            (current.ref !== null && !store.read(EPOCH, descriptorMax).equals(current.ref))) return invalid();
          for (let i = 0; i < current.state.records.length; i++) {
            if (!store.read(sealName(i + 1), descriptorMax).equals(jsonBytes(current.state.records[i])) ||
              !store.read(artifactName(i + 1), limit.maxBytes).equals(current.state.artifacts[i])) return invalid();
          }
        }
        store.requireNames([...names, ...pending]); verifyOwnLock();
      };
      if (!same(before, pin.read())) return invalid();
      checkPrepared();
      derived?.assertCurrent();
      pin.cas(proposal.casRequest, proposal.nextPinProposal);
      derived?.assertCurrent();
      if (!same(proposal.nextPinProposal, pin.read())) return invalid();
      checkPrepared();
      if (rotation !== null) {
        const n = rotation.nextEpochPin.sequence;
        // The old live bytes are already durable in NEXT_ARTIFACT. Publish
        // immutable pairs without clobber, then replace the exact epoch
        // pointer and live journal. Any interruption leaves the lock/intent.
        store.publish(artifactName(n), stagedRotation[0].bytes, limit.maxBytes);
        store.publish(sealName(n), stagedRotation[1].bytes, descriptorMax);
        store.replaceOwned(EPOCH, NEXT_EPOCH, current!.ref, stagedRotation[2].bytes, descriptorMax);
        store.removeOwned(NEXT_ARTIFACT, stagedRotation[0].bytes, limit.maxBytes);
        store.removeOwned(NEXT_SEAL, stagedRotation[1].bytes, descriptorMax);
      }
      store.replaceOwned(LIVE, STAGED, previous, next, limit.maxBytes);
      inspectLive(store, selection, proposal.nextPinProposal, [INTENT, LOCK], next, migrated);
      if (!same(proposal.nextPinProposal, pin.read())) return invalid();
      verifyOwnLock();
      const verified = inspectLive(store, selection, proposal.nextPinProposal, [INTENT, LOCK], next, migrated);
      derived?.assertCurrent();
      store.removeOwned(INTENT, intent, descriptorMax);
      store.requireNames(verified.names.filter(name => name !== INTENT)); verifyOwnLock();
      return Object.freeze({ ...verified.evidence, storage: 'private-offline-live' as const, transition: kind,
        localPublicationVerified: true, adapterCasReadbackVerified: true, externalPinAuthenticated: false,
        pinPersistenceVerified: false, relayPostAuthorized: false, executionAuthorized: false,
        automaticReplay: false, automaticActivation: false });
    });
  });
}

export function commitCapacityLive(dir: string, root: string, selectionInput: unknown, adapter: CapacityLivePinAdapter,
  kind: 'anchor' | 'post' | 'rotation', nextInput: Uint8Array) {
  if (kind !== 'anchor' && kind !== 'post' && kind !== 'rotation') return invalid();
  return commitJointLive(dir, root, selectionInput, adapter, kind, nextInput, false);
}

/** Import to a new private destination only; never modify the original
 * directory or derive a trusted pin. No recovery, replay or activation. */
export function commitCapacityMigrationAnchor(dir: string, root: string, selectionInput: unknown,
  adapter: CapacityLivePinAdapter, source: CapacityMigrationSourceBytes) {
  return commitJointLive(dir, root, selectionInput, adapter, 'migration-anchor', null, true, source);
}

/** A migrated writer must load the retained archive from disk on every
 * transaction. Callers cannot override it with a new source. */
export function commitCapacityMigratedLive(dir: string, root: string, selectionInput: unknown, adapter: CapacityLivePinAdapter,
  kind: 'post' | 'rotation', nextInput: Uint8Array) {
  if (kind !== 'post' && kind !== 'rotation') return invalid();
  return commitJointLive(dir, root, selectionInput, adapter, kind, nextInput, true);
}

// A separate immutable redacted generation, never a live journal or pointer.
// The caller selects the expected digest/count independently; stored bytes
// are not authenticated provider data or a freshness/authorization grant.
const historyManifest='history-manifest.json';
const historyChunk=(i:number)=>'history-'+String(i).padStart(2,'0')+'.json';
const historyNames=(n:number,locked:boolean)=>[historyManifest,...Array.from({length:n},(_,i)=>historyChunk(i)),...(locked?[LOCK]:[])];
type HistorySelection={manifestSha256:string;chunkCount:number};
const historySelection=z.strictObject({manifestSha256:hash,chunkCount:z.number().int().min(0).max(CAPACITY_HISTORY_CODEC.maxChunks)});
function readHistoryGeneration(store:Store,input:HistorySelection,locked:boolean){
  const selection=historySelection.parse(input),names=historyNames(selection.chunkCount,locked);
  store.requireNames(names);
  const manifest=store.read(historyManifest,CAPACITY_HISTORY_CODEC.maxManifestBytes);
  if(createHash('sha256').update(manifest).digest('hex')!==selection.manifestSha256)return invalid();
  const chunks=Array.from({length:selection.chunkCount},(_,i)=>store.read(historyChunk(i),CAPACITY_HISTORY_CODEC.maxChunkBytes));
  const result=decodeCapacityConversationHistory(manifest,chunks,selection.manifestSha256);
  store.requireNames(names);
  if(!store.read(historyManifest,CAPACITY_HISTORY_CODEC.maxManifestBytes).equals(manifest)||
     chunks.some((chunk,i)=>!store.read(historyChunk(i),CAPACITY_HISTORY_CODEC.maxChunkBytes).equals(chunk)))return invalid();
  return result;
}
export function inspectCapacityHistoryGeneration(dir:string,root:string,selection:HistorySelection){
  return open(dir,root,store=>readHistoryGeneration(store,selection,false));
}

/** Explicit one-shot candidate; no pointer, polling, mailbox POST or recovery.
 * Directory must be new/empty and private, disjoint from the project. Operator
 * selects a separate storage directory, never an existing operational store.
 * A failed publication retains its evidence and lock for manual inspection. */
export async function observeCapacityHistoryGeneration(dir:string,root:string,input:unknown,pem:Uint8Array,
  options:Parameters<typeof observeGitHubRelayCapacityHistory>[2]){
  if(!options||typeof options.assertCurrent!=='function')return invalid();
  const store=new Store(dir,root);
  try{
    const assertCurrent=()=>{options.assertCurrent();store.check();};
    assertCurrent();store.requireNames([]);
    const observed=await observeGitHubRelayCapacityHistory(input,pem,{...options,assertCurrent});
    assertCurrent();
    const projection=projectCapacityConversationHistory(observed.state,observed.checkedAt,observed.ignored);
    const encoded=encodeCapacityConversationHistory(projection);
    const selection={manifestSha256:encoded.manifestSha256,chunkCount:encoded.chunks.length};
    store.writer((publishing,verifyOwnLock)=>{
      const verify=()=>{assertCurrent();verifyOwnLock();};
      verify();store.requireNames([LOCK]);
      publishing();
      for(const [i,chunk] of encoded.chunks.entries()){
        verify();store.publish(historyChunk(i),Buffer.from(chunk),CAPACITY_HISTORY_CODEC.maxChunkBytes);verify();
      }
      verify();store.publish(historyManifest,Buffer.from(encoded.manifest),CAPACITY_HISTORY_CODEC.maxManifestBytes);verify();
      readHistoryGeneration(store,selection,true);verify();
    });
    assertCurrent();
    const history=readHistoryGeneration(store,selection,false);
    assertCurrent();
    return {selection,history,mode:observed.mode,physicalCount:observed.physicalCount,completedAt:observed.completedAt,
      readOnly:true as const,executionAuthorized:false as const,stableSnapshotVerified:false as const};
  }finally{store.close();}
}


// Candidate fixture composition: derive the reservation only from the actual
// pinned live bytes under the existing exclusive writer lock. The helper is
// not wired to a real provider, a pilot, a supervisor, or a startup command.
type CandidateDiagnosticOptions=Omit<Parameters<typeof sendCapacityDiagnosticFixture>[2],'reserve'>;
export async function runCapacityDiagnosticFixture(dir:string,root:string,selectionInput:unknown,adapter:CapacityLivePinAdapter,
  migrated:boolean,config:unknown,pem:Uint8Array,options:CandidateDiagnosticOptions){
  if(typeof migrated!=='boolean'||!options||typeof options.assertCurrent!=='function')return invalid();
  const selection=copy(selectionInput);
  const assertCurrent=options.assertCurrent;
  assertCurrent();
  // Refuse incomplete or locked state before the fixture contacts its wire.
  inspectJointLive(dir,root,selection,adapter,migrated);
  return sendCapacityDiagnosticFixture(config,pem,{...options,assertCurrent,reserve:reservation=>{
    let expected:PinState|undefined, nextBytes:Buffer|undefined;
    commitJointLive(dir,root,selection,adapter,'post',null,migrated,undefined,{
      assertCurrent,
      next:(current,before)=>{
        const state=decodeCapacityJournal(current.live);
        const remaining=Math.min(limit.mailboxComments-reservation.physicalCount,limit.maxPosts-state.posts);
        const elapsed=state.lastPostAt===null?Infinity:Date.parse(reservation.at)-Date.parse(state.lastPostAt);
        if(state.bindingDigest!==reservation.bindingDigest||remaining<=0||elapsed<60000||
          (!reservation.request&&(remaining<=20||elapsed<300000)))return invalid();
        const fingerprint=createHash('sha256').update(JSON.stringify(diagnosticStatusProjection(reservation.report,reservation.expected))).digest('hex');
        if(!reservation.request&&state.lastFingerprint===fingerprint)return invalid();
        const request=reservation.request;
        if(request&&[...state.ancestors,...state.requests].some(r=>r.id===request.id))return invalid();
        // Candidate codec is sized for every max-length reservation/ancestor.
        // Still re-encode at commit, never trust an estimated free-byte count.
        nextBytes=encodeCapacityJournal({...state,posts:state.posts+1,lastPostAt:reservation.at,lastFingerprint:fingerprint,
          requests:request?[...state.requests,request]:state.requests});
        expected=prepareCapacityPost(selection,before,current.state,nextBytes).nextPinProposal;
        return nextBytes;
      },
    });
    if(!expected||!nextBytes)return invalid();
    const pin=pinAccess(adapter,true);
    const verify=()=>{
      assertCurrent();
      open(dir,root,store=>{
        if(!same(expected,pin.read()))return invalid();
        inspectLive(store,selection,expected!,[],nextBytes,migrated);
        if(!same(expected,pin.read()))return invalid();
      });
      assertCurrent();
    };
    verify();
    return verify;
  }});
}
