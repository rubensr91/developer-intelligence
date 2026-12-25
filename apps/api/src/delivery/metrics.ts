import { z } from 'zod';
import type { MetricsImportV1, ObservedMetricV1, UsageV1 } from '../metrics/contract';
import type { ExecutionStateV1 } from './execution';
import { canonicalDeliveryJson, decodeDeliveryJson, deliveryDigest } from './snapshots';

const id=(prefix:string)=>z.string().regex(new RegExp('^'+prefix+'-[A-Z0-9][A-Z0-9_-]{0,62}$'));
const digest=z.string().regex(/^[0-9a-f]{64}$/);
const utc=z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  .refine(v=>Number.isFinite(Date.parse(v))&&new Date(Date.parse(v)).toISOString()===v);
const safe=z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const count=z.number().int().min(0).max(10_000_000);
const positive=count.min(1);
const label=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:#-]{0,127}$/);
const modelLabel=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:#-]{0,63}(?:\/[A-Za-z0-9][A-Za-z0-9._:#-]{0,63})?$/);
const adapter=z.strictObject({id:label,version:positive});
const nativeMetric=z.strictObject({knownSubtotal:safe.nullable(),observedValue:safe.nullable(),knownObservations:count,missingObservations:count});
const moneyNumber=z.number().min(0).max(Number.MAX_SAFE_INTEGER).finite();
const monetaryMetric=z.strictObject({knownSubtotal:moneyNumber.nullable(),observedValue:moneyNumber.nullable(),knownObservations:count,missingObservations:count});
const usageSchema=z.strictObject({
  observations:count,
  tokens:z.strictObject({uncachedInput:nativeMetric,outputIncludingReasoning:nativeMetric,reasoningIncludedInOutput:nativeMetric,
    cacheRead:nativeMetric,cacheWrite:nativeMetric,totalExcludingDoubleCount:nativeMetric}),
  money:z.strictObject({currency:z.literal('USD'),estimatedCost:monetaryMetric,listPrice:monetaryMetric,
    balanceCharge:monetaryMetric,allowanceConsumption:monetaryMetric}),
});
const streamSchema=usageSchema.extend({id:label,byModel:z.array(z.strictObject({model:modelLabel.nullable(),usage:usageSchema})).max(256)});
const outcome=z.enum(['completed','failed','blocked','cancelled','unknown']);
const taskSchema=z.strictObject({taskId:digest,startedAt:utc.nullable(),finishedAt:utc.nullable(),durationMs:safe.nullable(),
  outcome,usageCoverage:z.enum(['partial','none']),streams:z.array(streamSchema).max(32)});
const importSchema=z.strictObject({schemaVersion:z.literal(1),adapter,coverage:z.literal('partial'),omittedEvents:count,tasks:z.array(taskSchema).max(10_000)});
const sourceSchema=z.strictObject({adapter,instanceId:id('SOURCE'),sourceObservationId:digest});
const taskBindingSchema=z.strictObject({scope:z.literal('task'),sourceKey:digest,taskId:id('TASK'),projectId:id('PROJECT'),bindingRef:id('REF')});
const explicitBindingSchema=z.strictObject({scope:z.enum(['attempt','actor']),sourceKey:digest,taskId:id('TASK'),projectId:id('PROJECT'),
  specDigest:digest,planDigest:digest,policyDigest:digest,runId:id('RUN'),attempt:positive,phase:z.enum(['implement','validate','audit','review','cleanup']),
  actorId:id('ACTOR').nullable(),roleId:id('ROLE').nullable(),bindingRef:id('REF'),confirmedAt:utc})
  .refine(b=>b.scope==='actor'?b.actorId!==null&&b.roleId!==null:b.actorId===null&&b.roleId===null);
