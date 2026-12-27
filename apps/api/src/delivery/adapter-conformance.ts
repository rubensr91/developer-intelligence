import { z } from 'zod';
import { decodeDeliveryJson } from './snapshots';

const kinds = ['opencode', 'acp-v1', 'codex-app-server'] as const;
const capabilities = ['observe', 'questions', 'pause', 'resume', 'cancel', 'usage'] as const;
type Capability = typeof capabilities[number];
type Adapter = typeof kinds[number];
type State = 'active' | 'idle' | 'waiting-for-human' | 'stop-requested' | 'stopped' | 'failed' | 'unknown';
type Outcome = 'completed' | 'cancelled' | 'failed';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const version = z.string().regex(/^\d{1,5}\.\d{1,5}\.\d{1,5}(?:-[a-zA-Z0-9.-]{1,32})?$/);
const binding = {
  adapter: z.enum(kinds), adapterVersion: version, engineVersion: version,
  protocol: z.enum(['opencode-v2-fixture', 'acp-v1', 'codex-app-server-fixture']),
  instanceDigest: digest, sessionDigest: digest, turnDigest: digest,
};
const selectionSchema = z.strictObject({ ...binding, selected: z.literal(true) });
const declaration = z.enum(['supported', 'unsupported', 'unknown']);
const declaredSchema = z.strictObject({
  observe: declaration.optional(), questions: declaration.optional(), pause: declaration.optional(),
  resume: declaration.optional(), cancel: declaration.optional(), usage: declaration.optional(),
});
const negotiatedSchema = z.strictObject({ ...binding, declared: declaredSchema });
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const usageSchema = z.strictObject({
  inputTokens: count.nullable(), outputTokens: count.nullable(), reasoningTokens: count.nullable(),
  cacheReadTokens: count.nullable(), cacheWriteTokens: count.nullable(),
});
type Usage = z.infer<typeof usageSchema>;

// These are normalized synthetic event names, not a purported provider wire decoder.
type Meaning = 'active' | 'idle' | 'question' | 'cancel-request' | 'cancel-ack' | 'result' | 'usage' | 'disconnect';
const eventMappings: Record<Adapter, Readonly<Record<string, Meaning>>> = {
  opencode: {
    'execution.running': 'active', 'execution.idle': 'idle', 'permission.pending': 'question',
    'interrupt.request': 'cancel-request', 'interrupt.ack': 'cancel-ack', 'execution.result': 'result',
    'execution.usage': 'usage', 'transport.closed': 'disconnect',
  },
  'acp-v1': {
    'prompt.running': 'active', 'prompt.idle': 'idle', 'session.permission': 'question',
    'session.cancel': 'cancel-request', 'cancel.ack': 'cancel-ack', 'prompt.result': 'result',
    'prompt.usage': 'usage', 'transport.closed': 'disconnect',
  },
  'codex-app-server': {
    'turn.started': 'active', 'turn.idle': 'idle', 'approval.pending': 'question',
    'turn.interrupt': 'cancel-request', 'interrupt.ack': 'cancel-ack', 'turn.completed': 'result',
    'turn.usage': 'usage', 'transport.closed': 'disconnect',
  },
};
const protocolFor: Record<Adapter, z.infer<typeof selectionSchema>['protocol']> = {
  opencode: 'opencode-v2-fixture', 'acp-v1': 'acp-v1', 'codex-app-server': 'codex-app-server-fixture',
};
const eventSchema = z.strictObject({
  ...binding, sequence: count.min(1), event: z.string().regex(/^[a-z][a-z.-]{1,63}$/),
  controlDigest: digest.optional(), outcome: z.enum(['completed', 'cancelled', 'failed']).optional(),
  usage: usageSchema.optional(),
});
const fixtureSchema = z.strictObject({
  schemaVersion: z.literal(1), source: z.literal('fixture'),
  negotiated: negotiatedSchema, events: z.array(eventSchema).max(64),
});
export type AdapterSelectionFixture = z.infer<typeof selectionSchema>;
export type AdapterConformanceFixture = z.infer<typeof fixtureSchema>;
type Binding = Pick<AdapterSelectionFixture, keyof typeof binding>;
type Declared = z.infer<typeof declaration>;

