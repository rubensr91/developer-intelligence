import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { catalogFixture } from './delivery/catalog-fixtures';
import { newExecution, reduceExecution } from './delivery/execution';
import { opencodeMetricsAdapter } from './metrics/opencode';
import { prepareTaskLinkEvidence, previewTaskUsageLink, type TaskLinkContext, type TaskLinkSelection } from './delivery/task-usage-link';

const uuid = (n: number) => '00000000-0000-0000-0000-' + String(n).padStart(12, '0');
const time = (n: number) => new Date(Date.parse('2026-01-01T10:00:00.000Z') + n * 1000).toISOString();
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'di-task-link-'));
  const emit = (value: { id: string; [key: string]: unknown }) => writeFileSync(join(dir, value.id + '.json'), JSON.stringify(value), { mode: 0o600 });
  const base = (n: number, type: string) => ({ version: 1, task: uuid(1), id: uuid(n), type, time: time(n) });
  const start = { ...base(1, 'start'), project: 'project-'+'a'.repeat(32), branch: 'branch-'+'b'.repeat(32),
    session: 'session-'+'c'.repeat(32), role: 'orquestador', model: 'desconocido' };
  const native = { ...base(2, 'usage'), session: start.session, role: start.role, model: 'opencode-go/deepseek-v4.1-flash',
    source: 'native', kind: 'primary', input: 100, output: 40, reasoning: 10, cache_read: 20, cache_write: 5,
    cost: .001, list_cost: null, allowance: null, billing_source: 'unknown' };
  emit(start); emit(native);
  emit({ ...native, ...base(3, 'usage'), source: 'go', cost: 0, list_cost: .001, allowance: .0007, billing_source: 'go-plus' });
  emit({ ...base(4, 'finish'), outcome: 'completed' });
  const source = opencodeMetricsAdapter.import(dir);
  const { bundle } = catalogFixture('backend');
  let state = newExecution(bundle);
  const events: unknown[] = [];
  function add(fields: Record<string, unknown>) {
    const b = state.binding;
    const event = { schemaVersion: 1, id: 'EVENT-'+(state.stateVersion+1), taskId: b.taskId, projectId: b.projectId,
      specDigest: b.specDigest, planDigest: b.planDigest, policyDigest: b.policyDigest, sequence: state.stateVersion+1,
      expectedStateVersion: state.stateVersion, previousEventDigest: state.lastEventDigest, at: time(state.stateVersion+1),
      actorId: 'ACTOR-3', channel: 'local-operator', ...fields };
    state = reduceExecution(state, event);
    events.push(event);
  }
  add({ kind: 'approve-plan', approvalId: 'APPROVAL-1', approvalDigest: 'b'.repeat(64) });
  add({ kind: 'reserve-attempt', runId: 'RUN-1', attempt: 1, reservationRef: 'REF-RESERVE',
    dispatchAuthorizationRef: 'REF-AUTH', implementerActorId: 'ACTOR-0' });
  add({ kind: 'dispatch-manual', runId: 'RUN-1', reservationRef: 'REF-RESERVE' });
  const b = state.binding;
  const binding = { projectId: b.projectId, taskId: b.taskId, runId: 'RUN-1', attempt: 1, roleId: 'ROLE-IMPLEMENTER' };
  const registryRegistration = { instanceId: 'INSTANCE-FIXTURE', adapter: 'fixture-adapter', version: '1.0.0', mode: 'fixture' };
  const session = {
    sessionId: 'SESSION-FIXTURE', agentId: 'AGENT-FIXTURE', binding, model: null, startedAt: time(3),
    heartbeatAt: time(6), lastActivityAt: time(5), state: 'idle', revision: 1, declaredCapabilities: ['observe'],
    probedCapabilities: ['observe'], usage: null, events: [{ revision: 1, at: time(6), state: 'idle', kind: 'heartbeat', referenceId: null }],
  };
  const registrySnapshot = { schemaVersion: 1, instanceId: registryRegistration.instanceId, adapter: registryRegistration.adapter,
    version: registryRegistration.version, sequence: 1, observedAt: time(6), kind: 'snapshot', sessions: [session] };
  const context: TaskLinkContext = { source, bundle, executionEvents: events, sourceReadAt: time(7),
    registryRegistration, registrySnapshot, now: time(10) };
  const selection: TaskLinkSelection = {
    sourceInstanceId: 'SOURCE-FIXTURE', sourceObservationId: source.tasks[0].taskId,
    registryInstanceId: registryRegistration.instanceId, registryAdapter: registryRegistration.adapter,
    registryVersion: registryRegistration.version, sessionId: session.sessionId, binding,
  };
  const evidence = prepareTaskLinkEvidence(selection, context);
  assert.equal(evidence.status, 'ready-for-declaration');
  if (evidence.status !== 'ready-for-declaration') throw new Error('fixture failed');
  const declaration = { ...evidence.proof, scope: 'task-only', kind: 'operator-declared', confirmed: true, confirmedAt: time(8), expiresAt: time(60) };
  const encode = (declarations: unknown[] = [declaration]) => Buffer.from(JSON.stringify({ schemaVersion: 1, declarations }));
  return { selection, context, registrySnapshot, session, declaration, encode, emit, native, base, read: () => opencodeMetricsAdapter.import(dir),
    cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('explicit operator declaration correlates exact target and current source, remains preview and aggregate only', () => {
  const f = fixture();
  try {
    const result = previewTaskUsageLink(f.selection, f.context, f.encode());
    assert.equal(result.status, 'operator-declared-task-link-preview');
    assert.equal(result.bindingApplied, false);
    assert.equal(result.sourceProvenAssociation, false);
    assert.equal(result.attribution, 'none');
    assert.equal(result.sourceFreshness, 'not-observed');
    assert.equal(result.runUsage, null);
    assert.equal(result.actorUsage, null);
    assert.equal(result.crossStreamTotal, null);
    assert.equal(result.executionAuthorized, false);
    assert.deepEqual(result, previewTaskUsageLink(f.selection, f.context, f.encode()));
    const serialized = JSON.stringify(result);
    for (const hidden of [uuid(1), f.selection.sessionId, f.selection.binding.runId, f.selection.binding.taskId,
      f.selection.sourceInstanceId, 'deepseek', 'orquestador']) assert.equal(serialized.includes(hidden), false);
    assert.equal(previewTaskUsageLink(f.selection, f.context, null).status, 'unlinked');
  } finally { f.cleanup(); }
});

test('same snapshot does not duplicate; altered source payload, read time, or copied source require new exact declaration', () => {
  const f = fixture();
  try {
    f.emit({ ...f.native, ...f.base(5, 'usage'), input: 200 });
    assert.equal(previewTaskUsageLink(f.selection, { ...f.context, source: f.read() }, f.encode()).status, 'unlinked');
    assert.equal(previewTaskUsageLink(f.selection, { ...f.context, sourceReadAt: time(8) }, f.encode()).status, 'unlinked');
    assert.equal(previewTaskUsageLink({ ...f.selection, sourceInstanceId: 'SOURCE-COPY' }, f.context, f.encode()).status, 'unlinked');
    assert.equal(previewTaskUsageLink(f.selection, { ...f.context, source: { ...f.context.source, tasks: [] } }, f.encode()).status, 'unlinked');
    assert.equal(previewTaskUsageLink(f.selection, { ...f.context, source: { ...f.context.source, omittedEvents: 1 } }, f.encode()).status, 'unlinked');
  } finally { f.cleanup(); }
});

test('foreign run, task, session, registry version or invalid plan event cannot corroborate target', () => {
  const f = fixture();
  try {
    for (const selected of [
      { ...f.selection, sessionId: 'SESSION-OTHER' },
      { ...f.selection, registryVersion: '1.0.1' },
      { ...f.selection, binding: { ...f.selection.binding, taskId: 'TASK-OTHER' } },
      { ...f.selection, binding: { ...f.selection.binding, runId: 'RUN-OTHER' } },
      { ...f.selection, binding: { ...f.selection.binding, attempt: 2 } },
    ]) assert.equal(previewTaskUsageLink(selected, f.context, f.encode()).status, 'unlinked');
    assert.equal(previewTaskUsageLink(f.selection, { ...f.context, executionEvents: [f.context.executionEvents[2]] }, f.encode()).status, 'unlinked');
    assert.equal(previewTaskUsageLink(f.selection, { ...f.context, registrySnapshot: {
      ...f.registrySnapshot, sessions: [{ ...f.session, probedCapabilities: [] }],
    } }, f.encode()).status, 'unlinked');
    assert.equal(previewTaskUsageLink(f.selection, { ...f.context, registrySnapshot: { ...f.registrySnapshot, sequence: 2 } }, f.encode()).status, 'unlinked');
  } finally { f.cleanup(); }
});

test('stale source, registry, declaration, omitted selected registry row, and future confirmation fail closed', () => {
  const f = fixture();
  try {
    assert.equal(previewTaskUsageLink(f.selection, { ...f.context, now: time(130) }, f.encode()).status, 'unlinked');
    assert.equal(previewTaskUsageLink(f.selection, { ...f.context, now: time(127), sourceReadAt: time(127) }, f.encode()).status, 'unlinked');
    assert.equal(previewTaskUsageLink(f.selection, f.context, f.encode([{ ...f.declaration, expiresAt: time(10) }])).status, 'unlinked');
    assert.equal(previewTaskUsageLink(f.selection, f.context, f.encode([{ ...f.declaration, confirmedAt: time(11) }])).status, 'unlinked');
    assert.equal(previewTaskUsageLink(f.selection, f.context, f.encode([{ ...f.declaration, confirmedAt: time(5) }])).status, 'unlinked');
    assert.equal(previewTaskUsageLink(f.selection, { ...f.context, registrySnapshot: {
      ...f.registrySnapshot, coverage: { selected: 1, unavailable: 1, omittedSessionIds: [f.session.sessionId] },
    } }, f.encode()).status, 'unlinked');
  } finally { f.cleanup(); }
});

test('duplicate declarations or overlapping source observation / target task are ambiguous, no raw fields accepted', () => {
  const f = fixture();
  try {
    for (const duplicate of [
      f.declaration,
      { ...f.declaration, sourceKey: 'd'.repeat(64) },
      { ...f.declaration, sourceObservationDigest: 'd'.repeat(64), sourceKey: 'e'.repeat(64) },
      { ...f.declaration, targetTaskDigest: 'd'.repeat(64) },
    ]) {
      const result = previewTaskUsageLink(f.selection, f.context, f.encode([f.declaration, duplicate]));
      assert.equal(result.status, 'unlinked');
      if (result.status === 'unlinked') assert.equal(result.reason, 'declaration-conflict');
    }
    const malformed = previewTaskUsageLink(f.selection, f.context, f.encode([{ ...f.declaration, role: 'private label' }]));
    assert.equal(malformed.status, 'unlinked');
    assert.equal(JSON.stringify(malformed).includes('private label'), false);
    assert.equal(previewTaskUsageLink(f.selection, f.context, Buffer.alloc(65537, 'x')).status, 'unlinked');
  } finally { f.cleanup(); }
});
