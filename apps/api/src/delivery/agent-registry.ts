import { type Stats, closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { canonicalDeliveryJson, decodeDeliveryJson } from './snapshots';
import { AgentQuestionSchema } from './agent-interaction';
import { metricsView } from './metrics';
import openCodeContract from './opencode-contract.js';
import type { CacheUsage } from './cache-efficiency-math';
import { observedWorkspaceSchema } from './agent-workspace';

const id = (prefix: string) => z.string().regex(new RegExp('^'+prefix+'-[A-Z0-9][A-Z0-9_-]{0,62}$'));
const label = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/);
const version = z.string().regex(/^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){0,3}(?:[-+][0-9A-Za-z.-]{1,32})?$/);
const isOpenCodeVersion = openCodeContract.isOpenCodeVersion;
export const OBSERVED_TITLE_MAX_LENGTH = 160;
export function sanitizeObservedTitle(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  let cleaned = '';
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    const forbidden = code < 32 || (code >= 127 && code <= 159) || (code >= 0xd800 && code <= 0xdfff) ||
      code === 0x061c || (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
    if (forbidden) {
      if (code === 9 || code === 10 || code === 13) cleaned += ' ';
      continue;
    }
    cleaned += character;
  }
  cleaned = cleaned.normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!cleaned) return undefined;
  const characters = Array.from(cleaned);
  if (characters.length > OBSERVED_TITLE_MAX_LENGTH) {
    cleaned = characters.slice(0, OBSERVED_TITLE_MAX_LENGTH - 1).join('').trimEnd() + '…';
    cleaned = cleaned.normalize('NFC').trim();
  }
  return cleaned;
}
const model = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}(?:\/[A-Za-z0-9][A-Za-z0-9._:-]{0,63})?$/);
const utc = z.string().refine(v => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString()===v);
const sequence = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const state = z.enum(['active','idle','waiting-for-human','paused','stop-requested','stopped','failed','unknown']);
const capability = z.enum(['observe','questions','pause','resume','cancel']);
const registration = z.strictObject({instanceId:id('INSTANCE'), adapter:label, version:label, mode:z.enum(['external','fixture']), retention:z.literal('live').optional()})
  .refine(r=>r.retention!=='live'||(r.mode==='external'&&r.adapter==='opencode'));
const manifest = z.strictObject({schemaVersion:z.literal(1),sources:z.array(registration).max(16)});
const binding = z.strictObject({projectId:id('PROJECT'),taskId:id('TASK'),runId:id('RUN'),attempt:sequence,roleId:id('ROLE')});
const metric = z.strictObject({knownSubtotal:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),missingObservations:z.number().int().min(0).max(1000000),knownObservations:z.number().int().min(0).max(1000000)})
  .refine(m=>(m.knownObservations===0)===(m.knownSubtotal===null));
const money = z.strictObject({knownSubtotal:z.string().max(64).refine(v=>Number.isFinite(Number(v))&&Number(v)>=0&&Number(v)<=Number.MAX_SAFE_INTEGER&&String(Number(v))===v).nullable(),missingObservations:z.number().int().min(0).max(1000000),knownObservations:z.number().int().min(0).max(1000000)})
  .refine(m=>(m.knownObservations===0)===(m.knownSubtotal===null));
const cacheCount=z.number().int().min(0).max(1_000_000);
const cacheMetric=z.strictObject({knownSubtotal:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
  observedValue:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),knownObservations:cacheCount,missingObservations:cacheCount});
const cacheUsage=z.strictObject({observations:cacheCount,tokens:z.strictObject({
  uncachedInput:cacheMetric,cacheRead:cacheMetric,cacheWrite:cacheMetric,outputIncludingReasoning:cacheMetric,reasoningIncludedInOutput:cacheMetric,
})}).refine(u=>Object.values(u.tokens).every(m=>m.knownObservations+m.missingObservations===u.observations&&
  (m.knownObservations!==0||m.knownSubtotal===null)&&
  (m.missingObservations!==0?m.observedValue===null:m.observedValue===m.knownSubtotal)));
