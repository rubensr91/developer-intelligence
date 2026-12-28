import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, opendirSync,
  readSync, realpathSync, unlinkSync, writeFileSync, type BigIntStats,
} from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { canonicalDeliveryJson, decodeDeliveryJson, deliveryDigest } from './snapshots';
import {
  taskLinkAssociationDigest, taskLinkDeclarationSchema, taskLinkProofSchema,
  type TaskLinkDeclaration, type TaskLinkProof,
} from './task-usage-link';

const GENESIS = 'genesis.json';
const LOCK = 'writer.lock';
const MAX_RECORDS = 512;
const MAX_RECORD_BYTES = 32 * 1024;
const MAX_STORE_BYTES = 512 * 1024;
export const TASK_USAGE_LINK_INVENTORY_LIMITS = Object.freeze({
  records: MAX_RECORDS, recordBytes: MAX_RECORD_BYTES, storeBytes: MAX_STORE_BYTES,
});
const PENDING = /^\.pending-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const utc = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  .refine((value) => Number.isFinite(Date.parse(value)) && new Date(Date.parse(value)).toISOString() === value);
const uint = z.string().regex(/^(0|[1-9][0-9]{0,20})$/);
const directoryIdentity = z.strictObject({ device: uint, inode: uint, uid: uint });
const genesisSchema = z.strictObject({
  schemaVersion: z.literal(1), mode: z.literal('task-usage-link-inventory'),
  storeId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
  directory: directoryIdentity,
});
const conflictReason = z.enum(['source-key', 'source-observation', 'target-task']);
export type TaskUsageLinkConflictReason = z.infer<typeof conflictReason>;
const base = {
  schemaVersion: z.literal(1), sequence: z.number().int().min(1).max(MAX_RECORDS),
  previous: digest.nullable(), at: utc,
};
const declarationRecordSchema = z.strictObject({
  ...base, kind: z.literal('declaration'), associationDigest: digest,
  declaration: taskLinkDeclarationSchema, registryMode: z.literal('external'), digest,
});
const conflictRecordSchema = z.strictObject({
  ...base, kind: z.literal('conflict'), attemptedAssociationDigest: digest,
  attemptedDeclaration: taskLinkDeclarationSchema,
  existingAssociationDigests: z.array(digest).min(1).max(128).refine((items) => new Set(items).size === items.length),
  reasons: z.array(conflictReason).min(1).max(3).refine((items) => new Set(items).size === items.length),
  digest,
});
const revocationRecordSchema = z.strictObject({
  ...base, kind: z.literal('revocation'), targetAssociationDigest: digest, reason: z.literal('operator-revoked'), digest,
});
const recordSchema = z.discriminatedUnion('kind', [declarationRecordSchema, conflictRecordSchema, revocationRecordSchema]);
type DeclarationRecord = z.infer<typeof declarationRecordSchema>;
type ConflictRecord = z.infer<typeof conflictRecordSchema>;
type RevocationRecord = z.infer<typeof revocationRecordSchema>;
type InventoryRecord = z.infer<typeof recordSchema>;

export class TaskUsageLinkInventoryError extends Error {
  constructor(readonly code: 'unavailable' | 'full') {
    super(code === 'full' ? 'Task usage link inventory full' : 'Task usage link inventory unavailable');
    this.name = 'TaskUsageLinkInventoryError';
  }
}

