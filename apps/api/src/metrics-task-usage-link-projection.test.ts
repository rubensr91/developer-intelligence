import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { NestFactory } from '@nestjs/core';
import { TaskUsageModule, createTaskUsageReader } from './metrics/task-usage-http';
import {
  taskUsageLinkDeclarationsSummary, projectTaskLinkDeclaration,
} from './metrics/task-usage-link-projection';
import {
  emptyTaskUsageLinkInventoryView, readTaskUsageLinkInventory, withTaskUsageLinkInventory,
} from './delivery/task-usage-link-inventory';
import {
  taskLinkAssociationDigest, taskLinkObservationDigest, type TaskLinkDeclaration,
} from './delivery/task-usage-link';

const projectRoot = realpathSync(resolve(__dirname, '../../..'));
const start = Date.parse('2026-01-01T10:00:00.000Z');
const at = (seconds: number) => new Date(start + seconds * 1000).toISOString();
const cred = createHash('sha256').update('synthetic task usage declaration projection test').digest('hex');
const authorization = 'Basic ' + Buffer.from('operator:' + cred).toString('base64');
const adapter = { id: 'myopencode-events', version: 1 } as const;
const uuid = (n: number) => '00000000-0000-0000-0000-' + String(n).padStart(12, '0');
const fill = (c: string) => c.repeat(64);

function fixture() {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'di-task-link-projection-')));
  const directory = (name: string) => {
    const path = join(parent, name);
    mkdirSync(path, { mode: 0o700 });
    chmodSync(path, 0o700);
    return path;
  };
  const metrics = directory('metrics');
  const inventory = directory('inventory');
  const cleanup = () => rmSync(parent, { recursive: true, force: true });
  return { parent, metrics, inventory, cleanup };
}
function writeMetrics(metrics: string, taskNumbers: number[]) {
  const emit = (event: { id: string; [key: string]: unknown }) =>
    writeFileSync(join(metrics, event.id + '.json'), JSON.stringify(event), { mode: 0o600 });
  const time = at(6);
  for (const n of taskNumbers) {
    emit({
      version: 1, task: uuid(n), id: uuid(n), type: 'start', time,
      project: 'project-' + 'a'.repeat(32), branch: 'branch-' + 'b'.repeat(32),
      session: 'session-' + 'c'.repeat(32), role: 'orquestador', model: 'desconocido',
    });
    emit({
      version: 1, task: uuid(n), id: uuid(n + 100), type: 'usage', time,
      session: 'session-' + 'c'.repeat(32), role: 'orquestador',
      model: 'opencode-go/deepseek-v4.1-flash', source: 'native', kind: 'primary',
      input: 100, output: 40, reasoning: 10, cache_read: 20, cache_write: 5,
      cost: 0.001, list_cost: null, allowance: null, billing_source: 'unknown',
    });
    emit({ version: 1, task: uuid(n), id: uuid(n + 200), type: 'finish', time, outcome: 'completed' });
  }
}
function declaration(observationDigest: string, overrides: Partial<TaskLinkDeclaration> = {}): TaskLinkDeclaration {
  return {
    selectionDigest: fill('1'), sourceKey: fill('2'), sourceObservationDigest: observationDigest,
    targetTaskDigest: fill('4'), sourceEvidenceDigest: fill('5'), targetEvidenceDigest: fill('6'),
    scope: 'task-only', kind: 'operator-declared', confirmed: true,
    confirmedAt: at(0), expiresAt: at(60), ...overrides,
  };
}
function putDeclaration(inventory: string, value: TaskLinkDeclaration, now: string) {
  const view = readTaskUsageLinkInventory(inventory, projectRoot, now);
  const revision = view.status === 'ok' ? view.revision : null;
  return withTaskUsageLinkInventory(inventory, projectRoot, now, (tx) =>
    tx.confirm(revision, taskLinkAssociationDigest(value), value));
}
function taskIdFor(rawTask: string): string {
  return createHash('sha256').update('opencode-v1\0' + rawTask.toLowerCase()).digest('hex');
}