const cacheBreakdown=z.strictObject({kind:z.literal('actor-bound-usage-v1'),asOf:utc,aggregate:cacheUsage,
  models:z.array(z.strictObject({model,usage:cacheUsage})).max(4),omittedModels:z.number().int().min(0).max(256)})
  .refine(c=>new Set(c.models.map(m=>m.model)).size===c.models.length&&c.models.length+c.omittedModels<=256&&
    c.models.reduce((n,m)=>n+m.usage.observations,0)<=c.aggregate.observations);
const stream = z.strictObject({id:label, tokens:metric, estimatedCostUsd:money, listPriceUsd:money, balanceChargeUsd:money, allowanceConsumptionUsd:money,
  cacheBreakdown:cacheBreakdown.optional()}).refine(s=>!s.cacheBreakdown||s.cacheBreakdown.aggregate.observations===s.tokens.knownObservations+s.tokens.missingObservations);
// Only opaque IDs and typed metadata plus one bounded sanitized session title.
// No messages, prompts, paths or provider IDs.
const event = z.strictObject({revision:sequence,at:utc,state,kind:z.enum(['registered','heartbeat','state-changed','milestone','evidence']),referenceId:id('REF').nullable()});
const observedTitle = z.string().min(1).max(OBSERVED_TITLE_MAX_LENGTH * 4)
  .refine(value => sanitizeObservedTitle(value) === value);
const session = z.strictObject({sessionId:id('SESSION'),agentId:id('AGENT'),binding:binding.nullable(),model:model.nullable(),
  observedRole:label.optional(),observedVersion:version.optional(),
  observedTitle:observedTitle.optional(),
  observedWorkspace:observedWorkspaceSchema.optional(),
  parentSessionId:id('SESSION').optional(),
  executionStartedAt:utc.optional(),executionRef:id('REF').optional(),
  startedAt:utc,heartbeatAt:utc,lastActivityAt:utc,state,revision:sequence,declaredCapabilities:z.array(capability).max(5),probedCapabilities:z.array(z.literal('observe')).max(1),
  usage:z.array(stream).max(16).nullable(),questions:z.array(AgentQuestionSchema).max(8).optional(),events:z.array(event).min(1).max(32)}).superRefine((s,ctx)=>{
  const bad=()=>ctx.addIssue({code:'custom',message:'Invalid session observation'});
  if(s.parentSessionId===s.sessionId||s.startedAt>s.lastActivityAt||s.lastActivityAt>s.heartbeatAt||!!s.executionStartedAt!==!!s.executionRef||s.executionStartedAt&&
    (s.state!=='active'||s.executionStartedAt<s.startedAt||s.executionStartedAt>s.heartbeatAt)||new Set(s.declaredCapabilities).size!==s.declaredCapabilities.length||
    s.probedCapabilities.some(c=>!s.declaredCapabilities.includes(c))||s.usage&&new Set(s.usage.map(u=>u.id)).size!==s.usage.length)bad();
  if(s.usage?.some(u=>u.cacheBreakdown&&(!s.binding||u.cacheBreakdown.asOf>s.heartbeatAt)))bad();
  if(s.events.some((e,i)=>e.at<s.startedAt||e.at>s.heartbeatAt||i>0&&(e.revision!==s.events[i-1].revision+1||e.at<s.events[i-1].at)))bad();
  if(s.questions&&(!s.binding||!s.declaredCapabilities.includes('questions')||new Set(s.questions.map(q=>q.id)).size!==s.questions.length||s.questions.some(q=>q.createdAt>s.heartbeatAt)))bad();
  const last=s.events.at(-1)!;
  if(last.revision!==s.revision||last.state!==s.state)bad();
});
// Optional snapshot-only coverage for an explicitly selected source. Omitted
// IDs refer to retained historical rows, not refreshed observations. Linked
// parent rows are counted separately in parentCoverage.observed and never as
// selected active sessions. A failed selection with no prior row is counted
// without inventing its identity.
const coverage = z.strictObject({selected:z.number().int().min(1).max(64),unavailable:z.number().int().min(1).max(64),
  omittedSessionIds:z.array(id('SESSION')).max(64)});
