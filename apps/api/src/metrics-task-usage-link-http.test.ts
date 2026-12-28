import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app';
import { catalogFixture } from './delivery/catalog-fixtures';
import { encodeDraftPlanExchange, PrivateDeliveryStore } from './delivery/private-store';
import { policySnapshot, sealPlan } from './delivery/snapshots';
import { opencodeMetricsAdapter } from './metrics/opencode';
import { createTaskUsageLinkService } from './metrics/task-usage-link-service';
import { createTaskUsageReader } from './metrics/task-usage-http';

const projectRoot = realpathSync(resolve(__dirname, '../../..'));
const uuid = (n: number) => '00000000-0000-0000-0000-' + String(n).padStart(12, '0');
const cred = createHash('sha256').update('synthetic task usage link test').digest('hex');
const authorization = 'Basic ' + Buffer.from('operator:' + cred).toString('base64');

function fixture() {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'di-task-link-http-')));
  const directory = (name: string) => {
    const path = join(parent, name);
    mkdirSync(path, { mode: 0o700 });
    chmodSync(path, 0o700);
    return path;
  };
  const metrics = directory('metrics');
  const registry = directory('registry');
  const data = directory('delivery-data');
  const authority = directory('delivery-authority');
  const inventory = directory('inventory');
  const cleanup = () => rmSync(parent, { recursive: true, force: true });
  return { parent, metrics, registry, data, authority, inventory, cleanup };
}

function writeMetrics(metrics: string, base: number) {
  const when = (offset: number) => new Date(base + offset).toISOString();
  const emit = (value: { id: string; [key: string]: unknown }) =>
    writeFileSync(join(metrics, value.id + '.json'), JSON.stringify(value), { mode: 0o600 });
  const taskStart = (taskNumber: number, session: string) => ({
    version: 1, task: uuid(taskNumber), id: uuid(taskNumber), type: 'start', time: when(6000),
    project: 'project-' + 'a'.repeat(32), branch: 'branch-' + 'b'.repeat(32),
    session, role: 'orquestador', model: 'desconocido',
  });
  const taskUsage = (taskNumber: number, usageNumber: number, session: string, input: number) => ({
    version: 1, task: uuid(taskNumber), id: uuid(usageNumber), type: 'usage', time: when(6100),
    session, role: 'orquestador', model: 'opencode-go/deepseek-v4.1-flash',
    source: 'native', kind: 'primary', input, output: 40, reasoning: 10, cache_read: 20, cache_write: 5,
    cost: 0.001, list_cost: null, allowance: null, billing_source: 'unknown',
  });
  const taskFinish = (taskNumber: number, finishNumber: number) => ({
    version: 1, task: uuid(taskNumber), id: uuid(finishNumber), type: 'finish', time: when(6200),
    outcome: 'completed',
  });
  const session = 'session-' + 'c'.repeat(32);
  emit(taskStart(101, session));
  emit(taskUsage(101, 102, session, 100));
  emit(taskFinish(101, 103));
  emit(taskStart(201, session));
  emit(taskUsage(201, 202, session, 200));
  emit(taskFinish(201, 203));
}

