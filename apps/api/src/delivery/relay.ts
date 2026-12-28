import { z } from 'zod';
import { decodeDeliveryJson, deliveryDigest } from './snapshots';
import { diagnosticReportSchema, expectedServicesSchema } from './relay-diagnostics';
import { relayAgentObservationReportSchema } from './relay-agent-observation';
import { PILOT_REQUEST, pilotGrantIdSchema, pilotReportSchema, pilotRequestId } from './relay-agent-pilot';

const id = z.string().regex(/^[A-Z][A-Z0-9_-]{1,63}$/);
const providerId = z.string().regex(/^[1-9][0-9]{0,20}$/);
const utc = z.string().refine(s => Number.isFinite(Date.parse(s)) && new Date(Date.parse(s)).toISOString() === s);
const actor = z.enum(['dot', 'agent']);
const messageId = z.string().regex(/^MSG-[A-Z0-9_-]{1,59}$/);
const maxBodyBytes = 4096;
const maxRecords = 256;
const maxTtl = 24 * 60 * 60 * 1000;
const maxCreatedSkew = 2 * 60 * 1000;
const shortText = z.string().min(1).max(500).refine(s => s.trim() === s &&
  ![...s].some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) && !s.includes('\x60\x60\x60') && !/https?:\/\//i.test(s));
const state = z.enum(['active', 'idle', 'waiting-for-human', 'stopped', 'unknown']);
const base = {
  schemaVersion: z.literal(1), mailboxId: id, messageId, sessionId: id, taskId: id, runId: id,
  attempt: z.number().int().min(1).max(1000), sender: actor, receiver: actor, createdAt: utc, expiresAt: utc,
};
const envelopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...base, kind: z.literal('heartbeat') }),
  z.strictObject({ ...base, kind: z.literal('status'), observedState: state }),
  z.strictObject({ ...base, kind: z.literal('question'), text: shortText }),
  z.strictObject({ ...base, kind: z.literal('response'), replyTo: messageId, text: shortText }),
  z.strictObject({ ...base, kind: z.literal('ack'), replyTo: messageId }),
  z.strictObject({ ...base, kind: z.literal('error'), code: z.enum(['unsupported', 'unavailable', 'needs-human']) }),
]).refine(m => m.sender !== m.receiver && Date.parse(m.expiresAt) > Date.parse(m.createdAt) &&
  Date.parse(m.expiresAt) - Date.parse(m.createdAt) <= maxTtl);
export type RelayEnvelopeV1 = z.infer<typeof envelopeSchema>;
const diagnosticBase={...base,schemaVersion:z.literal(2)};
const diagnosticEnvelopeSchema=z.discriminatedUnion('kind',[
  z.strictObject({...diagnosticBase,kind:z.literal('diagnostic-request'),sender:z.literal('dot'),receiver:z.literal('agent'),request:z.literal('di-health')}),
  z.strictObject({...diagnosticBase,kind:z.literal('diagnostic-result'),sender:z.literal('agent'),receiver:z.literal('dot'),replyTo:messageId,report:diagnosticReportSchema,expectedServices:expectedServicesSchema}),
  z.strictObject({...diagnosticBase,kind:z.literal('diagnostic-status'),sender:z.literal('agent'),receiver:z.literal('dot'),report:diagnosticReportSchema,expectedServices:expectedServicesSchema}),
]).refine(m=>Date.parse(m.expiresAt)>Date.parse(m.createdAt)&&Date.parse(m.expiresAt)-Date.parse(m.createdAt)<=15*60_000&&
  (!('report' in m)||(Date.parse(m.report.observedAt)<=Date.parse(m.createdAt)&&Date.parse(m.createdAt)-Date.parse(m.report.observedAt)<=120_000)));
const agentObservationBase={...base,schemaVersion:z.literal(3)};
const agentObservationEnvelopeSchema=z.discriminatedUnion('kind',[
  z.strictObject({...agentObservationBase,kind:z.literal('agent-observation-request'),sender:z.literal('dot'),receiver:z.literal('agent'),request:z.literal('di-agent-observations')}),
  z.strictObject({...agentObservationBase,kind:z.literal('agent-observation-result'),sender:z.literal('agent'),receiver:z.literal('dot'),replyTo:messageId,report:relayAgentObservationReportSchema}),
]).refine(m=>Date.parse(m.expiresAt)>Date.parse(m.createdAt)&&Date.parse(m.expiresAt)-Date.parse(m.createdAt)<=15*60_000&&
  (!('report' in m)||(Date.parse(m.report.observedAt)<=Date.parse(m.createdAt)&&Date.parse(m.createdAt)-Date.parse(m.report.observedAt)<=120_000)));