const parentCoverage = z.strictObject({candidates:z.number().int().min(0).max(64),observed:z.number().int().min(0).max(64),
  unavailable:z.number().int().min(0).max(64),omitted:z.number().int().min(0).max(64)})
  .refine(p=>p.observed+p.unavailable+p.omitted===p.candidates);
const envelope = z.strictObject({schemaVersion:z.literal(1),instanceId:id('INSTANCE'),adapter:label,version:label,
  observedVersion:version.optional(),sequence,observedAt:utc,
  kind:z.enum(['snapshot','delta']),sessions:z.array(session).max(64),coverage:coverage.optional(),
  parentCoverage:parentCoverage.optional(),discovery:z.literal('active').optional(),history:z.array(session).max(64).optional()})
  .refine(e=>!e.parentCoverage||e.discovery==='active');
type Registration = z.infer<typeof registration>;
type Session = z.infer<typeof session>;
export type AgentSession = Session;
type Envelope = z.infer<typeof envelope>;
const invalid = ():never=>{throw new Error('Invalid local agent registry observation');};
const same=(a:unknown,b:unknown)=>canonicalDeliveryJson(a)===canonicalDeliveryJson(b);
const ttl=120_000;
export const AGENT_SNAPSHOT_MAX_BYTES=256*1024;
const maxBytes=AGENT_SNAPSHOT_MAX_BYTES;
type Root={path:string;dev:number;ino:number;uid:number};
function privateRoot(path:string):Root {
  if(!process.getuid||!isAbsolute(path)||resolve(path)!==path||realpathSync(path)!==path) return invalid();
  const s=lstatSync(path);
  if(!s.isDirectory()||s.uid!==process.getuid()||(s.mode&0o7777)!==0o700) return invalid();
  return {path,dev:s.dev,ino:s.ino,uid:s.uid};
}
function rootCheck(root:Root){if(!same(privateRoot(root.path),root)) invalid();}
function read(root:Root,name:string):unknown {
  rootCheck(root);
  const filename=join(root.path,name);
  const safe=(s:Stats)=>s.isFile()&&s.uid===root.uid&&(s.mode&0o7777)===0o600&&s.nlink===1&&s.size>0&&s.size<=maxBytes;
  const before=lstatSync(filename); if(!safe(before))return invalid();
  const fd=openSync(filename,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const a=fstatSync(fd);
    if(!safe(a)||a.dev!==before.dev||a.ino!==before.ino||a.size!==before.size)return invalid();
    const bytes=Buffer.alloc(a.size+1);let n=0;
    while(n<bytes.length){const got=readSync(fd,bytes,n,bytes.length-n,n);if(!got)break;n+=got;}
    const b=fstatSync(fd);
    if(n!==a.size||!safe(b)||b.size!==a.size||b.ctimeMs!==a.ctimeMs||b.mtimeMs!==a.mtimeMs)return invalid();
    rootCheck(root);
    return decodeDeliveryJson(bytes.subarray(0,n));
  }finally{closeSync(fd);}
}
function sessionIdentity(row:Session){const copy={...row};delete copy.observedVersion;return copy;}
function checkSessionChange(old:Session,next:Session){
  if(old.agentId!==next.agentId||old.startedAt!==next.startedAt||!same(old.binding,next.binding)||next.revision<old.revision||next.heartbeatAt<old.heartbeatAt||next.lastActivityAt<old.lastActivityAt)return invalid();
  if(old.parentSessionId!==undefined&&old.parentSessionId!==next.parentSessionId)return invalid();
  if(next.revision===old.revision){if(!same(sessionIdentity(old),sessionIdentity(next)))invalid();return;}
  if(['stopped','failed'].includes(old.state)&&next.state!==old.state)return invalid();
  for(const q of old.questions??[]){const n=next.questions?.find(x=>x.id===q.id);if(n&&(n.revision<q.revision||n.revision===q.revision&&!same(n,q)))return invalid();}
  // Any overlapping history must be immutable. A newer full snapshot can cover a retention gap.
  for(const previous of old.events){const current=next.events.find(e=>e.revision===previous.revision);if(current&&!same(previous,current))invalid();}
}
type SourceState={last:Envelope; sessions:Map<string,Session>;present:Set<string>;history:Map<string,Session>};
function validCoverage(e:Envelope,omitted:Set<string>) {
  const parentObserved=e.parentCoverage?.observed??0;
  const selectedObserved=e.sessions.length-omitted.size-parentObserved;
  return !e.coverage||(e.kind==='snapshot'&&omitted.size===e.coverage.omittedSessionIds.length&&
    omitted.size<=e.coverage.unavailable&&e.coverage.unavailable<=e.coverage.selected&&
    selectedObserved>=0&&selectedObserved+e.coverage.unavailable===e.coverage.selected&&
    [...omitted].every(s=>e.sessions.some(row=>row.sessionId===s)));
}