export interface TaskUsageLinkInventoryBoundary {
  readonly schemaVersion: 1;
  readonly readOnly: true;
  readonly bindingApplied: false;
  readonly sourceProvenAssociation: false;
  readonly sourceFreshness: 'not-observed';
  readonly attribution: 'none';
  readonly executionAuthorized: false;
  readonly runUsage: null;
  readonly actorUsage: null;
  readonly crossStreamTotal: null;
}
export interface TaskUsageLinkDeclarationView {
  readonly associationDigest: string;
  readonly declaration: TaskLinkDeclaration;
  readonly registryMode: 'external';
  readonly recordedAt: string;
  readonly recordDigest: string;
  readonly status: 'active' | 'expired' | 'revoked';
  readonly revokedAt: string | null;
}
export interface TaskUsageLinkConflictView {
  readonly sequence: number;
  readonly at: string;
  readonly recordDigest: string;
  readonly attemptedAssociationDigest: string;
  readonly attemptedDeclaration: TaskLinkDeclaration;
  readonly existingAssociationDigests: readonly string[];
  readonly reasons: readonly TaskUsageLinkConflictReason[];
}
export interface TaskUsageLinkRevocationView {
  readonly sequence: number;
  readonly at: string;
  readonly recordDigest: string;
  readonly targetAssociationDigest: string;
  readonly reason: 'operator-revoked';
}
export interface TaskUsageLinkHistoryEntry {
  readonly sequence: number;
  readonly at: string;
  readonly recordDigest: string;
  readonly kind: InventoryRecord['kind'];
  readonly associationDigest?: string;
  readonly targetAssociationDigest?: string;
}
export interface TaskUsageLinkInventoryCounts {
  readonly declarations: number;
  readonly active: number;
  readonly expired: number;
  readonly revoked: number;
  readonly conflicts: number;
  readonly revocations: number;
}
export type TaskUsageLinkInventoryOkView = TaskUsageLinkInventoryBoundary & {
  readonly status: 'ok';
  readonly revision: string | null;
  readonly sequence: number;
  readonly declarations: readonly TaskUsageLinkDeclarationView[];
  readonly conflicts: readonly TaskUsageLinkConflictView[];
  readonly revocations: readonly TaskUsageLinkRevocationView[];
  readonly history: readonly TaskUsageLinkHistoryEntry[];
  readonly counts: TaskUsageLinkInventoryCounts;
};
export type TaskUsageLinkInventoryView = TaskUsageLinkInventoryOkView | (TaskUsageLinkInventoryBoundary & {
  readonly status: 'not-configured' | 'remote-disabled' | 'unavailable';
  readonly revision: null;
  readonly sequence: 0;
  readonly declarations: readonly [];
  readonly conflicts: readonly [];
  readonly revocations: readonly [];
  readonly history: readonly [];
  readonly counts: null;
});
export type TaskUsageLinkConfirmOutcome =
  | { readonly status: 'recorded' | 'unchanged'; readonly associationDigest: string; readonly revision: string }
  | { readonly status: 'rejected'; readonly reason: 'revision-mismatch' | 'revoked' | 'expired' }
  | { readonly status: 'conflict'; readonly reason: 'declaration-conflict'; readonly recorded: boolean;
    readonly existingAssociationDigests: readonly string[]; readonly revision: string | null };
export type TaskUsageLinkRevokeOutcome =
  | { readonly status: 'revoked' | 'unchanged'; readonly associationDigest: string; readonly revision: string }
  | { readonly status: 'rejected'; readonly reason: 'revision-mismatch' | 'unknown' };
export type TaskUsageLinkRebuildAction =
  'copied-clean' | 'ignored-duplicate-pending' | 'completed-pending' | 'completed-genesis-pending';
export interface TaskUsageLinkRebuildResult {
  readonly status: 'rebuilt';
  readonly sourcePreserved: true;
  readonly action: TaskUsageLinkRebuildAction;
  readonly revision: string | null;
  readonly sequence: number;
}

const invalid = (): never => { throw new TaskUsageLinkInventoryError('unavailable'); };
const full = (): never => { throw new TaskUsageLinkInventoryError('full'); };
const inside = (parent: string, child: string) => {
  const rel = relative(parent, child);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
};
const fileName = (n: number) => 'record-' + String(n).padStart(4, '0') + '.json';
const isPending = (name: string) => PENDING.test(name);
const recordPayload = (record: InventoryRecord): unknown => {
  const { digest: _digest, ...payload } = record;
  void _digest;
  return payload;
};
const recordDigest = (payload: unknown): string =>
  deliveryDigest('evidence', { taskUsageLinkInventoryRecord: payload });
const boundary = (): TaskUsageLinkInventoryBoundary => ({
  schemaVersion: 1, readOnly: true, bindingApplied: false, sourceProvenAssociation: false,
  sourceFreshness: 'not-observed', attribution: 'none', executionAuthorized: false,
  runUsage: null, actorUsage: null, crossStreamTotal: null,
});
export function emptyTaskUsageLinkInventoryView(
  status: 'not-configured' | 'remote-disabled' | 'unavailable',
): TaskUsageLinkInventoryView {
  return {
    ...boundary(), status, revision: null, sequence: 0, declarations: [], conflicts: [],
    revocations: [], history: [], counts: null,
  };
}
const validDeclaration = (declaration: TaskLinkDeclaration): boolean =>
  Date.parse(declaration.confirmedAt) <= Date.parse(declaration.expiresAt) &&
  Date.parse(declaration.expiresAt) - Date.parse(declaration.confirmedAt) <= 120_000;
const validDeclarationAt = (declaration: TaskLinkDeclaration, at: string): boolean => {
  const recorded = Date.parse(at);
  return validDeclaration(declaration) && declaration.confirmedAt <= at &&
    recorded - Date.parse(declaration.confirmedAt) <= 120_000 && declaration.expiresAt > at;
};
const same = (a: unknown, b: unknown) => canonicalDeliveryJson(a) === canonicalDeliveryJson(b);