const pilotBase={...base,schemaVersion:z.literal(4),grantId:pilotGrantIdSchema};
const pilotEnvelopeSchema=z.discriminatedUnion('kind',[
  z.strictObject({...pilotBase,kind:z.literal('agent-pilot-request'),sender:z.literal('dot'),receiver:z.literal('agent'),request:z.literal(PILOT_REQUEST)}),
  z.strictObject({...pilotBase,kind:z.literal('agent-pilot-result'),sender:z.literal('agent'),receiver:z.literal('dot'),replyTo:messageId,report:pilotReportSchema}),
]).refine(m=>Date.parse(m.expiresAt)>Date.parse(m.createdAt)&&Date.parse(m.expiresAt)-Date.parse(m.createdAt)<=15*60_000&&
  (m.kind==='agent-pilot-request'?m.messageId===pilotRequestId(m.grantId):m.replyTo===pilotRequestId(m.grantId)&&Date.parse(m.report.observedAt)<=Date.parse(m.createdAt)&&Date.parse(m.createdAt)-Date.parse(m.report.observedAt)<=120_000));
export type RelayEnvelope=RelayEnvelopeV1|z.infer<typeof diagnosticEnvelopeSchema>|z.infer<typeof agentObservationEnvelopeSchema>|z.infer<typeof pilotEnvelopeSchema>;
const allEnvelopes=z.union([envelopeSchema,diagnosticEnvelopeSchema,agentObservationEnvelopeSchema,pilotEnvelopeSchema]);

const bindingSchema = z.strictObject({
  schemaVersion: z.literal(1), mailboxId: id, repositoryId: providerId,
  pullRequestNumber: z.number().int().positive().max(1_000_000_000),
  dotPrincipalId: providerId, agentPrincipalId: providerId,
  sessionId: id, taskId: id, runId: id, attempt: z.number().int().min(1).max(1000),
}).refine(b => b.dotPrincipalId !== b.agentPrincipalId);
export type RelayBindingV1 = z.infer<typeof bindingSchema>;

// Deliberately only synthetic provider observations in this offline slice.
// In the future the transport MUST obtain repository/PR visibility and author
// principal directly from the authenticated provider, never the comment body.
const providerFixtureSchema = z.strictObject({
  source: z.literal('synthetic-fixture'), repositoryId: providerId,
  visibility: z.enum(['private', 'public', 'internal']), pullRequestNumber: z.number().int().positive(),
  pullRequestState: z.enum(['open', 'closed', 'merged']), commentId: providerId, principalId: providerId,
  createdAt: utc, updatedAt: utc, body: z.string().max(maxBodyBytes),
});
export type RelayProviderFixtureV1 = z.infer<typeof providerFixtureSchema>;
type RecordV1 = Readonly<{ commentId: string; providerCreatedAt: string; principalId: string; digest: string; envelope: Readonly<RelayEnvelope> }>;
export interface RelayFixtureStateV1 {
  readonly binding: Readonly<RelayBindingV1>;
  readonly records: readonly RecordV1[];
}
const trustedFixtureStates = new WeakSet<object>();
const invalid = (): never => { throw new Error('Invalid relay fixture or message'); };
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') { for (const x of Object.values(value)) freeze(x); Object.freeze(value); }
  return value;
}
function makeState(binding: Readonly<RelayBindingV1>, records: readonly RecordV1[]): RelayFixtureStateV1 {
  const snapshot = freeze({ binding, records }); trustedFixtureStates.add(snapshot); return snapshot;
}
export function parseRelayBinding(input: unknown): RelayBindingV1 { return bindingSchema.parse(input); }
export function startRelayFixture(input: unknown): RelayFixtureStateV1 {
  return makeState(parseRelayBinding(input), []);
}
export function parseRelayEnvelope(body: string): RelayEnvelope {
  if (typeof body !== 'string' || Buffer.byteLength(body, 'utf8') > maxBodyBytes) return invalid();
  const bytes = Buffer.from(body, 'utf8');
  if (bytes.toString('utf8') !== body) return invalid();
  return allEnvelopes.parse(decodeDeliveryJson(bytes));
}

