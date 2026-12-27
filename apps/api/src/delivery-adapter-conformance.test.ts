import test from 'node:test';
import assert from 'node:assert/strict';
import { assessAdapterConformance, type AdapterSelectionFixture, type AdapterConformanceFixture } from './delivery/adapter-conformance';

const bind = {
  adapterVersion: '1.0.0', engineVersion: '0.0.1',
  instanceDigest: 'a'.repeat(64), sessionDigest: 'b'.repeat(64), turnDigest: 'c'.repeat(64),
};
const controlDigest = 'd'.repeat(64);
const profiles = [
  { adapter: 'opencode', protocol: 'opencode-v2-fixture', active: 'execution.running', idle: 'execution.idle',
    question: 'permission.pending', cancel: 'interrupt.request', ack: 'interrupt.ack', result: 'execution.result', usage: 'execution.usage' },
  { adapter: 'acp-v1', protocol: 'acp-v1', active: 'prompt.running', idle: 'prompt.idle', question: 'session.permission',
    cancel: 'session.cancel', ack: 'cancel.ack', result: 'prompt.result', usage: 'prompt.usage' },
  { adapter: 'codex-app-server', protocol: 'codex-app-server-fixture', active: 'turn.started', idle: 'turn.idle',
    question: 'approval.pending', cancel: 'turn.interrupt', ack: 'interrupt.ack', result: 'turn.completed', usage: 'turn.usage' },
] as const;
type Event = AdapterConformanceFixture['events'][number];
function setup(profile: typeof profiles[number]) {
  const identity = { ...bind, adapter: profile.adapter, protocol: profile.protocol };
  const selection: AdapterSelectionFixture = { ...identity, selected: true };
  const fixture: AdapterConformanceFixture = {
    schemaVersion: 1, source: 'fixture',
    negotiated: { ...identity, declared: { observe: 'supported', questions: 'supported', cancel: 'supported', usage: 'supported' } },
    events: [],
  };
  const event = (sequence: number, name: string, patch: Partial<Event> = {}): Event => ({ ...identity, sequence, event: name, ...patch });
  const assess = (events: Event[], amended = fixture, selected = selection) =>
    assessAdapterConformance(selected, Buffer.from(JSON.stringify({ ...amended, events })));
  return { fixture, selection, event, assess };
}

for (const profile of profiles) {
  test(profile.adapter + ': fixture mapping, ACK never proves stop, correlated result proves historical turn', () => {
    const { event, assess } = setup(profile);
    const trace = [
      event(1, profile.active), event(2, profile.question), event(3, profile.cancel, { controlDigest }),
      event(4, profile.ack, { controlDigest }), event(5, profile.idle),
    ];
    const ack = assess(trace);
    assert.equal(ack.status, 'conformant');
    assert.equal(ack.state, 'stop-requested');
    assert.equal(ack.terminalOutcome, null);
    assert.equal(ack.capabilities.find(c => c.id === 'cancel')?.fixtureProbe, 'not-run');
    const finished = assess([...trace, event(6, profile.result, { controlDigest, outcome: 'cancelled' })]);
    assert.equal(finished.state, 'stopped');
    assert.equal(finished.terminalOutcome, 'cancelled');
    assert.equal(finished.usage, null);
    assert.equal(finished.capabilities.find(c => c.id === 'cancel')?.fixtureProbe, 'pass');
    assert.equal(finished.capabilities.find(c => c.id === 'pause')?.advertised, 'unknown');
    assert.equal(finished.capabilities.find(c => c.id === 'resume')?.fixtureProbe, 'not-run');
    assert.ok(finished.capabilities.every(c => c.realProbe === 'not-run' && c.enforcement === 'not-verified'));
    assert.equal(finished.executionAuthorized, false);
    assert.equal(finished.realObservation, false);
    assert.ok(!JSON.stringify(finished).includes(bind.sessionDigest));
  });
}

test('explicit result can complete or fail without cancel; idle after start never implies terminal', () => {
  const p = profiles[1];
  const { event, assess } = setup(p);
  assert.equal(assess([event(1, p.active), event(2, p.idle)]).state, 'idle');
  assert.equal(assess([event(1, p.active), event(2, p.result, { outcome: 'completed' })]).terminalOutcome, 'completed');
  assert.equal(assess([event(1, p.active), event(2, p.result, { outcome: 'failed' })]).state, 'failed');
  assert.equal(assess([event(1, p.result, { outcome: 'completed' })]).status, 'invalid');
  assert.equal(assess([event(1, p.active), event(2, p.result, { outcome: 'completed' }), event(3, p.active)]).status, 'invalid');
});

