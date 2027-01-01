import { createHash } from 'node:crypto';
import { z } from 'zod';
import { CAPACITY_JOURNAL_CANDIDATE as limit, decodeCapacityJournal, encodeCapacityJournal, type CapacityJournal } from './diagnostic-capacity-journal';
import { canonicalDeliveryJson, decodeDeliveryJson } from './snapshots';
import { baseCapacitySelectionSchema, baseCapacitySelectionDigest } from './diagnostic-capacity-selection';
import { prepareDiagnosticCapacityMigration } from './diagnostic-rotation-transaction';

const invalid = (): never => { throw new Error('Offline capacity seal chain invalid; do not reset or replay'); };
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const utc = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  .refine(v => Number.isFinite(Date.parse(v)) && new Date(Date.parse(v)).toISOString() === v);
const maxDescriptorBytes = 2048;
const maxArtifactBytes = limit.retainedEpochs * limit.maxBytes;
const importedSelectionSchema = baseCapacitySelectionSchema.extend({ migrationManifestDigest: hash });
const pinSchema = z.strictObject({
  selectionDigest: hash, sequence: z.number().int().min(0).max(limit.retainedEpochs), head: hash.nullable(),
}).refine(p => (p.sequence === 0) === (p.head === null));
export type CapacityPin = z.infer<typeof pinSchema>;
const descriptorFields = {
  schemaVersion: z.literal(1), mode: z.literal('offline-capacity-seal'), profile: z.literal(limit.profile),
  selectionDigest: hash, sequence: z.number().int().min(1).max(limit.retainedEpochs), previousHead: hash.nullable(),
  bindingDigest: hash, nextBindingDigest: hash, nextInitialSha256: hash,
  artifact: z.strictObject({
    sha256: hash, bytes: z.number().int().min(1).max(limit.maxBytes),
    posts: z.number().int().min(1).max(limit.maxPosts),
    ancestors: z.number().int().min(0).max(limit.maxAncestors),
    requests: z.number().int().min(0).max(limit.maxPosts),
    lastPostAt: utc, lastFingerprint: hash,
  }),
};
const sealSchema = z.strictObject({ ...descriptorFields, recordDigest: hash });
export type CapacitySeal = z.infer<typeof sealSchema>;

const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
const digest = (domain: string, value: unknown) => sha256(domain + '\n' + canonicalDeliveryJson(value));
const same = (a: unknown, b: unknown) => canonicalDeliveryJson(a) === canonicalDeliveryJson(b);
const copy = (v: unknown) => decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(v), 'utf8'));

export type CapacityMigrationEvidence = {
  readonly records: readonly unknown[];
  readonly binding: unknown;
  readonly live: Uint8Array;
  readonly source: unknown;
};

// Recompute the checked projection from the original evidence, not from a
// caller-supplied manifest or candidate. No enrollment or authentication.
function projectMigration(input: CapacityMigrationEvidence) {
  return prepareDiagnosticCapacityMigration(input.records, input.binding, input.live, input.source);
}
export function capacityMigrationSelection(migration: CapacityMigrationEvidence) {
  const projection = projectMigration(migration);
  return Object.freeze({ ...projection.selection, migrationManifestDigest: projection.manifestDigest });
}
function resolveSelection(input: unknown, migration?: CapacityMigrationEvidence) {
  if (migration === undefined) {
    const selection = baseCapacitySelectionSchema.parse(copy(input));
    return { selection, selectionDigest: baseCapacitySelectionDigest(selection), initial: null, importedEpochs: 0,
      importedPosts: 0, priorBindings: [] as string[], manifestDigest: null };
  }
  const selection = importedSelectionSchema.parse(copy(input));
  const projection = projectMigration(migration);
  if (!same(selection, { ...projection.selection, migrationManifestDigest: projection.manifestDigest })) return invalid();
  return { selection, selectionDigest: digest('di:offline-capacity-migrated-selection:v1', selection),
    initial: decodeCapacityJournal(projection.candidate), importedEpochs: projection.manifest.historicalEpochs.length,
    importedPosts: projection.manifest.livePosts, priorBindings: projection.manifest.historicalEpochs.map(e => e.bindingDigest),
    manifestDigest: projection.manifestDigest };
}

