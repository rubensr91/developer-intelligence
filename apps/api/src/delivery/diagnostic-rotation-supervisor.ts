import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, opendirSync,
  readSync, realpathSync, writeFileSync, type BigIntStats,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { acquireDirectoryLocks } from './directory-lock.js';
import {
  assertDiagnosticRuntimeHandoff, inspectDiagnosticRotationTransition,
  verifyDiagnosticRuntimeActivation,
} from './diagnostic-rotation-activation';
import {
  parseRotationPending, parseRotationCompleted, readRotationPendingBytes, readRotationCompletedBytes,
  rotationCompletedPath, rotationPendingPath,
} from './diagnostic-rotation-markers';
import { inspectDiagnosticRotationStore } from './diagnostic-rotation-store';
import { localRelayConfig, privateRelayFile } from './relay-local-config';
import { parseRelayBinding } from './relay';
import { canonicalDeliveryJson, decodeDeliveryJson, deliveryDigest } from './snapshots';

const JOURNAL = 'di-relay-diagnostic-journal.json';
const LOCK = 'di-relay-diagnostic-journal.lock';
const RETIRED = 'di-relay-diagnostic-retired.json';
const EPOCH = 'di-relay-diagnostic-epoch.json';
const TRANSITION = 'di-relay-diagnostic-transition.json';
const SELECTION = 'diagnostic-epoch-selection.json';
const LOCK_PREFIX = 'di-rotation-transition-lock-v1:';
const MAX_SELECTION = 8192;
const MAX_LIFECYCLE = 4096;
const MAX_ATTEMPTS = 64;
const PROVIDER_TTL_MS = 120000;
const MAX_EVIDENCE_BYTES = 4096;

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const uuid = z.string().regex(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
const uint = z.string().regex(/^(0|[1-9][0-9]{0,20})$/);
const utc = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  .refine(v => Number.isFinite(Date.parse(v)) && new Date(Date.parse(v)).toISOString() === v);
const ref = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/)
  .refine(v => !v.includes('..') && !v.includes('//') && !/[/.]$/.test(v) &&
    v.split('/').every(part => !part.startsWith('.') && !part.endsWith('.lock')));
const providerId = z.string().regex(/^[1-9][0-9]{0,20}$/).refine(v => Number.isSafeInteger(Number(v)));
const directoryIdentity = z.strictObject({ device: uint, inode: uint, uid: uint });
const evidencePinSchema = z.strictObject({
  schemaVersion: z.literal(1), storeId: uuid, genesisSha256: hash,
  sequence: z.number().int().min(0).max(32), head: hash.nullable(),
}).refine(p => (p.sequence === 0) === (p.head === null));
const grantPinSchema = z.strictObject({
  baseRef: ref, headRef: ref, grantId: uuid, grantDigest: hash, stateDigest: hash,
}).refine(v => v.baseRef !== v.headRef);
const lifecyclePinSchema = z.strictObject({
  schemaVersion: z.literal(1), mode: z.literal('offline-supervisor-lifecycle-head'),
  selectionDigest: hash, sequence: z.number().int().min(0).max(MAX_ATTEMPTS * 2), head: hash.nullable(),
}).refine(p => (p.sequence === 0) === (p.head === null));
const pinsSchema = z.strictObject({
  planDigest: hash, consentDigest: hash, activationDigest: hash, transitionId: uuid,
  evidencePin: evidencePinSchema,
  agentObservationGrant: grantPinSchema.nullable().optional(),
  lifecyclePin: lifecyclePinSchema.optional(),
});
const selectionBaseSchema = z.strictObject({
  schemaVersion: z.literal(1), mode: z.literal('offline-supervisor-epoch-selection'),
  epoch: z.literal('next'), transitionId: uuid,
  planDigest: hash, consentDigest: hash, activationDigest: hash,
  nextConfigSha256: hash,
  nextDirectory: directoryIdentity, evidenceDirectory: directoryIdentity, supervisorDirectory: directoryIdentity,
  evidencePin: evidencePinSchema,
  v3GrantDigest: hash.nullable(),
});
const selectionSchema = z.strictObject({
  ...selectionBaseSchema.shape, selectionId: uuid, selectionDigest: hash,
}).refine(v => selectionDigestOf(v) === v.selectionDigest);
const startSchema = z.strictObject({
  schemaVersion: z.literal(1), mode: z.literal('offline-supervisor-start-intent'),
  sequence: z.number().int().min(1).max(MAX_ATTEMPTS), selectionDigest: hash,
  previousStopDigest: hash.nullable(), startedAt: utc,
});
const stopSchema = z.strictObject({
  schemaVersion: z.literal(1), mode: z.literal('offline-supervisor-stop-confirmed'),
  sequence: z.number().int().min(1).max(MAX_ATTEMPTS), selectionDigest: hash,
  startDigest: hash, stoppedAt: utc,
});
const providerEvidenceSchema = z.strictObject({
  schemaVersion: z.literal(1), mode: z.literal('declared-provider-mailbox-evidence'),
  repository: z.string().regex(/^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/),
  appId: providerId, appSlug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,78}$/), installationId: providerId,
  mailboxId: z.string().regex(/^[A-Z][A-Z0-9_-]{1,63}$/),
  pullRequestNumber: z.number().int().positive().max(1_000_000_000),
  observedAt: utc, evidenceDigest: hash,
});
const persistenceEvidenceSchema = z.strictObject({
  schemaVersion: z.literal(1), mode: z.literal('declared-external-pin-persistence'),
  pin: lifecyclePinSchema, storeId: uuid, persistedAt: utc, receiptDigest: hash,
});

const fields = ['supervisorDir', 'stateDir', 'priorConfig', 'priorJournalDir', 'nextConfig', 'nextJournalDir', 'evidenceDir'] as const;
type Field = typeof fields[number];
type PathInput = Record<Field, string>;
type Pins = z.infer<typeof pinsSchema>;
type Selection = z.infer<typeof selectionSchema>;
type StartRecord = z.infer<typeof startSchema>;
type StopRecord = z.infer<typeof stopSchema>;
type DirectoryIdentity = z.infer<typeof directoryIdentity>;
type GateFlags = {
  handoffVerified: boolean;
  pinsVerified: boolean;
  evidenceStoreVerified: boolean;
  providerEvidenceGate: 'unverified' | 'declared-unverified-data-matching';
  v3Grant: 'unverified' | 'not-configured' | 'blocked-unverified';
};
class SupervisorBlocked extends Error {
  constructor(readonly reason: string, readonly flags: Partial<GateFlags> = {}) {
    super('DI diagnostic supervisor epoch blocked');
  }
}
const invalid = (): never => { throw new Error('DI diagnostic supervisor epoch blocked'); };
const sha256 = (v: Uint8Array | string) => createHash('sha256').update(v).digest('hex');
const uid = () => {
  const value = process.getuid?.();
  if (value === undefined) return invalid();
  return value;
};
const same = (a: unknown, b: unknown) => canonicalDeliveryJson(a) === canonicalDeliveryJson(b);
const inside = (root: string, path: string) => {
  const r = relative(root, path);
  return r === '' || (!r.startsWith('../') && r !== '..' && !isAbsolute(r));
};
const disjoint = (a: string, b: string) => !inside(a, b) && !inside(b, a);
const dirIdentity = (s: BigIntStats): DirectoryIdentity =>
  ({ device: String(s.dev), inode: String(s.ino), uid: String(s.uid) });