test('projection distinguishes absent, not-configured, unreadable and digest match states without claiming instance identity', () => {
  const f = fixture();
  try {
    const observation = taskIdFor(uuid(1));
    const digest = taskLinkObservationDigest(adapter, observation);
    const empty = readTaskUsageLinkInventory(f.inventory, projectRoot, at(30));
    assert.equal(empty.status, 'ok');
    assert.deepEqual(taskUsageLinkDeclarationsSummary(empty), {
      status: 'ok', matchScope: 'observation-digest-only',
      sourceInstanceVerified: false, bindingApplied: false, attribution: 'none',
    });
    assert.deepEqual(projectTaskLinkDeclaration(empty, adapter, observation), {
      status: 'absent', match: null, declarationPersisted: false, conflictAttempt: false,
      sourceInstanceVerified: false, bindingApplied: false, attribution: 'none',
    });
    assert.equal(projectTaskLinkDeclaration(
      emptyTaskUsageLinkInventoryView('not-configured'), adapter, observation,
    ).status, 'not-configured');
    assert.equal(projectTaskLinkDeclaration(
      emptyTaskUsageLinkInventoryView('unavailable'), adapter, observation,
    ).status, 'unreadable');
    assert.equal(projectTaskLinkDeclaration(
      emptyTaskUsageLinkInventoryView('remote-disabled'), adapter, observation,
    ).status, 'not-configured');

    const value = declaration(digest);
    const recorded = putDeclaration(f.inventory, value, at(0));
    assert.equal(recorded.status, 'recorded');
    const read = (now: string) => readTaskUsageLinkInventory(f.inventory, projectRoot, now);
    const active = projectTaskLinkDeclaration(read(at(30)), adapter, observation);
    assert.deepEqual(active, {
      status: 'possible-declaration', match: 'observation-digest-only',
      declarationPersisted: true, conflictAttempt: false,
      sourceInstanceVerified: false, bindingApplied: false, attribution: 'none',
    });
    assert.equal(projectTaskLinkDeclaration(read(at(30)), { id: 'other-adapter', version: 1 }, observation).status, 'absent');
    assert.equal(projectTaskLinkDeclaration(read(at(30)), adapter, taskIdFor(uuid(2))).status, 'absent');
    assert.equal(projectTaskLinkDeclaration(read(at(60)), adapter, observation).status, 'expired');

    const revokedInventory = join(f.parent, 'revoked-inventory');
    mkdirSync(revokedInventory, { mode: 0o700 });
    chmodSync(revokedInventory, 0o700);
    const revokedValue = declaration(digest);
    const revokedOutcome = putDeclaration(revokedInventory, revokedValue, at(0));
    assert.equal(revokedOutcome.status, 'recorded');
    if (revokedOutcome.status !== 'recorded') throw new Error('expected recorded');
    const revoke = withTaskUsageLinkInventory(revokedInventory, projectRoot, at(10), (tx) =>
      tx.revoke(revokedOutcome.revision, taskLinkAssociationDigest(revokedValue)));
    assert.equal(revoke.status, 'revoked');
    const revoked = projectTaskLinkDeclaration(
      readTaskUsageLinkInventory(revokedInventory, projectRoot, at(30)), adapter, observation,
    );
    assert.equal(revoked.status, 'revoked');
    assert.equal(revoked.match, 'observation-digest-only');
    assert.equal(revoked.declarationPersisted, true);
    assert.equal(revoked.conflictAttempt, false);
    assert.equal(revoked.sourceInstanceVerified, false);
  } finally { f.cleanup(); }
});

