import { createHash } from 'node:crypto';
import { z } from 'zod';
import { CAPACITY_JOURNAL_CANDIDATE as limit, decodeCapacityJournal, type CapacityJournal } from './diagnostic-capacity-journal';
import { capacitySelectionDigest, inspectCapacitySeals, prepareCapacitySeal, type CapacityMigrationEvidence, type CapacityPin, type CapacitySeal } from './diagnostic-capacity-seal';
import type { PinCasRequest, PinState } from './pin-node';
import { canonicalDeliveryJson, decodeDeliveryJson } from './snapshots';

const invalid = (): never => { throw new Error('Offline capacity monotonic pin blocked; do not reset or replay'); };
const hash = z.string().regex(/^[a-f0-9]{64}$/);
// One initial anchor, each post (including status-only), each seal.
const maxSequence = 1 + limit.retainedEpochs * (limit.maxPosts + 1) + limit.maxPosts;
const pinSchema = z.strictObject({ selectionDigest: hash, sequence: z.number().int().min(0).max(maxSequence), head: hash.nullable() })
  .refine(p => (p.sequence === 0) === (p.head === null));
const epochSchema = z.strictObject({ selectionDigest: hash, sequence: z.number().int().min(0).max(limit.retainedEpochs), head: hash.nullable() })
  .refine(p => (p.sequence === 0) === (p.head === null));
const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
const digest = (domain: string, value: unknown) => sha256(domain + '\n' + canonicalDeliveryJson(value));
const copy = (v: unknown) => decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(v), 'utf8'));

export type CapacityStateInput = {
  readonly epochPin: unknown;
  readonly records: readonly unknown[];
  readonly artifacts: readonly Uint8Array[];
  readonly live: Uint8Array;
  readonly migration?: CapacityMigrationEvidence;
};

/** A different domain from the rotation-only pin. Enroll this selection only
 * in an explicitly selected independent installation. No enrollment here. */
export function capacityMonotonicSelectionDigest(selection: unknown, migration?: CapacityMigrationEvidence): string {
  return digest('di:offline-capacity-monotonic-selection:v1', { capacitySelection: capacitySelectionDigest(selection, migration) });
}
function readBytes(input: Uint8Array) {
  if (!(input instanceof Uint8Array) || input.length === 0 || input.length > limit.maxBytes) return invalid();
  return Buffer.from(input);
}
function state(selectionInput: unknown, input: CapacityStateInput) {
  const selection = copy(selectionInput), epoch = epochSchema.parse(copy(input.epochPin));
  if (!Array.isArray(input.records) || !Array.isArray(input.artifacts) ||
    input.records.length !== epoch.sequence || input.artifacts.length !== epoch.sequence) return invalid();
  const records = input.records.map(record => {
    const raw = canonicalDeliveryJson(record);
    if (Buffer.byteLength(raw, 'utf8') > 2048) return invalid();
    return decodeDeliveryJson(Buffer.from(raw, 'utf8'));
  });
  const artifacts = input.artifacts.map(readBytes), live = readBytes(input.live), diary = decodeCapacityJournal(live);
  const evidence = inspectCapacitySeals(selection, epoch, records, artifacts, live, input.migration);
  // inspectCapacitySeals verified exact descriptor schema and digests against
  // private copies of both the artifacts and descriptors. The count includes
  // status-only posts, not just reservations; a rotation itself advances once.
  const posts = (records as unknown as CapacitySeal[]).reduce((sum, record) => sum + record.artifact.posts, 0);
  // The imported live posts already occurred in the legacy domain. Only
  // the anchor and new transitions advance the new pin.
  const sequence = 1 + epoch.sequence + posts + diary.posts - (evidence.importedPosts ?? 0);
  if (sequence < 1 || sequence > maxSequence) return invalid();
  return { selection, epoch, records, artifacts, live, diary, evidence, sequence,
    selectionDigest: capacityMonotonicSelectionDigest(selection, input.migration), migration: input.migration };
}
function commitment(selectionDigest: string, sequence: number, epoch: CapacityPin, live: Buffer): PinState {
  if (!Number.isSafeInteger(sequence) || sequence < 1 || sequence > maxSequence) return invalid();
  return { selectionDigest, sequence, head: digest('di:offline-capacity-monotonic-head:v1',
    { selectionDigest, sequence, epoch, liveSha256: sha256(live) }) };
}
function verify(selection: unknown, pinInput: unknown, input: CapacityStateInput) {
  const pin = pinSchema.parse(copy(pinInput)), current = state(selection, input);
  const expected = commitment(current.selectionDigest, current.sequence, current.epoch, current.live);
  if (pin.selectionDigest !== expected.selectionDigest || pin.sequence !== expected.sequence || pin.head !== expected.head) return invalid();
  return { pin, current };
}
function proposal(kind: 'anchor' | 'migration-anchor' | 'post' | 'rotation', pin: PinState, epoch: CapacityPin, live: Buffer) {
  const next = Object.freeze(commitment(pin.selectionDigest, pin.sequence + 1, epoch, live));
  const casRequest: PinCasRequest = {
    schemaVersion: 1, selectionDigest: pin.selectionDigest,
    expected: { sequence: pin.sequence, head: pin.head }, next: { sequence: next.sequence, head: next.head! },
  };
  return Object.freeze({ schemaVersion: 1, mode: 'offline-capacity-monotonic-proposal', transition: kind,
    casRequest: Object.freeze({ ...casRequest, expected: Object.freeze(casRequest.expected), next: Object.freeze(casRequest.next) }),
    nextPinProposal: next, nextEpochPin: Object.freeze({ ...epoch }), externalPinAuthenticated: false,
    pinPersistenceVerified: false, executionAuthorized: false, relayPostAuthorized: false,
    automaticReplay: false, automaticActivation: false } as const);
}

