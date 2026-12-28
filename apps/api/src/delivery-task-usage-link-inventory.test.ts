import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import {
  declaredTaskLinkStatus, readTaskUsageLinkInventory, recoverTaskUsageLinkInventory,
  TASK_USAGE_LINK_INVENTORY_LIMITS, withTaskUsageLinkInventory,
  type TaskUsageLinkTransaction,
} from './delivery/task-usage-link-inventory';
import { taskLinkAssociationDigest, type TaskLinkDeclaration } from './delivery/task-usage-link';

const projectRoot = resolve(__dirname, '../../..');
const time = (second: number) =>
  new Date(Date.parse('2026-01-01T10:00:00.000Z') + second * 1000).toISOString();
const value = (fill: string) => fill.repeat(64);
const RECOVER = 'recover-task-usage-link-inventory';
const PENDING = '.pending-00000000-0000-4000-8000-000000000000.json';
function declaration(overrides: Partial<TaskLinkDeclaration> = {}): TaskLinkDeclaration {
  return {
    selectionDigest: value('1'),
    sourceKey: value('2'),
    sourceObservationDigest: value('3'),
    targetTaskDigest: value('4'),
    sourceEvidenceDigest: value('5'),
    targetEvidenceDigest: value('6'),
    scope: 'task-only', kind: 'operator-declared', confirmed: true,
    confirmedAt: time(8), expiresAt: time(60),
    ...overrides,
  };
}
function fixture() {
  const parent = mkdtempSync(join(tmpdir(), 'di-task-link-inventory-'));
  const directory = join(parent, 'inventory');
  mkdirSync(directory, { mode: 0o700 });
  const cleanup = () => rmSync(parent, { recursive: true, force: true });
  const mutate = <T>(now: string, fn: (tx: TaskUsageLinkTransaction) => T) =>
    withTaskUsageLinkInventory(directory, projectRoot, now, fn);
  const read = (now = time(20)) => readTaskUsageLinkInventory(directory, projectRoot, now);
  return { parent, directory, cleanup, mutate, read };
}

test('inventory persists explicit declaration, validates limits and exposes safe measurement lookup', () => {
  const f = fixture();
  try {
    assert.deepEqual(TASK_USAGE_LINK_INVENTORY_LIMITS, {
      records: 512, recordBytes: 32 * 1024, storeBytes: 512 * 1024,
    });
    const empty = f.read();
    assert.equal(empty.status, 'ok');
    assert.equal(empty.revision, null);
    assert.equal(empty.sequence, 0);
    assert.equal(empty.bindingApplied, false);
    assert.equal(empty.attribution, 'none');
    assert.equal(empty.runUsage, null);
    assert.equal(empty.actorUsage, null);
    assert.equal(empty.crossStreamTotal, null);

    const d = declaration();
    const associationDigest = taskLinkAssociationDigest(d);
    const outcome = f.mutate(time(10), (tx) => tx.confirm(null, associationDigest, d));
    assert.equal(outcome.status, 'recorded');
    if (outcome.status !== 'recorded') throw new Error('expected recorded');
    assert.equal(outcome.associationDigest, associationDigest);
    const view = f.read();
    assert.equal(view.status, 'ok');
    if (view.status !== 'ok') throw new Error('expected inventory');
    assert.equal(view.sequence, 1);
    assert.equal(view.revision, outcome.revision);
    assert.equal(view.declarations.length, 1);
    assert.equal(view.declarations[0].status, 'active');
    assert.equal(view.declarations[0].recordedAt, time(10));
    assert.deepEqual(view.declarations[0].declaration, d);
    assert.deepEqual(view.counts, { declarations: 1, active: 1, expired: 0, revoked: 0, conflicts: 0, revocations: 0 });
    assert.equal(declaredTaskLinkStatus(view, d).status, 'declared');
    assert.equal(declaredTaskLinkStatus(view, d).associationDigest, associationDigest);
    assert.equal(declaredTaskLinkStatus(view, declaration({ sourceKey: value('a') })).status, 'none');
    const files = readdirSync(f.directory).sort();
    assert.deepEqual(files, ['genesis.json', 'record-0001.json']);
    const serialized = JSON.stringify(view);
    for (const hidden of [f.parent, f.directory, 'SESSION-', 'TASK-', 'PROJECT-']) {
      assert.equal(serialized.includes(hidden), false);
    }
  } finally { f.cleanup(); }
});