function setup() {
  const f = fixture();
  const base = Date.now() - 15_000;
  const when = (offset: number) => new Date(base + offset).toISOString();
  writeMetrics(f.metrics, base);
  const source = opencodeMetricsAdapter.import(f.metrics);
  assert.equal(source.tasks.length, 2);

  const catalog = catalogFixture('backend');
  const expiresAt = when(3_600_000);
  const budget = { ...catalog.policy.budget, expiresAt };
  const policy = { ...catalog.policy, budget };
  const bundle = sealPlan(catalog.spec, policy, {
    ...catalog.preimage, budget,
    policy: { ...catalog.preimage.policy, digest: policySnapshot(policy).digest },
  });
  const store = new PrivateDeliveryStore({ dataRoot: f.data, authorityRoot: f.authority, projectRoot });
  const trusted = { catalog: catalog.catalog, roster: catalog.roster };
  const taskId = bundle.plan.taskId;
  store.importPlan(encodeDraftPlanExchange(bundle), catalog.catalog);
  const approval = store.decide(taskId, bundle.plan.planDigest, trusted, {
    roleId: 'ROLE-OPERATOR', actorId: 'ACTOR-3', id: 'APPROVAL-1', at: when(2000), decision: 'approved',
  });
  let ledger = store.initExecution(taskId, bundle.plan.planDigest);
  const event = (fields: Record<string, unknown>, offset: number) => {
    const state = ledger.execution, b = state.binding;
    return {
      schemaVersion: 1, id: 'EVENT-' + (state.stateVersion + 1), taskId: b.taskId, projectId: b.projectId,
      specDigest: b.specDigest, planDigest: b.planDigest, policyDigest: b.policyDigest,
      sequence: state.stateVersion + 1, expectedStateVersion: state.stateVersion,
      previousEventDigest: state.lastEventDigest, at: when(offset), actorId: 'ACTOR-3',
      channel: 'local-operator', ...fields,
    };
  };
  const noOp = { kind: 'none' } as const;
  ledger = store.commitExecution(event({
    kind: 'approve-plan', approvalId: approval.id, approvalDigest: approval.approvalDigest,
  }, 3000), noOp, trusted);
  const reservationRef = 'REF-RESERVE-1';
  ledger = store.commitExecution(event({
    kind: 'reserve-attempt', runId: 'RUN-1', attempt: 1, reservationRef,
    dispatchAuthorizationRef: 'REF-DISPATCH-1', implementerActorId: 'ACTOR-0',
  }, 4000), {
    kind: 'reserve', reservationRef, expectedGeneration: 0,
    maximum: { requests: 0, tokens: 0, costMicroUsd: 0, wallMs: 60_000 },
  }, trusted);
  ledger = store.commitExecution(event({
    kind: 'dispatch-manual', runId: 'RUN-1', reservationRef,
  }, 5000), { kind: 'dispatch', reservationRef, generation: 1 }, trusted);

  const b = ledger.execution.binding;
  const binding = {
    projectId: b.projectId, taskId: b.taskId, runId: 'RUN-1', attempt: 1, roleId: 'ROLE-IMPLEMENTER',
  };
  const registration = {
    instanceId: 'INSTANCE-FIXTURE', adapter: 'synthetic-adapter', version: '1.0.0', mode: 'external',
  };
  const session = {
    sessionId: 'SESSION-FIXTURE', agentId: 'AGENT-FIXTURE', binding, model: null,
    startedAt: when(5500), heartbeatAt: when(9500), lastActivityAt: when(9000),
    state: 'idle', revision: 1, declaredCapabilities: ['observe'], probedCapabilities: ['observe'],
    usage: null, events: [{ revision: 1, at: when(9500), state: 'idle', kind: 'heartbeat', referenceId: null }],
  };
  const snapshot = {
    schemaVersion: 1, instanceId: registration.instanceId, adapter: registration.adapter,
    version: registration.version, sequence: 1, observedAt: when(9500), kind: 'snapshot', sessions: [session],
  };
  writeFileSync(join(f.registry, 'registry.json'),
    JSON.stringify({ schemaVersion: 1, sources: [registration] }), { mode: 0o600 });
  writeFileSync(join(f.registry, registration.instanceId + '.json'), JSON.stringify(snapshot), { mode: 0o600 });

  const env = {
    DI_TASK_METRICS_DIR: f.metrics, DI_AGENT_REGISTRY_DIR: f.registry,
    DI_DELIVERY_DATA_DIR: f.data, DI_DELIVERY_AUTHORITY_DIR: f.authority,
    DI_TASK_USAGE_LINK_DIR: f.inventory,
    DI_AUTH_MODE: 'single-user', DI_AUTH_PASSWORD: cred,
    RADAR_SOURCES: 'none', JOBS_LEVER_SOURCES: 'none', JOBS_PUBLIC_SOURCES: 'none',
    AI_PROVIDER: 'none', DATABASE_URL: '',
  } as NodeJS.ProcessEnv;
  const selection = (observationId: string) => ({
    sourceInstanceId: 'SOURCE-FIXTURE', sourceObservationId: observationId,
    registryInstanceId: registration.instanceId, registryAdapter: registration.adapter,
    registryVersion: registration.version, sessionId: session.sessionId, binding,
  });
  return { ...f, env, source, selection, binding, base, registration, snapshot, cleanup: f.cleanup };
}