const bindingDigest = (binding: unknown) => sha256(JSON.stringify(parseRelayBinding(binding)));
const grantPinDigest = (grant: NonNullable<Pins['agentObservationGrant']>) => sha256(canonicalDeliveryJson(grant));
const selectionDigestOf = (value: unknown) => {
  const { selectionDigest: _digest, ...base } = value as Record<string, unknown>;
  void _digest;
  return deliveryDigest('evidence', { diagnosticSupervisorSelection: base });
};

function canonicalPath(path: string): string {
  if (typeof path !== 'string' || path.length === 0 || path.length > 4096 ||
    [...path].some(c => c.codePointAt(0)! < 32 || c.codePointAt(0) === 127) ||
    !isAbsolute(path) || resolve(path) !== path || realpathSync(path) !== path) return invalid();
  return path;
}
function pathInput(input: unknown): PathInput {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
    Object.getPrototypeOf(input) !== Object.prototype ||
    Object.keys(input).sort().join(',') !== [...fields].sort().join(',')) return invalid();
  const out = {} as PathInput;
  for (const field of fields) {
    const property = Object.getOwnPropertyDescriptor(input, field);
    if (!property || !Object.hasOwn(property, 'value') || typeof property.value !== 'string') return invalid();
    out[field] = canonicalPath(property.value);
  }
  return out;
}
function privateDirectory(path: string, modes: readonly number[]): DirectoryIdentity {
  const s = lstatSync(path, { bigint: true });
  if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== BigInt(uid()) ||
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
function assertPrivateFile(path: string, max: number): BigIntStats {
  const s = lstatSync(path, { bigint: true });
  if (!s.isFile() || s.isSymbolicLink() || s.uid !== BigInt(uid()) ||
    (s.mode & 0o7777n) !== 0o600n || s.nlink !== 1n || s.size <= 0n || s.size > BigInt(max)) return invalid();
  return s;
}
function readPrivate(path: string, max: number): Buffer {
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
function readCanonical(path: string, max: number): { raw: Buffer; value: unknown } {
  const raw = readPrivate(path, max);
  const value = decodeDeliveryJson(raw);
  if (Buffer.from(canonicalDeliveryJson(value) + '\n', 'utf8').compare(raw) !== 0) return invalid();
  return { raw, value };
}
function writeExclusive(dir: string, id: DirectoryIdentity, name: string, raw: string, max: number) {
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
    syncDirectory(dir, id);
  } finally { closeSync(fd); }
}
function exists(path: string) {
  try { lstatSync(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}
function listNames(dir: string): string[] {
  const d = opendirSync(dir);
  try {
    const names: string[] = [];
    for (let item = d.readSync(); item !== null; item = d.readSync()) {
      names.push(item.name);
      if (names.length > 256) return invalid();
    }
    return names.sort();
  } finally { d.closeSync(); }
}
function validateLayout(rawPaths: PathInput, rootInput: string) {
  const root = canonicalPath(rootInput);
  if (!lstatSync(root).isDirectory()) return invalid();
  const paths = { ...rawPaths };
  for (const field of fields) paths[field] = canonicalPath(paths[field]);
  if (paths.priorConfig === paths.nextConfig) return invalid();
  const sourceDirs = [...new Set([paths.stateDir, paths.priorJournalDir])].sort();
  if (!disjoint(paths.nextJournalDir, paths.stateDir) || !disjoint(paths.nextJournalDir, paths.priorJournalDir) ||
    (paths.priorJournalDir !== paths.stateDir && !disjoint(paths.priorJournalDir, paths.stateDir)) ||
    !disjoint(paths.nextJournalDir, paths.priorConfig) || !disjoint(paths.nextJournalDir, paths.nextConfig) ||
    [paths.priorConfig, paths.nextConfig].some(config =>
      [paths.stateDir, paths.priorJournalDir].some(dir => !disjoint(dir, config)))) return invalid();
  const separate = [paths.supervisorDir, paths.evidenceDir];
  for (const selected of separate) {
    if (inside(root, selected) || inside(selected, root)) return invalid();
    if (!disjoint(selected, paths.stateDir) || !disjoint(selected, paths.priorJournalDir) ||
      !disjoint(selected, paths.nextJournalDir) || !disjoint(selected, paths.priorConfig) ||
      !disjoint(selected, paths.nextConfig) || !disjoint(selected, dirname(paths.priorConfig)) ||
      !disjoint(selected, dirname(paths.nextConfig))) return invalid();
  }
  if (!disjoint(separate[0], separate[1])) return invalid();
  const modes = {
    supervisor: privateDirectory(paths.supervisorDir, [0o700]),
    evidence: privateDirectory(paths.evidenceDir, [0o700]),
    next: privateDirectory(paths.nextJournalDir, [0o700]),
    state: privateDirectory(paths.stateDir, [0o700, 0o500]),
    prior: privateDirectory(paths.priorJournalDir, [0o700, 0o500]),
  };
  for (const config of [paths.priorConfig, paths.nextConfig]) {
    if (!exists(config)) return invalid();
    const parent = dirname(config);
    const s = lstatSync(parent, { bigint: true });
    if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== BigInt(uid()) ||
      (s.mode & 0o7777n) !== 0o700n) return invalid();
  }
  return { paths, root, sourceDirs, dirs: modes };
}
function parsePins(input: unknown): Pins {
  return pinsSchema.parse(input);
}
function flagsOf(flagsIn: Partial<GateFlags>): GateFlags {
  return {
    handoffVerified: flagsIn.handoffVerified === true,
    pinsVerified: flagsIn.pinsVerified === true,
    evidenceStoreVerified: flagsIn.evidenceStoreVerified === true,
    providerEvidenceGate: flagsIn.providerEvidenceGate ?? 'unverified',
    v3Grant: flagsIn.v3Grant ?? 'unverified',
  };
}
function result(
  state: 'blocked' | 'unmanaged-legacy' | 'offline-ready',
  reason: string,
  extra: {
    selectedEpoch?: 'next' | null;
    selectionDigest?: string | null;
    lifecycle?: 'none' | 'selected-not-started' | 'stopped' | 'ambiguous' | 'unverified';
    sequence?: number;
    flags?: Partial<GateFlags>;
  } = {},
) {
  const flags = flagsOf(extra.flags ?? {});
  return Object.freeze({
    schemaVersion: 1 as const,
    mode: 'offline-diagnostic-supervisor-epoch' as const,
    state, reason,
    selectedEpoch: extra.selectedEpoch ?? null,
    selectionDigest: extra.selectionDigest ?? null,
    lifecycle: extra.lifecycle ?? 'none',
    sequence: extra.sequence ?? 0,
    ...flags,
    realActivationBlocked: true as const,
    realActivationBlockedReason: 'missing-shared-external-guarantees-and-provider-adapter' as const,
    executionAuthorized: false as const,
    providerVerified: false as const,
    workerLaunchPermitted: false as const,
    externalAntiRollbackPinStore: false as const,
    moduleExternalNetworkUsed: false as const,
    moduleInferenceUsed: false as const,
    automaticActivation: false as const,
    automaticReplay: false as const,
    globalWriterExclusion: false as const,
  });
}
function parseEvidenceText<T>(input: unknown, schema: z.ZodType<T>): T {
  if (typeof input !== 'string' || input.length === 0 ||
    input.length > MAX_EVIDENCE_BYTES || Buffer.byteLength(input, 'utf8') > MAX_EVIDENCE_BYTES) {
    return invalid();
  }
  return schema.parse(decodeDeliveryJson(Buffer.from(input, 'utf8')));
}
function markerBytes(path: string, max = 4096): Buffer {
  return readPrivate(path, max);
}
function checkToken(path: string, expected: string) {
  const raw = readPrivate(path, 160).toString('utf8');
  if (raw !== expected) return invalid();
}
function assertPrivateControl(path: string) {
  const s = lstatSync(path, { bigint: true });
  if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== BigInt(uid()) ||
    (s.mode & 0o7777n) !== 0o700n) return invalid();
}
function readConfig(path: string, root: string) {
  if (!disjoint(root, path)) return invalid();
  const beforeRaw = privateRelayFile(path);
  const cfg = localRelayConfig(path);
  const afterRaw = privateRelayFile(path);
  if (beforeRaw.compare(afterRaw) !== 0 || !isAbsolute(cfg.privateKeyPath) ||
    resolve(cfg.privateKeyPath) !== cfg.privateKeyPath) return invalid();
  return { cfg, raw: beforeRaw, sha256: sha256(beforeRaw) };
}
function selectionBase(paths: PathInput, pins: Pins, nextConfigSha256: string, dirs: ReturnType<typeof validateLayout>['dirs']): z.infer<typeof selectionBaseSchema> {
  return selectionBaseSchema.parse({
    schemaVersion: 1, mode: 'offline-supervisor-epoch-selection', epoch: 'next',
    transitionId: pins.transitionId,
    planDigest: pins.planDigest, consentDigest: pins.consentDigest, activationDigest: pins.activationDigest,
    nextConfigSha256,
    nextDirectory: dirs.next, evidenceDirectory: dirs.evidence, supervisorDirectory: dirs.supervisor,
    evidencePin: pins.evidencePin,
    v3GrantDigest: pins.agentObservationGrant ? grantPinDigest(pins.agentObservationGrant) : null,
  });
}
function readSupervisorState(dir: string, dirId: DirectoryIdentity) {
  const names = listNames(dir);
  const allowed = new Set([SELECTION, ...Array.from({ length: MAX_ATTEMPTS }, (_, i) => `start-${String(i + 1).padStart(4, '0')}.json`),
    ...Array.from({ length: MAX_ATTEMPTS }, (_, i) => `stop-${String(i + 1).padStart(4, '0')}.json`)]);
  if (names.some(name => !allowed.has(name))) return invalid();
  const hasSelection = names.includes(SELECTION);
  const lifecycleNames = names.filter(name => name !== SELECTION);
  if (!hasSelection) {
    if (lifecycleNames.length > 0) throw new SupervisorBlocked('selection-required');
    return { selection: null as Selection | null, selectionRaw: null as Buffer | null, starts: [] as StartRecord[], stops: [] as StopRecord[], unmatched: false, lastStopDigest: null as string | null, lifecycle: 'none' as const, chainLength: 0, headDigest: null as string | null };
  }
  const selectionRead = readCanonical(join(dir, SELECTION), MAX_SELECTION);
  const selection = selectionSchema.parse(selectionRead.value);
  if (!same(selection.supervisorDirectory, dirId)) return invalid();
  const starts: StartRecord[] = [];
  const stops: StopRecord[] = [];
  const chain: string[] = [];
  let previousStopDigest: string | null = null;
  const startNames = lifecycleNames.filter(name => name.startsWith('start-')).sort();
  const stopNames = lifecycleNames.filter(name => name.startsWith('stop-')).sort();
  const startBySeq = new Map<number, { raw: Buffer; value: StartRecord }>();
  const stopBySeq = new Map<number, { raw: Buffer; value: StopRecord }>();
  for (const name of startNames) {
    const match = /^start-([0-9]{4})\.json$/.exec(name);
    if (!match) return invalid();
    const read = readCanonical(join(dir, name), MAX_LIFECYCLE);
    const value = startSchema.parse(read.value);
    if (value.sequence !== Number(match[1]) || startBySeq.has(value.sequence)) return invalid();
    startBySeq.set(value.sequence, { raw: read.raw, value });
  }
  for (const name of stopNames) {
    const match = /^stop-([0-9]{4})\.json$/.exec(name);
    if (!match) return invalid();
    const read = readCanonical(join(dir, name), MAX_LIFECYCLE);
    const value = stopSchema.parse(read.value);
    if (value.sequence !== Number(match[1]) || stopBySeq.has(value.sequence)) return invalid();
    stopBySeq.set(value.sequence, { raw: read.raw, value });
  }
  if (stopBySeq.size > startBySeq.size) return invalid();
  if ([...stopBySeq.keys()].some(sequence => sequence > startBySeq.size)) return invalid();
  let unmatched = false;
  for (let i = 1; i <= startBySeq.size; i++) {
    const start = startBySeq.get(i), stop = stopBySeq.get(i);
    if (!start || start.value.sequence !== i || start.value.selectionDigest !== selection.selectionDigest ||
      start.value.previousStopDigest !== previousStopDigest) return invalid();
    starts.push(start.value);
    chain.push(sha256(start.raw));
    if (stop) {
      if (stop.value.sequence !== i || stop.value.selectionDigest !== selection.selectionDigest ||
        stop.value.startDigest !== sha256(start.raw)) return invalid();
      stops.push(stop.value);
      previousStopDigest = sha256(stop.raw);
      chain.push(previousStopDigest);
    } else {
      if (i !== startBySeq.size) return invalid();
      unmatched = true;
    }
  }
  if (stopBySeq.size === startBySeq.size && startBySeq.size === 0 && stopBySeq.size !== 0) return invalid();
  const lifecycle = unmatched ? 'ambiguous' as const : starts.length === 0 ? 'none' as const : 'stopped' as const;
  return {
    selection, selectionRaw: selectionRead.raw, starts, stops, unmatched,
    lastStopDigest: previousStopDigest, lifecycle,
    chainLength: chain.length, headDigest: chain.at(-1) ?? null,
  };
}
function assertLifecycleHead(
  state: ReturnType<typeof readSupervisorState>, pin: z.infer<typeof lifecyclePinSchema> | undefined,
) {
  if (!state.selection) return invalid();
  if (!pin) throw new SupervisorBlocked('lifecycle-pin-required');
  if (pin.selectionDigest !== state.selection.selectionDigest ||
    pin.sequence !== state.chainLength || pin.head !== state.headDigest) {
    throw new SupervisorBlocked('lifecycle-pin-mismatch');
  }
}
function nextLifecyclePin(
  selectionDigest: string, state: ReturnType<typeof readSupervisorState>,
) {
  return lifecyclePinSchema.parse({
    schemaVersion: 1, mode: 'offline-supervisor-lifecycle-head',
    selectionDigest, sequence: state.chainLength, head: state.headDigest,
  });
}
function selectionMatches(selection: Selection, base: z.infer<typeof selectionBaseSchema>) {
  const { selectionId: _id, selectionDigest: _digest, ...actual } = selection;
  void _id; void _digest;
  return same(actual, base);
}

function verifyGates(paths: PathInput, root: string, pins: Pins, providerEvidence: string | null | undefined, now: Date) {
  const flags: Partial<GateFlags> = {};
  const rotationInput = {
    stateDir: paths.stateDir, priorConfig: paths.priorConfig, priorJournalDir: paths.priorJournalDir,
    nextConfig: paths.nextConfig, nextJournalDir: paths.nextJournalDir,
  };
  try {
    let priorCfg: ReturnType<typeof localRelayConfig>, nextCfg: ReturnType<typeof localRelayConfig>;
    let priorRaw: Buffer, nextRaw: Buffer;
    try {
      const prior = readConfig(paths.priorConfig, root);
      const next = readConfig(paths.nextConfig, root);
      priorCfg = prior.cfg; nextCfg = next.cfg;
      priorRaw = prior.raw; nextRaw = next.raw;
    } catch { throw new SupervisorBlocked('configuration-unverified', flags); }
    if (priorCfg.privateKeyPath !== nextCfg.privateKeyPath) {
      throw new SupervisorBlocked('configuration-unverified', flags);
    }
    if (priorCfg.github.repository !== nextCfg.github.repository ||
      priorCfg.github.appId !== nextCfg.github.appId || priorCfg.github.appSlug !== nextCfg.github.appSlug ||
      priorCfg.github.installationId !== nextCfg.github.installationId ||
      priorCfg.github.binding.repositoryId !== nextCfg.github.binding.repositoryId ||
      priorCfg.github.binding.dotPrincipalId !== nextCfg.github.binding.dotPrincipalId ||
      priorCfg.github.binding.agentPrincipalId !== nextCfg.github.binding.agentPrincipalId ||
      priorCfg.github.binding.sessionId !== nextCfg.github.binding.sessionId ||
      priorCfg.github.binding.taskId !== nextCfg.github.binding.taskId ||
      priorCfg.github.binding.runId !== nextCfg.github.binding.runId ||
      priorCfg.github.binding.attempt !== nextCfg.github.binding.attempt ||
      priorCfg.github.binding.mailboxId === nextCfg.github.binding.mailboxId ||
      priorCfg.github.binding.pullRequestNumber === nextCfg.github.binding.pullRequestNumber) {
      throw new SupervisorBlocked('configuration-unverified', flags);
    }
    for (const selected of [paths.supervisorDir, paths.evidenceDir]) {
      if (!disjoint(selected, priorCfg.privateKeyPath) || !disjoint(selected, nextCfg.privateKeyPath)) {
        throw new SupervisorBlocked('configuration-unverified', flags);
      }
    }
    let priorBindingHash: string, nextBindingHash: string;
    try {
      priorBindingHash = bindingDigest(priorCfg.github.binding);
      nextBindingHash = bindingDigest(nextCfg.github.binding);
    } catch { throw new SupervisorBlocked('configuration-unverified', flags); }
    let priorJournalRaw: Buffer;
    try {
      priorJournalRaw = privateRelayFile(join(paths.priorJournalDir, JOURNAL));
      if (priorJournalRaw.length > 16384) return invalid();
    } catch { throw new SupervisorBlocked('retirement-unverified', flags); }

    try {
      const inspected = inspectDiagnosticRotationTransition(rotationInput, root, pins.planDigest);
      if (inspected.status !== 'activated-marker-observed' || inspected.planDigest !== pins.planDigest ||
        inspected.transitionId !== pins.transitionId) throw new Error('status');
    } catch { throw new SupervisorBlocked('retirement-unverified', flags); }

    let retiredRaw: Buffer | null = null;
    try {
      const stateId = dirIdentity(lstatSync(paths.stateDir, { bigint: true }));
      const priorId = dirIdentity(lstatSync(paths.priorJournalDir, { bigint: true }));
      const nextId = dirIdentity(lstatSync(paths.nextJournalDir, { bigint: true }));
      for (const dir of [...new Set([paths.stateDir, paths.priorJournalDir])].sort()) {
        assertPrivateControl(dirname(paths.priorConfig));
        assertPrivateControl(dirname(paths.nextConfig));
        const stat = lstatSync(dir, { bigint: true });
        if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== BigInt(uid()) ||
          (stat.mode & 0o7777n) !== 0o500n) throw new Error('retired mode');
        const raw = markerBytes(join(dir, RETIRED), MAX_SELECTION);
        if (retiredRaw !== null && raw.compare(retiredRaw) !== 0) throw new Error('retired mismatch');
        retiredRaw = raw;
        const decoded = decodeDeliveryJson(raw);
        if (Buffer.from(canonicalDeliveryJson(decoded) + '\n', 'utf8').compare(raw) !== 0) throw new Error('retired canonical');
        const retired = z.strictObject({
          schemaVersion: z.literal(1), mode: z.literal('durable-diagnostic-source-retirement'),
          transitionId: uuid, planDigest: hash, consentDigest: hash,
          priorConfigSha256: hash, nextConfigSha256: hash,
          priorBindingDigest: hash, nextBindingDigest: hash,
          priorJournalSha256: hash, priorPosts: z.number().int().min(1).max(100),
          priorReservedRequests: z.number().int().min(0).max(100),
          stateDirectory: directoryIdentity, priorDirectory: directoryIdentity, nextDirectory: directoryIdentity,
          journalRetained: z.literal(true), sourceLockRetained: z.literal(true),
          providerVerified: z.literal(false), executionAuthorized: z.literal(false),
        }).parse(decoded);
        if (retired.planDigest !== pins.planDigest || retired.consentDigest !== pins.consentDigest ||
          retired.transitionId !== pins.transitionId ||
          retired.priorConfigSha256 !== sha256(priorRaw) || retired.nextConfigSha256 !== sha256(nextRaw) ||
          retired.priorBindingDigest !== priorBindingHash || retired.nextBindingDigest !== nextBindingHash ||
          retired.priorJournalSha256 !== sha256(priorJournalRaw) ||
          !same(retired.stateDirectory, stateId) || !same(retired.priorDirectory, priorId) ||
          !same(retired.nextDirectory, nextId) ||
          retired.journalRetained !== true || retired.sourceLockRetained !== true ||
          retired.providerVerified !== false || retired.executionAuthorized !== false) throw new Error('retired pin');
        checkToken(join(dir, LOCK), `${LOCK_PREFIX}${pins.transitionId}:source\n`);
      }
      if (retiredRaw === null) throw new Error('missing retired');
      const sourcePendingRaw = readRotationPendingBytes(rotationPendingPath(paths.priorConfig));
      if (sourcePendingRaw === null) throw new Error('source pending');
      const sourcePending = parseRotationPending(sourcePendingRaw);
      if (sourcePending.role !== 'source' || sourcePending.transitionId !== pins.transitionId ||
        sourcePending.planDigest !== pins.planDigest || sourcePending.consentDigest !== pins.consentDigest ||
        sourcePending.configSha256 !== sha256(priorRaw)) throw new Error('source pending fields');
      if (readRotationCompletedBytes(rotationCompletedPath(paths.priorConfig)) !== null) throw new Error('source completed');
      checkToken(paths.priorConfig + '.send.lock', `${LOCK_PREFIX}${pins.transitionId}:source-send\n`);
    } catch { throw new SupervisorBlocked('retirement-unverified', flags); }

    let activationDigest: string;
    try {
      if (!same(listNames(paths.nextJournalDir), [EPOCH, JOURNAL, TRANSITION])) throw new Error('destination files');
      const handoff = assertDiagnosticRuntimeHandoff(paths.nextJournalDir, paths.nextConfig);
      if (handoff.status !== 'offline-runtime-handoff-verified' ||
        handoff.transitionId !== pins.transitionId || handoff.activationDigest !== pins.activationDigest) {
        throw new Error('handoff');
      }
      activationDigest = handoff.activationDigest;
      const nextPendingRaw = readRotationPendingBytes(rotationPendingPath(paths.nextConfig));
      if (nextPendingRaw === null) throw new Error('destination pending');
      const nextPending = parseRotationPending(nextPendingRaw);
      if (nextPending.role !== 'destination' || nextPending.transitionId !== pins.transitionId ||
        nextPending.planDigest !== pins.planDigest || nextPending.consentDigest !== pins.consentDigest ||
        nextPending.configSha256 !== sha256(nextRaw)) throw new Error('destination pending fields');
      const nextCompletedRaw = readRotationCompletedBytes(rotationCompletedPath(paths.nextConfig));
      if (nextCompletedRaw === null) throw new Error('destination completed');
      const nextCompleted = parseRotationCompleted(nextCompletedRaw);
      if (nextCompleted.pendingSha256 !== sha256(nextPendingRaw)) throw new Error('destination completed mismatch');
    } catch { throw new SupervisorBlocked('handoff-unverified', flags); }
    if (activationDigest !== pins.activationDigest) throw new SupervisorBlocked('pin-mismatch', flags);

    let sealedJournalSha256: string;
    try {
      const rawJournal = privateRelayFile(join(paths.nextJournalDir, JOURNAL));
      if (rawJournal.length > 16384) return invalid();
      const journal = decodeDeliveryJson(rawJournal);
      const verified = verifyDiagnosticRuntimeActivation(paths.nextJournalDir, nextBindingHash, rawJournal, journal);
      if (verified.status !== 'offline-epoch-marker-verified' || verified.activationDigest !== pins.activationDigest) {
        throw new Error('activation');
      }
      // Offline supervisor has no worker: the sealed B.2 destination journal
      // must still be the initial staged bytes, not a locally evolved journal
      // that the permissive runtime verifier accepts for posts > 0.
      const initialJournal = z.object({
        posts: z.number().int().min(0), requests: z.array(z.unknown()),
      }).passthrough().parse(journal);
      if (initialJournal.posts !== 0 || initialJournal.requests.length !== 0) {
        throw new Error('destination-not-initial');
      }
      sealedJournalSha256 = sha256(rawJournal);
    } catch { throw new SupervisorBlocked('activation-unverified', flags); }
    flags.handoffVerified = true;

    let recovery: ReturnType<typeof inspectDiagnosticRotationStore>['recovery'];
    try {
      const store = inspectDiagnosticRotationStore(paths.evidenceDir, root, pins.evidencePin);
      recovery = store.recovery;
      if (!recovery.latestIntent || recovery.state !== 'reconciliation-declared' || recovery.epochs < 1 ||
        recovery.nextJournalVersion !== 2 || recovery.ancestralGuarantee !== 'activated-v2-exact' ||
        recovery.evidence !== 'caller-declared-unverified' || recovery.providerVerified !== false ||
        recovery.retirementVerified !== false || recovery.executionAuthorized !== false ||
        recovery.automaticReplay !== false || recovery.automaticActivation !== false ||
        pins.evidencePin.sequence !== recovery.epochs * 4) throw new Error('store state');
    } catch { throw new SupervisorBlocked('evidence-store-unverified', flags); }
    const intent = recovery.latestIntent;
    const configProvider = {
      repository: nextCfg.github.repository, appId: nextCfg.github.appId,
      appSlug: nextCfg.github.appSlug, installationId: nextCfg.github.installationId,
    };
    if (intent.planDigest !== pins.planDigest || intent.operatorConsentDigest !== pins.consentDigest ||
      !same(intent.provider, configProvider) ||
      intent.priorConfigSha256 !== sha256(priorRaw) || intent.nextConfigSha256 !== sha256(nextRaw) ||
      intent.priorBindingDigest !== priorBindingHash || intent.nextBindingDigest !== nextBindingHash ||
      intent.priorJournalSha256 !== sha256(priorJournalRaw) ||
      intent.nextJournalSha256 === null || intent.nextJournalSha256 !== sealedJournalSha256) {
      throw new SupervisorBlocked('evidence-mismatch', flags);
    }
    flags.evidenceStoreVerified = true;

    if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
      throw new SupervisorBlocked('provider-evidence-mismatch', flags);
    }
    if (providerEvidence === null || providerEvidence === undefined) {
      throw new SupervisorBlocked('provider-evidence-required', flags);
    }
    let evidence;
    try {
      evidence = parseEvidenceText(providerEvidence, providerEvidenceSchema);
    } catch { throw new SupervisorBlocked('provider-evidence-invalid', flags); }
    const nowMs = now.getTime(), observedMs = Date.parse(evidence.observedAt);
    if (evidence.repository !== configProvider.repository || evidence.appId !== configProvider.appId ||
      evidence.appSlug !== configProvider.appSlug || evidence.installationId !== configProvider.installationId ||
      evidence.mailboxId !== nextCfg.github.binding.mailboxId ||
      evidence.pullRequestNumber !== nextCfg.github.binding.pullRequestNumber ||
      observedMs > nowMs || nowMs - observedMs > PROVIDER_TTL_MS) {
      throw new SupervisorBlocked('provider-evidence-mismatch', flags);
    }
    flags.providerEvidenceGate = 'declared-unverified-data-matching';

    if (pins.agentObservationGrant) {
      flags.v3Grant = 'blocked-unverified';
      throw new SupervisorBlocked('v3-grant-unverified', flags);
    }
    flags.v3Grant = 'not-configured';
    if (privateRelayFile(paths.priorConfig).compare(priorRaw) !== 0 ||
      privateRelayFile(paths.nextConfig).compare(nextRaw) !== 0) {
      throw new SupervisorBlocked('state-changed-during-verification', flags);
    }
    flags.pinsVerified = true;
    return { flags: flagsOf(flags), nextCfg, nextRaw };
  } catch (error) {
    if (error instanceof SupervisorBlocked) throw new SupervisorBlocked(error.reason, { ...flags, ...error.flags });
    throw new SupervisorBlocked('state-or-pin-unverified', flags);
  }
}