type TaskBinding=z.infer<typeof taskBindingSchema>;
type ExplicitBinding=z.infer<typeof explicitBindingSchema>;
export type MetricBindingV1=TaskBinding|ExplicitBinding;
const unlinked=z.strictObject({scope:z.literal('unlinked'),sourceKey:digest});
const bindingSchema=z.union([taskBindingSchema,explicitBindingSchema,unlinked]);
const decimal=z.string().min(1).max(64).refine(v=>{
  const n=Number(v);
  return Number.isFinite(n)&&n>=0&&n<=Number.MAX_SAFE_INTEGER&&String(n)===v;
});
const decimalMetric=z.strictObject({knownSubtotal:decimal.nullable(),observedValue:decimal.nullable(),knownObservations:count,missingObservations:count});
const projectedUsageSchema=z.strictObject({
  observations:count,
  tokens:usageSchema.shape.tokens,
  money:z.strictObject({currency:z.literal('USD'),estimatedCost:decimalMetric,listPrice:decimalMetric,
    balanceCharge:decimalMetric,allowanceConsumption:decimalMetric}),
});
const projectedStreamSchema=projectedUsageSchema.extend({id:label,byModel:z.array(z.strictObject({model:modelLabel.nullable(),usage:projectedUsageSchema})).max(256)});
const draftSchema=z.strictObject({
  schemaVersion:z.literal(1),source:z.strictObject({adapter,instanceId:id('SOURCE'),key:digest}),
  binding:bindingSchema,scopeSemantics:z.enum(['aggregate-only','explicit-scope-snapshot']),
  sourceOutcome:outcome,startedAt:utc.nullable(),finishedAt:utc.nullable(),durationMs:safe.nullable(),
  coverage:z.enum(['partial','none']),omittedEvents:count.nullable(),streams:z.array(projectedStreamSchema).max(32),
});
export type UsageSnapshotDraftV1=z.infer<typeof draftSchema>;
const sealedSchema=draftSchema.extend({revision:positive,previousDigest:digest.nullable(),asOf:utc,payloadDigest:digest,snapshotDigest:digest});
export type UsageSnapshotRefV1=z.infer<typeof sealedSchema>;
const batchSchema=z.strictObject({schemaVersion:z.literal(1),adapter,instanceId:id('SOURCE'),asOf:utc,sourceKeys:refs(digest,10_000),omittedEvents:count});
export type MetricsPresenceV1=z.infer<typeof batchSchema>;
function refs<T extends z.ZodType<string>>(item:T,max=256){return z.array(item).max(max).refine(a=>new Set(a).size===a.length);}
const authorizedDrafts=new WeakSet<object>();
const sealedSnapshots=new WeakSet<object>();
const invalid=():never=>{throw new Error('Invalid or conflicting metrics snapshot');};
const same=(a:unknown,b:unknown)=>canonicalDeliveryJson(a)===canonicalDeliveryJson(b);
const hash=(value:unknown)=>deliveryDigest('evidence',{usageSnapshot:value});
function freeze<T>(value:T):T{if(value&&typeof value==='object'){for(const v of Object.values(value))freeze(v);Object.freeze(value);}return value;}
function parse<T>(schema:z.ZodType<T>,input:unknown):T{const r=schema.safeParse(input);if(!r.success)return invalid();return r.data;}
function canonicalCopy(v:unknown){return decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(v),'utf8'));}

