import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CAPACITY_JOURNAL_CANDIDATE as limit, encodeCapacityJournal, type CapacityJournal } from './delivery/diagnostic-capacity-journal';
import { capacitySelectionDigest, type CapacityPin } from './delivery/diagnostic-capacity-seal';
import { appendCapacityStore, inspectCapacityStore } from './delivery/diagnostic-capacity-store';
import { PinNodeStore, type PinState, PinCasRequestSchema } from './delivery/pin-node';
import { capacityMonotonicSelectionDigest, prepareCapacityAnchor, prepareCapacityPost, prepareCapacityRotation, inspectPinnedCapacityState, type CapacityStateInput } from './delivery/diagnostic-capacity-pin';

const hash = (v: string) => createHash('sha256').update(v).digest('hex');
const binding = (n: number) => hash('binding-' + n);
const selection = { schemaVersion: 1, profile: limit.profile, installationDigest: hash('install'), firstBindingDigest: binding(0) };
const time = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString();
const request = (n: number) => ({ id: 'MSG-' + n, digest: hash('request-' + n) });
const epoch0 = (): CapacityPin => ({ selectionDigest: capacitySelectionDigest(selection), sequence: 0, head: null });
const remote0 = (): PinState => ({ selectionDigest: capacityMonotonicSelectionDigest(selection), sequence: 0, head: null });
const empty = (): CapacityJournal => ({ schemaVersion: 3, mode: 'offline-capacity-journal', profile: limit.profile, bindingDigest: binding(0),
  lastPostAt: null, lastFingerprint: null, posts: 0, ancestors: [], requests: [] });
const post = (v: CapacityJournal, n: number, reserved = true): CapacityJournal => ({ ...v, posts: v.posts + 1,
  lastPostAt: time(n), lastFingerprint: hash('status-' + n), requests: reserved ? [...v.requests, request(n)] : [...v.requests] });
const rotate = (v: CapacityJournal, n: number): CapacityJournal => ({ ...v, bindingDigest: binding(n), posts: 0,
  ancestors: [...v.ancestors, ...v.requests], requests: [] });
const state = (v: CapacityJournal, epochPin: CapacityPin = epoch0(), records: unknown[] = [], artifacts: Buffer[] = []): CapacityStateInput =>
  ({ epochPin, records, artifacts, live: encodeCapacityJournal(v) });
const genesis = () => prepareCapacityAnchor(selection, remote0(), state(empty()));
function fixture(t: TestContext) {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'di-capacity-pin-')));
  // Separate synthetic directories model local evidence and pin storage.
  // They are not independent physical hosts in this test.
  const dir = join(parent, 'evidence'), root = join(parent, 'checkout'), remote = join(parent, 'pin-store');
  mkdirSync(dir, { mode: 0o700 }); mkdirSync(root, { mode: 0o700 }); mkdirSync(remote, { mode: 0o700 });
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  return { dir, root, remote };
}

test('explicit empty anchor is domain-separated; existing or nonempty state never initializes', () => {
  const g = genesis();
  assert.notEqual(remote0().selectionDigest, epoch0().selectionDigest);
  assert.equal(g.nextPinProposal.sequence, 1);
  assert.equal(g.executionAuthorized, false);
  assert.equal(g.externalPinAuthenticated, false);
  assert.equal(g.pinPersistenceVerified, false);
  assert.equal(g.relayPostAuthorized, false);
  assert.equal(inspectPinnedCapacityState(selection, g.nextPinProposal, state(empty())).currentReservedRequests, 0);
  assert.throws(() => inspectPinnedCapacityState(selection, remote0(), state(empty())));
  assert.throws(() => prepareCapacityAnchor(selection, g.nextPinProposal, state(empty())));
  assert.throws(() => prepareCapacityAnchor(selection, remote0(), state(post(empty(), 1))));
  assert.throws(() => prepareCapacityAnchor(selection, remote0(), state({ ...empty(), lastPostAt: time(1), lastFingerprint: hash('other') })));
  assert.throws(() => prepareCapacityAnchor(selection, { ...remote0(), selectionDigest: epoch0().selectionDigest }, state(empty())));
});