function lockSet(paths: PathInput) {
  return [...new Set([
    paths.supervisorDir, paths.evidenceDir, paths.stateDir, paths.priorJournalDir, paths.nextJournalDir,
    dirname(paths.priorConfig), dirname(paths.nextConfig),
  ])].sort();
}
function detectMarkers(paths: PathInput) {
  const sourceDirs = [...new Set([paths.stateDir, paths.priorJournalDir])];
  const retired = sourceDirs.some(dir => exists(join(dir, RETIRED)));
  const any = retired || sourceDirs.some(dir => exists(join(dir, EPOCH))) ||
    exists(join(paths.nextJournalDir, TRANSITION)) || exists(join(paths.nextJournalDir, EPOCH)) ||
    exists(join(paths.nextJournalDir, JOURNAL)) || listNames(paths.nextJournalDir).length > 0 ||
    [paths.priorConfig, paths.nextConfig].some(config =>
      exists(rotationPendingPath(config)) || exists(rotationCompletedPath(config)));
  return { retired, any };
}

export type DiagnosticSupervisorDecision = ReturnType<typeof result>;

/** Read-only offline observation of whether a future supervisor may restart
 * the selected destination epoch. It never writes, starts processes, reads
 * signing keys, contacts the provider or grants real activation. */
export function evaluateDiagnosticSupervisorEpoch(
  pathsInput: unknown, rootInput: string, pinsInput: unknown,
  providerEvidence: string | null | undefined, now: Date = new Date(),
): DiagnosticSupervisorDecision {
  let flags: Partial<GateFlags> = {};
  try {
    const layout = validateLayout(pathInput(pathsInput), rootInput);
    const { paths } = layout;
    const pins = parsePins(pinsInput);
    let supervisorState: ReturnType<typeof readSupervisorState>;
    try { supervisorState = readSupervisorState(paths.supervisorDir, layout.dirs.supervisor); }
    catch (error) {
      if (error instanceof SupervisorBlocked) throw error;
      throw new SupervisorBlocked('state-unverified');
    }
    const markers = detectMarkers(paths);
    if (!supervisorState.selection) {
      if (pins.lifecyclePin !== undefined) {
        throw new SupervisorBlocked('lifecycle-pin-without-selection', flags);
      }
      if (!markers.any) return result('unmanaged-legacy', 'pristine-no-rotation');
      if (!markers.retired) return result('blocked', 'selection-required');
      try {
        verifyGates(paths, layout.root, pins, providerEvidence, now);
      } catch (error) {
        if (error instanceof SupervisorBlocked) {
          return result('blocked', error.reason, { flags: { ...flags, ...error.flags } });
        }
        return result('blocked', 'state-or-pin-unverified', { flags });
      }
      return result('blocked', 'retired-source-without-selection');
    }
    if (pins.lifecyclePin === undefined) {
      throw new SupervisorBlocked('lifecycle-pin-required', flags);
    }
    assertLifecycleHead(supervisorState, pins.lifecyclePin);
    const expectedGrantDigest = pins.agentObservationGrant ? grantPinDigest(pins.agentObservationGrant) : null;
    if (pins.agentObservationGrant &&
      supervisorState.selection.v3GrantDigest !== expectedGrantDigest) {
      throw new SupervisorBlocked('v3-grant-unverified', { v3Grant: 'blocked-unverified' });
    }
    let nextRaw: Buffer;
    try {
      const nextRead = readConfig(paths.nextConfig, layout.root);
      nextRaw = nextRead.raw;
    } catch { throw new SupervisorBlocked('configuration-unverified'); }
    const base = selectionBase(paths, pins, sha256(nextRaw), layout.dirs);
    if (!selectionMatches(supervisorState.selection, base)) {
      throw new SupervisorBlocked('selection-mismatch');
    }
    if (supervisorState.unmatched) {
      return result('blocked', 'crash-ambiguous', {
        selectedEpoch: 'next', selectionDigest: supervisorState.selection.selectionDigest,
        lifecycle: 'ambiguous', sequence: supervisorState.starts.length,
      });
    }
    const gates = verifyGates(paths, layout.root, pins, providerEvidence, now);
    flags = gates.flags;
    return result('offline-ready', 'offline-gates-satisfied', {
      selectedEpoch: 'next', selectionDigest: supervisorState.selection.selectionDigest,
      lifecycle: supervisorState.starts.length === 0 ? 'selected-not-started' : 'stopped',
      sequence: supervisorState.starts.length, flags,
    });
  } catch (error) {
    if (error instanceof SupervisorBlocked) return result('blocked', error.reason, { flags: { ...flags, ...error.flags } });
    return result('blocked', 'state-or-pin-unverified', { flags });
  }
}

