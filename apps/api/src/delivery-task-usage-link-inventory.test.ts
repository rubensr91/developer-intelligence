import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import {
  declaredTaskLinkStatus, readTaskUsageLinkInventory, rebuildTaskUsageLinkInventory,
  TASK_USAGE_LINK_INVENTORY_LIMITS, withTaskUsageLinkInventory,
  type TaskUsageLinkTransaction,
} from './delivery/task-usage-link-inventory';
import { canonicalDeliveryJson } from './delivery/snapshots';
import { taskLinkAssociationDigest, type TaskLinkDeclaration } from './delivery/task-usage-link';

const projectRoot = resolve(__dirname, '../../..');
const time = (second: number) =>
  new Date(Date.parse('2026-01-01T10:00:00.000Z') + second * 1000).toISOString();
const value = (fill: string) => fill.repeat(64);
const REBUILD = 'rebuild-task-usage-link-offline';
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

test('offline rebuild copies clean and crash evidence into a new identity and preserves source', () => {
  const f = fixture();
  const snapshot = (dir: string) => Object.fromEntries(readdirSync(dir).sort()
    .map((name) => [name, readFileSync(join(dir, name))]));
  let destinations = 0;
  const destination = () => {
    const dir = join(f.parent, 'rebuilt-' + (destinations++));
    mkdirSync(dir, { mode: 0o700 });
    return dir;
  };
  try {
    const lock = join(f.directory, 'writer.lock');
    const pending = join(f.directory, PENDING);
    const genesis = join(f.directory, 'genesis.json');
    const record1 = join(f.directory, 'record-0001.json');
    const first = declaration();
    assert.equal(f.mutate(time(10), (tx) => tx.confirm(null, taskLinkAssociationDigest(first), first)).status, 'recorded');
    const revision1 = f.read().revision!;
    assert.throws(() => rebuildTaskUsageLinkInventory(f.directory, destination(), projectRoot, 'wrong'), /unavailable/);

    // Clean copy gets its own genesis identity; source bytes stay identical.
    const cleanDest = destination();
    let before = snapshot(f.directory);
    assert.deepEqual(rebuildTaskUsageLinkInventory(f.directory, cleanDest, projectRoot, REBUILD), {
      status: 'rebuilt', sourcePreserved: true, action: 'copied-clean', revision: revision1, sequence: 1,
    });
    assert.deepEqual(snapshot(f.directory), before);
    assert.equal(readFileSync(genesis).equals(readFileSync(join(cleanDest, 'genesis.json'))), false);
    assert.deepEqual(readFileSync(record1), readFileSync(join(cleanDest, 'record-0001.json')));
    const cleanView = readTaskUsageLinkInventory(cleanDest, projectRoot, time(20));
    assert.equal(cleanView.status, 'ok');
    if (cleanView.status === 'ok') assert.equal(cleanView.sequence, 1);

    // Residual lock (including a live one in another process) is evidence,
    // never deleted or modified by offline rebuild.
    writeFileSync(lock, 'stale\n', { mode: 0o600 });
    before = snapshot(f.directory);
    assert.deepEqual(rebuildTaskUsageLinkInventory(f.directory, destination(), projectRoot, REBUILD), {
      status: 'rebuilt', sourcePreserved: true, action: 'copied-clean', revision: revision1, sequence: 1,
    });
    assert.deepEqual(snapshot(f.directory), before);
    assert.equal(f.read().status, 'unavailable');
    rmSync(lock);

    // Post-link duplicate as separate copy and as hardlink.
    writeFileSync(pending, readFileSync(record1), { mode: 0o600 });
    before = snapshot(f.directory);
    assert.equal(rebuildTaskUsageLinkInventory(f.directory, destination(), projectRoot, REBUILD).action,
      'ignored-duplicate-pending');
    assert.deepEqual(snapshot(f.directory), before);
    rmSync(pending);
    linkSync(record1, pending);
    before = snapshot(f.directory);
    assert.equal(lstatSync(record1).nlink, 2);
    assert.equal(rebuildTaskUsageLinkInventory(f.directory, destination(), projectRoot, REBUILD).action,
      'ignored-duplicate-pending');
    assert.deepEqual(snapshot(f.directory), before);
    assert.equal(lstatSync(record1).nlink, 2);
    rmSync(pending);

    // Valid next record left as pending without a lock (ambiguous online,
    // unambiguous offline evidence): destination completes the chain.
    const second = declaration({
      selectionDigest: value('9'), sourceKey: value('9'), sourceObservationDigest: value('9'),
      targetTaskDigest: value('9'), confirmedAt: time(10), expiresAt: time(60),
    });
    const secondResult = f.mutate(time(11), (tx) =>
      tx.confirm(revision1, taskLinkAssociationDigest(second), second));
    assert.equal(secondResult.status, 'recorded');
    const revision2 = secondResult.status === 'recorded' ? secondResult.revision : '';
    const record2 = join(f.directory, 'record-0002.json');
    const record2Bytes = readFileSync(record2);
    renameSync(record2, pending);
    before = snapshot(f.directory);
    const completedDest = destination();
    assert.deepEqual(rebuildTaskUsageLinkInventory(f.directory, completedDest, projectRoot, REBUILD), {
      status: 'rebuilt', sourcePreserved: true, action: 'completed-pending', revision: revision2, sequence: 2,
    });
    assert.deepEqual(snapshot(f.directory), before);
    assert.equal(readdirSync(f.directory).includes('record-0002.json'), false);
    assert.deepEqual(readFileSync(join(completedDest, 'record-0002.json')), record2Bytes);
    assert.equal(readTaskUsageLinkInventory(completedDest, projectRoot, time(20)).status, 'ok');
    renameSync(pending, record2);

    // Crash while publishing genesis: pending genesis has no target yet.
    const genesisSource = join(f.parent, 'genesis-source');
    mkdirSync(genesisSource, { mode: 0o700 });
    const stat = lstatSync(genesisSource, { bigint: true });
    const genesisBytes = Buffer.from(canonicalDeliveryJson({
      schemaVersion: 1, mode: 'task-usage-link-inventory', storeId: randomUUID(),
      directory: { device: String(stat.dev), inode: String(stat.ino), uid: String(stat.uid) },
    }) + '\n', 'utf8');
    writeFileSync(join(genesisSource, PENDING), genesisBytes, { mode: 0o600 });
    const genesisDest = destination();
    assert.deepEqual(rebuildTaskUsageLinkInventory(genesisSource, genesisDest, projectRoot, REBUILD), {
      status: 'rebuilt', sourcePreserved: true, action: 'completed-genesis-pending', revision: null, sequence: 0,
    });
    assert.deepEqual(readFileSync(join(genesisSource, PENDING)), genesisBytes);
    assert.equal(readTaskUsageLinkInventory(genesisDest, projectRoot, time(20)).status, 'ok');
    assert.equal(readdirSync(genesisDest).includes('genesis.json'), true);

    // Post-link genesis hardlink duplicate is recognized and ignored.
    linkSync(genesis, pending);
    before = snapshot(f.directory);
    const genesisDuplicateDest = destination();
    assert.equal(rebuildTaskUsageLinkInventory(f.directory, genesisDuplicateDest, projectRoot, REBUILD).action,
      'ignored-duplicate-pending');
    assert.deepEqual(snapshot(f.directory), before);
    assert.equal(lstatSync(genesis).nlink, 2);
    rmSync(pending);

    // Invalid evidence fails closed; source and destination remain untouched.
    writeFileSync(pending, 'not-a-record\n', { mode: 0o600 });
    before = snapshot(f.directory);
    const rejectedDest = destination();
    assert.throws(() => rebuildTaskUsageLinkInventory(f.directory, rejectedDest, projectRoot, REBUILD), /unavailable/);
    assert.deepEqual(snapshot(f.directory), before);
    assert.deepEqual(readdirSync(rejectedDest), []);
    rmSync(pending);

    // Non-empty destination, overlapping paths and wrong confirmation reject.
    const nonEmptyDest = destination();
    writeFileSync(join(nonEmptyDest, 'keep.txt'), 'fixture', { mode: 0o600 });
    assert.throws(() => rebuildTaskUsageLinkInventory(f.directory, nonEmptyDest, projectRoot, REBUILD), /unavailable/);
    assert.deepEqual(readdirSync(nonEmptyDest), ['keep.txt']);
    assert.throws(() => rebuildTaskUsageLinkInventory(f.directory, f.directory, projectRoot, REBUILD), /unavailable/);
    assert.throws(() => rebuildTaskUsageLinkInventory(f.directory, join(f.directory, 'child'), projectRoot, REBUILD), /unavailable/);
  } finally { f.cleanup(); }
});