test('projection isolates task observations and marks conflicts or multiple active matches ambiguous', () => {
  const f = fixture();
  try {
    const observationA = taskIdFor(uuid(1));
    const observationB = taskIdFor(uuid(2));
    const first = declaration(taskLinkObservationDigest(adapter, observationA));
    assert.equal(putDeclaration(f.inventory, first, at(0)).status, 'recorded');
    const second = declaration(taskLinkObservationDigest(adapter, observationB), {
      selectionDigest: fill('7'), sourceKey: fill('8'), targetTaskDigest: fill('9'),
    });
    assert.equal(putDeclaration(f.inventory, second, at(1)).status, 'recorded');
    const view = readTaskUsageLinkInventory(f.inventory, projectRoot, at(30));
    assert.equal(view.status, 'ok');
    assert.equal(projectTaskLinkDeclaration(view, adapter, observationA).status, 'possible-declaration');
    assert.equal(projectTaskLinkDeclaration(view, adapter, observationB).status, 'possible-declaration');
    assert.equal(projectTaskLinkDeclaration(view, adapter, taskIdFor(uuid(3))).status, 'absent');

    const conflictInventory = join(f.parent, 'conflict-inventory');
    mkdirSync(conflictInventory, { mode: 0o700 });
    chmodSync(conflictInventory, 0o700);
    const active = declaration(taskLinkObservationDigest(adapter, observationA));
    const activeOutcome = putDeclaration(conflictInventory, active, at(0));
    assert.equal(activeOutcome.status, 'recorded');
    if (activeOutcome.status !== 'recorded') throw new Error('expected recorded');
    const competing = declaration(taskLinkObservationDigest(adapter, observationA), {
      selectionDigest: fill('a'), sourceKey: fill('b'), targetTaskDigest: fill('c'),
    });
    const conflict = withTaskUsageLinkInventory(conflictInventory, projectRoot, at(10), (tx) =>
      tx.confirm(activeOutcome.revision, taskLinkAssociationDigest(competing), competing));
    assert.equal(conflict.status, 'conflict');
    const ambiguous = projectTaskLinkDeclaration(
      readTaskUsageLinkInventory(conflictInventory, projectRoot, at(30)), adapter, observationA,
    );
    assert.deepEqual(ambiguous, {
      status: 'ambiguous', match: 'observation-digest-only',
      declarationPersisted: true, conflictAttempt: true,
      sourceInstanceVerified: false, bindingApplied: false, attribution: 'none',
    });

    const duplicate = readTaskUsageLinkInventory(conflictInventory, projectRoot, at(30));
    if (duplicate.status !== 'ok') throw new Error('expected inventory');
    const synthetic = {
      ...duplicate,
      declarations: [duplicate.declarations[0], { ...duplicate.declarations[0], associationDigest: fill('d') }],
      conflicts: [],
    };
    assert.equal(projectTaskLinkDeclaration(synthetic, adapter, observationA).status, 'ambiguous');
  } finally { f.cleanup(); }
});

test('target task conflict against an active declaration makes both observations ambiguous', () => {
  const f = fixture();
  try {
    const observationA = taskIdFor(uuid(1));
    const observationB = taskIdFor(uuid(2));
    const sharedTarget = fill('4');
    const active = declaration(taskLinkObservationDigest(adapter, observationA), {
      targetTaskDigest: sharedTarget,
    });
    const activeOutcome = putDeclaration(f.inventory, active, at(0));
    assert.equal(activeOutcome.status, 'recorded');
    if (activeOutcome.status !== 'recorded') throw new Error('expected recorded');
    const competing = declaration(taskLinkObservationDigest(adapter, observationB), {
      selectionDigest: fill('a'), sourceKey: fill('b'), targetTaskDigest: sharedTarget,
      sourceEvidenceDigest: fill('c'), targetEvidenceDigest: fill('d'),
    });
    const conflict = withTaskUsageLinkInventory(f.inventory, projectRoot, at(10), (tx) =>
      tx.confirm(activeOutcome.revision, taskLinkAssociationDigest(competing), competing));
    assert.equal(conflict.status, 'conflict');
    const view = readTaskUsageLinkInventory(f.inventory, projectRoot, at(30));
    if (view.status !== 'ok') throw new Error('expected inventory');
    assert.deepEqual(view.conflicts[0].reasons, ['target-task']);
    assert.ok(view.conflicts[0].existingAssociationDigests.includes(activeOutcome.associationDigest));
    assert.deepEqual(projectTaskLinkDeclaration(view, adapter, observationA), {
      status: 'ambiguous', match: 'observation-digest-only',
      declarationPersisted: true, conflictAttempt: false,
      sourceInstanceVerified: false, bindingApplied: false, attribution: 'none',
    });
    assert.deepEqual(projectTaskLinkDeclaration(view, adapter, observationB), {
      status: 'ambiguous', match: 'observation-digest-only',
      declarationPersisted: false, conflictAttempt: true,
      sourceInstanceVerified: false, bindingApplied: false, attribution: 'none',
    });
    assert.deepEqual(projectTaskLinkDeclaration(view, adapter, taskIdFor(uuid(3))), {
      status: 'absent', match: null, declarationPersisted: false, conflictAttempt: false,
      sourceInstanceVerified: false, bindingApplied: false, attribution: 'none',
    });
  } finally { f.cleanup(); }
});