// Legacy adapter output may have fractional USD. Validate a bounded plain
// JSON data tree before Zod; the projected canonical format stores USD as
// decimal strings preserving the original numeric representation, not
// converting estimates into ledger reservations or rounding to microUSD.
function boundedLegacy(value:unknown){
  let nodes=0,bytes=0;const seen=new WeakSet<object>();
  function visit(v:unknown,depth:number):void{
    if(++nodes>200_000||depth>16||bytes>8*1024*1024)invalid();
    if(typeof v==='string'){if(v.length>256||[...v].some(c=>{const n=c.codePointAt(0)!;return n<32||n>=0xd800&&n<=0xdfff;}))invalid();bytes+=Buffer.byteLength(v);}
    else if(typeof v==='number'){if(!Number.isFinite(v)||Object.is(v,-0))invalid();bytes+=24;}
    else if(typeof v==='object'&&v!==null){
      if(seen.has(v))invalid();seen.add(v);
      const array=Array.isArray(v),proto=Object.getPrototypeOf(v);
      if(array?proto!==Array.prototype:proto!==Object.prototype&&proto!==null)invalid();
      const names=Reflect.ownKeys(v);
      if(names.length>10001||array&&names.length!==v.length+1)invalid();
      for(const name of names){if(array&&name==='length')continue;
        if(typeof name!=='string'||name.length>128||['__proto__','constructor','prototype'].includes(name)||array&&!/^\d+$/.test(name))invalid();
        const d=Object.getOwnPropertyDescriptor(v,name);if(!d||!d.enumerable||!('value'in d))invalid();visit(d!.value,depth+1);
      }
    }else if(v!==null&&typeof v!=='boolean')invalid();
  }
  visit(value,0);
}
function observed(m:ObservedMetricV1,n:number){
  if(m.knownObservations+m.missingObservations!==n||
    m.knownObservations===0&&(m.knownSubtotal!==null||m.observedValue!==null)||
    m.missingObservations!==0&&m.observedValue!==null||
    m.missingObservations===0&&m.observedValue!==m.knownSubtotal)invalid();
}
function verifyUsage(u:UsageV1){
  for(const m of Object.values(u.tokens))observed(m,u.observations);
  for(const [key,m] of Object.entries(u.money))if(key!=='currency')observed(m as ObservedMetricV1,u.observations);
  const t=u.tokens;
  const components=[t.uncachedInput,t.outputIncludingReasoning,t.cacheRead,t.cacheWrite];
  if(components.every(x=>x.observedValue!==null)){
    const total=components.reduce((s,x)=>s+x.observedValue!,0);
    if(t.totalExcludingDoubleCount.observedValue!==(Number.isSafeInteger(total)?total:null))invalid();
  }
  if(t.reasoningIncludedInOutput.observedValue!==null&&t.outputIncludingReasoning.observedValue!==null&&
    t.reasoningIncludedInOutput.observedValue>t.outputIncludingReasoning.observedValue)invalid();
}
const toDecimal=(m:ObservedMetricV1)=>({knownSubtotal:m.knownSubtotal===null?null:String(m.knownSubtotal),
  observedValue:m.observedValue===null?null:String(m.observedValue),knownObservations:m.knownObservations,missingObservations:m.missingObservations});
function projectUsage(u:UsageV1){
  verifyUsage(u);
  return {observations:u.observations,tokens:u.tokens,money:{currency:'USD' as const,
    estimatedCost:toDecimal(u.money.estimatedCost),listPrice:toDecimal(u.money.listPrice),
    balanceCharge:toDecimal(u.money.balanceCharge),allowanceConsumption:toDecimal(u.money.allowanceConsumption)}};
}
function projectStream(s:z.infer<typeof streamSchema>){
  if(new Set(s.byModel.map(m=>m.model)).size!==s.byModel.length||s.byModel.reduce((n,m)=>n+m.usage.observations,0)>s.observations)invalid();
  return {id:s.id,...projectUsage(s),byModel:s.byModel.map(m=>({model:m.model,usage:projectUsage(m.usage)}))};
}
export function metricSourceKey(source:unknown):string{
  const s=parse(sourceSchema,source);
  return hash({source:s});
}
function timing(t:z.infer<typeof taskSchema>){
  if(t.durationMs!==null&&(t.startedAt===null||t.finishedAt===null||Date.parse(t.finishedAt)-Date.parse(t.startedAt)!==t.durationMs))invalid();
  if((t.usageCoverage==='none')!==(t.streams.length===0)||new Set(t.streams.map(s=>s.id)).size!==t.streams.length)invalid();
}
export function projectTaskMetricsImport(
  input:MetricsImportV1,instanceId:string,bindingsInput:readonly unknown[],asOf:string,
):{drafts:UsageSnapshotDraftV1[];presence:MetricsPresenceV1}{
  boundedLegacy(input);
  const report=parse(importSchema,input),instance=parse(id('SOURCE'),instanceId);
  if(bindingsInput.length>10_000)return invalid();
  const bindings=bindingsInput.map(b=>parse(taskBindingSchema,b));
  if(bindings.length>10_000||new Set(bindings.map(b=>b.sourceKey)).size!==bindings.length)invalid();
  const byKey=new Map(bindings.map(b=>[b.sourceKey,b]));
  const keys=new Set<string>(),drafts:UsageSnapshotDraftV1[]=[];
  for(const t of report.tasks){
    timing(t);
    const key=metricSourceKey({adapter:report.adapter,instanceId:instance,sourceObservationId:t.taskId});
    if(keys.has(key))invalid();keys.add(key);
    const binding=byKey.get(key)??{scope:'unlinked' as const,sourceKey:key};
    const streams=t.streams.map(projectStream);
    // Source v1 explicitly treats native estimated zero as ambiguous. No
    // correction/inference: reject an input that violates that contract.
    if(report.adapter.id==='myopencode-events'&&streams.some(s=>s.id==='native'&&(s.money.estimatedCost.observedValue==='0'||s.money.estimatedCost.knownSubtotal==='0')))invalid();
    drafts.push(parse(draftSchema,{schemaVersion:1,source:{adapter:report.adapter,instanceId:instance,key},binding,
      scopeSemantics:'aggregate-only',sourceOutcome:t.outcome,startedAt:t.startedAt,finishedAt:t.finishedAt,
      durationMs:t.durationMs,coverage:t.usageCoverage,omittedEvents:report.omittedEvents,streams}));
  }
  const presence=parse(batchSchema,{schemaVersion:1,adapter:report.adapter,instanceId:instance,asOf,sourceKeys:[...keys].sort(),omittedEvents:report.omittedEvents});
  for(const draft of drafts)authorizedDrafts.add(draft);
  return freeze({drafts,presence});
}