export function restoreAgentSnapshot(input:unknown,now:Date):SourceState {
  const e=envelope.parse(input);
  if(e.kind!=='snapshot'||Date.parse(e.observedAt)>now.getTime())return invalid();
  const historyRows=e.history??[];
  if(new Set([...e.sessions,...historyRows].map(s=>s.sessionId)).size!==e.sessions.length+historyRows.length||
      e.sessions.some(s=>s.heartbeatAt>e.observedAt)||historyRows.some(s=>s.heartbeatAt>e.observedAt))return invalid();
  const omitted=new Set(e.coverage?.omittedSessionIds??[]);
  if(!validCoverage(e,omitted))return invalid();
  return {last:e,sessions:new Map(e.sessions.map(s=>[s.sessionId,s])),
    present:new Set(e.sessions.filter(s=>!omitted.has(s.sessionId)).map(s=>s.sessionId)),
    history:new Map(historyRows.map(s=>[s.sessionId,s]))};
}
function apply(reg:Registration,previous:SourceState|undefined,input:unknown,now:Date):SourceState {
  const e=envelope.parse(input);
  if(e.instanceId!==reg.instanceId||e.adapter!==reg.adapter||e.version!==reg.version||
    (reg.adapter==='opencode'&&!isOpenCodeVersion(e.version))||
    Date.parse(e.observedAt)>now.getTime())return invalid();
  const historyRows=e.history??[];
  const active=e.discovery==='active';
  if(new Set([...e.sessions,...historyRows].map(s=>s.sessionId)).size!==e.sessions.length+historyRows.length||
      e.sessions.some(s=>s.heartbeatAt>e.observedAt)||historyRows.some(s=>s.heartbeatAt>e.observedAt)||
      active!==(reg.retention==='live')||(active&&(reg.adapter!=='opencode'||reg.mode!=='external'))||
      (!active&&historyRows.length))return invalid();
  const omitted=new Set(e.coverage?.omittedSessionIds??[]);
  if(!validCoverage(e,omitted))return invalid();
  if(previous){
    if(e.sequence===previous.last.sequence){if(!same(e,previous.last))return invalid();return previous;}
    if(e.sequence<previous.last.sequence||e.observedAt<previous.last.observedAt)return invalid();
    // Coverage is a complete selection snapshot. A delta cannot silently
    // erase missing/unavailable coverage; reconcile by full snapshot instead.
    if(e.kind==='delta'&&(previous.last.coverage||e.sequence!==previous.last.sequence+1))return invalid();
  }else if(e.kind!=='snapshot')return invalid();
  if(reg.retention==='live'&&e.kind!=='snapshot')return invalid();
  const previousMode=previous?.last.discovery??'explicit';
  const currentMode=e.discovery??'explicit';
  const modeChanged=Boolean(previous&&previousMode!==currentMode);
  if(active&&previous){
    const expected=previousMode==='active'?previous.history:previous.sessions;
    const expectedObserved=previous.last.observedVersion??previous.last.version;
    const given=new Map(historyRows.map(s=>[s.sessionId,s]));
    if(given.size!==expected.size||[...expected].some(([id,s])=>{
      const current=given.get(id);
      if(!current)return true;
      if(same(s,current))return false;
      return !(s.observedVersion===undefined&&current.observedVersion===expectedObserved&&
        same(sessionIdentity(s),sessionIdentity(current)));
    }))return invalid();
  }
  const sessions=new Map(active?undefined:modeChanged&&previous?previous.history:previous?.sessions);
  const history=new Map<string,Session>(active?historyRows.map(s=>[s.sessionId,s]):undefined);
  for(const s of e.sessions){
    const old=previous?.sessions.get(s.sessionId)??previous?.history.get(s.sessionId);
    if(old){
      // A polling consumer can miss an earlier successful snapshot. A newer
      // retained observation is historical only; immutable identity, revision and
      // overlapping history checks still apply below, never a fresh state.
      if(!omitted.has(s.sessionId)&&previous?.last.coverage?.omittedSessionIds.includes(s.sessionId)&&s.revision<=old.revision)return invalid();
      checkSessionChange(old,s);
    }
    sessions.set(s.sessionId,s);
  }
  if(sessions.size>64)return invalid();
  // A full snapshot can omit ended sessions but cannot mark them active again.
  // Keep history/identity until a new explicit instance is registered.
  const present=e.kind==='snapshot'?new Set(e.sessions.filter(s=>!omitted.has(s.sessionId)).map(s=>s.sessionId)):
    new Set([...previous!.present,...e.sessions.map(s=>s.sessionId)]);
  return {last:e,sessions,present,history};
}

