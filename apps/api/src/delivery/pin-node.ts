import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync,
  realpathSync, writeSync, type BigIntStats,
} from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { decodeDeliveryJson } from './snapshots';

export const PIN_NODE_ROLES = ['reader', 'writer'] as const;
export type PinNodeRole = typeof PIN_NODE_ROLES[number];

export const PIN_NODE_MAX_SEQUENCE = 1_000_000;
export const PIN_NODE_MAX_BODY_BYTES = 4096;
export const PIN_NODE_DB_FILENAME = 'pin-node.sqlite3';
export const PIN_NODE_DEFAULT_HOST = '127.0.0.1';
export const PIN_NODE_DEFAULT_PORT = 8787;
export const PIN_NODE_BUSY_TIMEOUT_MS = 250;

export type PinNodeErrorCode =
  | 'invalid-input'
  | 'payload-too-large'
  | 'not-found'
  | 'already-enrolled'
  | 'unauthenticated'
  | 'revoked'
  | 'forbidden'
  | 'conflict'
  | 'storage';

export class PinNodeError extends Error {
  constructor(
    readonly code: PinNodeErrorCode,
    readonly reason?: string,
    readonly current?: PinState,
  ) {
    super(code);
    this.name = 'PinNodeError';
  }
}

export type PinState = {
  readonly selectionDigest: string;
  readonly sequence: number;
  readonly head: string | null;
};

export type PinRecord = {
  readonly installationId: string;
  readonly role: PinNodeRole;
  readonly pin: PinState;
};

export type AuditRecord = {
  readonly auditId: number;
  readonly installationId: string;
  readonly event: 'enroll' | 'revoke' | 'pin.cas';
  readonly previousSequence: number | null;
  readonly previousHead: string | null;
  readonly nextSequence: number | null;
  readonly nextHead: string | null;
  readonly selectionDigest: string | null;
  readonly createdAt: string;
};

const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const installationIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
const credentialSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const credentialsFileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  installationId: installationIdSchema,
  role: z.enum(PIN_NODE_ROLES),
  credential: credentialSchema,
});
export type PinNodeCredentialFile = z.infer<typeof credentialsFileSchema>;
const selectionDigestSchema = digestSchema;

export const PinCasRequestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  expected: z.strictObject({
    sequence: z.number().int().min(0).max(PIN_NODE_MAX_SEQUENCE),
    head: digestSchema.nullable(),
  }),
  selectionDigest: selectionDigestSchema,
  next: z.strictObject({
    sequence: z.number().int().min(1).max(PIN_NODE_MAX_SEQUENCE),
    head: digestSchema,
  }),
}).refine(value => (value.expected.sequence === 0) === (value.expected.head === null), {
  message: 'expected sequence/head mismatch',
});

export type PinCasRequest = z.infer<typeof PinCasRequestSchema>;

export type PinCasResult = {
  readonly applied: boolean;
  readonly idempotent: boolean;
  readonly pin: PinState;
};

export type EnrollInput = {
  readonly installationId: string;
  readonly role: PinNodeRole;
  readonly selectionDigest: string;
};

export type GrantReaderInput = {
  readonly installationId: string;
};

const sha256Hex = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
const currentUid = (): number => {
  const uid = process.getuid?.();
  if (uid === undefined) throw new PinNodeError('storage');
  return uid;
};
const assertNoControl = (value: string, max = 4096): void => {
  if (typeof value !== 'string' || value.length === 0 || value.length > max ||
    [...value].some(char => char.codePointAt(0)! < 32 || char.codePointAt(0) === 127)) {
    throw new PinNodeError('invalid-input');
  }
};

export function resolveInstallationStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_STATE_HOME;
  const home = env.HOME;
  let base: string;
  if (typeof xdg === 'string' && xdg.length > 0) {
    assertNoControl(xdg);
    if (!isAbsolute(xdg)) throw new PinNodeError('invalid-input');
    base = resolve(xdg);
  } else {
    if (typeof home !== 'string' || home.length === 0) throw new PinNodeError('invalid-input');
    assertNoControl(home);
    if (!isAbsolute(home)) throw new PinNodeError('invalid-input');
    base = resolve(join(home, '.local', 'state'));
  }
  const dir = resolve(base, 'di-pin-node');
  if (!isAbsolute(dir)) throw new PinNodeError('invalid-input');
  return dir;
}

type FileIdentity = { dev: bigint; ino: bigint; uid: bigint; mode: bigint };
const identityOf = (stat: BigIntStats): FileIdentity => ({
  dev: stat.dev, ino: stat.ino, uid: stat.uid, mode: stat.mode & 0o7777n,
});
const sameIdentity = (a: FileIdentity, b: FileIdentity): boolean =>
  a.dev === b.dev && a.ino === b.ino && a.uid === b.uid && a.mode === b.mode;
const sameNode = (a: FileIdentity, b: FileIdentity): boolean =>
  a.dev === b.dev && a.ino === b.ino && a.uid === b.uid;

function assertTrustedDirectoryStat(stat: BigIntStats): void {
  const uid = BigInt(currentUid());
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new PinNodeError('storage');
  if (stat.uid !== uid && stat.uid !== 0n) throw new PinNodeError('storage');
  const rootSticky = stat.uid === 0n && (stat.mode & 0o1000n) !== 0n;
  if (!rootSticky && (stat.mode & 0o022n) !== 0n) throw new PinNodeError('storage');
}