test('a live writer lock in another process is not stolen by mutation or offline rebuild', async () => {
  const f = fixture();
  const lock = join(f.directory, 'writer.lock');
  const first = declaration();
  assert.equal(f.mutate(time(10), (tx) => tx.confirm(null, taskLinkAssociationDigest(first), first)).status, 'recorded');
  const script = "const fs=require('node:fs');const lock=process.argv[1];"
    + "const fd=fs.openSync(lock,'wx',0o600);fs.writeSync(fd,'LIVE-WRITER\\n');fs.fsyncSync(fd);"
    + "process.stdout.write('locked\\n');setInterval(()=>{},1000);";
  const child = spawn(process.execPath, ['-e', script, lock], { stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await new Promise<void>((resolveReady, rejectReady) => {
      const timer = setTimeout(() => rejectReady(new Error('live lock timeout')), 10_000);
      let output = '';
      child.stdout.on('data', (chunk: Buffer) => {
        output += chunk.toString('utf8');
        if (output.includes('locked')) { clearTimeout(timer); resolveReady(); }
      });
      child.once('exit', (code) => { clearTimeout(timer); rejectReady(new Error('live lock exited ' + code)); });
    });
    assert.equal(child.exitCode, null);
    const lockStat = lstatSync(lock);
    assert.equal(lockStat.mode & 0o777, 0o600);
    const liveBytes = readFileSync(lock);
    assert.equal(liveBytes.toString('utf8'), 'LIVE-WRITER\n');
    const sourceBefore = Object.fromEntries(readdirSync(f.directory).sort()
      .map((name) => [name, readFileSync(join(f.directory, name))]));
    const second = declaration({
      selectionDigest: value('9'), sourceKey: value('9'), sourceObservationDigest: value('9'),
      targetTaskDigest: value('9'), confirmedAt: time(10), expiresAt: time(60),
    });
    assert.throws(() => f.mutate(time(11), (tx) =>
      tx.confirm(f.read().revision, taskLinkAssociationDigest(second), second)), /unavailable/);

    const destination = join(f.parent, 'live-rebuilt');
    mkdirSync(destination, { mode: 0o700 });
    const result = rebuildTaskUsageLinkInventory(f.directory, destination, projectRoot, REBUILD);
    assert.equal(result.action, 'copied-clean');
    assert.equal(child.exitCode, null);
    assert.equal(readFileSync(lock).toString('utf8'), 'LIVE-WRITER\n');
    assert.equal(lstatSync(lock).ino, lockStat.ino);
    assert.deepEqual(Object.fromEntries(readdirSync(f.directory).sort()
      .map((name) => [name, readFileSync(join(f.directory, name))])), sourceBefore);
    assert.equal(readTaskUsageLinkInventory(destination, projectRoot, time(20)).status, 'ok');
  } finally {
    if (child.exitCode === null) {
      child.kill();
      await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
    }
    f.cleanup();
  }
});