interface CapabilityReport {
  readonly id: Capability;
  readonly advertised: Declared;
  readonly fixtureProbe: 'pass' | 'not-run';
  readonly realProbe: 'not-run';
  readonly enforcement: 'not-verified';
}
type Reason = 'selection-invalid' | 'fixture-invalid' | 'version-mismatch' | 'identity-mismatch'
  | 'protocol-unsupported' | 'capability-mismatch' | 'invalid-sequence' | 'invalid-transition'
  | 'uncorrelated-control' | 'usage-invalid' | 'disconnected' | 'no-observation' | 'fixture-passed';

export interface AdapterConformanceReport {
  readonly schemaVersion: 1;
  readonly source: 'fixture';
  readonly realObservation: false;
  readonly executionAuthorized: false;
  readonly readOnly: true;
  readonly status: 'conformant' | 'unknown' | 'unsupported' | 'invalid';
  readonly reason: Reason;
  readonly state: State;
  /** A correlated historical turn outcome, never proof the adapter process exited. */
  readonly terminalOutcome: Outcome | null;
  readonly usage: Usage | null;
  readonly capabilities: readonly CapabilityReport[];
}

function report(
  status: AdapterConformanceReport['status'], reason: Reason, state: State = 'unknown',
  terminalOutcome: Outcome | null = null, usage: Usage | null = null,
  advertised: Partial<Record<Capability, Declared>> = {}, passed: ReadonlySet<Capability> = new Set(),
): AdapterConformanceReport {
  return {
    schemaVersion: 1, source: 'fixture', realObservation: false, executionAuthorized: false, readOnly: true,
    status, reason, state, terminalOutcome, usage,
    capabilities: capabilities.map(id => ({
      id, advertised: advertised[id] ?? 'unknown', fixtureProbe: passed.has(id) ? 'pass' : 'not-run',
      realProbe: 'not-run', enforcement: 'not-verified',
    })),
  };
}

function mismatch(a: Binding, b: Binding): Reason | null {
  if (a.adapter !== b.adapter || a.instanceDigest !== b.instanceDigest
    || a.sessionDigest !== b.sessionDigest || a.turnDigest !== b.turnDigest) return 'identity-mismatch';
  if (a.adapterVersion !== b.adapterVersion || a.engineVersion !== b.engineVersion) return 'version-mismatch';
  return a.protocol !== b.protocol ? 'protocol-unsupported' : null;
}

function meaning(adapter: Adapter, event: string): Meaning | undefined {
  const map = eventMappings[adapter];
  return Object.prototype.hasOwnProperty.call(map, event) ? map[event] : undefined;
}

const MAX_FIXTURE_BYTES = 64 * 1024;

