import { z } from 'zod';
import { RELAY_MAILBOX_LIMIT } from './relay-limits';
import { parseRelayBinding, parseRelayEnvelope, receiveRelayFixture, startRelayFixture, type RelayEnvelope, type RelayFixtureStateV1 } from './relay';
import { expectedServicesSchema, type DiagnosticReport } from './relay-diagnostics';

// A pure, bounded projection of already checked relay records. Replaying a historical
// ledger never confers provider identity, current connectivity, delivery or execution.
const invalid=():never=>{throw new Error('Invalid relay history projection');};
const utc=z.string().refine(v=>Number.isFinite(Date.parse(v))&&new Date(Date.parse(v)).toISOString()===v);
const msg=z.string().regex(/^MSG-[A-Z0-9_-]{1,59}$/);
const sha=z.string().regex(/^[a-f0-9]{40}$/).nullable();
const health=z.enum(['healthy','authentication-required','unexpected-service-or-http-error','unexpected-response','timeout','not-listening','access-denied','unavailable','unknown']);
const dependencyName=z.enum(['pdfjs','angular','angularCli','nest','tsx']);
const dependencyIssue=z.strictObject({name:dependencyName,state:z.enum(['missing','outside-scope','unknown'])});
const serviceStatus=z.enum(['not-configured','not-recorded','unavailable','observed','historical']);
const serviceSummary=z.strictObject({status:serviceStatus,releaseSha:sha,stage:z.enum(['starting','running','exited','blocked','stopped']).nullable(),ready:z.boolean().nullable()})
  .refine(v=>v.status==='observed'||v.status==='historical'?v.stage!==null&&v.ready!==null:v.releaseSha===null&&v.stage===null&&v.ready===null);
const diagnosticSummary=z.strictObject({observedAt:utc,nodeCompatible:z.boolean(),checkoutSha:sha,trackedChanges:z.enum(['clean','dirty','unknown']),
  lock:z.enum(['match','different','missing','unknown']),dependencyIssues:z.array(dependencyIssue).max(5).refine(a=>new Set(a.map(x=>x.name)).size===a.length),
  health:z.strictObject({api:health,web:health,proxy:health}),services:z.strictObject({api:serviceSummary,web:serviceSummary})});

// Best-effort conservative suppression, not a proof that arbitrary prose is secret-free.
// The protocol already prohibits URLs/controls/code blocks; suppress high-risk text
// rather than persist or display a partial value. No HTML or prompt interpretation.
const dangerous=[/\p{C}/u,/https?:\/\//i,/\b(?:token|secret|password|contrase(?:ñ|n)a|clave|api[_ -]?key)\s*[:=]\s*\S/i,
  /\bbearer\s+\S+/i,/\b(?:gh[pousr]_|github_pat_|sk-(?:proj-)?|xox[bap]-)[A-Za-z0-9_-]{8,}/i,
  /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/,/-----BEGIN/i,
  /(?:\/home\/|\/Users\/|~\/|[A-Za-z]:\\|\.pem\b)/i,/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,/\b[A-Za-z0-9_-]{32,}\b/,/\b[^\s@]+@[^\s@]+\.[A-Za-z]{2,}\b/];
const safeText=(v:string)=>v.trim()===v&&v.length>0&&v.length<=500&&!v.includes('```')&&!dangerous.some(pattern=>pattern.test(v));
const visibleText=z.string().min(1).max(500).refine(safeText).nullable();
const textFields={text:visibleText,textOmitted:z.boolean()};
const payload=z.discriminatedUnion('kind',[
 z.strictObject({kind:z.literal('heartbeat')}),
 z.strictObject({kind:z.literal('status'),observedState:z.enum(['active','idle','waiting-for-human','stopped','unknown'])}),
 z.strictObject({kind:z.literal('question'),...textFields}),
 z.strictObject({kind:z.literal('response'),replyTo:msg,...textFields}),
 z.strictObject({kind:z.literal('ack'),replyTo:msg}),
 z.strictObject({kind:z.literal('error'),code:z.enum(['unsupported','unavailable','needs-human'])}),
 z.strictObject({kind:z.literal('diagnostic-request'),request:z.literal('di-health')}),
 z.strictObject({kind:z.literal('diagnostic-result'),replyTo:msg,diagnostics:diagnosticSummary,expectedServices:expectedServicesSchema}),
 z.strictObject({kind:z.literal('diagnostic-status'),diagnostics:diagnosticSummary,expectedServices:expectedServicesSchema}),
]).refine(v=>!('text' in v)||v.textOmitted===(v.text===null));
const entry=z.strictObject({messageId:msg,protocolVersion:z.union([z.literal(1),z.literal(2)]),direction:z.enum(['dot-to-agent','agent-to-dot']),
  sentAt:utc,providerAt:utc,expiresAt:utc,freshness:z.enum(['within-ttl','expired']),acknowledgedBy:msg.nullable(),answeredBy:msg.nullable(),payload});