test('each post advances commitment exactly once and stale or changed live bytes fail', () => {
  const g = genesis(), j1 = post(empty(), 1), a = prepareCapacityPost(selection, g.nextPinProposal, state(empty()), encodeCapacityJournal(j1));
  assert.equal(a.nextPinProposal.sequence, 2);
  assert.equal(a.nextEpochPin.sequence, 0);
  const j2 = post(j1, 2, false), b = prepareCapacityPost(selection, a.nextPinProposal, state(j1), encodeCapacityJournal(j2));
  assert.equal(b.nextPinProposal.sequence, 3);
  assert.equal(inspectPinnedCapacityState(selection, b.nextPinProposal, state(j2)).currentReservedRequests, 1);
  assert.throws(() => inspectPinnedCapacityState(selection, b.nextPinProposal, state(j1)));
  assert.throws(() => inspectPinnedCapacityState(selection, b.nextPinProposal, state({ ...j2, lastFingerprint: hash('tamper') })));
  assert.throws(() => inspectPinnedCapacityState(selection, { ...b.nextPinProposal, sequence: 2 }, state(j2)));
  assert.throws(() => prepareCapacityPost(selection, a.nextPinProposal, state(j2), encodeCapacityJournal(post(j2, 3))));
  assert.throws(() => inspectPinnedCapacityState({ ...selection, installationDigest: hash('other') }, b.nextPinProposal, state(j2)));
});

test('post transition rejects skipped count, lost/reordered/changed requests and status without change', () => {
  const g = genesis(), j1 = post(empty(), 1), a = prepareCapacityPost(selection, g.nextPinProposal, state(empty()), encodeCapacityJournal(j1));
  const j2 = post(j1, 2), b = prepareCapacityPost(selection, a.nextPinProposal, state(j1), encodeCapacityJournal(j2));
  const good = post(j2, 3), bad = (v: CapacityJournal) => prepareCapacityPost(selection, b.nextPinProposal, state(j2), encodeCapacityJournal(v));
  assert.throws(() => bad({ ...good, posts: good.posts + 1 }));
  assert.throws(() => bad({ ...good, requests: [request(3)] }));
  assert.throws(() => bad({ ...good, requests: [request(2), request(1), request(3)] }));
  assert.throws(() => bad({ ...good, requests: [{ ...request(1), digest: hash('changed') }, request(2), request(3)] }));
  assert.throws(() => bad({ ...good, requests: [...good.requests, request(4)], posts: 4 }));
  assert.throws(() => bad({ ...good, requests: [...j2.requests, request(1)] }));
  assert.throws(() => bad({ ...good, lastPostAt: j2.lastPostAt }));
  assert.throws(() => bad({ ...good, bindingDigest: binding(1) }));
  assert.throws(() => bad({ ...good, ancestors: [request(0)] }));
  assert.throws(() => bad({ ...good, requests: [...j2.requests], lastFingerprint: j2.lastFingerprint }));
  assert.equal(bad(good).nextPinProposal.sequence, 4);
});

test('rotation commits exact sealed history and inherits reservations; cannot roll back both local components', () => {
  const g = genesis(), j = post(empty(), 1), a = prepareCapacityPost(selection, g.nextPinProposal, state(empty()), encodeCapacityJournal(j));
  const next = rotate(j, 1), r = prepareCapacityRotation(selection, a.nextPinProposal, state(j), encodeCapacityJournal(next));
  assert.equal(r.nextPinProposal.sequence, 3);
  assert.equal(r.nextEpochPin.sequence, 1);
  assert.equal(r.sealProposal.record.artifact.posts, 1);
  const sealed = state(next, r.nextEpochPin, [r.sealProposal.record], [encodeCapacityJournal(j)]);
  assert.equal(inspectPinnedCapacityState(selection, r.nextPinProposal, sealed).retainedReservations, 1);
  assert.throws(() => inspectPinnedCapacityState(selection, r.nextPinProposal, state(j)));
  assert.throws(() => prepareCapacityRotation(selection, a.nextPinProposal, state(j), encodeCapacityJournal({ ...next, ancestors: [] })));
  assert.throws(() => prepareCapacityRotation(selection, a.nextPinProposal, state(j), encodeCapacityJournal({ ...next, bindingDigest: binding(0) })));
  assert.throws(() => prepareCapacityPost(selection, r.nextPinProposal, sealed, encodeCapacityJournal({ ...post(next, 2), requests: [request(1)] })));
  const live = post(next, 2), q = prepareCapacityPost(selection, r.nextPinProposal, sealed, encodeCapacityJournal(live));
  assert.equal(q.nextPinProposal.sequence, 4);
  assert.throws(() => inspectPinnedCapacityState(selection, q.nextPinProposal, sealed));
});