export {
  apply as applyAgentSnapshot, binding as agentBindingSchema, manifest as agentManifestSchema,
  model as agentModelSchema, label as agentObservedRoleSchema, privateRoot as openAgentRegistryRoot,
  rootCheck as checkAgentRegistryRoot, read as readAgentRegistryFile
};

export class AgentRegistry {
  private root:Root|undefined;
  private readonly sources:Registration[]=[];
  private readonly cache=new Map<string,SourceState>();
  private configured=false;
  private invalidConfig=false;
  constructor(directory:string|undefined,private readonly clock:()=>Date=()=>new Date()){
    if(directory===undefined)return;
    this.configured=true;
    try{
      this.root=privateRoot(directory);
      const m=manifest.parse(read(this.root,'registry.json'));
      if(new Set(m.sources.map(s=>s.instanceId)).size!==m.sources.length)return invalid();
      this.sources=m.sources;
    }catch{this.invalidConfig=true;}
  }
  snapshot(){
    const now=this.clock(), checkedAt=now.toISOString();
    if(!this.configured||this.invalidConfig||!this.root)return {schemaVersion:1,checkedAt,status:this.configured?'unavailable':'not-configured',sources:[],sessions:[],readOnly:true};
    const sources=[],sessions=[];
    let incomplete=false;
    for(const reg of this.sources){
      let sourceStatus:'observed'|'unknown'|'stale'='unknown';
      try{
        const next=apply(reg,this.cache.get(reg.instanceId),read(this.root,reg.instanceId+'.json'),now);
        this.cache.set(reg.instanceId,next);
        const coverage=next.last.coverage;
        sourceStatus=coverage&&coverage.unavailable===coverage.selected?'unknown':
          now.getTime()-Date.parse(next.last.observedAt)>ttl?'stale':'observed';
        if(coverage)incomplete=true;
        const parent=next.last.parentCoverage;
        if(parent&&(parent.unavailable>0||parent.omitted>0))incomplete=true;
      }catch{ /* Fail closed; do not expose error details or paths. */ }
      const cached=this.cache.get(reg.instanceId);
      const coverage=cached?.last.coverage;
      const parentCoverage=cached?.last.parentCoverage;
      const declaredVersion=cached?.last.version??reg.version;
      const snapshotObservedVersion=cached?.last.observedVersion??declaredVersion;
      sources.push({...reg,version:declaredVersion,observedVersion:snapshotObservedVersion,status:sourceStatus,observedAt:cached?.last.observedAt??null,
        ...(coverage?{coverage:{selected:coverage.selected,unavailable:coverage.unavailable}}:{}),
        ...(parentCoverage?{parentCoverage}: {})});
      for(const s of cached?.sessions.values()??[]){
        const omitted=!cached?.present.has(s.sessionId);
        const terminal=s.state==='stopped'||s.state==='failed';
        const effectiveState=terminal?s.state:sourceStatus==='unknown'?'unknown':sourceStatus==='stale'||omitted||now.getTime()-Date.parse(s.heartbeatAt)>ttl?'stale':s.state;
        sessions.push({...s,
          instanceId:reg.instanceId,adapter:reg.adapter,adapterVersion:declaredVersion,mode:reg.mode,effectiveState,readOnly:true});
      }
    }
    const status=incomplete||sources.some(s=>s.status!=='observed')?
      (sources.some(s=>s.status==='observed')?'partial':'unavailable'):'ok';
    return {schemaVersion:1,checkedAt,status,sources,sessions,readOnly:true};
  }
}