export type RelayConversationEntry=z.infer<typeof entry>;
const replies=(v:RelayConversationEntry)=>'replyTo' in v.payload?v.payload.replyTo:null;
const responseKind=(v:RelayConversationEntry)=>v.payload.kind==='response'||v.payload.kind==='diagnostic-result';
const expectedVersion=(v:RelayConversationEntry)=>v.payload.kind.startsWith('diagnostic-')?2:1;
const relationship=(v:RelayConversationEntry,original:RelayConversationEntry)=>v.direction!==original.direction&&v.sentAt>=original.sentAt&&v.sentAt<original.expiresAt&&
  (v.payload.kind==='ack'?original.protocolVersion===1&&original.payload.kind!=='ack':v.payload.kind==='response'?original.payload.kind==='question':v.payload.kind==='diagnostic-result'&&original.payload.kind==='diagnostic-request');
export const relayConversationHistorySchema=z.strictObject({schemaVersion:z.literal(1),source:z.literal('validated-history-projection'),
  checkedAt:utc,ignored:z.number().int().min(0).max(RELAY_MAILBOX_LIMIT),historyLimit:z.literal([100,RELAY_MAILBOX_LIMIT]),entries:z.array(entry).max(RELAY_MAILBOX_LIMIT),readOnly:z.literal(true),
  providerIdentityVerified:z.literal(false),executionAuthorized:z.literal(false)}).refine(h=>{
 const rows=new Map<string,RelayConversationEntry>();let prev='';
 if(h.entries.length+h.ignored>h.historyLimit)return false;
 for(const v of h.entries){
  const ttl=Date.parse(v.expiresAt)-Date.parse(v.sentAt);
  if(rows.has(v.messageId)||v.providerAt<prev||v.providerAt>h.checkedAt||v.sentAt>h.checkedAt||ttl<=0||ttl>(v.protocolVersion===2?15*60_000:24*60*60_000)||
    Math.abs(Date.parse(v.providerAt)-Date.parse(v.sentAt))>120000||v.providerAt>=v.expiresAt||
    v.freshness!==(v.expiresAt<=h.checkedAt?'expired':'within-ttl')||expectedVersion(v)!==v.protocolVersion)return false;
  if(v.protocolVersion===2&&(v.payload.kind==='diagnostic-request'?v.direction!=='dot-to-agent':v.direction!=='agent-to-dot'))return false;
  if('diagnostics' in v.payload&&(v.payload.diagnostics.observedAt>v.sentAt||Date.parse(v.sentAt)-Date.parse(v.payload.diagnostics.observedAt)>120000))return false;
  const ref=replies(v);if(ref){const original=rows.get(ref);if(!original||!relationship(v,original))return false;}
  rows.set(v.messageId,v);prev=v.providerAt;
 }
 for(const v of rows.values()){
  const ack=h.entries.filter(x=>x.payload.kind==='ack'&&replies(x)===v.messageId);
  const answers=h.entries.filter(x=>responseKind(x)&&replies(x)===v.messageId);
  if(ack.length>1||answers.length>1||v.acknowledgedBy!==(ack[0]?.messageId??null)||v.answeredBy!==(answers[0]?.messageId??null))return false;
 }
 return true;
});
export type RelayConversationHistory=z.infer<typeof relayConversationHistorySchema>;