test('inventory is idempotent with CAS, records conflicts by source/observation/task and never overwrites', () => {
  const f = fixture();
  try {
    const first = declaration();
    const firstDigest = taskLinkAssociationDigest(first);
    const recorded = f.mutate(time(10), (tx) => tx.confirm(null, firstDigest, first));
    assert.equal(recorded.status, 'recorded');
    const revision = recorded.status === 'recorded' ? recorded.revision : '';
    assert.equal(f.mutate(time(11), (tx) => tx.confirm(null, firstDigest, first)).status, 'rejected');
    assert.equal(f.mutate(time(11), (tx) => tx.confirm(revision, firstDigest, first)).status, 'unchanged');
    assert.equal(f.read().sequence, 1);

    const sharedSource = declaration({
      selectionDigest: value('7'), sourceObservationDigest: value('7'), targetTaskDigest: value('7'),
    });
    const sourceDigest = taskLinkAssociationDigest(sharedSource);
    const conflict = f.mutate(time(12), (tx) => tx.confirm(revision, sourceDigest, sharedSource));
    assert.equal(conflict.status, 'conflict');
    assert.equal(conflict.reason, 'declaration-conflict');
    assert.equal(conflict.recorded, true);
    assert.deepEqual(conflict.existingAssociationDigests, [firstDigest]);
    assert.ok(conflict.revision);
    const afterConflict = f.read();
    assert.equal(afterConflict.status, 'ok');
    if (afterConflict.status !== 'ok') throw new Error('expected inventory');
    assert.equal(afterConflict.declarations.length, 1);
    assert.equal(afterConflict.conflicts.length, 1);
    assert.deepEqual(afterConflict.conflicts[0].reasons, ['source-key']);
    const conflictRevision = afterConflict.revision!;
    const repeated = f.mutate(time(13), (tx) => tx.confirm(conflictRevision, sourceDigest, sharedSource));
    assert.equal(repeated.status, 'conflict');
    assert.equal(repeated.recorded, false);
    assert.equal(f.read().sequence, 2);

    const sharedObservation = declaration({
      selectionDigest: value('8'), sourceKey: value('8'), targetTaskDigest: value('9'),
    });
    const observationDigest = taskLinkAssociationDigest(sharedObservation);
    const observationConflict = f.mutate(time(14), (tx) =>
      tx.confirm(conflictRevision, observationDigest, sharedObservation));
    assert.equal(observationConflict.status, 'conflict');
    assert.deepEqual(observationConflict.existingAssociationDigests, [firstDigest]);
    assert.equal(f.read().conflicts[1].reasons[0], 'source-observation');

    const sharedTarget = declaration({
      selectionDigest: value('a'), sourceKey: value('b'), sourceObservationDigest: value('c'),
    });
    const targetConflict = f.mutate(time(15), (tx) =>
      tx.confirm(tx.view.revision, taskLinkAssociationDigest(sharedTarget), sharedTarget));
    assert.equal(targetConflict.status, 'conflict');
    assert.deepEqual(targetConflict.existingAssociationDigests, [firstDigest]);
    assert.equal(f.read().conflicts[2].reasons[0], 'target-task');
  } finally { f.cleanup(); }
});

test('declaration expires as historical without blocking new links or retrying expired confirm', () => {
  const f = fixture();
  try {
    const original = declaration({ expiresAt: time(30) });
    const originalDigest = taskLinkAssociationDigest(original);
    const recorded = f.mutate(time(10), (tx) => tx.confirm(null, originalDigest, original));
    assert.equal(recorded.status, 'recorded');
    const revision = recorded.status === 'recorded' ? recorded.revision : '';
    const before = f.read(time(29));
    assert.equal(before.status, 'ok');
    if (before.status !== 'ok') throw new Error('expected inventory');
    assert.equal(before.declarations[0].status, 'active');
    assert.equal(declaredTaskLinkStatus(before, original).status, 'declared');
    const expired = f.read(time(30));
    assert.equal(expired.status, 'ok');
    if (expired.status !== 'ok') throw new Error('expected inventory');
    assert.equal(expired.declarations[0].status, 'expired');
    assert.equal(declaredTaskLinkStatus(expired, original).status, 'expired');
    assert.deepEqual(expired.counts, { declarations: 1, active: 0, expired: 1, revoked: 0, conflicts: 0, revocations: 0 });
    assert.equal(f.mutate(time(31), (tx) => tx.confirm(revision, originalDigest, original)).status, 'rejected');

    const renewed = declaration({
      selectionDigest: value('9'), confirmedAt: time(40), expiresAt: time(100),
    });
    const renewedOutcome = f.mutate(time(41), (tx) =>
      tx.confirm(revision, taskLinkAssociationDigest(renewed), renewed));
    assert.equal(renewedOutcome.status, 'recorded');
    const after = f.read(time(42));
    assert.equal(after.status, 'ok');
    if (after.status !== 'ok') throw new Error('expected inventory');
    assert.equal(after.counts.declarations, 2);
    assert.equal(after.counts.active, 1);
    assert.equal(after.counts.expired, 1);
    assert.equal(after.conflicts.length, 0);
    assert.equal(declaredTaskLinkStatus(after, renewed).status, 'declared');
  } finally { f.cleanup(); }
});