// Producer-side projection from #80. An explicit source key and actor binding
// are mandatory; task/attempt totals are never assigned to a single agent.
export function projectAgentUsage(history:readonly unknown[],presence:readonly unknown[],selection:{
  sourceKey:string; actorId:string; binding:z.infer<typeof binding>;
},conflicts:readonly string[]=[]):z.infer<typeof stream>[]|null{
  const row=metricsView(history,presence,conflicts).rows.find(r=>r.source.key===selection.sourceKey);
  const b=row?.binding,expected=binding.parse(selection.binding);
  if(!row||!b||b.scope!=='actor'||b.actorId!==selection.actorId||row.conflicted||row.missingTask||
    b.projectId!==expected.projectId||b.taskId!==expected.taskId||b.runId!==expected.runId||b.attempt!==expected.attempt||b.roleId!==expected.roleId)return null;
  const strip=<T>(m:{knownSubtotal:T|null;knownObservations:number;missingObservations:number})=>({
    knownSubtotal:m.knownSubtotal,knownObservations:m.knownObservations,missingObservations:m.missingObservations});
  const tokenEvidence=(u:CacheUsage):CacheUsage=>({observations:u.observations,tokens:{
    uncachedInput:u.tokens.uncachedInput,cacheRead:u.tokens.cacheRead,cacheWrite:u.tokens.cacheWrite,
    outputIncludingReasoning:u.tokens.outputIncludingReasoning,reasoningIncludedInOutput:u.tokens.reasoningIncludedInOutput}});
  const result=row.streams.filter(s=>s.linkedCurrent&&s.state==='current').map(({stream:s,asOf})=>{
    // #80 is already the reconciled, explicitly actor-bound observation. Never
    // derive its cache semantics from the raw IDE total or combine model rows.
    const models=s.byModel.flatMap(m=>{const parsed=model.safeParse(m.model);return parsed.success?[{model:parsed.data,usage:tokenEvidence(m.usage)}]:[];})
      .sort((a,b)=>a.model<b.model?-1:a.model>b.model?1:0).slice(0,4);
    const cache=cacheBreakdown.safeParse({kind:'actor-bound-usage-v1',asOf,aggregate:tokenEvidence(s),models,omittedModels:s.byModel.length-models.length});
    return stream.parse({
      id:s.id,tokens:strip(s.tokens.totalExcludingDoubleCount),estimatedCostUsd:strip(s.money.estimatedCost),
      listPriceUsd:strip(s.money.listPrice),balanceChargeUsd:strip(s.money.balanceCharge),allowanceConsumptionUsd:strip(s.money.allowanceConsumption),
      ...(cache.success?{cacheBreakdown:cache.data}:{})
    });
  });
  return result.length&&result.length<=16?result:null;
}
