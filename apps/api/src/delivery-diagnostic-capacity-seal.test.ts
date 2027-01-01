import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { encodeCapacityJournal, type CapacityJournal } from './delivery/diagnostic-capacity-journal';
import { capacitySelectionDigest, inspectCapacitySeals, prepareCapacitySeal, type CapacitySeal, type CapacityPin } from './delivery/diagnostic-capacity-seal';

const hash = (v: string) => createHash('sha256').update(v).digest('hex');
const binding = (n: number) => hash('binding-' + n);
const selection = { schemaVersion: 1, profile: 'comments-1000-posts-500-v1', installationDigest: hash('installation'), firstBindingDigest: binding(0) };
const initial = () => ({ selectionDigest: capacitySelectionDigest(selection), sequence: 0, head: null });
const time = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString();
const reservations = (count: number, start = 0) => Array.from({ length: count }, (_, i) => ({
  id: 'MSG-' + (i + start).toString(36).toUpperCase().padStart(59, '0'), digest: hash(String(i + start)),
}));
const journal = (n: number, ancestors: CapacityJournal['ancestors'], requests: CapacityJournal['requests'], posts = requests.length): CapacityJournal => ({
  schemaVersion: 3, mode: 'offline-capacity-journal', profile: 'comments-1000-posts-500-v1',
  bindingDigest: binding(n), lastPostAt: time(n + 1), lastFingerprint: hash('status-' + n), posts, ancestors, requests,
});
const staged = (source: CapacityJournal, next: number): CapacityJournal => ({
  ...source, bindingDigest: binding(next), posts: 0, ancestors: [...source.ancestors, ...source.requests], requests: [],
});
type Chain = { pin: CapacityPin; records: CapacitySeal[]; artifacts: Buffer[] };
function append(c: Chain, source: CapacityJournal, next: CapacityJournal) {
  const b = encodeCapacityJournal(source), n = encodeCapacityJournal(next);
  const proposal = prepareCapacitySeal(selection, c.pin, c.records, c.artifacts, b, n);
  assert.equal(proposal.executionAuthorized, false);
  assert.equal(proposal.pinPersistenceVerified, false);
  c.records.push(proposal.record); c.artifacts.push(b); c.pin = proposal.nextPinProposal;
  return proposal;
}
function sample(): { chain: Chain; live: CapacityJournal } {
  const chain: Chain = { pin: initial(), records: [], artifacts: [] };
  const j = journal(0, [], reservations(2));
  append(chain, j, staged(j, 1));
  const k = journal(1, staged(j, 1).ancestors, reservations(3, 2));
  append(chain, k, staged(k, 2));
  return { chain, live: staged(k, 2) };
}

test('eight complete epochs retain all 4000 exact reservations and 500 current with small descriptors', () => {
  const c: Chain = { pin: initial(), records: [], artifacts: [] };
  let ancestors: CapacityJournal['ancestors'] = [];
  for (let i = 0; i < 8; i++) {
    const source = journal(i, ancestors, reservations(500, i * 500));
    const next = staged(source, i + 1);
    const p = append(c, source, next);
    assert.ok(Buffer.byteLength(JSON.stringify(p.record)) < 2048);
    assert.equal(p.record.artifact.requests, 500);
    ancestors = next.ancestors;
  }
  const live = journal(8, ancestors, reservations(500, 4000));
  const result = inspectCapacitySeals(selection, c.pin, c.records, c.artifacts, encodeCapacityJournal(live));
  assert.equal(result.sealedEpochs, 8);
  assert.equal(result.retainedReservations, 4000);
  assert.equal(result.currentReservedRequests, 500);
  assert.equal(result.externalPinAuthenticated, false);
  assert.equal(result.liveRollbackVerified, false);
  assert.equal(result.executionAuthorized, false);
  assert.equal(result.automaticReplay, false);
  assert.equal(result.artifactBytes, 2685001);
  assert.equal(c.records.reduce((n, r) => n + Buffer.byteLength(JSON.stringify(r)), 0), 6981);
  assert.ok(result.artifactBytes < 6 * 1024 * 1024);
  assert.throws(() => prepareCapacitySeal(selection, c.pin, c.records, c.artifacts, encodeCapacityJournal(live), encodeCapacityJournal(staged(live, 8))));
});