function privateDir(directory: string, projectRoot: string): void {
  try {
    if (typeof projectRoot !== 'string' || !isAbsolute(projectRoot)) invalid();
    const root = realpathSync(projectRoot);
    if (typeof directory !== 'string' || !isAbsolute(directory) || resolve(directory) !== directory ||
      realpathSync(directory) !== directory || inside(root, directory) || inside(directory, root)) invalid();
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || process.getuid === undefined || stat.uid !== process.getuid() ||
      (stat.mode & 0o7777) !== 0o700) invalid();
  } catch { invalid(); }
}
function identity(stat: BigIntStats): z.infer<typeof directoryIdentity> {
  return { device: String(stat.dev), inode: String(stat.ino), uid: String(stat.uid) };
}
function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.uid === b.uid && a.mode === b.mode && a.nlink === b.nlink &&
    a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}
function privateDirectory(stat: BigIntStats): boolean {
  return stat.isDirectory() && process.getuid !== undefined && stat.uid === BigInt(process.getuid()) &&
    (stat.mode & 0o7777n) === 0o700n;
}
function privateFile(stat: BigIntStats, max: number, allowLinked = false): boolean {
  return stat.isFile() && process.getuid !== undefined && stat.uid === BigInt(process.getuid()) &&
    (stat.mode & 0o7777n) === 0o600n && (stat.nlink === 1n || (allowLinked && stat.nlink === 2n)) &&
    stat.size > 0n && stat.size <= BigInt(max);
}
function canonicalDecoded(raw: Buffer): unknown {
  const decoded = decodeDeliveryJson(raw);
  if (!Buffer.from(canonicalDeliveryJson(decoded) + '\n', 'utf8').equals(raw)) invalid();
  return decoded;
}
function parseCanonicalRecord(raw: Buffer): InventoryRecord {
  return recordSchema.parse(canonicalDecoded(raw));
}
function parseCanonicalGenesis(raw: Buffer, directory: z.infer<typeof directoryIdentity>): z.infer<typeof genesisSchema> {
  const genesis = genesisSchema.parse(canonicalDecoded(raw));
  if (!same(genesis.directory, directory)) invalid();
  return genesis;
}
function validateInventoryRecords(records: readonly InventoryRecord[]): void {
  let previous: string | null = null;
  let lastAt: string | null = null;
  for (let index = 0; index < records.length; index++) {
    const record = records[index];
    if (recordDigest(recordPayload(record)) !== record.digest ||
      record.sequence !== index + 1 || record.previous !== previous) invalid();
    if (lastAt !== null && record.at < lastAt) invalid();
    if (record.kind === 'declaration') {
      if (record.registryMode !== 'external' ||
        taskLinkAssociationDigest(record.declaration) !== record.associationDigest ||
        !validDeclarationAt(record.declaration, record.at)) invalid();
    }
    if (record.kind === 'conflict') {
      if (taskLinkAssociationDigest(record.attemptedDeclaration) !== record.attemptedAssociationDigest ||
        !validDeclarationAt(record.attemptedDeclaration, record.at)) invalid();
    }
    previous = record.digest;
    lastAt = record.at;
  }
  const declarations = records.filter((record): record is DeclarationRecord => record.kind === 'declaration');
  const declarationDigests = new Set<string>();
  for (const record of declarations) {
    if (declarationDigests.has(record.associationDigest)) invalid();
    declarationDigests.add(record.associationDigest);
  }
  const revoked = new Map<string, number>();
  for (const record of records) {
    if (record.kind !== 'revocation') continue;
    if (!declarationDigests.has(record.targetAssociationDigest) || revoked.has(record.targetAssociationDigest)) invalid();
    revoked.set(record.targetAssociationDigest, record.sequence);
  }
  for (const record of records) {
    if (record.kind !== 'conflict') continue;
    if (record.existingAssociationDigests.some((item) => !declarationDigests.has(item) ||
      item === record.attemptedAssociationDigest)) invalid();
  }
  for (let i = 0; i < declarations.length; i++) {
    for (let j = i + 1; j < declarations.length; j++) {
      const earlier = declarations[i], later = declarations[j];
      const revokedBefore = (revoked.get(earlier.associationDigest) ?? Number.MAX_SAFE_INTEGER) < later.sequence;
      const expiredAtLater = Date.parse(earlier.declaration.expiresAt) <= Date.parse(later.at);
      if (revokedBefore || expiredAtLater) continue;
      const a = earlier.declaration, b = later.declaration;
      if (a.sourceKey === b.sourceKey || a.sourceObservationDigest === b.sourceObservationDigest ||
        a.targetTaskDigest === b.targetTaskDigest) invalid();
    }
  }
}