function summarize(report:DiagnosticReport){
 const services=Object.fromEntries((['api','web'] as const).map(s=>{
 const log=report.logs[s];
 return [s,'record' in log?{status:log.status,releaseSha:log.record.checkoutSha,stage:log.record.stage,ready:log.record.logs.counts['ready-marker']>0}:
   {status:log.status,releaseSha:null,stage:null,ready:null}];
 }));
 return diagnosticSummary.parse({observedAt:report.observedAt,nodeCompatible:report.nodeCompatible,checkoutSha:report.checkout.sha,trackedChanges:report.checkout.trackedChanges,
  lock:report.dependencies.lock,dependencyIssues:Object.entries(report.dependencies.files).filter(([,state])=>state!=='present').map(([name,state])=>({name,state})),
  health:report.loopback,services});
}
function projectPayload(m:RelayEnvelope):z.infer<typeof payload>{
 const masked=(text:string)=>safeText(text)?{text,textOmitted:false}:{text:null,textOmitted:true};
 switch(m.kind){
  case 'heartbeat':return {kind:m.kind};
  case 'status':return {kind:m.kind,observedState:m.observedState};
  case 'question':return {kind:m.kind,...masked(m.text)};
  case 'response':return {kind:m.kind,replyTo:m.replyTo,...masked(m.text)};
  case 'ack':return {kind:m.kind,replyTo:m.replyTo};
  case 'error':return {kind:m.kind,code:m.code};
  case 'diagnostic-request':return {kind:m.kind,request:m.request};
  case 'diagnostic-result':return {kind:m.kind,replyTo:m.replyTo,diagnostics:summarize(m.report),expectedServices:[...m.expectedServices]};
  case 'diagnostic-status':return {kind:m.kind,diagnostics:summarize(m.report),expectedServices:[...m.expectedServices]};
  case 'agent-observation-request':case 'agent-observation-result':case 'agent-pilot-request':case 'agent-pilot-result':return invalid();
 }
}

/** Replays historical correlation rules at provider creation time, never makes an
 * expired message deliverable. The caller still needs independent provider checks
 * and a separately authorized private snapshot before any UI integration. */
export function projectRelayConversationHistory(input:RelayFixtureStateV1,checkedAtInput:string,ignoredInput:number):RelayConversationHistory{
  const checkedAt=utc.parse(checkedAtInput),ignored=z.number().int().min(0).max(RELAY_MAILBOX_LIMIT).parse(ignoredInput),binding=parseRelayBinding(input.binding);
  if(!Array.isArray(input.records)||input.records.length+ignored>RELAY_MAILBOX_LIMIT)return invalid();
 let replay=startRelayFixture(binding);
 // The transport already sorts authenticated records by provider creation time;
 // reject reordered evidence instead of letting an input invent chronology.
 const originalIds=new Set<string>();let previousAt='',previousId=0n;
 for(const item of input.records){
  const at=utc.parse(item.providerCreatedAt),message=parseRelayEnvelope(JSON.stringify(item.envelope));
  if(!/^[1-9][0-9]{0,20}$/.test(item.commentId)||!/^\d+$/.test(item.principalId))return invalid();
  const id=BigInt(item.commentId);
  if(originalIds.has(message.messageId)||at<previousAt||at===previousAt&&id<=previousId||at>checkedAt||message.createdAt>checkedAt)return invalid();
  const assessedAt=at>message.createdAt?at:message.createdAt;
  const result=receiveRelayFixture(replay,{source:'synthetic-fixture',repositoryId:binding.repositoryId,visibility:'private',pullRequestNumber:binding.pullRequestNumber,
   pullRequestState:'open',commentId:item.commentId,principalId:item.principalId,createdAt:at,updatedAt:at,body:JSON.stringify(message)},assessedAt);
  const added=result.state.records.at(-1);
  if(result.outcome!=='received'||added?.digest!==item.digest)return invalid();
  replay=result.state;originalIds.add(message.messageId);previousAt=at;previousId=id;
 }
 // Versions 3 and 4 are separate private, on-demand operations; do not persist its IDs or
 // task binding into the existing local conversation history. Retain the actual
 // mailbox capacity by counting these validated records as omitted.
 const historyRecords=replay.records.filter(record=>record.envelope.schemaVersion<3);
 const rows:RelayConversationEntry[]=historyRecords.map(({envelope:m,providerCreatedAt})=>({messageId:m.messageId,protocolVersion:m.schemaVersion===1||m.schemaVersion===2?m.schemaVersion:invalid(),
  direction:m.sender==='dot'?'dot-to-agent':'agent-to-dot',sentAt:m.createdAt,providerAt:providerCreatedAt,expiresAt:m.expiresAt,
  freshness:m.expiresAt<=checkedAt?'expired':'within-ttl',acknowledgedBy:null,answeredBy:null,payload:projectPayload(m)}));
 const byId=new Map(rows.map(v=>[v.messageId,v]));
 for(const v of rows){
  const id=replies(v);if(!id)continue;
  const original=byId.get(id);if(!original)return invalid();
  if(v.payload.kind==='ack')original.acknowledgedBy=v.messageId;
  if(responseKind(v))original.answeredBy=v.messageId;
 }
  return relayConversationHistorySchema.parse({schemaVersion:1,source:'validated-history-projection',checkedAt,ignored:ignored+replay.records.length-historyRecords.length,historyLimit:RELAY_MAILBOX_LIMIT,entries:rows,
  readOnly:true,providerIdentityVerified:false,executionAuthorized:false});
}