// The two selection domains cannot be interchanged, even for empty imports.
export function capacitySelectionDigest(input: unknown, migration?: CapacityMigrationEvidence): string {
  return resolveSelection(input, migration).selectionDigest;
}

function readJournal(input: Uint8Array) {
  if (!(input instanceof Uint8Array) || input.byteLength === 0 || input.byteLength > limit.maxBytes) return invalid();
  // Exact same private byte copy for both hash and decode.
  const bytes = Buffer.from(input);
  return { bytes, journal: decodeCapacityJournal(bytes) };
}

function initialFrom(source: CapacityJournal, nextBinding: string): CapacityJournal {
  if (source.posts === 0 || source.lastPostAt === null || source.lastFingerprint === null ||
    source.ancestors.length + source.requests.length > limit.maxAncestors) return invalid();
  return { ...source, bindingDigest: nextBinding, posts: 0,
    ancestors: [...source.ancestors, ...source.requests], requests: [] };
}

function sameReservations(a: CapacityJournal['ancestors'], b: CapacityJournal['ancestors']) {
  return a.length === b.length && a.every((r, i) => r.id === b[i].id && r.digest === b[i].digest);
}

function requireLive(current: CapacityJournal, expectedBinding: string, initial: CapacityJournal | null) {
  if (current.bindingDigest !== expectedBinding || !sameReservations(current.ancestors, initial?.ancestors ?? [])) return invalid();
  if (!initial) return;
  const newPosts = current.posts - initial.posts;
  const newRequests = current.requests.length - initial.requests.length;
  if (newPosts < 0 || newRequests < 0 || newRequests > newPosts ||
    !sameReservations(initial.requests, current.requests.slice(0, initial.requests.length))) return invalid();
  if (newPosts === 0) {
    if (current.lastPostAt !== initial.lastPostAt || current.lastFingerprint !== initial.lastFingerprint) return invalid();
  } else if (current.lastPostAt === null || (initial.lastPostAt !== null &&
    Date.parse(current.lastPostAt) <= Date.parse(initial.lastPostAt))) return invalid();
}

function describe(selectionDigest: string, sequence: number, previousHead: string | null, source: ReturnType<typeof readJournal>, nextBindingDigest: string): CapacitySeal {
  const j = source.journal;
  const initial = initialFrom(j, nextBindingDigest);
  const fields = {
    schemaVersion: 1 as const, mode: 'offline-capacity-seal' as const, profile: limit.profile,
    selectionDigest, sequence, previousHead, bindingDigest: j.bindingDigest, nextBindingDigest,
    nextInitialSha256: sha256(encodeCapacityJournal(initial)),
    artifact: { sha256: sha256(source.bytes), bytes: source.bytes.length, posts: j.posts,
      ancestors: j.ancestors.length, requests: j.requests.length, lastPostAt: j.lastPostAt, lastFingerprint: j.lastFingerprint },
  };
  const record = sealSchema.parse({ ...fields, recordDigest: digest('di:offline-capacity-seal:v1', fields) });
  if (Buffer.byteLength(canonicalDeliveryJson(record)) > maxDescriptorBytes) return invalid();
  return record;
}