type PreviewBody = {
  ok: true; action: 'preview';
  result: {
    status: string; reason?: string; registryMode?: string; reviewedAt?: string;
    proof?: Record<string, string>;
  };
};
type ActionBody = {
  ok?: boolean; action?: string; status?: string; associationDigest?: string; revision?: string | null;
  recoveryAction?: string; sequence?: number; reason?: string;
};

test('authenticated local opt-in previews, confirms, conflicts and revokes explicit task links without exposing sources', async () => {
  const f = setup();
  const app = await NestFactory.create(AppModule.register({ pool: null, env: f.env }), { logger: false, bodyParser: false });
  try {
    await app.listen(0, '127.0.0.1');
    const base = await app.getUrl();
    const linkUrl = base + '/api/agents/task-usage/link';
    const readHeaders = { authorization };
    const actionHeaders = {
      authorization, origin: base, 'sec-fetch-site': 'same-origin',
      'content-type': 'application/json', 'x-di-operator-action': '1',
    };
    const post = (payload: unknown, headers: Record<string, string> = actionHeaders) =>
      fetch(linkUrl, { method: 'POST', headers, body: JSON.stringify(payload) });

    assert.equal((await fetch(linkUrl)).status, 401);
    const initial = await fetch(linkUrl, { headers: readHeaders });
    assert.equal(initial.status, 200);
    assert.equal(initial.headers.get('cache-control'), 'no-store');
    const initialBody = await initial.json() as {
      status: string; revision: string | null; sequence: number; declarations: unknown[];
      bindingApplied: boolean; attribution: string; sourceProvenAssociation: boolean;
    };
    assert.equal(initialBody.status, 'ok');
    assert.equal(initialBody.revision, null);
    assert.equal(initialBody.sequence, 0);
    assert.deepEqual(initialBody.declarations, []);
    assert.equal(initialBody.bindingApplied, false);
    assert.equal(initialBody.attribution, 'none');
    assert.equal(initialBody.sourceProvenAssociation, false);
    const invalidBody = await post({ schemaVersion: 1, action: 'preview' });
    assert.equal(invalidBody.status, 400);
    assert.equal((await invalidBody.json() as ActionBody).reason, 'invalid-request');

    const firstSelection = f.selection(f.source.tasks[0].taskId);
    const previewResponse = await post({ schemaVersion: 1, action: 'preview', selection: firstSelection });
    assert.equal(previewResponse.status, 200);
    const previewBody = await previewResponse.json() as PreviewBody;
    assert.equal(previewBody.ok, true);
    assert.equal(previewBody.result.status, 'ready-for-declaration');
    assert.equal(previewBody.result.registryMode, 'external');
    const proof = previewBody.result.proof!;
    const reviewedAt = previewBody.result.reviewedAt!;
    assert.ok(proof && reviewedAt);
    const declaration = {
      ...proof, scope: 'task-only', kind: 'operator-declared', confirmed: true,
      confirmedAt: reviewedAt,
      expiresAt: new Date(Date.parse(reviewedAt) + 60_000).toISOString(),
    };
    assert.equal((await post({
      schemaVersion: 1, action: 'confirm', confirmation: 'confirm-task-usage-link',
      expectedRevision: null, sourceReadAt: reviewedAt, selection: firstSelection, declaration,
    }, { ...actionHeaders, authorization: '' })).status, 401);
    assert.equal((await post({
      schemaVersion: 1, action: 'confirm', confirmation: 'confirm-task-usage-link',
      expectedRevision: null, sourceReadAt: reviewedAt, selection: firstSelection, declaration,
    }, { ...actionHeaders, 'x-di-operator-action': '0' })).status, 403);

    const confirmedResponse = await post({
      schemaVersion: 1, action: 'confirm', confirmation: 'confirm-task-usage-link',
      expectedRevision: null, sourceReadAt: reviewedAt, selection: firstSelection, declaration,
    });
    assert.equal(confirmedResponse.status, 200);
    const confirmed = await confirmedResponse.json() as ActionBody;
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.action, 'confirm');
    assert.equal(confirmed.status, 'recorded');
    assert.match(confirmed.associationDigest!, /^[a-f0-9]{64}$/);
    assert.match(confirmed.revision!, /^[a-f0-9]{64}$/);
    const firstRevision = confirmed.revision!;

    const afterConfirm = await (await fetch(linkUrl, { headers: readHeaders })).json() as {
      status: string; revision: string | null; sequence: number;
      declarations: Array<{
        associationDigest: string; status: string; declaration: Record<string, unknown>;
      }>;
      counts: { declarations: number; active: number; expired: number; revoked: number; conflicts: number; revocations: number };
    };
    assert.equal(afterConfirm.status, 'ok');
    assert.equal(afterConfirm.revision, firstRevision);
    assert.equal(afterConfirm.sequence, 1);
    assert.equal(afterConfirm.declarations.length, 1);
    assert.equal(afterConfirm.declarations[0].status, 'active');
    assert.equal(afterConfirm.declarations[0].associationDigest, confirmed.associationDigest);
    assert.deepEqual(afterConfirm.declarations[0].declaration, declaration);
    assert.deepEqual(afterConfirm.counts, { declarations: 1, active: 1, expired: 0, revoked: 0, conflicts: 0, revocations: 0 });
    const serialized = JSON.stringify(afterConfirm);
    for (const hidden of [
      uuid(101), uuid(201), f.metrics, f.registry, f.data, f.authority, f.inventory,
      'SESSION-FIXTURE', 'synthetic-adapter', 'desconocido', 'deepseek', 'orquestador',
    ]) assert.equal(serialized.includes(hidden), false);

    const repeated = await post({
      schemaVersion: 1, action: 'confirm', confirmation: 'confirm-task-usage-link',
      expectedRevision: firstRevision, sourceReadAt: reviewedAt, selection: firstSelection, declaration,
    });
    assert.equal(repeated.status, 200);
    assert.equal((await repeated.json() as ActionBody).status, 'unchanged');

    const secondSelection = f.selection(f.source.tasks[1].taskId);
    const secondPreview = await (await post({
      schemaVersion: 1, action: 'preview', selection: secondSelection,
    })).json() as PreviewBody;
    assert.equal(secondPreview.result.status, 'ready-for-declaration');
    const secondDeclaration = {
      ...secondPreview.result.proof!, scope: 'task-only', kind: 'operator-declared', confirmed: true,
      confirmedAt: secondPreview.result.reviewedAt!,
      expiresAt: new Date(Date.parse(secondPreview.result.reviewedAt!) + 60_000).toISOString(),
    };
    const conflictResponse = await post({
      schemaVersion: 1, action: 'confirm', confirmation: 'confirm-task-usage-link',
      expectedRevision: firstRevision, sourceReadAt: secondPreview.result.reviewedAt!,
      selection: secondSelection, declaration: secondDeclaration,
    });
    assert.equal(conflictResponse.status, 409);
    assert.equal((await conflictResponse.json() as ActionBody).reason, 'declaration-conflict');
    const afterConflict = await (await fetch(linkUrl, { headers: readHeaders })).json() as {
      revision: string; sequence: number;
      declarations: unknown[];
      conflicts: Array<{ reasons: string[]; attemptedAssociationDigest: string }>;
      counts: { declarations: number; active: number; conflicts: number };
    };
    assert.equal(afterConflict.declarations.length, 1);
    assert.equal(afterConflict.counts.declarations, 1);
    assert.equal(afterConflict.counts.active, 1);
    assert.equal(afterConflict.counts.conflicts, 1);
    assert.equal(afterConflict.sequence, 2);
    assert.deepEqual(afterConflict.conflicts[0].reasons, ['target-task']);

    const revokedResponse = await post({
      schemaVersion: 1, action: 'revoke', confirmation: 'revoke-task-usage-link',
      expectedRevision: afterConflict.revision, associationDigest: confirmed.associationDigest!,
    });
    assert.equal(revokedResponse.status, 200);
    const revoked = await revokedResponse.json() as ActionBody;
    assert.equal(revoked.status, 'revoked');
    assert.match(revoked.revision!, /^[a-f0-9]{64}$/);
    const afterRevoke = await (await fetch(linkUrl, { headers: readHeaders })).json() as {
      revision: string; sequence: number;
      declarations: Array<{ status: string; revokedAt: string | null }>;
      revocations: unknown[];
      counts: { active: number; revoked: number; revocations: number };
    };
    assert.equal(afterRevoke.sequence, 3);
    assert.equal(afterRevoke.declarations[0].status, 'revoked');
    assert.ok(afterRevoke.declarations[0].revokedAt);
    assert.equal(afterRevoke.revocations.length, 1);
    assert.equal(afterRevoke.counts.active, 0);
    assert.equal(afterRevoke.counts.revoked, 1);
    assert.equal(afterRevoke.counts.revocations, 1);
    const repeatedRevoke = await post({
      schemaVersion: 1, action: 'revoke', confirmation: 'revoke-task-usage-link',
      expectedRevision: afterRevoke.revision, associationDigest: confirmed.associationDigest!,
    });
    assert.equal(repeatedRevoke.status, 200);
    assert.equal((await repeatedRevoke.json() as ActionBody).status, 'unchanged');
    const resurrect = await post({
      schemaVersion: 1, action: 'confirm', confirmation: 'confirm-task-usage-link',
      expectedRevision: afterRevoke.revision, sourceReadAt: reviewedAt, selection: firstSelection, declaration,
    });
    assert.equal(resurrect.status, 409);
    assert.equal((await resurrect.json() as ActionBody).reason, 'revoked');

    writeFileSync(join(f.inventory, 'writer.lock'), 'live-or-stale\n', { mode: 0o600 });
    const locked = await (await fetch(linkUrl, { headers: readHeaders })).json() as { status: string };
    assert.equal(locked.status, 'unavailable');
    const onlineRecovery = await post({
      schemaVersion: 1, action: 'recover', confirmation: 'recover-task-usage-link-inventory',
    });
    assert.equal(onlineRecovery.status, 400);
    assert.equal((await onlineRecovery.json() as ActionBody).reason, 'invalid-request');
    assert.equal((await fetch(linkUrl, { headers: readHeaders })).status, 200);
    const stillLocked = await (await fetch(linkUrl, { headers: readHeaders })).json() as { status: string };
    assert.equal(stillLocked.status, 'unavailable');
    rmSync(join(f.inventory, 'writer.lock'));

    const usage = await (await fetch(base + '/api/agents/task-usage', { headers: readHeaders })).json() as {
      status: string; snapshot: { tasks: Array<{ binding: string }> };
    };
    assert.equal(usage.status, 'ok');
    assert.ok(usage.snapshot.tasks.length > 0);
    assert.ok(usage.snapshot.tasks.every((task) => task.binding === 'unlinked-task'));
    assert.equal((await fetch(linkUrl + '?path=any', { headers: readHeaders })).status, 400);
  } finally {
    await app.close();
    f.cleanup();
  }
});