function assertTrustedDirectoryChain(path: string): void {
  assertNoControl(path);
  if (!isAbsolute(path) || resolve(path) !== path) throw new PinNodeError('storage');
  let current = '/';
  try {
    assertTrustedDirectoryStat(lstatSync(current, { bigint: true }));
  } catch (error) {
    if (error instanceof PinNodeError) throw error;
    throw new PinNodeError('storage');
  }
  for (const part of path.split('/').filter(Boolean)) {
    current = current === '/' ? `/${part}` : `${current}/${part}`;
    let stat: BigIntStats;
    try { stat = lstatSync(current, { bigint: true }); }
    catch { throw new PinNodeError('storage'); }
    assertTrustedDirectoryStat(stat);
  }
}

function assertPrivateDir(path: string): void {
  try { assertTrustedDirectoryChain(path); }
  catch (error) {
    if (error instanceof PinNodeError) throw error;
    throw new PinNodeError('storage');
  }
  let stat: BigIntStats;
  try { stat = lstatSync(path, { bigint: true }); }
  catch { throw new PinNodeError('storage'); }
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== BigInt(currentUid()) ||
    (stat.mode & 0o7777n) !== 0o700n) throw new PinNodeError('storage');
  try {
    if (realpathSync(path) !== path) throw new PinNodeError('storage');
  } catch (error) {
    if (error instanceof PinNodeError) throw error;
    throw new PinNodeError('storage');
  }
}

export function ensurePrivateStateDir(path: string): string {
  assertNoControl(path);
  if (!isAbsolute(path) || resolve(path) !== path) throw new PinNodeError('invalid-input');
  const uid = BigInt(currentUid());
  let rootStat: BigIntStats;
  try { rootStat = lstatSync('/', { bigint: true }); }
  catch { throw new PinNodeError('storage'); }
  assertTrustedDirectoryStat(rootStat);
  let current = '/';
  for (const part of path.split('/').filter(Boolean)) {
    let parentStat: BigIntStats;
    try { parentStat = lstatSync(current, { bigint: true }); }
    catch { throw new PinNodeError('storage'); }
    assertTrustedDirectoryStat(parentStat);
    const next = current === '/' ? `/${part}` : `${current}/${part}`;
    let nextStat: BigIntStats | null = null;
    try { nextStat = lstatSync(next, { bigint: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new PinNodeError('storage');
    }
    if (nextStat === null) {
      const rootSticky = parentStat.uid === 0n && (parentStat.mode & 0o1000n) !== 0n;
      if (parentStat.uid !== uid && !rootSticky) throw new PinNodeError('storage');
      try { mkdirSync(next, { mode: 0o700 }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw new PinNodeError('storage');
        }
      }
      try { nextStat = lstatSync(next, { bigint: true }); }
      catch { throw new PinNodeError('storage'); }
    }
    assertTrustedDirectoryStat(nextStat);
    current = next;
  }
  assertPrivateDir(path);
  return path;
}

function openVerifiedDirectory(path: string, expected: FileIdentity): number {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); }
  catch { throw new PinNodeError('storage'); }
  try {
    const opened = fstatSync(fd, { bigint: true });
    const linked = lstatSync(path, { bigint: true });
    if (!opened.isDirectory() || opened.isSymbolicLink() ||
      !sameIdentity(identityOf(opened), expected) ||
      !sameIdentity(identityOf(linked), expected)) {
      throw new PinNodeError('storage');
    }
    return fd;
  } catch (error) {
    try { closeSync(fd); } catch { /* close best effort */ }
    if (error instanceof PinNodeError) throw error;
    throw new PinNodeError('storage');
  }
}

function fsyncVerifiedDirectory(path: string, expected: FileIdentity): void {
  const fd = openVerifiedDirectory(path, expected);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function privateDatabaseStat(path: string): BigIntStats {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== BigInt(currentUid()) ||
    (stat.mode & 0o7777n) !== 0o600n || stat.nlink !== 1n) {
    throw new PinNodeError('storage');
  }
  return stat;
}

export function generateInstallationCredential(): string {
  return randomBytes(32).toString('base64url');
}

export function credentialDigest(credential: string): string {
  return sha256Hex(credential);
}

function validateInput(input: EnrollInput): void {
  if (!installationIdSchema.safeParse(input.installationId).success ||
    !PIN_NODE_ROLES.includes(input.role) ||
    !selectionDigestSchema.safeParse(input.selectionDigest).success) {
    throw new PinNodeError('invalid-input');
  }
}

type InstallationRow = {
  installation_id: string;
  role: string;
  credential_digest: string;
  selection_digest: string;
  sequence: number;
  head: string | null;
  revoked_at: string | null;
  credential_kind: 'installation' | 'grant';
};
type InstallationRowRaw = Omit<InstallationRow, 'credential_kind'>;
type GrantRowRaw = Omit<InstallationRow, 'credential_kind'> & { grant_revoked_at: string | null };

const rowPin = (row: Pick<InstallationRow, 'selection_digest' | 'sequence' | 'head'>): PinState => ({
  selectionDigest: row.selection_digest,
  sequence: Number(row.sequence),
  head: row.head,
});