test('mixed expired and revoked declarations for one observation stay ambiguous', () => {
  const f = fixture();
  try {
    const observation = taskIdFor(uuid(1));
    const observationDigest = taskLinkObservationDigest(adapter, observation);
    const first = declaration(observationDigest, { expiresAt: at(40) });
    const firstOutcome = putDeclaration(f.inventory, first, at(0));
    assert.equal(firstOutcome.status, 'recorded');
    if (firstOutcome.status !== 'recorded') throw new Error('expected recorded');
    const revoked = withTaskUsageLinkInventory(f.inventory, projectRoot, at(10), (tx) =>
      tx.revoke(firstOutcome.revision, taskLinkAssociationDigest(first)));
    assert.equal(revoked.status, 'revoked');
    if (revoked.status !== 'revoked') throw new Error('expected revoked');
    const second = declaration(observationDigest, {
      selectionDigest: fill('a'), sourceKey: fill('b'), targetTaskDigest: fill('c'),
      sourceEvidenceDigest: fill('d'), targetEvidenceDigest: fill('e'),
      confirmedAt: at(20), expiresAt: at(40),
    });
    const secondOutcome = putDeclaration(f.inventory, second, at(20));
    assert.equal(secondOutcome.status, 'recorded');
    const view = readTaskUsageLinkInventory(f.inventory, projectRoot, at(50));
    if (view.status !== 'ok') throw new Error('expected inventory');
    assert.deepEqual(view.declarations.map((item) => item.status).sort(), ['expired', 'revoked']);
    assert.deepEqual(projectTaskLinkDeclaration(view, adapter, observation), {
      status: 'ambiguous', match: 'observation-digest-only',
      declarationPersisted: true, conflictAttempt: false,
      sourceInstanceVerified: false, bindingApplied: false, attribution: 'none',
    });
  } finally { f.cleanup(); }
});

test('task usage reader keeps unlinked binding and source-task-only attribution while projecting declaration states', () => {
  const f = fixture();
  try {
    writeMetrics(f.metrics, [1, 2]);
    const observation = taskIdFor(uuid(1));
    const digest = taskLinkObservationDigest(adapter, observation);
    const value = declaration(digest);
    assert.equal(putDeclaration(f.inventory, value, at(0)).status, 'recorded');
    const env = {
      DI_TASK_METRICS_DIR: f.metrics, DI_TASK_USAGE_LINK_DIR: f.inventory,
      DI_AUTH_MODE: 'single-user', DI_AUTH_PASSWORD: cred,
    };
    let now = start + 30_000;
    const reader = createTaskUsageReader(env, projectRoot, () => new Date(now));
    const first = reader.snapshot();
    assert.equal(first.status, 'ok');
    assert.equal(first.attribution, 'source-task-only');
    assert.equal(first.sourceFreshness, 'not-observed');
    assert.equal(first.linkDeclarations.status, 'ok');
    assert.equal(first.linkDeclarations.matchScope, 'observation-digest-only');
    assert.equal(first.linkDeclarations.sourceInstanceVerified, false);
    assert.equal(first.linkDeclarations.bindingApplied, false);
    assert.equal(first.linkDeclarations.attribution, 'none');
    const match = first.snapshot!.tasks.find((task) => task.declaration.status === 'possible-declaration');
    const other = first.snapshot!.tasks.find((task) => task.declaration.status === 'absent');
    assert.ok(match && other);
    assert.equal(match.binding, 'unlinked-task');
    assert.equal(match.declaration.match, 'observation-digest-only');
    assert.equal(match.declaration.declarationPersisted, true);
    assert.equal(match.declaration.conflictAttempt, false);
    assert.equal(match.declaration.sourceInstanceVerified, false);
    assert.equal(match.declaration.bindingApplied, false);
    assert.equal(match.declaration.attribution, 'none');
    assert.equal(other.declaration.match, null);
    assert.equal(other.declaration.declarationPersisted, false);
    assert.equal(other.declaration.conflictAttempt, false);
    assert.equal(first.snapshot!.tasks.some((task) => 'agentId' in task || 'sourceInstanceId' in task), false);

    now = start + 60_000;
    const second = reader.snapshot();
    assert.equal(second.cached, true);
    assert.equal(second.linkDeclarations.status, 'ok');
    assert.equal(second.snapshot!.tasks.find((task) => task.declaration.status === 'expired')?.binding, 'unlinked-task');
    assert.equal(second.snapshot!.tasks.find((task) => task.declaration.status === 'absent')?.declaration.match, null);
    const serialized = JSON.stringify(second);
    for (const hidden of [f.metrics, f.inventory, digest, value.sourceKey, uuid(1), 'session-', 'sourceInstanceId', 'agentId']) {
      assert.equal(serialized.includes(hidden), false);
    }

    const unreadable = createTaskUsageReader({
      DI_TASK_METRICS_DIR: f.metrics, DI_TASK_USAGE_LINK_DIR: join(f.parent, 'missing-inventory'),
      DI_AUTH_MODE: 'single-user', DI_AUTH_PASSWORD: cred,
    }, projectRoot, () => new Date(start + 30_000)).snapshot();
    assert.equal(unreadable.status, 'ok');
    assert.equal(unreadable.linkDeclarations.status, 'unavailable');
    assert.ok(unreadable.snapshot!.tasks.every((task) => task.declaration.status === 'unreadable'));
    assert.ok(unreadable.snapshot!.tasks.every((task) => task.binding === 'unlinked-task'));

    const local = createTaskUsageReader({
      DI_TASK_METRICS_DIR: f.metrics, DI_TASK_USAGE_LINK_DIR: join(f.parent, 'missing-inventory'),
    }, projectRoot, () => new Date(start + 30_000)).snapshot();
    assert.equal(local.linkDeclarations.status, 'not-configured');
    assert.ok(local.snapshot!.tasks.every((task) => task.declaration.status === 'not-configured'));

    const noMetrics = createTaskUsageReader({
      DI_TASK_USAGE_LINK_DIR: f.inventory,
      DI_AUTH_MODE: 'single-user', DI_AUTH_PASSWORD: cred,
    }, projectRoot, () => new Date(start + 30_000)).snapshot();
    assert.equal(noMetrics.status, 'not-configured');
    assert.equal(noMetrics.snapshot, null);
    assert.equal(noMetrics.linkDeclarations.status, 'ok');

    const remote = createTaskUsageReader({
      DI_TASK_METRICS_DIR: f.metrics, DI_TASK_USAGE_LINK_DIR: f.inventory,
      DI_AUTH_MODE: 'single-user', DI_AUTH_PASSWORD: cred, DI_HTTPS_ORIGIN: 'https://di.example.invalid',
    }, projectRoot, () => new Date(start + 30_000)).snapshot();
    assert.equal(remote.status, 'remote-disabled');
    assert.equal(remote.snapshot, null);
    assert.equal(remote.linkDeclarations.status, 'remote-disabled');
  } finally { f.cleanup(); }
});