/** Match a supplied pin to the exact sealed chain AND current live diary.
 * This only verifies a commitment. The caller must independently verify the
 * pin's identity/freshness; restoring both the pin and diary is not detected. */
export function inspectPinnedCapacityState(selection: unknown, pin: unknown, input: CapacityStateInput) {
  const verified = verify(selection, pin, input);
  return Object.freeze({ ...verified.current.evidence, mode: 'offline-capacity-monotonic-inspection' as const,
    monotonicPinMatch: 'caller-declared-only' as const, sequence: verified.pin.sequence,
    externalPinAuthenticated: false, pinPersistenceVerified: false, liveRollbackVerified: false,
    relayPostAuthorized: false, executionAuthorized: false, automaticReplay: false, automaticActivation: false });
}

/** Explicit, empty genesis only. Caller supplies independently enrolled zero
 * pin. Never rediscover or reset an existing pin. V1/V2 migration separate. */
export function prepareCapacityAnchor(selection: unknown, pinInput: unknown, input: CapacityStateInput) {
  const pin = pinSchema.parse(copy(pinInput)), current = state(selection, input);
  if (input.migration !== undefined || pin.selectionDigest !== current.selectionDigest || pin.sequence !== 0 || pin.head !== null ||
    current.epoch.sequence !== 0 || current.diary.posts !== 0 || current.diary.ancestors.length !== 0 ||
    current.diary.requests.length !== 0 || current.diary.lastPostAt !== null || current.diary.lastFingerprint !== null ||
    current.sequence !== 1) return invalid();
  return proposal('anchor', pin, current.epoch, current.live);
}
/** A separate anchor on the exact imported baseline, not a fresh genesis.
 * The source commitment remains caller-declared and must be retained for all
 * subsequent verification. No source retirement or CAS is performed here. */
export function prepareCapacityMigrationAnchor(selection: unknown, pinInput: unknown, input: CapacityStateInput) {
  const pin = pinSchema.parse(copy(pinInput)), current = state(selection, input);
  if (input.migration === undefined || !current.evidence.migrationManifestDigest ||
    pin.selectionDigest !== current.selectionDigest || pin.sequence !== 0 || pin.head !== null ||
    current.epoch.sequence !== 0 || current.sequence !== 1) return invalid();
  return proposal('migration-anchor', pin, current.epoch, current.live);
}
const sameReservations = (a: CapacityJournal['ancestors'], b: CapacityJournal['ancestors']) =>
  a.length === b.length && a.every((r, i) => r.id === b[i].id && r.digest === b[i].digest);

/** Exactly one proposed reservation/post, or a status-only post with a new
 * fingerprint. No provider request, message validation or model authority.
 * The future writer must commit durable local bytes and CAS, re-read exact
 * independent pin, then recheck its operational guard BEFORE any POST.
 * If commit outcome or send is uncertain, block; never repeat it here. */
export function prepareCapacityPost(selection: unknown, pinInput: unknown, input: CapacityStateInput, nextInput: Uint8Array) {
  const { pin, current } = verify(selection, pinInput, input);
  const next = readBytes(nextInput), prior = current.diary, diary = decodeCapacityJournal(next);
  const added = diary.requests.length - prior.requests.length;
  if (diary.bindingDigest !== prior.bindingDigest || diary.posts !== prior.posts + 1 ||
    !sameReservations(prior.ancestors, diary.ancestors) || (added !== 0 && added !== 1) ||
    !sameReservations(prior.requests, diary.requests.slice(0, prior.requests.length)) ||
    diary.lastPostAt === null || diary.lastFingerprint === null ||
    (prior.lastPostAt !== null && Date.parse(diary.lastPostAt) <= Date.parse(prior.lastPostAt)) ||
    (added === 0 && diary.lastFingerprint === prior.lastFingerprint)) return invalid();
  // decodeCapacityJournal rejects duplicate IDs across both inherited and
  // current lists, so a valid added reservation cannot replay an ancestor.
  return proposal('post', pin, current.epoch, next);
}

/** Propose both the seal and single unified CAS. Persist the exact local
 * artifact/descriptor and staged diary before attempting CAS; no separate
 * external epoch CAS. The prototype does not perform those actions. */
export function prepareCapacityRotation(selection: unknown, pinInput: unknown, input: CapacityStateInput, nextInput: Uint8Array) {
  const { pin, current } = verify(selection, pinInput, input);
  const next = readBytes(nextInput);
  const sealProposal = prepareCapacitySeal(current.selection, current.epoch, current.records, current.artifacts, current.live, next, current.migration);
  return Object.freeze({ ...proposal('rotation', pin, sealProposal.nextPinProposal, next), sealProposal });
}
