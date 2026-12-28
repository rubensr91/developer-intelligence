import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import {
  declaredTaskLinkStatus, readTaskUsageLinkInventory, withTaskUsageLinkInventory,
  type TaskUsageLinkTransaction,
} from './delivery/task-usage-link-inventory';
import { taskLinkAssociationDigest, type TaskLinkDeclaration } from './delivery/task-usage-link';

const projectRoot = resolve(__dirname, '../../..');
const time = (second: number) =>
  new Date(Date.parse('2026-01-01T10:00:00.000Z') + second * 1000).toISOString();
const value = (fill: string) => fill.repeat(64);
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
  return { parent, directory, cleanup, mutate };
}

test('inventory persists explicit declaration and exposes safe measurement lookup', () => {
  const f = fixture();
  try {
    const empty = readTaskUsageLinkInventory(f.directory, projectRoot);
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
    const view = readTaskUsageLinkInventory(f.directory, projectRoot);
    assert.equal(view.status, 'ok');
    if (view.status !== 'ok') throw new Error('expected inventory');
    assert.equal(view.sequence, 1);
    assert.equal(view.revision, outcome.revision);
    assert.equal(view.declarations.length, 1);
    assert.equal(view.declarations[0].status, 'active');
    assert.equal(view.declarations[0].recordedAt, time(10));
    assert.deepEqual(view.declarations[0].declaration, d);
    assert.deepEqual(view.counts, { declarations: 1, active: 1, revoked: 0, conflicts: 0, revocations: 0 });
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
    assert.equal(readTaskUsageLinkInventory(f.directory, projectRoot).sequence, 1);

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
    const afterConflict = readTaskUsageLinkInventory(f.directory, projectRoot);
    assert.equal(afterConflict.status, 'ok');
    if (afterConflict.status !== 'ok') throw new Error('expected inventory');
    assert.equal(afterConflict.declarations.length, 1);
    assert.equal(afterConflict.conflicts.length, 1);
    assert.deepEqual(afterConflict.conflicts[0].reasons, ['source-key']);
    const conflictRevision = afterConflict.revision!;
    const repeated = f.mutate(time(13), (tx) => tx.confirm(conflictRevision, sourceDigest, sharedSource));
    assert.equal(repeated.status, 'conflict');
    assert.equal(repeated.recorded, false);
    assert.equal(readTaskUsageLinkInventory(f.directory, projectRoot).sequence, 2);

    const sharedObservation = declaration({
      selectionDigest: value('8'), sourceKey: value('8'), targetTaskDigest: value('9'),
    });
    const observationDigest = taskLinkAssociationDigest(sharedObservation);
    const observationConflict = f.mutate(time(14), (tx) =>
      tx.confirm(conflictRevision, observationDigest, sharedObservation));
    assert.equal(observationConflict.status, 'conflict');
    assert.deepEqual(observationConflict.existingAssociationDigests, [firstDigest]);
    assert.equal(readTaskUsageLinkInventory(f.directory, projectRoot).conflicts[1].reasons[0], 'source-observation');

    const sharedTarget = declaration({
      selectionDigest: value('a'), sourceKey: value('b'), sourceObservationDigest: value('c'),
    });
    const targetConflict = f.mutate(time(15), (tx) =>
      tx.confirm(tx.view.revision, taskLinkAssociationDigest(sharedTarget), sharedTarget));
    assert.equal(targetConflict.status, 'conflict');
    assert.deepEqual(targetConflict.existingAssociationDigests, [firstDigest]);
    assert.equal(readTaskUsageLinkInventory(f.directory, projectRoot).conflicts[2].reasons[0], 'target-task');
  } finally { f.cleanup(); }
});

test('revocation keeps history, is idempotent, blocks resurrection and frees active target only', () => {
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
    const view = readTaskUsageLinkInventory(f.directory, projectRoot);
    assert.equal(view.status, 'ok');
    if (view.status !== 'ok') throw new Error('expected inventory');
    assert.equal(view.declarations[0].status, 'revoked');
    assert.equal(view.declarations[0].revokedAt, time(12));
    assert.equal(view.declarations[0].recordedAt, time(10));
    assert.deepEqual(view.counts, { declarations: 1, active: 0, revoked: 1, conflicts: 0, revocations: 1 });
    assert.equal(declaredTaskLinkStatus(view, first).status, 'revoked');
    assert.equal(f.mutate(time(13), (tx) => tx.revoke(view.revision, firstDigest)).status, 'unchanged');
    assert.equal(readTaskUsageLinkInventory(f.directory, projectRoot).sequence, 2);
    assert.equal(f.mutate(time(14), (tx) => tx.confirm(view.revision, firstDigest, first)).status, 'rejected');
    assert.equal(readTaskUsageLinkInventory(f.directory, projectRoot).sequence, 2);
    const renewed = declaration({ selectionDigest: value('9'), confirmedAt: time(15), expiresAt: time(70) });
    const renewedDigest = taskLinkAssociationDigest(renewed);
    const result = f.mutate(time(16), (tx) => tx.confirm(view.revision, renewedDigest, renewed));
    assert.equal(result.status, 'recorded');
    const after = readTaskUsageLinkInventory(f.directory, projectRoot);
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
    assert.equal(readTaskUsageLinkInventory(f.directory, projectRoot).status, 'unavailable');
    assert.throws(() => f.mutate(time(11), (tx) => tx.view), /Task usage link inventory unavailable/);
    chmodSync(f.directory, 0o700);

    chmodSync(record, 0o644);
    assert.equal(readTaskUsageLinkInventory(f.directory, projectRoot).status, 'unavailable');
    chmodSync(record, 0o600);

    const original = JSON.parse(JSON.stringify(readTaskUsageLinkInventory(f.directory, projectRoot)));
    assert.equal(original.status, 'ok');
    writeFileSync(record, '{"schemaVersion":1}\n', { mode: 0o600 });
    assert.equal(readTaskUsageLinkInventory(f.directory, projectRoot).status, 'unavailable');

    rmSync(record);
    writeFileSync(join(f.directory, 'writer.lock'), 'fixture\n', { mode: 0o600 });
    assert.equal(readTaskUsageLinkInventory(f.directory, projectRoot).status, 'unavailable');
    rmSync(join(f.directory, 'writer.lock'));

    writeFileSync(join(f.directory, 'unknown.json'), '{}\n', { mode: 0o600 });
    assert.equal(readTaskUsageLinkInventory(f.directory, projectRoot).status, 'unavailable');
    rmSync(join(f.directory, 'unknown.json'));

    const badWindow = declaration({
      confirmedAt: time(1), expiresAt: '2026-01-01T10:02:30.000Z',
    });
    assert.throws(() => f.mutate(time(11), (tx) =>
      tx.confirm(null, taskLinkAssociationDigest(badWindow), badWindow)), /Task usage link inventory unavailable/);
    assert.equal(readTaskUsageLinkInventory(undefined, projectRoot).status, 'not-configured');
    assert.equal(readTaskUsageLinkInventory(join(f.parent, 'missing'), projectRoot).status, 'unavailable');
    const nested = join(f.directory, 'child'); mkdirSync(nested, { mode: 0o700 });
    assert.equal(readTaskUsageLinkInventory(join(f.parent, 'inventory', 'child'), f.parent).status, 'unavailable');
  } finally { f.cleanup(); }
});