test('pinned inspection rejects truncation, fork, stale head, wrong selection and artifact inventory', () => {
  const { chain: c, live } = sample(), bytes = encodeCapacityJournal(live);
  const inspect = (pin: unknown, records: unknown[], artifacts: Uint8Array[]) =>
    inspectCapacitySeals(selection, pin, records, artifacts, bytes);
  assert.throws(() => inspect(c.pin, c.records.slice(0, 1), c.artifacts.slice(0, 1)));
  assert.throws(() => inspect({ ...c.pin, head: c.records[0].recordDigest }, c.records, c.artifacts));
  assert.throws(() => inspect({ ...c.pin, selectionDigest: hash('foreign') }, c.records, c.artifacts));
  assert.throws(() => inspect(c.pin, c.records, c.artifacts.slice(1)));
  assert.throws(() => inspect(c.pin, c.records, [...c.artifacts, bytes]));
  assert.throws(() => inspect(c.pin, c.records, [...c.artifacts].reverse()));
  assert.throws(() => inspect(c.pin, [...c.records].reverse(), c.artifacts));
  const changed = structuredClone(c.records); changed[1].artifact.bytes++;
  assert.throws(() => inspect(c.pin, changed, c.artifacts));
  const tampered = Buffer.from(c.artifacts[0]); tampered[tampered.length - 2] ^= 1;
  assert.throws(() => inspect(c.pin, c.records, [tampered, c.artifacts[1]]));
  assert.throws(() => inspectCapacitySeals({ ...selection, installationDigest: hash('other') }, c.pin, c.records, c.artifacts, bytes));
});

test('rejects lost/reordered/changed ancestor, wrong binding and improper timestamps in live state', () => {
  const { chain: c, live } = sample();
  const inspect = (v: CapacityJournal) => inspectCapacitySeals(selection, c.pin, c.records, c.artifacts, encodeCapacityJournal(v));
  assert.throws(() => inspect({ ...live, ancestors: live.ancestors.slice(1) }));
  assert.throws(() => inspect({ ...live, ancestors: [...live.ancestors].reverse() }));
  assert.throws(() => inspect({ ...live, ancestors: live.ancestors.map((r, i) => i ? r : { ...r, digest: hash('changed') }) }));
  assert.throws(() => inspect({ ...live, bindingDigest: binding(0) }));
  assert.throws(() => inspect({ ...live, lastFingerprint: hash('changed') }));
  assert.throws(() => inspect({ ...live, lastPostAt: time(3) }));
  assert.throws(() => inspect({ ...live, posts: 1, lastPostAt: time(1) }));
  assert.doesNotThrow(() => inspect({ ...live, posts: 1, lastPostAt: time(3) }));
});

test('status-only sealed epoch inherits fingerprint and time, no new posts or reusable bindings', () => {
  const c: Chain = { pin: initial(), records: [], artifacts: [] };
  const source = journal(0, [], [], 1), next = staged(source, 1);
  const bad = (target: CapacityJournal) => prepareCapacitySeal(selection, c.pin, c.records, c.artifacts,
    encodeCapacityJournal(source), encodeCapacityJournal(target));
  assert.throws(() => bad({ ...next, posts: 1 }));
  assert.throws(() => bad({ ...next, lastFingerprint: hash('other') }));
  assert.throws(() => bad({ ...next, lastPostAt: time(3) }));
  assert.throws(() => bad({ ...next, bindingDigest: binding(0) }));
  append(c, source, next);
  const current = journal(1, [], [], 1);
  assert.throws(() => append(c, current, staged(current, 0)));
  const p = append(c, current, staged(current, 2));
  assert.equal(p.record.artifact.requests, 0);
  assert.equal(p.record.artifact.posts, 1);
  assert.equal(inspectCapacitySeals(selection, c.pin, c.records, c.artifacts, encodeCapacityJournal(staged(current, 2))).retainedReservations, 0);
});

test('new chain cannot discard pre-existing ancestors; empty pin is not trusted or auto-issued', () => {
  const c: Chain = { pin: initial(), records: [], artifacts: [] };
  const source = journal(0, reservations(1), reservations(1, 1));
  assert.throws(() => append(c, source, staged(source, 1)));
  const empty = { ...journal(0, [], [], 0), lastPostAt: null, lastFingerprint: null };
  assert.throws(() => append(c, empty, staged(empty, 1)));
  assert.throws(() => inspectCapacitySeals(selection, null, [], [], encodeCapacityJournal(empty)));
  const result = inspectCapacitySeals(selection, c.pin, [], [], encodeCapacityJournal(empty));
  assert.equal(result.externalPinAuthenticated, false);
  assert.equal(result.liveRollbackVerified, false);
});

test('ninth seal is blocked even when a small valid source and staged next both fit the codec', () => {
  const c: Chain = { pin: initial(), records: [], artifacts: [] };
  for (let n = 0; n < 8; n++) {
    const source = journal(n, [], [], 1);
    append(c, source, staged(source, n + 1));
  }
  const source = journal(8, [], [], 1), next = staged(source, 9);
  const a = encodeCapacityJournal(source), b = encodeCapacityJournal(next);
  assert.equal(inspectCapacitySeals(selection, c.pin, c.records, c.artifacts, a).sealedEpochs, 8);
  assert.throws(() => prepareCapacitySeal(selection, c.pin, c.records, c.artifacts, a, b));
});