const explicitSourceSchema=sourceSchema.extend({observedScope:z.enum(['attempt','actor']),startedAt:utc.nullable(),finishedAt:utc.nullable(),
  durationMs:safe.nullable(),outcome,streams:z.array(streamSchema).min(1).max(32)});
export function projectExplicitUsage(input:unknown,localBinding:unknown,execution:ExecutionStateV1):UsageSnapshotDraftV1{
  boundedLegacy(input);
  const r=parse(explicitSourceSchema,input),b=parse(explicitBindingSchema,localBinding);
  const key=metricSourceKey({adapter:r.adapter,instanceId:r.instanceId,sourceObservationId:r.sourceObservationId});
  if(b.sourceKey!==key||b.scope!==r.observedScope||r.adapter.id==='myopencode-events'||b.taskId!==execution.binding.taskId||
    b.projectId!==execution.binding.projectId||new Set(r.streams.map(s=>s.id)).size!==r.streams.length)return invalid();
  // Task aggregates from #13 cannot be promoted to run/actor scopes.
  const a=execution.attempts.find(a=>a.runId===b.runId&&a.number===b.attempt);
  if(!a||a.planDigest!==b.planDigest||b.planDigest!==execution.binding.planDigest||b.specDigest!==execution.binding.specDigest||
    b.policyDigest!==execution.binding.policyDigest||!a.dispatchedAt||
    (r.startedAt!==null&&r.startedAt<a.dispatchedAt)||(r.finishedAt!==null&&r.finishedAt>b.confirmedAt)||
    (r.durationMs!==null&&(r.startedAt===null||r.finishedAt===null||Date.parse(r.finishedAt)-Date.parse(r.startedAt)!==r.durationMs)))return invalid();
  if(b.scope==='actor'){
    const owner=b.phase==='implement'?a.implementerActorId:b.phase==='validate'?a.validationActorId:b.phase==='audit'?a.auditActorId:null;
    if(!owner||owner!==b.actorId)return invalid();
  }
  const draft=freeze(parse(draftSchema,{schemaVersion:1,source:{adapter:r.adapter,instanceId:r.instanceId,key},binding:b,
    scopeSemantics:'explicit-scope-snapshot',sourceOutcome:r.outcome,startedAt:r.startedAt,finishedAt:r.finishedAt,
    durationMs:r.durationMs,coverage:'partial',omittedEvents:null,streams:r.streams.map(projectStream)}));
  authorizedDrafts.add(draft);return draft;
}
function validateProjected(d:UsageSnapshotDraftV1){
  if(d.source.adapter.id==='myopencode-events'&&(d.scopeSemantics!=='aggregate-only'||
    d.streams.some(s=>s.id==='native'&&(s.money.estimatedCost.knownSubtotal==='0'||s.money.estimatedCost.observedValue==='0'))))return invalid();
  if(d.binding.sourceKey!==d.source.key||d.scopeSemantics==='aggregate-only'&&!['task','unlinked'].includes(d.binding.scope)||
    d.scopeSemantics==='explicit-scope-snapshot'&&!['attempt','actor'].includes(d.binding.scope)||
    (d.coverage==='none')!==(d.streams.length===0)||new Set(d.streams.map(s=>s.id)).size!==d.streams.length)return invalid();
  if(d.durationMs!==null&&(d.startedAt===null||d.finishedAt===null||Date.parse(d.finishedAt)-Date.parse(d.startedAt)!==d.durationMs))return invalid();
  const restore=(u:z.infer<typeof projectedUsageSchema>):UsageV1=>{
    const convert=(m:z.infer<typeof decimalMetric>):ObservedMetricV1=>({...m,knownSubtotal:m.knownSubtotal===null?null:Number(m.knownSubtotal),observedValue:m.observedValue===null?null:Number(m.observedValue)});
    return {observations:u.observations,tokens:u.tokens,money:{currency:'USD',estimatedCost:convert(u.money.estimatedCost),
      listPrice:convert(u.money.listPrice),balanceCharge:convert(u.money.balanceCharge),allowanceConsumption:convert(u.money.allowanceConsumption)}};
  };
  for(const s of d.streams){
    verifyUsage(restore(s));
    if(new Set(s.byModel.map(m=>m.model)).size!==s.byModel.length||s.byModel.reduce((n,m)=>n+m.usage.observations,0)>s.observations)return invalid();
    for(const m of s.byModel)verifyUsage(restore(m.usage));
  }
}
function calculateSnapshot(input:unknown,revision:number,previousDigest:string|null,asOf:string):UsageSnapshotRefV1{
  const draft=parse(draftSchema,canonicalCopy(input));validateProjected(draft);
  if((revision===1)!==(previousDigest===null))return invalid();
  const payload={...draft,revision,previousDigest,asOf,payloadDigest:hash(draft)};
  return freeze(parse(sealedSchema,{...payload,snapshotDigest:hash(payload)}));
}
export function sealUsageSnapshot(input:UsageSnapshotDraftV1,revision:number,previousDigest:string|null,asOf:string):UsageSnapshotRefV1{
  if(!authorizedDrafts.has(input))return invalid();
  const result=calculateSnapshot(input,revision,previousDigest,asOf);
  sealedSnapshots.add(result);return result;
}
function validateSnapshot(input:unknown):UsageSnapshotRefV1{
  const s=parse(sealedSchema,canonicalCopy(input));
  const {revision,previousDigest,asOf,payloadDigest,snapshotDigest,...draft}=s;
  const checked=calculateSnapshot(draft,revision,previousDigest,asOf);
  if(checked.payloadDigest!==payloadDigest||checked.snapshotDigest!==snapshotDigest)return invalid();
  return s;
}
function bindingCompatible(old:UsageSnapshotRefV1,next:UsageSnapshotRefV1):boolean{
  return same(old.binding,next.binding)||(old.binding.scope==='unlinked'&&next.binding.scope==='task'&&
    next.scopeSemantics==='aggregate-only'&&old.source.key===next.source.key);
}
function validatedHistory(input:readonly unknown[]){
  if(input.length>4096)return invalid();
  const history=input.map(validateSnapshot),latest=new Map<string,UsageSnapshotRefV1>();
  for(const s of history){
    const prev=latest.get(s.source.key);
    if(s.revision!==(prev?.revision??0)+1||s.previousDigest!==(prev?.snapshotDigest??null)||
      prev&&(s.asOf<prev.asOf||!bindingCompatible(prev,s)||!same(s.source,prev.source)))return invalid();
    latest.set(s.source.key,s);
  }
  return {history,latest};
}
export function reconcileUsageSnapshots(historyInput:readonly unknown[],incomingInput:UsageSnapshotRefV1):UsageSnapshotRefV1[]{
  if(!sealedSnapshots.has(incomingInput))return invalid();
  const {history,latest}=validatedHistory(historyInput),incoming=validateSnapshot(incomingInput);
  const old=history.find(s=>s.source.key===incoming.source.key&&s.revision===incoming.revision);
  if(old){if(old.snapshotDigest!==incoming.snapshotDigest)return invalid();return freeze(history);}
  if(history.length>=4096)return invalid();
  const prev=latest.get(incoming.source.key);
  if(incoming.revision!==(prev?.revision??0)+1||incoming.previousDigest!==(prev?.snapshotDigest??null)||
    prev&&(incoming.asOf<prev.asOf||!bindingCompatible(prev,incoming)||!same(incoming.source,prev.source)))return invalid();
  // Identical content under a new revision still replaces the view, never
  // accumulates usage; timestamps remain observations, not work inference.
  return freeze([...history,incoming]);
}
export function metricsView(historyInput:readonly unknown[],presenceInput:readonly unknown[]=[],conflictingSourceKeys:readonly string[]=[]){
  const {history}=validatedHistory(historyInput);
  if(presenceInput.length>1024||conflictingSourceKeys.length>4096)return invalid();
  const presence=presenceInput.map(p=>{boundedLegacy(p);return parse(batchSchema,p);});
  for(const key of conflictingSourceKeys)parse(digest,key);
  const groups=new Map<string,UsageSnapshotRefV1[]>();
  for(const s of history){const group=groups.get(s.source.key)??[];group.push(s);groups.set(s.source.key,group);}
  const rows=[...groups].sort(([a],[b])=>a.localeCompare(b)).map(([key,group])=>{
    const last=group.at(-1)!;
    const batches=presence.filter(b=>same(b.adapter,last.source.adapter)&&b.instanceId===last.source.instanceId&&b.asOf>=last.asOf)
      .sort((a,b)=>a.asOf.localeCompare(b.asOf));
    const batch=batches.at(-1),latestBatches=batches.filter(b=>b.asOf===batch?.asOf);
    const missingTask=!!batch&&!batch.sourceKeys.includes(key);
    // Compare membership for this key, not unrelated source IDs or timestamps.
    const conflicted=conflictingSourceKeys.includes(key)||new Set(latestBatches.map(b=>b.sourceKeys.includes(key))).size>1;
    const streams=new Map<string,{stream:z.infer<typeof projectedStreamSchema>;revision:number;asOf:string;binding:UsageSnapshotRefV1['binding']}>();
    for(const s of group)for(const stream of s.streams)streams.set(stream.id,{stream,revision:s.revision,asOf:s.asOf,binding:s.binding});
    return {source:last.source,binding:last.binding,scopeSemantics:last.scopeSemantics,sourceOutcome:last.sourceOutcome,
      latestRevision:last.revision,latestAsOf:last.asOf,attributed:last.binding.scope!=='unlinked',coverage:conflicted||missingTask?'partial':last.coverage,
      missingTask,conflicted,startedAt:last.startedAt,finishedAt:last.finishedAt,durationMs:last.durationMs,
      streams:[...streams.values()].map(s=>({...s,state:conflicted?'conflict':missingTask||s.revision!==last.revision?'stale':'current',
        linkedCurrent:!conflicted&&!missingTask&&s.revision===last.revision&&s.binding.scope!=='unlinked',
        modelObservations:s.stream.byModel.reduce((n,m)=>n+m.usage.observations,0)}))};
  });
  return freeze({schemaVersion:1,coverage:'observed-only',rows,attribution:'explicit-only',crossStreamTotal:null,
    overlappingScopeTotal:null,ledgerEnforced:false});
}