test('opt-in is disabled without directory and remote mode cannot expose or mutate link inventory', async () => {
  const f = setup();
  try {
    const serviceNoDir = createTaskUsageLinkService(
      { ...f.env, DI_TASK_USAGE_LINK_DIR: undefined }, projectRoot, () => new Date(f.base + 15_000),
    );
    assert.equal(serviceNoDir.snapshot().status, 'not-configured');
    const disabled = serviceNoDir.act({
      schemaVersion: 1, action: 'preview', selection: f.selection(f.source.tasks[0].taskId),
    });
    assert.equal(disabled.ok, false);
    const remote = createTaskUsageLinkService(
      { ...f.env, DI_HTTPS_ORIGIN: 'https://di.example.invalid' }, projectRoot, () => new Date(f.base + 15_000),
    );
    assert.equal(remote.snapshot().status, 'remote-disabled');
    const remoteAction = remote.act({
      schemaVersion: 1, action: 'preview', selection: f.selection(f.source.tasks[0].taskId),
    });
    assert.equal(remoteAction.ok, false);

    const fixtureRegistry = join(f.parent, 'fixture-registry');
    mkdirSync(fixtureRegistry, { mode: 0o700 });
    chmodSync(fixtureRegistry, 0o700);
    writeFileSync(join(fixtureRegistry, 'registry.json'), JSON.stringify({
      schemaVersion: 1, sources: [{ ...f.registration, mode: 'fixture' }],
    }), { mode: 0o600 });
    writeFileSync(join(fixtureRegistry, f.registration.instanceId + '.json'),
      JSON.stringify(f.snapshot), { mode: 0o600 });
    const fixtureService = createTaskUsageLinkService(
      { ...f.env, DI_AGENT_REGISTRY_DIR: fixtureRegistry }, projectRoot, () => new Date(f.base + 15_000),
    );
    const fixtureSelection = f.selection(f.source.tasks[0].taskId);
    const fixturePreview = fixtureService.act({
      schemaVersion: 1, action: 'preview', selection: fixtureSelection,
    });
    assert.equal(fixturePreview.ok, true);
    if (!fixturePreview.ok || fixturePreview.action !== 'preview' ||
      fixturePreview.result.status !== 'ready-for-declaration') throw new Error('fixture preview expected');
    assert.equal(fixturePreview.result.registryMode, 'fixture');
    const fixtureDeclaration = {
      ...fixturePreview.result.proof, scope: 'task-only' as const,
      kind: 'operator-declared' as const, confirmed: true as const,
      confirmedAt: fixturePreview.result.reviewedAt,
      expiresAt: new Date(Date.parse(fixturePreview.result.reviewedAt) + 60_000).toISOString(),
    };
    const fixtureConfirm = fixtureService.act({
      schemaVersion: 1, action: 'confirm', confirmation: 'confirm-task-usage-link',
      expectedRevision: null, sourceReadAt: fixturePreview.result.reviewedAt,
      selection: fixtureSelection, declaration: fixtureDeclaration,
    });
    assert.equal(fixtureConfirm.ok, false);
    if (!fixtureConfirm.ok) assert.equal(fixtureConfirm.reason, 'fixture-not-allowed');
    const fixtureSnapshot = fixtureService.snapshot();
    assert.equal(fixtureSnapshot.status, 'ok');
    if (fixtureSnapshot.status === 'ok') assert.equal(fixtureSnapshot.declarations.length, 0);

    const paritySelection = f.selection(f.source.tasks[0].taskId);
    const alias = join(f.parent, 'metrics-alias');
    symlinkSync(f.metrics, alias);
    for (const bad of [alias, f.metrics + '/../metrics', join(projectRoot, 'docs')]) {
      const linkService = createTaskUsageLinkService(
        { ...f.env, DI_TASK_METRICS_DIR: bad }, projectRoot, () => new Date(f.base + 15_000),
      );
      const linkPreview = linkService.act({
        schemaVersion: 1, action: 'preview', selection: paritySelection,
      });
      assert.equal(linkPreview.ok, true);
      if (linkPreview.ok && linkPreview.action === 'preview') {
        assert.equal(linkPreview.result.status, 'unlinked');
        if (linkPreview.result.status === 'unlinked') assert.equal(linkPreview.result.reason, 'source-unavailable');
      }
      assert.equal(createTaskUsageReader({ DI_TASK_METRICS_DIR: bad }, projectRoot).snapshot().status, 'unavailable');
    }

    const app = await NestFactory.create(AppModule.register({
      pool: null, env: { ...f.env, DI_TASK_USAGE_LINK_DIR: undefined },
    }), { logger: false, bodyParser: false });
    try {
      await app.listen(0, '127.0.0.1');
      const base = await app.getUrl();
      const url = base + '/api/agents/task-usage/link';
      const body = await (await fetch(url, { headers: { authorization } })).json() as { status: string };
      assert.equal(body.status, 'not-configured');
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          authorization, origin: base, 'sec-fetch-site': 'same-origin',
          'content-type': 'application/json', 'x-di-operator-action': '1',
        },
        body: JSON.stringify({ schemaVersion: 1, action: 'preview', selection: f.selection(f.source.tasks[0].taskId) }),
      });
      assert.equal(response.status, 403);
    } finally { await app.close(); }
  } finally { f.cleanup(); }
});