class InventoryStore {
  readonly id: z.infer<typeof directoryIdentity>;
  readonly fd: number;
  constructor(private readonly directory: string, private readonly projectRoot: string) {
    privateDir(directory, projectRoot);
    const before = lstatSync(directory, { bigint: true });
    if (!privateDirectory(before)) invalid();
    this.id = identity(before);
    this.fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const current = fstatSync(this.fd, { bigint: true });
      if (!privateDirectory(current) || !sameFile(before, current)) invalid();
    } catch { closeSync(this.fd); invalid(); }
  }
  close(): void { closeSync(this.fd); }
  check(): void {
    privateDir(this.directory, this.projectRoot);
    const current = lstatSync(this.directory, { bigint: true });
    const opened = fstatSync(this.fd, { bigint: true });
    if (!privateDirectory(current) || !privateDirectory(opened) ||
      !same(identity(current), this.id) || !same(identity(opened), this.id)) invalid();
  }
  sync(): void { this.check(); fsyncSync(this.fd); this.check(); }
  names(): string[] {
    this.check();
    const directory = opendirSync(this.directory);
    const names: string[] = [];
    try {
      for (let item = directory.readSync(); item !== null; item = directory.readSync()) {
        names.push(item.name);
        if (names.length > MAX_RECORDS + 4) invalid();
      }
    } finally { directory.closeSync(); }
    this.check();
    return names.sort();
  }
  read(name: string, max: number, allowLinked = false): Buffer {
    this.check();
    const path = join(this.directory, name);
    const before = lstatSync(path, { bigint: true });
    if (!privateFile(before, max, allowLinked)) invalid();
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(fd, { bigint: true });
      if (!privateFile(opened, max, allowLinked) || !sameFile(before, opened)) invalid();
      const bytes = Buffer.alloc(Number(opened.size));
      let offset = 0;
      while (offset < bytes.length) {
        const n = readSync(fd, bytes, offset, bytes.length - offset, null);
        if (n === 0) invalid();
        offset += n;
      }
      const after = fstatSync(fd, { bigint: true });
      if (!sameFile(opened, after) || !sameFile(opened, lstatSync(path, { bigint: true }))) invalid();
      this.check();
      return bytes;
    } finally { closeSync(fd); }
  }
  publish(name: string, content: string, max: number): void {
    const bytes = Buffer.from(content, 'utf8');
    if (bytes.length === 0 || bytes.length > max) invalid();
    this.check();
    const temp = join(this.directory, '.pending-' + randomUUID() + '.json');
    const target = join(this.directory, name);
    const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    let linked = false;
    let succeeded = false;
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
      const stat = fstatSync(fd, { bigint: true });
      if (!privateFile(stat, max) || stat.size !== BigInt(bytes.length) ||
        !sameFile(stat, lstatSync(temp, { bigint: true }))) invalid();
      this.check();
      linkSync(temp, target);
      linked = true;
      const published = lstatSync(target, { bigint: true });
      const current = fstatSync(fd, { bigint: true });
      if (published.nlink !== 2n || current.nlink !== 2n || !sameFile(current, published)) invalid();
      this.sync();
      unlinkSync(temp);
      linked = false;
      this.sync();
      if (!this.read(name, max).equals(bytes)) invalid();
      succeeded = true;
    } finally {
      closeSync(fd);
      if (!succeeded) {
        try { if (!linked) unlinkSync(temp); } catch { /* Already removed or unknown state. */ }
      }
    }
  }
  readState(allowLock: boolean): {
    genesis: z.infer<typeof genesisSchema> | null;
    records: InventoryRecord[];
    totalBytes: number;
  } {
    this.check();
    const names = this.names();
    const lockPresent = names.includes(LOCK);
    if (lockPresent && !allowLock) invalid();
    if (lockPresent) {
      const lock = lstatSync(join(this.directory, LOCK), { bigint: true });
      if (!privateFile(lock, 128)) invalid();
    }
    if (names.some(isPending)) invalid();
    const contentNames = names.filter((name) => name !== LOCK);
    const hasGenesis = contentNames.includes(GENESIS);
    const recordNames = contentNames.filter((name) => name !== GENESIS);
    if (!hasGenesis && recordNames.length) invalid();
    const expected: string[] = [];
    if (hasGenesis) expected.push(GENESIS);
    recordNames.forEach((name, index) => {
      if (name !== fileName(index + 1)) invalid();
      expected.push(name);
    });
    if (lockPresent) expected.push(LOCK);
    if (!same(names, expected.sort())) invalid();

    let genesis: z.infer<typeof genesisSchema> | null = null;
    let totalBytes = 0;
    if (hasGenesis) {
      const raw = this.read(GENESIS, 4096);
      totalBytes += raw.length;
      genesis = parseCanonicalGenesis(raw, this.id);
    }
    const records: InventoryRecord[] = [];
    for (const name of recordNames) {
      const raw = this.read(name, MAX_RECORD_BYTES);
      totalBytes += raw.length;
      if (totalBytes > MAX_STORE_BYTES) invalid();
      records.push(parseCanonicalRecord(raw));
    }
    validateInventoryRecords(records);
    return { genesis, records, totalBytes };
  }
  offlinePlan(): { hasGenesis: boolean; recordRaws: Buffer[]; action: TaskUsageLinkRebuildAction } {
    this.check();
    const names = this.names();
    const lockPresent = names.includes(LOCK);
    if (lockPresent) {
      const lock = lstatSync(join(this.directory, LOCK), { bigint: true });
      if (!privateFile(lock, 128)) invalid();
      this.read(LOCK, 128);
    }
    const pendingNames = names.filter(isPending);
    if (pendingNames.length > 1) invalid();
    const pendingName = pendingNames[0];
    const contentNames = names.filter((name) => name !== LOCK && !isPending(name));
    const hasGenesis = contentNames.includes(GENESIS);
    const recordNames = contentNames.filter((name) => name !== GENESIS);
    if (!hasGenesis && recordNames.length) invalid();
    const expected: string[] = [];
    if (hasGenesis) expected.push(GENESIS);
    recordNames.forEach((name, index) => {
      if (name !== fileName(index + 1)) invalid();
      expected.push(name);
    });
    const allowed = new Set(expected);
    if (lockPresent) allowed.add(LOCK);
    if (pendingName !== undefined) allowed.add(pendingName);
    if (names.length !== allowed.size || names.some((name) => !allowed.has(name))) invalid();

    const stats = new Map<string, BigIntStats>();
    for (const name of expected) {
      const limit = name === GENESIS ? 4096 : MAX_RECORD_BYTES;
      const stat = lstatSync(join(this.directory, name), { bigint: true });
      if (!privateFile(stat, limit, true)) invalid();
      stats.set(name, stat);
    }
    const pendingStat = pendingName === undefined ? null
      : lstatSync(join(this.directory, pendingName), { bigint: true });
    if (pendingStat !== null && !privateFile(pendingStat, MAX_RECORD_BYTES, true)) invalid();
    const linkedPairs = new Set<string>();
    for (const [name, stat] of stats) {
      if (stat.nlink === 1n) continue;
      if (stat.nlink !== 2n || pendingStat === null || pendingStat.nlink !== 2n ||
        pendingStat.dev !== stat.dev || pendingStat.ino !== stat.ino || linkedPairs.size > 0) invalid();
      linkedPairs.add(name);
    }
    if (pendingStat !== null && pendingStat.nlink === 2n && linkedPairs.size !== 1) invalid();

    const genesisRaw = hasGenesis ? this.read(GENESIS, 4096, true) : null;
    const recordRaws = recordNames.map((name) => this.read(name, MAX_RECORD_BYTES, true));
    const existingRecords = recordRaws.map(parseCanonicalRecord);
    validateInventoryRecords(existingRecords);
    if (genesisRaw !== null) parseCanonicalGenesis(genesisRaw, this.id);
    if (pendingName === undefined) {
      return { hasGenesis, recordRaws, action: 'copied-clean' };
    }
    const pendingRaw = this.read(pendingName, MAX_RECORD_BYTES, true);
    const decoded = canonicalDecoded(pendingRaw);
    const pendingGenesis = genesisSchema.safeParse(decoded);
    if (pendingGenesis.success) {
      if (pendingRaw.length > 4096 || !same(pendingGenesis.data.directory, this.id)) invalid();
      if (genesisRaw !== null) {
        if (!genesisRaw.equals(pendingRaw)) invalid();
        return { hasGenesis: true, recordRaws, action: 'ignored-duplicate-pending' };
      }
      if (recordRaws.length > 0) invalid();
      return { hasGenesis: true, recordRaws: [], action: 'completed-genesis-pending' };
    }
    const pendingRecord = parseCanonicalRecord(pendingRaw);
    if (genesisRaw === null) invalid();
    const targetName = fileName(pendingRecord.sequence);
    if (recordNames.includes(targetName)) {
      const targetRaw = recordRaws[recordNames.indexOf(targetName)];
      if (!targetRaw.equals(pendingRaw)) invalid();
      return { hasGenesis: true, recordRaws, action: 'ignored-duplicate-pending' };
    }
    if (pendingRecord.sequence !== existingRecords.length + 1) invalid();
    validateInventoryRecords([...existingRecords, pendingRecord]);
    return { hasGenesis: true, recordRaws: [...recordRaws, pendingRaw], action: 'completed-pending' };
  }
  writer<T>(fn: (publish: (name: string, content: string, max: number) => void) => T): T {
    this.check();
    const lockPath = join(this.directory, LOCK);
    const fd = openSync(lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    let lock: BigIntStats | undefined;
    let dirty = false;
    let success = false;
    try {
      writeFileSync(fd, randomUUID() + '\n');
      fsyncSync(fd);
      const stat = fstatSync(fd, { bigint: true });
      if (!privateFile(stat, 128) || !sameFile(stat, lstatSync(lockPath, { bigint: true }))) invalid();
      lock = stat;
      this.sync();
      const result = fn((name, content, max) => {
        dirty = true;
        this.publish(name, content, max);
      });
      success = true;
      return result;
    } finally {
      try {
        if (lock && (success || !dirty)) {
          this.check();
          if (!sameFile(lock, lstatSync(lockPath, { bigint: true }))) invalid();
          unlinkSync(lockPath);
          this.sync();
        }
      } finally { closeSync(fd); }
    }
  }
}