test('revocation keeps history, is idempotent, blocks resurrection and frees active declarations', () => {
  const f = fixture();
  try {
    const first = declaration();
    const firstDigest = taskLinkAssociationDigest(first);
    const recorded = f.mutate(time(10), (tx) => tx.confirm(null, firstDigest, first));
    assert.equal(recorded.status, 'recorded');
    const revision = recorded.status === 'recorded' ? recorded.revision : '';
    assert.equal(f.mutate(time(11), (tx) => tx.revoke(revision, value('0'))).status, 'rejected');
    const revoked = f.mutate(time(12), (tx) => tx.revoke(revision, firstDigest));
    assert.equal(revoked.status, 'revoked');
    const view = f.read();
    assert.equal(view.status, 'ok');
    if (view.status !== 'ok') throw new Error('expected inventory');
    assert.equal(view.declarations[0].status, 'revoked');
    assert.equal(view.declarations[0].revokedAt, time(12));
    assert.equal(view.declarations[0].recordedAt, time(10));
    assert.deepEqual(view.counts, { declarations: 1, active: 0, expired: 0, revoked: 1, conflicts: 0, revocations: 1 });
    assert.equal(declaredTaskLinkStatus(view, first).status, 'revoked');
    assert.equal(f.mutate(time(13), (tx) => tx.revoke(view.revision, firstDigest)).status, 'unchanged');
    assert.equal(f.read().sequence, 2);
    assert.equal(f.mutate(time(14), (tx) => tx.confirm(view.revision, firstDigest, first)).status, 'rejected');
    assert.equal(f.read().sequence, 2);
    const renewed = declaration({ selectionDigest: value('9'), confirmedAt: time(15), expiresAt: time(70) });
    const renewedDigest = taskLinkAssociationDigest(renewed);
    const result = f.mutate(time(16), (tx) => tx.confirm(view.revision, renewedDigest, renewed));
    assert.equal(result.status, 'recorded');
    const after = f.read();
    assert.equal(after.status, 'ok');
    if (after.status !== 'ok') throw new Error('expected inventory');
    assert.equal(after.counts.declarations, 2);
    assert.equal(after.counts.active, 1);
    assert.equal(after.counts.revoked, 1);
    assert.equal(declaredTaskLinkStatus(after, renewed).status, 'declared');
    assert.equal(declaredTaskLinkStatus(after, first).status, 'revoked');
  } finally { f.cleanup(); }
});

test('inventory fails closed on unsafe permissions, locks, corruption, unknown files and invalid declaration window', () => {
  const f = fixture();
  try {
    const d = declaration();
    const digestValue = taskLinkAssociationDigest(d);
    assert.equal(f.mutate(time(10), (tx) => tx.confirm(null, digestValue, d)).status, 'recorded');
    const record = join(f.directory, 'record-0001.json');

    chmodSync(f.directory, 0o755);
    assert.equal(f.read().status, 'unavailable');
    assert.throws(() => f.mutate(time(11), (tx) => tx.view), /Task usage link inventory unavailable/);
    chmodSync(f.directory, 0o700);

    chmodSync(record, 0o644);
    assert.equal(f.read().status, 'unavailable');
    chmodSync(record, 0o600);

    const original = readTaskUsageLinkInventory(f.directory, projectRoot, time(20));
    assert.equal(original.status, 'ok');
    writeFileSync(record, '{"schemaVersion":1}\n', { mode: 0o600 });
    assert.equal(f.read().status, 'unavailable');

    rmSync(record);
    writeFileSync(join(f.directory, 'writer.lock'), 'fixture\n', { mode: 0o600 });
    assert.equal(f.read().status, 'unavailable');
    rmSync(join(f.directory, 'writer.lock'));

    writeFileSync(join(f.directory, 'unknown.json'), '{}\n', { mode: 0o600 });
    assert.equal(f.read().status, 'unavailable');
    rmSync(join(f.directory, 'unknown.json'));

    const badWindow = declaration({
      confirmedAt: time(1), expiresAt: '2026-01-01T10:02:30.000Z',
    });
    assert.throws(() => f.mutate(time(11), (tx) =>
      tx.confirm(null, taskLinkAssociationDigest(badWindow), badWindow)), /Task usage link inventory unavailable/);
    assert.equal(readTaskUsageLinkInventory(undefined, projectRoot, time(20)).status, 'not-configured');
    assert.equal(readTaskUsageLinkInventory(join(f.parent, 'missing'), projectRoot, time(20)).status, 'unavailable');
    const nested = join(f.directory, 'child'); mkdirSync(nested, { mode: 0o700 });
    assert.equal(readTaskUsageLinkInventory(join(f.parent, 'inventory', 'child'), f.parent, time(20)).status, 'unavailable');
  } finally { f.cleanup(); }
});

