import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { decodeDeliveryJson } from './delivery/snapshots';
import { appendDiagnosticRotationRecord } from './delivery/diagnostic-rotation-transaction';
import { parseRelayBinding } from './delivery/relay';
import { RELAY_DIAGNOSTIC_JOURNAL_BYTES, RELAY_MAILBOX_LIMIT } from './delivery/relay-limits';
import { CAPACITY_JOURNAL_CANDIDATE, decodeCapacityJournal, encodeCapacityJournal } from './delivery/diagnostic-capacity-journal';

const hash = 'a'.repeat(64);
const at = '9999-12-31T23:59:59.999Z';
const reservations = (count: number, start = 0) => Array.from({ length: count }, (_, i) => ({
  id: 'MSG-' + (i + start).toString(36).toUpperCase().padStart(59, '0'), digest: hash,
}));
const journal = (ancestors = 0, requests = 0) => ({
  schemaVersion: 3, mode: 'offline-capacity-journal', profile: 'comments-1000-posts-500-v1',
  bindingDigest: hash, lastFingerprint: hash, lastPostAt: at, posts: requests,
  ancestors: reservations(ancestors), requests: reservations(requests, ancestors),
});
const wire = (v = journal(2, 1)) => JSON.parse(encodeCapacityJournal(v).toString('utf8'));
const decodeWire = (v: unknown) => decodeCapacityJournal(Buffer.from(JSON.stringify(v)));

test('candidate fits 8 complete retained epochs and 500 live requests with maximum IDs', () => {
  const input = journal(4000, 500);
  const bytes = encodeCapacityJournal(input);
  assert.equal(bytes.length, 670911); // maximum canonical encoding for this profile
  assert.ok(bytes.length > 256 * 1024);
  assert.ok(bytes.length <= CAPACITY_JOURNAL_CANDIDATE.maxBytes);
  assert.deepEqual(decodeCapacityJournal(bytes), input);
  assert.deepEqual(encodeCapacityJournal(decodeCapacityJournal(bytes)), bytes);
  const raw = JSON.parse(bytes.toString('utf8'));
  assert.equal(raw.ancestors.length, 32);
  assert.equal(raw.requests.length, 4);
  assert.deepEqual(raw.ancestors.map((c: unknown[]) => c.length), [...Array(31).fill(128), 32]);
  assert.deepEqual(raw.requests.map((c: unknown[]) => c.length), [128, 128, 128, 116]);
  assert.throws(() => decodeDeliveryJson(bytes)); // generic contract unchanged
  assert.equal(RELAY_DIAGNOSTIC_JOURNAL_BYTES, 16 * 1024);
  assert.equal(RELAY_MAILBOX_LIMIT, 200);
});

test('zero reservations and retained status-only epoch round-trip', () => {
  const empty = { ...journal(), lastFingerprint: null, lastPostAt: null };
  assert.deepEqual(decodeCapacityJournal(encodeCapacityJournal(empty)), empty);
  const statusOnly = { ...journal(), posts: 500 };
  assert.deepEqual(decodeCapacityJournal(encodeCapacityJournal(statusOnly)), statusOnly);
  assert.deepEqual(decodeCapacityJournal(encodeCapacityJournal(journal(128, 129))), journal(128, 129));
});

test('rejects invalid limits, identity and duplicate replay IDs across chunks and lists', () => {
  for (const bad of [journal(4001, 0), journal(0, 501), { ...journal(0, 2), posts: 1 },
    { ...journal(), posts: 501 }, { ...journal(), posts: -1 }, { ...journal(), bindingDigest: 'a' },
    { ...journal(0, 1), lastPostAt: null }, { ...journal(), lastFingerprint: null },
    { ...journal(), profile: 'unrecognized' }, { ...journal(), schemaVersion: 2 },
    { ...journal(), extra: true }]) assert.throws(() => encodeCapacityJournal(bad));
  const crossChunks = journal(129, 1);
  crossChunks.ancestors[128] = crossChunks.ancestors[0];
  assert.throws(() => encodeCapacityJournal(crossChunks));
  const overlap = journal(2, 1);
  overlap.requests[0] = overlap.ancestors[1];
  assert.throws(() => encodeCapacityJournal(overlap));
  const data = wire(journal(129, 1));
  data.ancestors[1][0] = data.ancestors[0][0];
  assert.throws(() => decodeWire(data));
});