function open<T>(directory: string, projectRoot: string, fn: (store: InventoryStore) => T): T {
  try {
    const store = new InventoryStore(directory, projectRoot);
    try { return fn(store); } finally { store.close(); }
  } catch (error) {
    if (error instanceof TaskUsageLinkInventoryError) throw error;
    return invalid();
  }
}
function viewFrom(records: readonly InventoryRecord[], now: string): TaskUsageLinkInventoryOkView {
  const nowValue = utc.parse(now);
  const revocations = records.filter((record): record is RevocationRecord => record.kind === 'revocation');
  const revokedAt = new Map<string, string>();
  for (const revocation of revocations) revokedAt.set(revocation.targetAssociationDigest, revocation.at);
  const declarations: TaskUsageLinkDeclarationView[] = records.filter((record): record is DeclarationRecord =>
    record.kind === 'declaration').map((record) => {
    const revoked = revokedAt.has(record.associationDigest);
    const expired = !revoked && Date.parse(record.declaration.expiresAt) <= Date.parse(nowValue);
    return {
      associationDigest: record.associationDigest, declaration: record.declaration,
      registryMode: record.registryMode, recordedAt: record.at, recordDigest: record.digest,
      status: revoked ? 'revoked' : expired ? 'expired' : 'active',
      revokedAt: revokedAt.get(record.associationDigest) ?? null,
    };
  });
  const conflicts: TaskUsageLinkConflictView[] = records.filter((record): record is ConflictRecord =>
    record.kind === 'conflict').map((record) => ({
    sequence: record.sequence, at: record.at, recordDigest: record.digest,
    attemptedAssociationDigest: record.attemptedAssociationDigest,
    attemptedDeclaration: record.attemptedDeclaration,
    existingAssociationDigests: [...record.existingAssociationDigests],
    reasons: [...record.reasons],
  }));
  const revocationsView: TaskUsageLinkRevocationView[] = revocations.map((record) => ({
    sequence: record.sequence, at: record.at, recordDigest: record.digest,
    targetAssociationDigest: record.targetAssociationDigest, reason: record.reason,
  }));
  const history: TaskUsageLinkHistoryEntry[] = records.map((record) => ({
    sequence: record.sequence, at: record.at, recordDigest: record.digest, kind: record.kind,
    ...(record.kind === 'declaration' ? { associationDigest: record.associationDigest } : {}),
    ...(record.kind === 'revocation' ? { targetAssociationDigest: record.targetAssociationDigest } : {}),
    ...(record.kind === 'conflict' ? { associationDigest: record.attemptedAssociationDigest } : {}),
  }));
  const active = declarations.filter((declaration) => declaration.status === 'active').length;
  const expired = declarations.filter((declaration) => declaration.status === 'expired').length;
  const revoked = declarations.filter((declaration) => declaration.status === 'revoked').length;
  return {
    ...boundary(), status: 'ok' as const, revision: records.at(-1)?.digest ?? null, sequence: records.length,
    declarations, conflicts, revocations: revocationsView, history,
    counts: {
      declarations: declarations.length, active, expired, revoked,
      conflicts: conflicts.length, revocations: revocationsView.length,
    },
  };
}