/** No network, spawn, IO, prompts or control messages: only an explicit synthetic trace. */
export function assessAdapterConformance(selection: unknown, fixtureBytes: Uint8Array): AdapterConformanceReport {
  const selected = selectionSchema.safeParse(selection);
  if (!selected.success) return report('invalid', 'selection-invalid');
  const expected = selected.data;
  if (expected.protocol !== protocolFor[expected.adapter]) return report('unsupported', 'protocol-unsupported');
  if (!(fixtureBytes instanceof Uint8Array) || fixtureBytes.byteLength > MAX_FIXTURE_BYTES) {
    return report('invalid', 'fixture-invalid');
  }
  let raw: unknown;
  try { raw = decodeDeliveryJson(fixtureBytes); }
  catch { return report('invalid', 'fixture-invalid'); }
  const fixture = fixtureSchema.safeParse(raw);
  if (!fixture.success) return report('invalid', 'fixture-invalid');
  const declared = fixture.data.negotiated.declared;
  const initialMismatch = mismatch(expected, fixture.data.negotiated);
  if (initialMismatch) return report('unsupported', initialMismatch);

  const passed = new Set<Capability>();
  const fail = (reason: Reason) => report('invalid', reason);
  let state: State = 'unknown';
  let usage: Usage | null = null;
  let outcome: Outcome | null = null;
  let control: string | null = null;
  let acknowledged = false;
  let started = false;
  let disconnected = false;
  const requireCapability = (cap: Capability): boolean => declared[cap] === 'supported';

  for (const [index, event] of fixture.data.events.entries()) {
    const difference = mismatch(expected, event);
    if (difference) return fail(difference);
    if (event.sequence !== index + 1) return fail('invalid-sequence');
    const kind = meaning(expected.adapter, event.event);
    if (!kind) return fail('invalid-transition');
    if (disconnected || (outcome !== null && kind !== 'disconnect')) return fail('invalid-transition');
    if ((kind === 'result') !== (event.outcome !== undefined)
      || (kind === 'usage') !== (event.usage !== undefined)
      || (event.controlDigest !== undefined && !['cancel-request', 'cancel-ack', 'result'].includes(kind))) {
      return fail('invalid-transition');
    }
    if (kind === 'disconnect') {
      disconnected = true;
      state = 'unknown';
      usage = null;
      continue;
    }
    if (!requireCapability('observe')) return fail('capability-mismatch');
    switch (kind) {
      case 'active':
        started = true;
        state = control === null ? 'active' : 'stop-requested';
        passed.add('observe');
        break;
      case 'idle':
        // Idle is not a terminal result, even after an ACK.
        state = control === null ? 'idle' : 'stop-requested';
        passed.add('observe');
        break;
      case 'question':
        if (!requireCapability('questions')) return fail('capability-mismatch');
        if (!started || state !== 'active') return fail('invalid-transition');
        state = 'waiting-for-human';
        passed.add('questions');
        break;
      case 'cancel-request':
        if (!requireCapability('cancel')) return fail('capability-mismatch');
        if (!started || (state !== 'active' && state !== 'waiting-for-human')) return fail('invalid-transition');
        if (!event.controlDigest || control !== null) return fail('uncorrelated-control');
        control = event.controlDigest;
        state = 'stop-requested';
        break;
      case 'cancel-ack':
        if (!requireCapability('cancel')) return fail('capability-mismatch');
        if (control === null || event.controlDigest !== control || acknowledged) return fail('uncorrelated-control');
        acknowledged = true;
        break;
      case 'result':
        if (!started) return fail('invalid-transition');
        if (event.outcome === 'cancelled') {
          if (!requireCapability('cancel')) return fail('capability-mismatch');
          if (control === null || event.controlDigest !== control) return fail('uncorrelated-control');
          // Cancellation can be proven by the correlated result without a separate ACK.
          passed.add('cancel');
        } else if (event.controlDigest !== undefined) return fail('uncorrelated-control');
        outcome = event.outcome!;
        state = outcome === 'failed' ? 'failed' : 'stopped';
        break;
      case 'usage': {
        if (!requireCapability('usage')) return fail('capability-mismatch');
        if (!started || !event.usage || usage !== null
          || Object.values(event.usage).every(value => value === null)) return fail('usage-invalid');
        // One attributable snapshot only; no total, aggregation or inference across dimensions.
        usage = event.usage;
        passed.add('usage');
        break;
      }
    }
  }
  if (disconnected) return report('unknown', 'disconnected', 'unknown', outcome, null, declared, passed);
  if (!passed.has('observe')) return report('unknown', 'no-observation', 'unknown', null, null, declared, passed);
  return report('conformant', 'fixture-passed', state, outcome, usage, declared, passed);
}