/** Offline evaluation of a future worker launch after a start intent. It
 * requires confirmed persistence evidence of the exact start lifecycle pin
 * before any launch step could ever be considered. This module cannot verify
 * an independent durable anti-rollback store, so matching caller-declared
 * evidence still fails closed and `workerLaunchPermitted` is always false. */
export function evaluateDiagnosticSupervisorWorkerLaunch(
  pathsInput: unknown, rootInput: string, pinsInput: unknown,
  providerEvidence: string | null | undefined,
  persistenceEvidence: string | null | undefined, now: Date = new Date(),
): DiagnosticSupervisorDecision {
  let flags: Partial<GateFlags> = {};
  let selectedEpoch: 'next' | null = null;
  let selectionDigest: string | null = null;
  let sequence = 0;
  try {
    const layout = validateLayout(pathInput(pathsInput), rootInput);
    const { paths } = layout;
    const pins = parsePins(pinsInput);
    let supervisorState: ReturnType<typeof readSupervisorState>;
    try { supervisorState = readSupervisorState(paths.supervisorDir, layout.dirs.supervisor); }
    catch (error) {
      if (error instanceof SupervisorBlocked) throw error;
      throw new SupervisorBlocked('state-unverified');
    }
    if (!supervisorState.selection) throw new SupervisorBlocked('selection-required');
    selectedEpoch = 'next';
    selectionDigest = supervisorState.selection.selectionDigest;
    sequence = supervisorState.starts.length;
    assertLifecycleHead(supervisorState, pins.lifecyclePin);
    if (!supervisorState.unmatched) throw new SupervisorBlocked('no-pending-start');
    const expectedGrantDigest = pins.agentObservationGrant ? grantPinDigest(pins.agentObservationGrant) : null;
    if (pins.agentObservationGrant && supervisorState.selection.v3GrantDigest !== expectedGrantDigest) {
      flags = { v3Grant: 'blocked-unverified' };
      throw new SupervisorBlocked('v3-grant-unverified', flags);
    }
    let nextRaw: Buffer;
    try {
      nextRaw = readConfig(paths.nextConfig, layout.root).raw;
    } catch { throw new SupervisorBlocked('configuration-unverified'); }
    const base = selectionBase(paths, pins, sha256(nextRaw), layout.dirs);
    if (!selectionMatches(supervisorState.selection, base)) throw new SupervisorBlocked('selection-mismatch');
    const gates = verifyGates(paths, layout.root, pins, providerEvidence, now);
    flags = gates.flags;
    if (persistenceEvidence === null || persistenceEvidence === undefined) {
      throw new SupervisorBlocked('pin-persistence-required', flags);
    }
    let persistence;
    try {
      persistence = parseEvidenceText(persistenceEvidence, persistenceEvidenceSchema);
    } catch { throw new SupervisorBlocked('pin-persistence-invalid', flags); }
    if (!same(persistence.pin, pins.lifecyclePin)) {
      throw new SupervisorBlocked('pin-persistence-mismatch', flags);
    }
    throw new SupervisorBlocked('external-pin-persistence-unverified', flags);
  } catch (error) {
    if (error instanceof SupervisorBlocked) {
      return result('blocked', error.reason, {
        selectedEpoch, selectionDigest, sequence,
        flags: { ...flags, ...error.flags },
      });
    }
    return result('blocked', 'state-or-pin-unverified', { selectedEpoch, selectionDigest, sequence, flags });
  }
}