/** Read-only inspection. Unknown files, stale locks, broken chains or invalid permissions fail closed. */
export function readTaskUsageLinkInventory(
  directory: string | undefined, projectRoot: string, now: string,
): TaskUsageLinkInventoryView {
  if (directory === undefined) return emptyTaskUsageLinkInventoryView('not-configured');
  try {
    utc.parse(now);
    return open(directory, projectRoot, (store) => viewFrom(store.readState(false).records, now));
  } catch { return emptyTaskUsageLinkInventoryView('unavailable'); }
}

export interface TaskUsageLinkTransaction {
  readonly view: TaskUsageLinkInventoryOkView;
  readonly now: string;
  confirm(expectedRevision: string | null, associationDigest: string,
    declaration: TaskLinkDeclaration): TaskUsageLinkConfirmOutcome;
  revoke(expectedRevision: string | null, associationDigest: string): TaskUsageLinkRevokeOutcome;
}

/**
 * Local operator mutation under an exclusive lock. It only persists explicit
 * operator declarations without fixtures; callers must authenticate the
 * action and verify current evidence before calling confirm.
 */
export function withTaskUsageLinkInventory<T>(
  directory: string, projectRoot: string, now: string,
  fn: (transaction: TaskUsageLinkTransaction) => T,
): T {
  const time = utc.parse(now);
  return open(directory, projectRoot, (store) => store.writer((publish) => {
    let state = store.readState(true);
    const lastAt = state.records.at(-1)?.at;
    if (lastAt !== undefined && time < lastAt) invalid();
    const currentView = viewFrom(state.records, time);
    const nextBase = () => ({
      schemaVersion: 1 as const, sequence: state.records.length + 1,
      previous: state.records.at(-1)?.digest ?? null, at: time,
    });
    const write = (record: InventoryRecord): void => {
      if (state.records.length >= MAX_RECORDS) full();
      const content = canonicalDeliveryJson(record) + '\n';
      const bytes = Buffer.byteLength(content, 'utf8');
      let genesisContent: string | null = null;
      let genesisBytes = 0;
      if (!state.genesis) {
        const genesis = genesisSchema.parse({
          schemaVersion: 1, mode: 'task-usage-link-inventory', storeId: randomUUID(), directory: store.id,
        });
        genesisContent = canonicalDeliveryJson(genesis) + '\n';
        genesisBytes = Buffer.byteLength(genesisContent, 'utf8');
        if (genesisBytes > 4096) invalid();
      }
      if (bytes > MAX_RECORD_BYTES || state.totalBytes + genesisBytes + bytes > MAX_STORE_BYTES) full();
      if (genesisContent !== null) publish(GENESIS, genesisContent, 4096);
      publish(fileName(record.sequence), content, MAX_RECORD_BYTES);
      state = store.readState(true);
      if (state.records.at(-1)?.digest !== record.digest) invalid();
    };

    const confirm = (expectedRevision: string | null, associationDigest: string,
      declaration: TaskLinkDeclaration): TaskUsageLinkConfirmOutcome => {
      const parsed = taskLinkDeclarationSchema.parse(declaration);
      void digest.parse(associationDigest);
      if (taskLinkAssociationDigest(parsed) !== associationDigest || !validDeclaration(parsed)) invalid();
      if ((currentView.revision ?? null) !== expectedRevision) {
        return { status: 'rejected', reason: 'revision-mismatch' };
      }
      const exact = currentView.declarations.find((item) => item.associationDigest === associationDigest);
      if (exact) {
        if (exact.status === 'revoked') return { status: 'rejected', reason: 'revoked' };
        if (exact.status === 'expired') return { status: 'rejected', reason: 'expired' };
        return { status: 'unchanged', associationDigest, revision: currentView.revision! };
      }
      if (parsed.confirmedAt > time) invalid();
      if (!validDeclarationAt(parsed, time)) return { status: 'rejected', reason: 'expired' };
      const active = currentView.declarations.filter((item) => item.status === 'active');
      const existing = new Set<string>();
      const reasons = new Set<TaskUsageLinkConflictReason>();
      for (const item of active) {
        const other = item.declaration;
        if (other.sourceKey === parsed.sourceKey) {
          reasons.add('source-key'); existing.add(item.associationDigest);
        }
        if (other.sourceObservationDigest === parsed.sourceObservationDigest) {
          reasons.add('source-observation'); existing.add(item.associationDigest);
        }
        if (other.targetTaskDigest === parsed.targetTaskDigest) {
          reasons.add('target-task'); existing.add(item.associationDigest);
        }
      }
      if (existing.size > 0) {
        const existingAssociationDigests = [...existing].sort();
        const sortedReasons = [...reasons].sort();
        const prior = currentView.conflicts.find((conflict) =>
          conflict.attemptedAssociationDigest === associationDigest &&
          same(conflict.existingAssociationDigests, existingAssociationDigests) &&
          same(conflict.reasons, sortedReasons));
        if (!prior) {
          const payload = {
            ...nextBase(), kind: 'conflict' as const, attemptedAssociationDigest: associationDigest,
            attemptedDeclaration: parsed, existingAssociationDigests, reasons: sortedReasons,
          };
          const record = conflictRecordSchema.parse({ ...payload, digest: recordDigest(payload) });
          write(record);
        }
        return { status: 'conflict', reason: 'declaration-conflict', recorded: !prior,
          existingAssociationDigests, revision: state.records.at(-1)?.digest ?? currentView.revision };
      }
      const payload = {
        ...nextBase(), kind: 'declaration' as const, associationDigest,
        declaration: parsed, registryMode: 'external' as const,
      };
      const record = declarationRecordSchema.parse({ ...payload, digest: recordDigest(payload) });
      write(record);
      return { status: 'recorded', associationDigest, revision: record.digest };
    };

    const revoke = (expectedRevision: string | null, associationDigest: string): TaskUsageLinkRevokeOutcome => {
      void digest.parse(associationDigest);
      if ((currentView.revision ?? null) !== expectedRevision) {
        return { status: 'rejected', reason: 'revision-mismatch' };
      }
      const target = currentView.declarations.find((item) => item.associationDigest === associationDigest);
      if (!target) return { status: 'rejected', reason: 'unknown' };
      if (target.status === 'revoked') return { status: 'unchanged', associationDigest, revision: currentView.revision! };
      const payload = {
        ...nextBase(), kind: 'revocation' as const,
        targetAssociationDigest: associationDigest, reason: 'operator-revoked' as const,
      };
      const record = revocationRecordSchema.parse({ ...payload, digest: recordDigest(payload) });
      write(record);
      return { status: 'revoked', associationDigest, revision: record.digest };
    };

    return fn({ view: currentView, now: time, confirm, revoke });
  }));
}