test('authenticated task usage HTTP exposes declaration projection without private material', async () => {
  const f = fixture();
  writeMetrics(f.metrics, [1]);
  const observation = taskIdFor(uuid(1));
  const digest = taskLinkObservationDigest(adapter, observation);
  const value = declaration(digest);
  assert.equal(putDeclaration(f.inventory, value, at(0)).status, 'recorded');
  const app = await NestFactory.create(TaskUsageModule.register({
    DI_TASK_METRICS_DIR: f.metrics, DI_TASK_USAGE_LINK_DIR: f.inventory,
    DI_AUTH_MODE: 'single-user', DI_AUTH_PASSWORD: cred,
  }, projectRoot, () => new Date(start + 30_000)), { logger: false, bodyParser: false });
  try {
    await app.listen(0, '127.0.0.1');
    const url = await app.getUrl() + '/api/agents/task-usage';
    assert.equal((await fetch(url)).status, 401);
    const response = await fetch(url, { headers: { Authorization: authorization } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await response.json();
    assert.equal(body.status, 'ok');
    assert.equal(body.attribution, 'source-task-only');
    assert.equal(body.linkDeclarations.status, 'ok');
    assert.equal(body.snapshot.tasks.length, 1);
    assert.equal(body.snapshot.tasks[0].binding, 'unlinked-task');
    assert.equal(body.snapshot.tasks[0].declaration.status, 'possible-declaration');
    assert.equal(body.snapshot.tasks[0].declaration.sourceInstanceVerified, false);
    assert.equal(body.snapshot.tasks[0].declaration.match, 'observation-digest-only');
    assert.equal(body.snapshot.tasks[0].declaration.declarationPersisted, true);
    assert.equal(body.snapshot.tasks[0].declaration.conflictAttempt, false);
    for (const hidden of [f.metrics, f.inventory, digest, value.sourceKey, uuid(1), 'session-', 'agentId', 'sourceInstanceId']) {
      assert.equal(JSON.stringify(body).includes(hidden), false);
    }
  } finally { await app.close(); f.cleanup(); }
});