/** Explicit one-time durable epoch selection under directory locks. Writes only
 * the immutable selection record in the selected supervisor directory. */
export function selectDiagnosticSupervisorEpoch(
  pathsInput: unknown, rootInput: string, pinsInput: unknown,
  providerEvidence: string | null | undefined, now: Date = new Date(),
) {
  let gate: ReturnType<typeof acquireDirectoryLocks> | null = null;
  try {
    const layout = validateLayout(pathInput(pathsInput), rootInput);
    const { paths } = layout;
    const pins = parsePins(pinsInput);
    if (pins.lifecyclePin !== undefined) return invalid();
    gate = acquireDirectoryLocks(lockSet(paths));
    let state: ReturnType<typeof readSupervisorState>;
    try { state = readSupervisorState(paths.supervisorDir, layout.dirs.supervisor); }
    catch { return invalid(); }
    if (state.selection || listNames(paths.supervisorDir).length !== 0) return invalid();
    const gates = verifyGates(paths, layout.root, pins, providerEvidence, now);
    if (listNames(paths.supervisorDir).length !== 0) return invalid();
    const base = selectionBase(paths, pins, sha256(gates.nextRaw), layout.dirs);
    const record = selectionBaseSchema.parse({ ...base });
    const selectionWithoutDigest = { ...record, selectionId: randomUUID() };
    const selection = selectionSchema.parse({
      ...selectionWithoutDigest,
      selectionDigest: selectionDigestOf(selectionWithoutDigest),
    });
    const raw = canonicalDeliveryJson(selection) + '\n';
    writeExclusive(paths.supervisorDir, layout.dirs.supervisor, SELECTION, raw, MAX_SELECTION);
    const reread = readSupervisorState(paths.supervisorDir, layout.dirs.supervisor);
    if (!reread.selection || reread.selection.selectionDigest !== selection.selectionDigest) return invalid();
    const lifecyclePin = nextLifecyclePin(selection.selectionDigest, reread);
    return Object.freeze({
      ...result('offline-ready', 'selection-recorded', {
        selectedEpoch: 'next', selectionDigest: selection.selectionDigest,
        lifecycle: 'selected-not-started', sequence: 0, flags: gates.flags,
      }),
      selectionStatus: 'sealed' as const,
      lifecyclePin,
    });
  } catch {
    return invalid();
  } finally {
    if (gate) {
      try { gate.releaseAll(); } catch { /* unknown residue remains fail-closed */ }
    }
  }
}