test('missing or unsupported capability, incompatible protocol/version and foreign identity fail closed', () => {
  const p = profiles[2];
  const { fixture, selection, event, assess } = setup(p);
  const trace = [event(1, p.active), event(2, p.cancel, { controlDigest })];
  const unsupported = { ...fixture, negotiated: { ...fixture.negotiated, declared: { observe: 'supported' as const, cancel: 'unsupported' as const } } };
  assert.equal(assess(trace, unsupported).reason, 'capability-mismatch');
  assert.equal(assess(trace, { ...fixture, negotiated: { ...fixture.negotiated, declared: {} } }).reason, 'capability-mismatch');
  assert.equal(assess(trace, fixture, { ...selection, protocol: 'acp-v1' }).status, 'unsupported');
  assert.equal(assess(trace, fixture, { ...selection, engineVersion: '0.0.2' }).reason, 'version-mismatch');
  for (const patch of [{ sessionDigest: 'e'.repeat(64) }, { turnDigest: 'e'.repeat(64) }, { instanceDigest: 'e'.repeat(64) }]) {
    assert.equal(assess([event(1, p.active, patch)]).reason, 'identity-mismatch');
  }
  assert.equal(assess([event(1, 'prompt.running')]).status, 'invalid');
  assert.equal(assess([event(2, p.active)]).reason, 'invalid-sequence');
  assert.equal(assess([event(1, p.active), event(1, p.idle)]).reason, 'invalid-sequence');
});

test('uncorrelated ACK and cancel result never prove cancellation; explicit advertised pause is not a probe', () => {
  const p = profiles[0];
  const { fixture, event, assess } = setup(p);
  const trace = [event(1, p.active), event(2, p.cancel, { controlDigest })];
  assert.equal(assess([...trace, event(3, p.ack, { controlDigest: 'e'.repeat(64) })]).reason, 'uncorrelated-control');
  assert.equal(assess([...trace, event(3, p.result, { outcome: 'cancelled' })]).reason, 'uncorrelated-control');
  assert.equal(assess([...trace, event(3, p.result, { outcome: 'cancelled', controlDigest })]).state, 'stopped');
  const declared = { ...fixture, negotiated: { ...fixture.negotiated, declared: { observe: 'supported' as const, pause: 'supported' as const } } };
  assert.deepEqual(assess([event(1, p.active)], declared).capabilities.find(c => c.id === 'pause'), {
    id: 'pause', advertised: 'supported', fixtureProbe: 'not-run', realProbe: 'not-run', enforcement: 'not-verified',
  });
});

test('usage is a single correlated partially known snapshot, never summed, and disconnect hides current values', () => {
  const p = profiles[2];
  const { event, assess } = setup(p);
  const usage = { inputTokens: 0, outputTokens: null, reasoningTokens: 3, cacheReadTokens: null, cacheWriteTokens: null };
  const trace = [event(1, p.active), event(2, p.usage, { usage })];
  assert.equal(assess([event(1, p.active)]).usage, null);
  const result = assess(trace);
  assert.deepEqual(result.usage, usage);
  assert.equal(result.capabilities.find(c => c.id === 'usage')?.fixtureProbe, 'pass');
  assert.equal(assess([...trace, event(3, p.usage, { usage })]).reason, 'usage-invalid');
  assert.equal(assess([event(1, p.active), event(2, p.usage, { usage: { ...usage, inputTokens: -1 } })]).status, 'invalid');
  const disconnect = assess([...trace, event(3, 'transport.closed')]);
  assert.equal(disconnect.reason, 'disconnected');
  assert.equal(disconnect.state, 'unknown');
  assert.equal(disconnect.usage, null);
  assert.equal(disconnect.terminalOutcome, null);
  assert.equal(assess([]).reason, 'no-observation');
  assert.equal(assess([...trace, event(3, 'transport.closed'), event(4, p.active)]).status, 'invalid');
  assert.equal(assess([...trace, event(3, p.result, { outcome: 'completed' }), event(4, 'transport.closed')]).terminalOutcome, 'completed');
});

test('closed fixture rejects arbitrary payloads, duplicate keys and oversized bytes without data echo', () => {
  const { fixture, selection, event } = setup(profiles[0]);
  const raw = { ...fixture, events: [{ ...event(1, profiles[0].active), prompt: 'private forbidden' }] };
  for (const bytes of [
    Buffer.from(JSON.stringify(raw)), Buffer.from('{"schemaVersion":1,"schemaVersion":1}'),
    Buffer.alloc(65537, 'x'),
  ]) {
    const result = assessAdapterConformance(selection, bytes);
    assert.equal(result.status, 'invalid');
    assert.equal(JSON.stringify(result).includes('private forbidden'), false);
  }
});