/**
 * Offline-only reconstruction. It reads a private source directory without
 * modifying it (lock, pending and historical files remain untouched as
 * evidence) and writes a validated clean copy into a new empty private
 * destination. It never deletes data, never removes locks and never attempts
 * to prove whether another process is alive; the operator must stop writers
 * explicitly before using it.
 */
export function rebuildTaskUsageLinkInventory(
  sourceDirectory: string, destinationDirectory: string, projectRoot: string, confirmation: unknown,
): TaskUsageLinkRebuildResult {
  if (confirmation !== 'rebuild-task-usage-link-offline') invalid();
  privateDir(sourceDirectory, projectRoot);
  privateDir(destinationDirectory, projectRoot);
  if (inside(sourceDirectory, destinationDirectory) || inside(destinationDirectory, sourceDirectory)) invalid();
  const plan = open(sourceDirectory, projectRoot, (store) => store.offlinePlan());
  const written = open(destinationDirectory, projectRoot, (store) => {
    if (store.names().length !== 0) invalid();
    if (plan.hasGenesis || plan.recordRaws.length > 0) {
      store.writer((publish) => {
        // The destination is a new inventory identity; historical records keep
        // their exact bytes and chain while genesis binds to the new directory.
        if (plan.hasGenesis) {
          const genesis = genesisSchema.parse({
            schemaVersion: 1, mode: 'task-usage-link-inventory', storeId: randomUUID(), directory: store.id,
          });
          publish(GENESIS, canonicalDeliveryJson(genesis) + '\n', 4096);
        }
        plan.recordRaws.forEach((raw, index) => {
          publish(fileName(index + 1), raw.toString('utf8'), MAX_RECORD_BYTES);
        });
      });
    }
    const state = store.readState(false);
    return { revision: state.records.at(-1)?.digest ?? null, sequence: state.records.length };
  });
  return {
    status: 'rebuilt', sourcePreserved: true, action: plan.action,
    revision: written.revision, sequence: written.sequence,
  };
}