/** Record a durable start-intent before launching one supervisor-owned worker.
 * Revalidates every gate and refuses an unmatched or conflicting state. */
export function recordDiagnosticSupervisorStart(
  pathsInput: unknown, rootInput: string, pinsInput: unknown,
  providerEvidence: string | null | undefined, now: Date = new Date(),
) {
  let gate: ReturnType<typeof acquireDirectoryLocks> | null = null;
  try {
    const layout = validateLayout(pathInput(pathsInput), rootInput);
    const { paths } = layout;
    const pins = parsePins(pinsInput);
    if (!(now instanceof Date) || !Number.isFinite(now.getTime())) return invalid();
    gate = acquireDirectoryLocks(lockSet(paths));
    const state = readSupervisorState(paths.supervisorDir, layout.dirs.supervisor);
    if (!state.selection || state.unmatched) return invalid();
    assertLifecycleHead(state, pins.lifecyclePin);
    const expectedGrantDigest = pins.agentObservationGrant ? grantPinDigest(pins.agentObservationGrant) : null;
    if (pins.agentObservationGrant && state.selection.v3GrantDigest !== expectedGrantDigest) return invalid();
    const nextRead = readConfig(paths.nextConfig, layout.root);
    const base = selectionBase(paths, pins, sha256(nextRead.raw), layout.dirs);
    if (!selectionMatches(state.selection, base)) return invalid();
    const gates = verifyGates(paths, layout.root, pins, providerEvidence, now);
    const rechecked = readSupervisorState(paths.supervisorDir, layout.dirs.supervisor);
    if (!rechecked.selection || rechecked.selection.selectionDigest !== state.selection.selectionDigest ||
      rechecked.unmatched || rechecked.starts.length !== state.starts.length ||
      rechecked.lastStopDigest !== state.lastStopDigest) return invalid();
    assertLifecycleHead(rechecked, pins.lifecyclePin);
    const sequence = rechecked.starts.length + 1;
    if (sequence > MAX_ATTEMPTS) return invalid();
    const start = startSchema.parse({
      schemaVersion: 1, mode: 'offline-supervisor-start-intent', sequence,
      selectionDigest: rechecked.selection.selectionDigest,
      previousStopDigest: rechecked.lastStopDigest,
      startedAt: now.toISOString(),
    });
    const startRaw = canonicalDeliveryJson(start) + '\n';
    writeExclusive(paths.supervisorDir, layout.dirs.supervisor,
      `start-${String(sequence).padStart(4, '0')}.json`, startRaw, MAX_LIFECYCLE);
    const after = readSupervisorState(paths.supervisorDir, layout.dirs.supervisor);
    if (!after.unmatched || after.starts.length !== sequence || after.headDigest !== sha256(startRaw)) return invalid();
    return Object.freeze({
      ...result('offline-ready', 'start-intent-recorded', {
        selectedEpoch: 'next', selectionDigest: rechecked.selection.selectionDigest,
        lifecycle: 'ambiguous', sequence, flags: gates.flags,
      }),
      startDigest: sha256(startRaw),
      lifecyclePin: nextLifecyclePin(rechecked.selection.selectionDigest, after),
    });
  } catch {
    return invalid();
  } finally {
    if (gate) {
      try { gate.releaseAll(); } catch { /* unknown residue remains fail-closed */ }
    }
  }
}