test('GET task-usage link never reads inventory outside local authenticated single-user opt-in', async () => {
  const f = setup();
  try {
    const localEnv = {
      ...f.env, DI_AUTH_MODE: 'local', DI_AUTH_PASSWORD: undefined, DI_HTTPS_ORIGIN: undefined,
      DI_TASK_USAGE_LINK_DIR: f.inventory,
    } as NodeJS.ProcessEnv;
    const localService = createTaskUsageLinkService(localEnv, projectRoot, () => new Date(f.base + 15_000));
    const localSnapshot = localService.snapshot();
    assert.equal(localSnapshot.status, 'not-configured');
    assert.deepEqual(localSnapshot.declarations, []);
    const localAction = localService.act({
      schemaVersion: 1, action: 'preview', selection: f.selection(f.source.tasks[0].taskId),
    });
    assert.equal(localAction.ok, false);
    const missingLocal = createTaskUsageLinkService({
      ...localEnv, DI_TASK_USAGE_LINK_DIR: join(f.parent, 'missing-local-inventory'),
    }, projectRoot, () => new Date(f.base + 15_000));
    assert.equal(missingLocal.snapshot().status, 'not-configured');
    const remote = createTaskUsageLinkService({
      ...f.env, DI_HTTPS_ORIGIN: 'https://di.example.invalid',
    }, projectRoot, () => new Date(f.base + 15_000));
    const remoteSnapshot = remote.snapshot();
    assert.equal(remoteSnapshot.status, 'remote-disabled');
    assert.deepEqual(remoteSnapshot.declarations, []);

    const app = await NestFactory.create(AppModule.register({ pool: null, env: localEnv }), {
      logger: false, bodyParser: false,
    });
    try {
      await app.listen(0, '127.0.0.1');
      const base = await app.getUrl();
      const url = base + '/api/agents/task-usage/link';
      const response = await fetch(url);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      const body = await response.json() as { status: string; declarations: unknown[]; revision: string | null };
      assert.equal(body.status, 'not-configured');
      assert.deepEqual(body.declarations, []);
      assert.equal(body.revision, null);
      const post = await fetch(url, {
        method: 'POST',
        headers: {
          origin: base, 'sec-fetch-site': 'same-origin',
          'content-type': 'application/json', 'x-di-operator-action': '1',
        },
        body: '{}',
      });
      assert.equal(post.status, 403);
    } finally { await app.close(); }
  } finally { f.cleanup(); }
});