// No tool, network, process, persistence, real identity verification or
// permission grants. A question/response is untrusted data, never a command.
export function receiveRelayFixture(previous: RelayFixtureStateV1, input: unknown, nowInput: string) {
  if (!trustedFixtureStates.has(previous)) return invalid();
  const raw = providerFixtureSchema.parse(input), now = Date.parse(utc.parse(nowInput)), b = previous.binding;
  if (raw.visibility !== 'private' || raw.repositoryId !== b.repositoryId ||
    raw.pullRequestNumber !== b.pullRequestNumber || raw.pullRequestState !== 'open' ||
    raw.createdAt !== raw.updatedAt || Date.parse(raw.createdAt) > now) return invalid();
  const m = parseRelayEnvelope(raw.body);
  if (m.mailboxId !== b.mailboxId || m.sessionId !== b.sessionId || m.taskId !== b.taskId ||
    m.runId !== b.runId || m.attempt !== b.attempt) return invalid();
  const expected = m.sender === 'dot' ? b.dotPrincipalId : b.agentPrincipalId;
  if (raw.principalId !== expected || Date.parse(m.createdAt) > now ||
    Date.parse(m.expiresAt) <= now ||
    Math.abs(Date.parse(m.createdAt) - Date.parse(raw.createdAt)) > maxCreatedSkew ||
    Date.parse(raw.createdAt) >= Date.parse(m.expiresAt)) return invalid();
  const digest = deliveryDigest('evidence', { relay: m });
  const result = (ledger: RelayFixtureStateV1, outcome: 'received'|'duplicate') => freeze({
    source: 'synthetic-only', outcome, deliveryOnly: true, executionAuthorized: false,
    realPrincipalVerified: false, realProviderContacted: false, state: ledger,
  });
  const sameComment = previous.records.find(r => r.commentId === raw.commentId);
  if (sameComment) {
    if (sameComment.digest !== digest || sameComment.providerCreatedAt !== raw.createdAt || sameComment.principalId !== raw.principalId) return invalid();
    return result(previous, 'duplicate');
  }
  if (previous.records.some(r => r.envelope.messageId === m.messageId) || previous.records.length >= maxRecords) return invalid();
  if (m.kind === 'ack' || m.kind === 'response' || m.kind === 'diagnostic-result' || m.kind === 'agent-observation-result' || m.kind === 'agent-pilot-result') {
    const referenced = previous.records.find(r => r.envelope.messageId === m.replyTo)?.envelope;
    if (!referenced || referenced.sender !== m.receiver || referenced.receiver !== m.sender ||
      referenced.kind === 'ack' || (m.kind === 'ack' && referenced.schemaVersion>=3) || (m.kind === 'response' && referenced.kind !== 'question') ||
      (m.kind === 'diagnostic-result' && referenced.kind !== 'diagnostic-request') ||
      (m.kind === 'agent-observation-result' && (referenced.kind !== 'agent-observation-request' || m.expiresAt>referenced.expiresAt || m.report.observedAt<referenced.createdAt)) ||
      (m.kind === 'agent-pilot-result' && (referenced.kind !== 'agent-pilot-request' || m.grantId!==referenced.grantId || m.expiresAt>referenced.expiresAt || m.report.observedAt<referenced.createdAt)) ||
      Date.parse(referenced.createdAt) > Date.parse(m.createdAt) || Date.parse(referenced.expiresAt) <= now ||
      previous.records.some(r => (r.envelope.kind === m.kind) && r.envelope.replyTo === m.replyTo)) return invalid();
  }
  return result(makeState(b, [...previous.records, { commentId:raw.commentId, providerCreatedAt:raw.createdAt, principalId:raw.principalId, digest, envelope:m }]), 'received');
}

export function relayFixture() {
  const binding: RelayBindingV1 = { schemaVersion:1, mailboxId:'MAILBOX-FIXTURE', repositoryId:'111', pullRequestNumber:1,
    dotPrincipalId:'11', agentPrincipalId:'22', sessionId:'SESSION-FIXTURE', taskId:'TASK-FIXTURE', runId:'RUN-FIXTURE', attempt:1 };
  let s = startRelayFixture(binding);
  const createdAt = '2026-01-01T10:00:00.000Z', expiresAt = '2026-01-01T11:00:00.000Z';
  const base = { schemaVersion:1 as const, mailboxId:binding.mailboxId, sessionId:binding.sessionId,
    taskId:binding.taskId, runId:binding.runId, attempt:binding.attempt, createdAt, expiresAt };
  const send = (m: RelayEnvelopeV1, commentId: string) => {
    const r = receiveRelayFixture(s, { source:'synthetic-fixture', repositoryId:binding.repositoryId, visibility:'private',
      pullRequestNumber:1, pullRequestState:'open', commentId, principalId:m.sender === 'dot' ? binding.dotPrincipalId : binding.agentPrincipalId,
      createdAt, updatedAt:createdAt, body:JSON.stringify(m) }, createdAt);
    s = r.state;
  };
  send({ ...base, messageId:'MSG-ONE', sender:'agent', receiver:'dot', kind:'question', text:'¿Está lista la revisión de la fixture?' }, '1');
  send({ ...base, messageId:'MSG-TWO', sender:'dot', receiver:'agent', kind:'response', replyTo:'MSG-ONE', text:'La revisión sintética está lista.' }, '2');
  send({ ...base, messageId:'MSG-THREE', sender:'agent', receiver:'dot', kind:'ack', replyTo:'MSG-TWO' }, '3');
  return { mode:'synthetic-only', pilot:'not-run', realCommunication:false, executionAuthorized:false,
    localActivationRequired:true, records:s.records.map(r => ({ messageId:r.envelope.messageId, kind:r.envelope.kind,
      sender:r.envelope.sender, receiver:r.envelope.receiver, digest:r.digest })) };
}