test('recovery validates evidence before removing stale lock or completing/removing pending', () => {
  const f = fixture();
  try {
    const lock = join(f.directory, 'writer.lock');
    const pending = join(f.directory, PENDING);
    const record1 = join(f.directory, 'record-0001.json');
    const first = declaration();
    assert.equal(f.mutate(time(10), (tx) => tx.confirm(null, taskLinkAssociationDigest(first), first)).status, 'recorded');
    const revision1 = f.read().revision!;
    assert.throws(() => recoverTaskUsageLinkInventory(f.directory, projectRoot, 'wrong'), /unavailable/);
    const clean = recoverTaskUsageLinkInventory(f.directory, projectRoot, RECOVER);
    assert.deepEqual(clean, { status: 'clean', action: 'none', revision: f.read().revision, sequence: 1 });

    // Stale lock after a failure without a published record.
    writeFileSync(lock, 'stale\n', { mode: 0o600 });
    assert.equal(f.read().status, 'unavailable');
    const lockRecovered = recoverTaskUsageLinkInventory(f.directory, projectRoot, RECOVER);
    assert.equal(lockRecovered.status, 'recovered');
    assert.equal(lockRecovered.action, 'removed-stale-lock');
    assert.equal(lockRecovered.sequence, 1);
    assert.equal(readdirSync(f.directory).includes('writer.lock'), false);
    assert.equal(f.read().status, 'ok');

    // Pending copy of an already published record (post-link duplicate).
    const originalBytes = readFileSync(record1);
    writeFileSync(pending, originalBytes, { mode: 0o600 });
    writeFileSync(lock, 'stale\n', { mode: 0o600 });
    assert.equal(f.read().status, 'unavailable');
    const duplicate = recoverTaskUsageLinkInventory(f.directory, projectRoot, RECOVER);
    assert.equal(duplicate.action, 'removed-duplicate-pending');
    assert.equal(duplicate.sequence, 1);
    assert.equal(readdirSync(f.directory).includes(PENDING), false);
    assert.equal(readdirSync(f.directory).includes('writer.lock'), false);
    assert.deepEqual(readFileSync(record1), originalBytes);

    // Hard-linked pending + target, the exact post-link/pre-unlink crash shape.
    linkSync(record1, pending);
    writeFileSync(lock, 'stale\n', { mode: 0o600 });
    assert.equal(f.read().status, 'unavailable');
    const hardlink = recoverTaskUsageLinkInventory(f.directory, projectRoot, RECOVER);
    assert.equal(hardlink.action, 'removed-duplicate-pending');
    assert.equal(hardlink.sequence, 1);
    assert.deepEqual(readFileSync(record1), originalBytes);
    assert.equal(f.read().status, 'ok');

    // Valid next pending record whose target name was not yet published.
    const second = declaration({
      selectionDigest: value('9'), sourceKey: value('9'), sourceObservationDigest: value('9'),
      targetTaskDigest: value('9'), confirmedAt: time(10), expiresAt: time(60),
    });
    const secondResult = f.mutate(time(11), (tx) =>
      tx.confirm(revision1, taskLinkAssociationDigest(second), second));
    assert.equal(secondResult.status, 'recorded');
    const revision2 = secondResult.status === 'recorded' ? secondResult.revision : '';
    renameSync(join(f.directory, 'record-0002.json'), pending);
    writeFileSync(lock, 'stale\n', { mode: 0o600 });
    assert.equal(f.read().status, 'unavailable');
    const completed = recoverTaskUsageLinkInventory(f.directory, projectRoot, RECOVER);
    assert.equal(completed.action, 'completed-pending');
    assert.equal(completed.sequence, 2);
    assert.equal(completed.revision, revision2);
    assert.equal(readdirSync(f.directory).includes(PENDING), false);
    assert.equal(readdirSync(f.directory).includes('record-0002.json'), true);
    assert.equal(f.read().status, 'ok');

    // Invalid pending is never deleted or modified; recovery fails closed.
    writeFileSync(pending, 'not-a-record\n', { mode: 0o600 });
    writeFileSync(lock, 'stale\n', { mode: 0o600 });
    const before = readdirSync(f.directory).sort();
    assert.throws(() => recoverTaskUsageLinkInventory(f.directory, projectRoot, RECOVER), /unavailable/);
    assert.deepEqual(readdirSync(f.directory).sort(), before);
    assert.equal(f.read().status, 'unavailable');
    // Pending without a writer lock is also ambiguous and left untouched.
    rmSync(lock);
    assert.throws(() => recoverTaskUsageLinkInventory(f.directory, projectRoot, RECOVER), /unavailable/);
    assert.equal(readdirSync(f.directory).includes(PENDING), true);
    assert.equal(f.read().status, 'unavailable');
  } finally { f.cleanup(); }
});