/** Record a stop-confirmation after the supervisor has verified stop itself.
 * It intentionally does not require fresh provider evidence, but never starts
 * anything, contacts the provider or removes artifacts. */
export function recordDiagnosticSupervisorStop(
  pathsInput: unknown, rootInput: string, pinsInput: unknown, now: Date = new Date(),
) {
  let gate: ReturnType<typeof acquireDirectoryLocks> | null = null;
  try {
    const layout = validateLayout(pathInput(pathsInput), rootInput);
    const { paths } = layout;
    if (!(now instanceof Date) || !Number.isFinite(now.getTime())) return invalid();
    const pins = parsePins(pinsInput);
    gate = acquireDirectoryLocks([paths.supervisorDir]);
    const state = readSupervisorState(paths.supervisorDir, layout.dirs.supervisor);
    if (!state.selection || !state.unmatched) return invalid();
    assertLifecycleHead(state, pins.lifecyclePin);
    const sequence = state.starts.length;
    const startRaw = readCanonical(join(paths.supervisorDir, `start-${String(sequence).padStart(4, '0')}.json`), MAX_LIFECYCLE).raw;
    const stop = stopSchema.parse({
      schemaVersion: 1, mode: 'offline-supervisor-stop-confirmed', sequence,
      selectionDigest: state.selection.selectionDigest, startDigest: sha256(startRaw),
      stoppedAt: now.toISOString(),
    });
    const stopRaw = canonicalDeliveryJson(stop) + '\n';
    writeExclusive(paths.supervisorDir, layout.dirs.supervisor,
      `stop-${String(sequence).padStart(4, '0')}.json`, stopRaw, MAX_LIFECYCLE);
    const after = readSupervisorState(paths.supervisorDir, layout.dirs.supervisor);
    if (after.unmatched || after.stops.length !== sequence || after.headDigest !== sha256(stopRaw)) return invalid();
    return Object.freeze({
      ...result('offline-ready', 'stop-confirmed', {
        selectedEpoch: 'next', selectionDigest: state.selection.selectionDigest,
        lifecycle: 'stopped', sequence,
      }),
      stopDigest: sha256(stopRaw),
      lifecyclePin: nextLifecyclePin(state.selection.selectionDigest, after),
    });
  } catch {
    return invalid();
  } finally {
    if (gate) {
      try { gate.releaseAll(); } catch { /* unknown residue remains fail-closed */ }
    }
  }
}

/** Explicit real-activation barrier. No offline contract can authorize a real
 * worker start until shared external guarantees and a real provider adapter exist. */
export function assertRealDiagnosticSupervisorActivationBlocked(): never {
  throw new Error('DI diagnostic supervisor real activation blocked: shared external guarantees and provider adapter are unavailable');
}