/** Safe lookup for a measurement consumer: exact proof equality only, never inferred or partial matching. */
export function declaredTaskLinkStatus(view: TaskUsageLinkInventoryView, proofInput: unknown):
  { status: 'none' | 'declared' | 'expired' | 'revoked'; associationDigest: string | null } {
  if (view.status !== 'ok') return { status: 'none', associationDigest: null };
  let proof: TaskLinkProof;
  const direct = taskLinkProofSchema.safeParse(proofInput);
  if (direct.success) proof = direct.data;
  else {
    const declaration = taskLinkDeclarationSchema.parse(proofInput);
    proof = {
      selectionDigest: declaration.selectionDigest, sourceKey: declaration.sourceKey,
      sourceObservationDigest: declaration.sourceObservationDigest,
      targetTaskDigest: declaration.targetTaskDigest,
      sourceEvidenceDigest: declaration.sourceEvidenceDigest,
      targetEvidenceDigest: declaration.targetEvidenceDigest,
    };
  }
  const matches = view.declarations.filter((item) =>
    item.declaration.selectionDigest === proof.selectionDigest &&
    item.declaration.sourceKey === proof.sourceKey &&
    item.declaration.sourceObservationDigest === proof.sourceObservationDigest &&
    item.declaration.targetTaskDigest === proof.targetTaskDigest &&
    item.declaration.sourceEvidenceDigest === proof.sourceEvidenceDigest &&
    item.declaration.targetEvidenceDigest === proof.targetEvidenceDigest);
  const active = matches.find((item) => item.status === 'active');
  if (active) return { status: 'declared', associationDigest: active.associationDigest };
  const revoked = matches.find((item) => item.status === 'revoked');
  if (revoked) return { status: 'revoked', associationDigest: revoked.associationDigest };
  const expired = matches.find((item) => item.status === 'expired');
  if (expired) return { status: 'expired', associationDigest: expired.associationDigest };
  return { status: 'none', associationDigest: null };
}