test('rejects ambiguous chunk boundaries, empty or oversized chunks, malformed fields', () => {
  const data = wire(journal(129, 1));
  const item = data.ancestors[0].pop();
  data.ancestors[1].unshift(item);
  assert.throws(() => decodeWire(data));
  const empty = wire(); empty.ancestors.push([]);
  assert.throws(() => decodeWire(empty));
  const over = wire(journal(129, 1)); over.ancestors[0].push(over.ancestors[1][0]); over.ancestors.pop();
  assert.throws(() => decodeWire(over));
  const field = wire(); field.ancestors[0][0].digest = 'B'.repeat(64);
  assert.throws(() => decodeWire(field));
  const legacy = wire(); legacy.schemaVersion = 2;
  assert.throws(() => decodeWire(legacy));
});

test('accepts only exact canonical bytes; rejects duplicate keys, invalid UTF8 and oversize', () => {
  const bytes = encodeCapacityJournal(journal(1, 1));
  const s = bytes.toString('utf8');
  assert.throws(() => decodeCapacityJournal(Buffer.from(' ' + s)));
  assert.throws(() => decodeCapacityJournal(Buffer.from(s.replace('"schemaVersion":3', '"schemaVersion":3,"schemaVersion":3'))));
  assert.throws(() => decodeCapacityJournal(Buffer.concat([bytes, Buffer.from([255])])));
  assert.throws(() => decodeCapacityJournal(Buffer.alloc(CAPACITY_JOURNAL_CANDIDATE.maxBytes + 1, 32)));
  const reordered = wire(); const { profile, ...rest } = reordered;
  assert.throws(() => decodeWire({ ...rest, profile }));
});

test('existing rotation reader accepts valid legacy intent but rejects a small candidate even with matching digest', () => {
  const sha = (v: string) => createHash('sha256').update(v).digest('hex');
  const binding = (n: number) => parseRelayBinding({ schemaVersion: 1, mailboxId: 'MAILBOX-E' + n,
    sessionId: 'SESSION-TEST', taskId: 'TASK-TEST', runId: 'RUN-TEST', attempt: 1, repositoryId: '101',
    pullRequestNumber: n + 1, dotPrincipalId: '11', agentPrincipalId: '22' });
  const priorBinding = binding(1), nextBinding = binding(2);
  const bind = sha(JSON.stringify(priorBinding)), posted = '2026-01-01T10:00:00.000Z';
  const base = { bindingDigest: bind, lastFingerprint: hash, lastPostAt: posted, posts: 1, requests: reservations(1) };
  const legacyRaw = JSON.stringify({ schemaVersion: 1, ...base });
  const candidateRaw = encodeCapacityJournal({ ...journal(0, 1), ...base }).toString('utf8');
  const intent = (priorJournalRaw: string) => ({
    kind: 'intent', observedAt: '2026-01-01T10:01:00.000Z', operatorConsentDigest: sha('consent'),
    provider: { repository: 'fixture/private', appId: '51', appSlug: 'fixture-app', installationId: '61' },
    priorBinding, nextBinding, priorJournalRaw,
    plan: { schemaVersion: 1, mode: 'offline-first-rotation-plan', planDigest: sha('plan'),
      priorJournalSha256: sha(priorJournalRaw), priorConfigSha256: sha('prior'), nextConfigSha256: sha('next'),
      priorBindingDigest: bind, nextBindingDigest: sha(JSON.stringify(nextBinding)), priorPosts: 1, priorReservedRequests: 1,
      priorJournalRetained: true, providerVerified: false, executionAuthorized: false, externalNetworkUsed: false },
  });
  assert.equal(appendDiagnosticRotationRecord([], null, intent(legacyRaw)).recovery.state, 'intent-recorded');
  assert.ok(Buffer.byteLength(candidateRaw) < RELAY_DIAGNOSTIC_JOURNAL_BYTES);
  assert.throws(() => appendDiagnosticRotationRecord([], null, intent(candidateRaw)));
});