test('authenticated SQLite CAS and actual local sealed store reject unauthorized, stale and joint rollback', t => {
  const f = fixture(t);
  let db = new PinNodeStore(f.remote);
  t.after(() => db.close());
  const enrollment = db.enroll({ installationId: 'fixture-install', role: 'writer', selectionDigest: capacityMonotonicSelectionDigest(selection) });
  const reader = db.grantReader({ installationId: enrollment.installationId });
  const other = db.enroll({ installationId: 'other-fixture', role: 'writer', selectionDigest: hash('other-selection') });
  const current = () => db.readPin(enrollment.credential, enrollment.installationId).pin;
  const apply = (q: Pick<ReturnType<typeof genesis>, 'casRequest' | 'nextPinProposal'>) => {
    assert.equal(PinCasRequestSchema.safeParse(q.casRequest).success, true);
    const result = db.casPin(enrollment.credential, enrollment.installationId, q.casRequest);
    assert.equal(result.applied, true);
    assert.deepEqual(current(), q.nextPinProposal);
  };
  const g = prepareCapacityAnchor(selection, current(), state(empty()));
  assert.throws(() => db.casPin(reader.credential, enrollment.installationId, g.casRequest));
  assert.throws(() => db.casPin(other.credential, enrollment.installationId, g.casRequest));
  assert.throws(() => db.readPin(other.credential, enrollment.installationId));
  assert.throws(() => db.readPin('not-a-credential', enrollment.installationId));
  apply(g);
  const j = post(empty(), 1), a = prepareCapacityPost(selection, current(), state(empty()), encodeCapacityJournal(j));
  const fork = prepareCapacityPost(selection, current(), state(empty()), encodeCapacityJournal(post(empty(), 2)));
  apply(a);
  assert.throws(() => db.casPin(enrollment.credential, enrollment.installationId, fork.casRequest));
  const j2 = post(j, 2), b = prepareCapacityPost(selection, current(), state(j), encodeCapacityJournal(j2));
  apply(b);
  assert.throws(() => db.casPin(enrollment.credential, enrollment.installationId, a.casRequest)); // stale committed transition
  const next = rotate(j2, 1), rotation = prepareCapacityRotation(selection, current(), state(j2), encodeCapacityJournal(next));
  const persisted = appendCapacityStore(f.dir, f.root, selection, epoch0(), encodeCapacityJournal(j2), encodeCapacityJournal(next));
  assert.deepEqual(persisted.nextPinProposal, rotation.nextEpochPin);
  assert.deepEqual(persisted.record, rotation.sealProposal.record);
  assert.equal(inspectCapacityStore(f.dir, f.root, selection, rotation.nextEpochPin, encodeCapacityJournal(next)).retainedReservations, 2);
  const stored = state(next, rotation.nextEpochPin,
    [JSON.parse(readFileSync(join(f.dir, 'seal-0001.json'), 'utf8'))], [readFileSync(join(f.dir, 'artifact-0001.json'))]);
  // Disk publication alone cannot authorize adoption of the new head.
  assert.throws(() => inspectPinnedCapacityState(selection, current(), stored));
  apply(rotation);
  db.close(); db = new PinNodeStore(f.remote);
  assert.equal(inspectPinnedCapacityState(selection, current(), stored).retainedReservations, 2);
  assert.throws(() => inspectPinnedCapacityState(selection, current(), state(j2)));
  assert.throws(() => inspectPinnedCapacityState(selection, current(), state(empty())));
  const j3 = post(next, 3), c = prepareCapacityPost(selection, current(), stored, encodeCapacityJournal(j3));
  apply(c);
  assert.throws(() => inspectPinnedCapacityState(selection, current(), stored));
  assert.equal(inspectPinnedCapacityState(selection, current(), { ...stored, live: encodeCapacityJournal(j3) }).currentReservedRequests, 1);
  assert.equal(db.readAudit(enrollment.installationId).filter(r => r.event === 'pin.cas').length, 5);
  assert.equal(db.readPin(reader.credential, enrollment.installationId).pin.sequence, 5);
});

test('all 500 status-only posts count toward unified sequence, even with no reservations', t => {
  let pin = genesis().nextPinProposal, j = empty();
  const started = performance.now();
  for (let n = 1; n <= 500; n++) {
    const next = post(j, n, false);
    pin = prepareCapacityPost(selection, pin, state(j), encodeCapacityJournal(next)).nextPinProposal;
    j = next;
  }
  assert.equal(pin.sequence, 501);
  assert.equal(inspectPinnedCapacityState(selection, pin, state(j)).currentReservedRequests, 0);
  assert.throws(() => encodeCapacityJournal(post(j, 501, false)));
  const next = rotate(j, 1), r = prepareCapacityRotation(selection, pin, state(j), encodeCapacityJournal(next));
  assert.equal(r.nextPinProposal.sequence, 502);
  const sealed = state(next, r.nextEpochPin, [r.sealProposal.record], [encodeCapacityJournal(j)]);
  assert.equal(inspectPinnedCapacityState(selection, r.nextPinProposal, sealed).retainedReservations, 0);
  assert.equal(prepareCapacityPost(selection, r.nextPinProposal, sealed, encodeCapacityJournal(post(next, 501, false))).nextPinProposal.sequence, 503);
  t.diagnostic('500 status transitions and seal ms: ' + Math.round(performance.now() - started));
});