export class PinNodeStore {
  readonly stateDir: string;
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly dbIdentity: FileIdentity;
  private readonly dirIdentity: FileIdentity;
  private closed = false;
  private storageFailed = false;

  constructor(stateDir: string) {
    this.stateDir = ensurePrivateStateDir(stateDir);
    let dirStat: BigIntStats;
    try { dirStat = lstatSync(this.stateDir, { bigint: true }); }
    catch { throw new PinNodeError('storage'); }
    this.dirIdentity = identityOf(dirStat);
    this.dbPath = join(this.stateDir, PIN_NODE_DB_FILENAME);
    let existingStat: BigIntStats | null = null;
    try { existingStat = privateDatabaseStat(this.dbPath); }
    catch (error) {
      if (error instanceof PinNodeError) throw error;
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new PinNodeError('storage');
    }
    let db: DatabaseSync | undefined;
    let identity: FileIdentity | undefined;
    try {
      // Let SQLite create the database under the already validated 0700 state
      // directory. A temporary umask keeps a freshly created file 0600 from
      // the first byte, without holding or closing an independent descriptor
      // on the SQLite file (which could release POSIX locks of other
      // connections in this process).
      const previousUmask = process.umask(0o077);
      try {
        db = new DatabaseSync(this.dbPath, { enableForeignKeyConstraints: true });
      } finally {
        process.umask(previousUmask);
      }
      let opened: BigIntStats;
      try { opened = privateDatabaseStat(this.dbPath); }
      catch (error) {
        if (error instanceof PinNodeError) throw error;
        throw new PinNodeError('storage');
      }
      if (existingStat !== null) {
        if (!sameNode(identityOf(opened), identityOf(existingStat))) {
          throw new PinNodeError('storage');
        }
      } else {
        fsyncVerifiedDirectory(this.stateDir, this.dirIdentity);
      }
      identity = identityOf(opened);
      db.exec(`PRAGMA busy_timeout = ${PIN_NODE_BUSY_TIMEOUT_MS};`);
      db.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA trusted_schema = OFF;');
      db.exec(`
        CREATE TABLE IF NOT EXISTS installations (
          installation_id TEXT PRIMARY KEY,
          role TEXT NOT NULL CHECK (role IN ('reader', 'writer')),
          credential_digest TEXT NOT NULL UNIQUE CHECK (length(credential_digest) = 64),
          selection_digest TEXT NOT NULL CHECK (length(selection_digest) = 64),
          created_at TEXT NOT NULL,
          revoked_at TEXT
        ) STRICT;
        CREATE TABLE IF NOT EXISTS pins (
          installation_id TEXT PRIMARY KEY REFERENCES installations(installation_id) ON DELETE RESTRICT,
          selection_digest TEXT NOT NULL CHECK (length(selection_digest) = 64),
          sequence INTEGER NOT NULL CHECK (sequence >= 0 AND sequence <= ${PIN_NODE_MAX_SEQUENCE}),
          head TEXT CHECK (head IS NULL OR length(head) = 64),
          updated_at TEXT NOT NULL,
          CHECK ((sequence = 0 AND head IS NULL) OR (sequence > 0 AND head IS NOT NULL))
        ) STRICT;
        CREATE TABLE IF NOT EXISTS audit (
          audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
          installation_id TEXT NOT NULL REFERENCES installations(installation_id) ON DELETE RESTRICT,
          event TEXT NOT NULL CHECK (event IN ('enroll', 'revoke', 'pin.cas')),
          previous_sequence INTEGER,
          previous_head TEXT,
          next_sequence INTEGER,
          next_head TEXT,
          selection_digest TEXT,
          created_at TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS audit_installation ON audit(installation_id, audit_id);
        CREATE TABLE IF NOT EXISTS credential_grants (
          grant_id INTEGER PRIMARY KEY AUTOINCREMENT,
          installation_id TEXT NOT NULL REFERENCES installations(installation_id) ON DELETE RESTRICT,
          role TEXT NOT NULL CHECK (role = 'reader'),
          credential_digest TEXT NOT NULL UNIQUE CHECK (length(credential_digest) = 64),
          created_at TEXT NOT NULL,
          revoked_at TEXT
        ) STRICT;
        CREATE INDEX IF NOT EXISTS credential_grants_installation ON credential_grants(installation_id, grant_id);
        CREATE TABLE IF NOT EXISTS grant_audit (
          grant_audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
          installation_id TEXT NOT NULL REFERENCES installations(installation_id) ON DELETE RESTRICT,
          event TEXT NOT NULL CHECK (event IN ('grant', 'revoke_grant')),
          credential_digest TEXT NOT NULL CHECK (length(credential_digest) = 64),
          created_at TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS grant_audit_installation ON grant_audit(installation_id, grant_audit_id);
      `);
      let after: BigIntStats;
      try { after = privateDatabaseStat(this.dbPath); }
      catch (error) {
        if (error instanceof PinNodeError) throw error;
        throw new PinNodeError('storage');
      }
      if (!sameIdentity(identityOf(after), identity)) throw new PinNodeError('storage');
    } catch (error) {
      if (db !== undefined) { try { db.close(); } catch { /* cleanup */ } }
      if (error instanceof PinNodeError) throw error;
      throw new PinNodeError('storage');
    }
    if (db === undefined || identity === undefined) throw new PinNodeError('storage');
    this.db = db;
    this.dbIdentity = identity;
  }