function verify(selectionInput: unknown, pinInput: unknown, recordsInput: readonly unknown[], artifacts: readonly Uint8Array[],
  migration?: CapacityMigrationEvidence) {
  const resolved = resolveSelection(selectionInput, migration);
  const { selection, selectionDigest } = resolved;
  const pin = pinSchema.parse(copy(pinInput));
  if (pin.selectionDigest !== selectionDigest || !Array.isArray(recordsInput) || !Array.isArray(artifacts) ||
    recordsInput.length !== pin.sequence || artifacts.length !== pin.sequence ||
    pin.sequence + resolved.importedEpochs > limit.retainedEpochs) return invalid();
  // Bound descriptor bytes independently before parsing; journal bodies are
  // separate. No larger generic delivery-document allowance is introduced.
  let previousHead: string | null = null, expectedBinding = selection.firstBindingDigest;
  let initial: CapacityJournal | null = resolved.initial, artifactBytes = 0;
  const usedBindings = new Set([expectedBinding, ...resolved.priorBindings]);
  for (let i = 0; i < pin.sequence; i++) {
    const raw = canonicalDeliveryJson(recordsInput[i]);
    if (Buffer.byteLength(raw) > maxDescriptorBytes) return invalid();
    const record = sealSchema.parse(decodeDeliveryJson(Buffer.from(raw)));
    const source = readJournal(artifacts[i]);
    artifactBytes += source.bytes.length;
    if (artifactBytes > maxArtifactBytes || usedBindings.has(record.nextBindingDigest)) return invalid();
    requireLive(source.journal, expectedBinding, initial);
    const expected = describe(selectionDigest, i + 1, previousHead, source, record.nextBindingDigest);
    if (!same(expected, record)) return invalid();
    initial = initialFrom(source.journal, record.nextBindingDigest);
    previousHead = record.recordDigest;
    expectedBinding = record.nextBindingDigest;
    usedBindings.add(expectedBinding);
  }
  if (pin.head !== previousHead) return invalid();
  return { selectionDigest, pin, expectedBinding, initial, usedBindings, artifactBytes,
    importedEpochs: resolved.importedEpochs, importedPosts: resolved.importedPosts, manifestDigest: resolved.manifestDigest };
}

/** Verify caller-supplied evidence against an exact pin. Authenticity and
 * freshness of that pin, and rollback of the separately mutable live diary,
 * are not proven by this offline function. */
export function inspectCapacitySeals(selection: unknown, pin: unknown, records: readonly unknown[],
  artifacts: readonly Uint8Array[], liveBytes: Uint8Array, migration?: CapacityMigrationEvidence) {
  const chain = verify(selection, pin, records, artifacts, migration);
  const { journal: live } = readJournal(liveBytes);
  requireLive(live, chain.expectedBinding, chain.initial);
  return Object.freeze({ schemaVersion: 1, mode: 'offline-capacity-seal-inspection',
    sealedEpochs: chain.pin.sequence, retainedReservations: live.ancestors.length,
    currentReservedRequests: live.requests.length, artifactBytes: chain.artifactBytes,
    ...(chain.manifestDigest === null ? {} : { migrationManifestDigest: chain.manifestDigest,
      importedEpochs: chain.importedEpochs, importedPosts: chain.importedPosts }),
    pinMatch: 'caller-declared-only', externalPinAuthenticated: false, liveRollbackVerified: false,
    executionAuthorized: false, automaticReplay: false, automaticActivation: false } as const);
}

/** Prepare exactly one seal and a proposed pin advance. Caller must durably
 * publish artifact and descriptor, then independently compare-and-swap the
 * pin. This function performs none of those actions. */
export function prepareCapacitySeal(selection: unknown, pin: unknown, records: readonly unknown[],
  artifacts: readonly Uint8Array[], sourceBytes: Uint8Array, stagedNextBytes: Uint8Array, migration?: CapacityMigrationEvidence) {
  const chain = verify(selection, pin, records, artifacts, migration);
  if (chain.pin.sequence + chain.importedEpochs >= limit.retainedEpochs) return invalid();
  const source = readJournal(sourceBytes), staged = readJournal(stagedNextBytes);
  requireLive(source.journal, chain.expectedBinding, chain.initial);
  const nextBinding = staged.journal.bindingDigest;
  if (chain.usedBindings.has(nextBinding) || chain.artifactBytes + source.bytes.length > maxArtifactBytes) return invalid();
  const expectedInitial = encodeCapacityJournal(initialFrom(source.journal, nextBinding));
  if (!expectedInitial.equals(staged.bytes)) return invalid();
  const record = describe(chain.selectionDigest, chain.pin.sequence + 1, chain.pin.head, source, nextBinding);
  const nextPinProposal: CapacityPin = { selectionDigest: chain.selectionDigest, sequence: record.sequence, head: record.recordDigest };
  return Object.freeze({ schemaVersion: 1, mode: 'offline-capacity-seal-proposal',
    record, nextPinProposal, pinPersistenceVerified: false, externalPinAuthenticated: false,
    liveRollbackVerified: false, executionAuthorized: false, automaticActivation: false, automaticReplay: false } as const);
}