  private assertStorage(): void {
    if (this.closed || this.storageFailed) throw new PinNodeError('storage');
    try {
      assertTrustedDirectoryChain(this.stateDir);
      const dirStat = lstatSync(this.stateDir, { bigint: true });
      if (!dirStat.isDirectory() || dirStat.isSymbolicLink() ||
        !sameIdentity(identityOf(dirStat), this.dirIdentity) ||
        (dirStat.mode & 0o7777n) !== 0o700n) {
        throw new PinNodeError('storage');
      }
      let dbStat: BigIntStats;
      try { dbStat = privateDatabaseStat(this.dbPath); }
      catch (error) {
        if (error instanceof PinNodeError) throw error;
        throw new PinNodeError('storage');
      }
      if (!sameIdentity(identityOf(dbStat), this.dbIdentity)) throw new PinNodeError('storage');
    } catch {
      this.storageFailed = true;
      throw new PinNodeError('storage');
    }
  }

  private writeTransaction<T>(fn: () => T): T {
    this.assertStorage();
    let began = false;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      began = true;
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (began) {
        try { this.db.exec('ROLLBACK'); } catch { /* transaction already closed */ }
      }
      if (error instanceof PinNodeError) throw error;
      throw new PinNodeError('storage');
    }
  }

  private assertCredentialDigestUnused(digest: string): void {
    const collision = this.db.prepare(`SELECT 1 AS found FROM installations WHERE credential_digest = ?
      UNION ALL SELECT 1 AS found FROM credential_grants WHERE credential_digest = ?
      LIMIT 1`).get(digest, digest);
    if (collision !== undefined) throw new PinNodeError('invalid-input');
  }

  private appendAudit(installationId: string, event: 'enroll' | 'revoke' | 'pin.cas',
    previousSequence: number | null, previousHead: string | null,
    nextSequence: number | null, nextHead: string | null,
    selectionDigest: string | null, createdAt: string): void {
    this.db.prepare(`INSERT INTO audit
      (installation_id, event, previous_sequence, previous_head, next_sequence, next_head, selection_digest, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(installationId, event, previousSequence, previousHead, nextSequence, nextHead, selectionDigest, createdAt);
  }

  private appendGrantAudit(installationId: string, event: 'grant' | 'revoke_grant',
    credentialDigestValue: string, createdAt: string): void {
    this.db.prepare(`INSERT INTO grant_audit (installation_id, event, credential_digest, created_at)
      VALUES (?, ?, ?, ?)`)
      .run(installationId, event, credentialDigestValue, createdAt);
  }

  enroll(input: EnrollInput, credential = generateInstallationCredential()): {
    installationId: string; role: PinNodeRole; pin: PinState; credential: string;
  } {
    validateInput(input);
    if (!credentialSchema.safeParse(credential).success) throw new PinNodeError('invalid-input');
    const digest = credentialDigest(credential);
    const now = new Date().toISOString();
    return this.writeTransaction(() => {
      const existing = this.db.prepare('SELECT 1 AS found FROM installations WHERE installation_id = ?')
        .get(input.installationId);
      if (existing !== undefined) throw new PinNodeError('already-enrolled');
      this.assertCredentialDigestUnused(digest);
      this.db.prepare(`INSERT INTO installations
        (installation_id, role, credential_digest, selection_digest, created_at, revoked_at)
        VALUES (?, ?, ?, ?, ?, NULL)`)
        .run(input.installationId, input.role, digest, input.selectionDigest, now);
      this.db.prepare(`INSERT INTO pins (installation_id, selection_digest, sequence, head, updated_at)
        VALUES (?, ?, 0, NULL, ?)`)
        .run(input.installationId, input.selectionDigest, now);
      this.appendAudit(input.installationId, 'enroll', null, null, 0, null, input.selectionDigest, now);
      return {
        installationId: input.installationId,
        role: input.role,
        pin: { selectionDigest: input.selectionDigest, sequence: 0, head: null },
        credential,
      };
    });
  }

  grantReader(input: GrantReaderInput, credential = generateInstallationCredential()): {
    installationId: string; role: 'reader'; pin: PinState; credential: string;
  } {
    if (!installationIdSchema.safeParse(input.installationId).success) throw new PinNodeError('invalid-input');
    if (!credentialSchema.safeParse(credential).success) throw new PinNodeError('invalid-input');
    const digest = credentialDigest(credential);
    const now = new Date().toISOString();
    return this.writeTransaction(() => {
      const row = this.db.prepare(`SELECT i.installation_id, i.role, i.revoked_at,
          p.selection_digest, p.sequence, p.head
        FROM installations i JOIN pins p ON p.installation_id = i.installation_id
        WHERE i.installation_id = ?`).get(input.installationId) as unknown as (Pick<InstallationRow,
          'installation_id' | 'role' | 'revoked_at' | 'selection_digest' | 'sequence' | 'head'> | undefined);
      if (row === undefined) throw new PinNodeError('not-found');
      if (row.revoked_at !== null) throw new PinNodeError('revoked');
      if (row.role !== 'writer') throw new PinNodeError('forbidden');
      this.assertCredentialDigestUnused(digest);
      this.db.prepare(`INSERT INTO credential_grants
        (installation_id, role, credential_digest, created_at, revoked_at)
        VALUES (?, 'reader', ?, ?, NULL)`)
        .run(input.installationId, digest, now);
      this.appendGrantAudit(input.installationId, 'grant', digest, now);
      return {
        installationId: row.installation_id,
        role: 'reader',
        pin: rowPin(row),
        credential,
      };
    });
  }

  revokeGrant(installationId: string, credential: unknown): { installationId: string; alreadyRevoked: boolean } {
    if (!installationIdSchema.safeParse(installationId).success) throw new PinNodeError('invalid-input');
    if (typeof credential !== 'string' || !credentialSchema.safeParse(credential).success) {
      throw new PinNodeError('invalid-input');
    }
    const digest = credentialDigest(credential);
    const now = new Date().toISOString();
    return this.writeTransaction(() => {
      const row = this.db.prepare(`SELECT grant_id, credential_digest, revoked_at
        FROM credential_grants
        WHERE installation_id = ? AND credential_digest = ?`)
        .get(installationId, digest) as unknown as {
          grant_id: number; credential_digest: string; revoked_at: string | null;
        } | undefined;
      if (row === undefined) throw new PinNodeError('not-found');
      const stored = Buffer.from(row.credential_digest, 'hex');
      const actual = Buffer.from(digest, 'hex');
      if (stored.length !== actual.length || !timingSafeEqual(stored, actual)) {
        throw new PinNodeError('not-found');
      }
      if (row.revoked_at !== null) return { installationId, alreadyRevoked: true };
      this.db.prepare('UPDATE credential_grants SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL')
        .run(now, row.grant_id);
      this.appendGrantAudit(installationId, 'revoke_grant', digest, now);
      return { installationId, alreadyRevoked: false };
    });
  }

  revoke(installationId: string): { installationId: string; alreadyRevoked: boolean } {
    if (!installationIdSchema.safeParse(installationId).success) throw new PinNodeError('invalid-input');
    const now = new Date().toISOString();
    return this.writeTransaction(() => {
      const row = this.db.prepare(`SELECT i.revoked_at, p.selection_digest, p.sequence, p.head
        FROM installations i JOIN pins p ON p.installation_id = i.installation_id
        WHERE i.installation_id = ?`).get(installationId) as unknown as (Pick<InstallationRow,
        'revoked_at' | 'selection_digest' | 'sequence' | 'head'> | undefined);
      if (row === undefined) throw new PinNodeError('not-found');
      if (row.revoked_at !== null) return { installationId, alreadyRevoked: true };
      this.db.prepare('UPDATE installations SET revoked_at = ? WHERE installation_id = ? AND revoked_at IS NULL')
        .run(now, installationId);
      this.appendAudit(installationId, 'revoke', Number(row.sequence), row.head,
        Number(row.sequence), row.head, row.selection_digest, now);
      return { installationId, alreadyRevoked: false };
    });
  }

  private authenticateRow(credential: unknown): InstallationRow {
    if (typeof credential !== 'string' || !credentialSchema.safeParse(credential).success) {
      throw new PinNodeError('unauthenticated');
    }
    const digest = credentialDigest(credential);
    const verifyStored = (storedDigest: string): void => {
      const stored = Buffer.from(storedDigest, 'hex');
      const actual = Buffer.from(digest, 'hex');
      if (stored.length !== actual.length || !timingSafeEqual(stored, actual)) {
        throw new PinNodeError('unauthenticated');
      }
    };
    let installationRow: InstallationRowRaw | undefined;
    let grantRow: GrantRowRaw | undefined;
    try {
      installationRow = this.db.prepare(`SELECT i.installation_id, i.role, i.credential_digest,
          i.selection_digest, i.revoked_at, p.sequence, p.head
        FROM installations i JOIN pins p ON p.installation_id = i.installation_id
        WHERE i.credential_digest = ?`).get(digest) as unknown as InstallationRowRaw | undefined;
      if (installationRow === undefined) {
        grantRow = this.db.prepare(`SELECT i.installation_id, 'reader' AS role, g.credential_digest,
            i.selection_digest, i.revoked_at, g.revoked_at AS grant_revoked_at, p.sequence, p.head
          FROM credential_grants g
          JOIN installations i ON i.installation_id = g.installation_id
          JOIN pins p ON p.installation_id = i.installation_id
          WHERE g.credential_digest = ?`).get(digest) as unknown as GrantRowRaw | undefined;
      }
    } catch {
      throw new PinNodeError('storage');
    }
    if (installationRow !== undefined) {
      verifyStored(installationRow.credential_digest);
      if (installationRow.revoked_at !== null) throw new PinNodeError('revoked');
      return { ...installationRow, credential_kind: 'installation' };
    }
    if (grantRow === undefined) throw new PinNodeError('unauthenticated');
    verifyStored(grantRow.credential_digest);
    if (grantRow.revoked_at !== null || grantRow.grant_revoked_at !== null) {
      throw new PinNodeError('revoked');
    }
    return {
      installation_id: grantRow.installation_id,
      role: grantRow.role,
      credential_digest: grantRow.credential_digest,
      selection_digest: grantRow.selection_digest,
      sequence: grantRow.sequence,
      head: grantRow.head,
      revoked_at: grantRow.revoked_at,
      credential_kind: 'grant',
    };
  }

  readPin(credential: unknown, requestedInstallationId: string): PinRecord {
    if (!installationIdSchema.safeParse(requestedInstallationId).success) {
      throw new PinNodeError('invalid-input');
    }
    this.assertStorage();
    const row = this.authenticateRow(credential);
    if (row.installation_id !== requestedInstallationId) throw new PinNodeError('forbidden');
    return {
      installationId: row.installation_id,
      role: row.role as PinNodeRole,
      pin: rowPin(row),
    };
  }

  private writerRow(credential: unknown, requestedInstallationId: string): InstallationRow {
    const row = this.authenticateRow(credential);
    if (row.installation_id !== requestedInstallationId) throw new PinNodeError('forbidden');
    if (row.credential_kind !== 'installation') throw new PinNodeError('forbidden');
    if (row.role !== 'reader' && row.role !== 'writer') throw new PinNodeError('storage');
    if (row.role !== 'writer') throw new PinNodeError('forbidden');
    return row;
  }

  authorizeWriter(credential: unknown, requestedInstallationId: string): void {
    if (!installationIdSchema.safeParse(requestedInstallationId).success) {
      throw new PinNodeError('invalid-input');
    }
    this.assertStorage();
    this.writerRow(credential, requestedInstallationId);
  }

  casPin(credential: unknown, requestedInstallationId: string, input: unknown): PinCasResult {
    if (!installationIdSchema.safeParse(requestedInstallationId).success) {
      throw new PinNodeError('invalid-input');
    }
    this.authorizeWriter(credential, requestedInstallationId);
    const parsed = PinCasRequestSchema.safeParse(input);
    if (!parsed.success) throw new PinNodeError('invalid-input');
    const request = parsed.data;
    const now = new Date().toISOString();
    return this.writeTransaction(() => {
      const row = this.writerRow(credential, requestedInstallationId);
      const current = rowPin(row);
      const reject = (reason: string): never => {
        throw new PinNodeError('conflict', reason, current);
      };
      if (request.selectionDigest !== current.selectionDigest) {
        return reject('selection-digest-immutable');
      }
      if (current.sequence === request.expected.sequence && current.head === request.expected.head) {
        if (request.next.sequence > current.sequence + 1) return reject('sequence-gap');
        if (request.next.sequence <= current.sequence) return reject('sequence-rollback');
        const update = this.db.prepare(`UPDATE pins
          SET sequence = ?, head = ?, updated_at = ?
          WHERE installation_id = ? AND sequence = ? AND head IS ? AND selection_digest = ?`)
          .run(request.next.sequence, request.next.head, now,
            row.installation_id, current.sequence, current.head, current.selectionDigest);
        if (Number(update.changes) !== 1) throw new PinNodeError('storage');
        this.appendAudit(row.installation_id, 'pin.cas',
          current.sequence, current.head, request.next.sequence, request.next.head,
          current.selectionDigest, now);
        return {
          applied: true,
          idempotent: false,
          pin: {
            selectionDigest: current.selectionDigest,
            sequence: request.next.sequence,
            head: request.next.head,
          },
        };
      }
      if (request.next.sequence === request.expected.sequence + 1 &&
        request.next.sequence <= current.sequence) {
        const replay = this.db.prepare(`SELECT 1 AS found FROM audit
          WHERE installation_id = ? AND event = 'pin.cas'
            AND previous_sequence = ? AND previous_head IS ?
            AND next_sequence = ? AND next_head = ? AND selection_digest = ?
          LIMIT 1`).get(row.installation_id, request.expected.sequence, request.expected.head,
          request.next.sequence, request.next.head, request.selectionDigest);
        if (replay !== undefined) {
          if (current.sequence === request.next.sequence && current.head === request.next.head) {
            return { applied: false, idempotent: true, pin: current };
          }
          if (current.sequence > request.next.sequence) return reject('stale-history');
          return reject('conflicting-duplicate');
        }
      }
      if (current.sequence === request.next.sequence) return reject('conflicting-duplicate');
      if (current.sequence < request.expected.sequence) return reject('sequence-gap');
      if (current.sequence > request.expected.sequence) return reject('sequence-rollback');
      if (current.sequence === request.expected.sequence && current.head !== request.expected.head) {
        return reject('head-mismatch');
      }
      return reject('conflicting-duplicate');
    });
  }

  readAudit(installationId: string): AuditRecord[] {
    if (!installationIdSchema.safeParse(installationId).success) {
      throw new PinNodeError('invalid-input');
    }
    this.assertStorage();
    let rows: Array<{
      audit_id: number; installation_id: string; event: 'enroll' | 'revoke' | 'pin.cas';
      previous_sequence: number | null; previous_head: string | null;
      next_sequence: number | null; next_head: string | null;
      selection_digest: string | null; created_at: string;
    }>;
    try {
      rows = this.db.prepare(`SELECT audit_id, installation_id, event,
          previous_sequence, previous_head, next_sequence, next_head, selection_digest, created_at
        FROM audit WHERE installation_id = ? ORDER BY audit_id`).all(installationId) as unknown as typeof rows;
    } catch {
      throw new PinNodeError('storage');
    }
    return rows.map(row => ({
      auditId: Number(row.audit_id),
      installationId: row.installation_id,
      event: row.event,
      previousSequence: row.previous_sequence === null ? null : Number(row.previous_sequence),
      previousHead: row.previous_head,
      nextSequence: row.next_sequence === null ? null : Number(row.next_sequence),
      nextHead: row.next_head,
      selectionDigest: row.selection_digest,
      createdAt: row.created_at,
    }));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.db.close(); } catch { /* fail closed */ }
  }
}

export function writePrivateCredentialFile(path: string, content: string): void {
  assertNoControl(path);
  if (!isAbsolute(path) || resolve(path) !== path) throw new PinNodeError('invalid-input');
  const parent = dirname(path);
  let parentStat: BigIntStats;
  try { parentStat = lstatSync(parent, { bigint: true }); }
  catch { throw new PinNodeError('invalid-input'); }
  if (parentStat.isSymbolicLink()) throw new PinNodeError('storage');
  if (!parentStat.isDirectory() ||
    parentStat.uid !== BigInt(currentUid()) || (parentStat.mode & 0o7777n) !== 0o700n) {
    throw new PinNodeError('invalid-input');
  }
  try { assertTrustedDirectoryChain(parent); }
  catch (error) {
    if (error instanceof PinNodeError && error.code === 'invalid-input') throw error;
    throw new PinNodeError('storage');
  }
  try {
    if (realpathSync(parent) !== parent) throw new PinNodeError('invalid-input');
  } catch (error) {
    if (error instanceof PinNodeError) throw error;
    throw new PinNodeError('storage');
  }
  const parentIdentity = identityOf(parentStat);
  let parentFd: number;
  try { parentFd = openVerifiedDirectory(parent, parentIdentity); }
  catch { throw new PinNodeError('storage'); }
  let fd = -1;
  try {
    try {
      fd = openSync(path,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    } catch { throw new PinNodeError('invalid-input'); }
    const bytes = Buffer.from(content, 'utf8');
    let offset = 0;
    while (offset < bytes.length) {
      offset += writeSync(fd, bytes, offset, bytes.length - offset);
    }
    fsyncSync(fd);
    const fileStat = fstatSync(fd, { bigint: true });
    if (!fileStat.isFile() || fileStat.isSymbolicLink() || fileStat.nlink !== 1n ||
      fileStat.uid !== BigInt(currentUid()) || (fileStat.mode & 0o7777n) !== 0o600n ||
      fileStat.size !== BigInt(bytes.length)) {
      throw new PinNodeError('storage');
    }
    closeSync(fd);
    fd = -1;
    const linked = lstatSync(path, { bigint: true });
    if (!linked.isFile() || linked.isSymbolicLink() ||
      !sameIdentity(identityOf(linked), identityOf(fileStat)) ||
      linked.size !== BigInt(bytes.length)) {
      throw new PinNodeError('storage');
    }
    const linkedParent = lstatSync(parent, { bigint: true });
    const openedParent = fstatSync(parentFd, { bigint: true });
    if (!sameIdentity(identityOf(linkedParent), parentIdentity) ||
      !sameIdentity(identityOf(openedParent), parentIdentity)) {
      throw new PinNodeError('storage');
    }
    fsyncSync(parentFd);
  } catch (error) {
    if (fd !== -1) {
      try { closeSync(fd); } catch { /* cleanup */ }
    }
    if (error instanceof PinNodeError) throw error;
    throw new PinNodeError('storage');
  } finally {
    try { closeSync(parentFd); } catch { /* cleanup */ }
  }
}

export function readPrivateCredentialFile(path: string): PinNodeCredentialFile {
  assertNoControl(path);
  if (!isAbsolute(path) || resolve(path) !== path) throw new PinNodeError('invalid-input');
  const parent = dirname(path);
  let parentStat: BigIntStats;
  try { parentStat = lstatSync(parent, { bigint: true }); }
  catch { throw new PinNodeError('invalid-input'); }
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory() ||
    parentStat.uid !== BigInt(currentUid()) || (parentStat.mode & 0o7777n) !== 0o700n) {
    throw new PinNodeError('invalid-input');
  }
  try { assertTrustedDirectoryChain(parent); }
  catch (error) {
    if (error instanceof PinNodeError && error.code === 'invalid-input') throw error;
    throw new PinNodeError('storage');
  }
  try {
    if (realpathSync(parent) !== parent) throw new PinNodeError('invalid-input');
  } catch (error) {
    if (error instanceof PinNodeError) throw error;
    throw new PinNodeError('storage');
  }
  let info: BigIntStats;
  try { info = lstatSync(path, { bigint: true }); }
  catch { throw new PinNodeError('invalid-input'); }
  if (!info.isFile() || info.isSymbolicLink() || info.uid !== BigInt(currentUid()) ||
    (info.mode & 0o7777n) !== 0o600n || info.nlink !== 1n || info.size > 2048n) {
    throw new PinNodeError('invalid-input');
  }
  try {
    if (realpathSync(path) !== path) throw new PinNodeError('invalid-input');
  } catch (error) {
    if (error instanceof PinNodeError) throw error;
    throw new PinNodeError('storage');
  }
  let fd = -1;
  try {
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch { throw new PinNodeError('invalid-input'); }
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.isSymbolicLink() || opened.uid !== BigInt(currentUid()) ||
      (opened.mode & 0o7777n) !== 0o600n || opened.nlink !== 1n ||
      opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size) {
      throw new PinNodeError('storage');
    }
    const buffer = Buffer.alloc(Number(info.size) + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const bytesRead = readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = fstatSync(fd, { bigint: true });
    if (offset !== Number(info.size) || after.dev !== opened.dev || after.ino !== opened.ino ||
      after.size !== opened.size || after.mtimeNs !== opened.mtimeNs) {
      throw new PinNodeError('storage');
    }
    let decoded: unknown;
    try { decoded = decodeDeliveryJson(buffer.subarray(0, offset)); }
    catch { throw new PinNodeError('invalid-input'); }
    const parsed = credentialsFileSchema.safeParse(decoded);
    if (!parsed.success) throw new PinNodeError('invalid-input');
    return parsed.data;
  } finally {
    if (fd !== -1) { try { closeSync(fd); } catch { /* cleanup */ } }
  }
}

export function assertLoopbackHost(host: string): void {
  if (host !== '127.0.0.1' && host !== '::1') {
    throw new PinNodeError('invalid-input', 'non-loopback-host');
  }
}

const httpStatus = (error: PinNodeError): number => {
  switch (error.code) {
    case 'unauthenticated': return 401;
    case 'revoked':
    case 'forbidden': return 403;
    case 'invalid-input': return 400;
    case 'payload-too-large': return 413;
    case 'not-found': return 404;
    case 'conflict': return 409;
    case 'storage': return 503;
    default: return 500;
  }
};

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  if (response.writableEnded || response.destroyed) return;
  const body = `${JSON.stringify(payload)}\n`;
  try {
    response.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    response.end(body);
  } catch { /* client disconnected */ }
}

function bearerCredential(request: IncomingMessage): string {
  let count = 0;
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    if (request.rawHeaders[index].toLowerCase() === 'authorization') count++;
  }
  if (count !== 1) throw new PinNodeError('unauthenticated');
  const header = request.headers.authorization;
  if (typeof header !== 'string') throw new PinNodeError('unauthenticated');
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(header);
  if (!match) throw new PinNodeError('unauthenticated');
  return match[1];
}

function readLimitedBody(request: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const fail = (error: PinNodeError) => {
      if (settled) return;
      settled = true;
      rejectBody(error);
    };
    request.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > limit) {
        fail(new PinNodeError('payload-too-large'));
        request.resume();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (settled) return;
      settled = true;
      resolveBody(Buffer.concat(chunks, total));
    });
    request.on('aborted', () => fail(new PinNodeError('invalid-input')));
    request.on('error', () => fail(new PinNodeError('invalid-input')));
  });
}

export function createPinNodeHttpServer(store: PinNodeStore): Server {
  const server = createServer((request, response) => {
    void (async () => {
      try {
        const rawUrl = request.url ?? '';
        if (rawUrl.length === 0 || rawUrl.length > 512 ||
          rawUrl.includes('?') || rawUrl.includes('#')) {
          throw new PinNodeError('not-found');
        }
        const readPath = /^\/v1\/installations\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})\/pin$/.exec(rawUrl);
        const casPath = /^\/v1\/installations\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})\/pin\/cas$/.exec(rawUrl);
        if (!readPath && !casPath) throw new PinNodeError('not-found');
        const method = request.method ?? '';
        const credential = bearerCredential(request);
        if (readPath) {
          if (method !== 'GET') {
            response.setHeader('allow', 'GET');
            sendJson(response, 405, { error: 'method-not-allowed' });
            return;
          }
          const record = store.readPin(credential, readPath[1]);
          sendJson(response, 200, {
            schemaVersion: 1,
            installationId: record.installationId,
            role: record.role,
            pin: record.pin,
          });
          return;
        }
        if (method !== 'POST') {
          response.setHeader('allow', 'POST');
          sendJson(response, 405, { error: 'method-not-allowed' });
          return;
        }
        // Authorize credential, installation and writer role before reading
        // an untrusted body or entering any write transaction. casPin
        // revalidates them inside the transaction for revocation races.
        store.authorizeWriter(credential, casPath![1]);
        const body = await readLimitedBody(request, PIN_NODE_MAX_BODY_BYTES);
        let decoded: unknown;
        try { decoded = decodeDeliveryJson(body); }
        catch { throw new PinNodeError('invalid-input'); }
        const parsed = PinCasRequestSchema.safeParse(decoded);
        if (!parsed.success) throw new PinNodeError('invalid-input');
        const result = store.casPin(credential, casPath![1], parsed.data);
        sendJson(response, 200, {
          schemaVersion: 1,
          installationId: casPath![1],
          applied: result.applied,
          idempotent: result.idempotent,
          pin: result.pin,
        });
      } catch (error) {
        try { if (!request.readableEnded) request.resume(); } catch { /* drain best effort */ }
        if (error instanceof PinNodeError) {
          const status = httpStatus(error);
          sendJson(response, status, {
            error: status === 503 ? 'unavailable' : error.code,
            ...(error.reason && error.code === 'conflict' ? { reason: error.reason } : {}),
            ...(error.current ? { current: error.current } : {}),
          });
        } else {
          sendJson(response, 500, { error: 'internal' });
        }
      }
    })();
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 5_000;
  server.keepAliveTimeout = 5_000;
  return server;
}
