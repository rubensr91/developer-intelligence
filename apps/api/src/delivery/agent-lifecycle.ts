import { z } from 'zod';
import { canonicalDeliveryJson, deliveryDigest } from './snapshots';

// Storage/transport independent, closed metadata-only stream. A future adapter
// must establish its own version/capabilities before choosing this binding.
const id = (prefix:string) => z.string().regex(new RegExp(`^${prefix}-[A-Z0-9][A-Z0-9_-]{0,62}$`));
const utc = z.string().refine(value=>/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString()===value);
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const sequence = count.min(1);
const lifecycle = z.enum(['running','completed','failed','interrupted']);
const stepOutcome = z.enum(['succeeded','failed','cancelled','unknown']);
const toolOutcome = z.enum(['succeeded','failed','denied','cancelled','unknown']);
const capability = z.enum(['lifecycle','steps','tools','retries','compaction','usage']);
const stream = z.strictObject({adapter:z.enum(['opencode','codex','acp','fixture']),adapterVersion:z.string().regex(/^\d{1,6}(?:\.\d{1,6}){0,3}$/),
  mode:z.enum(['external','fixture']),instanceId:id('INSTANCE'),sessionId:id('SESSION'),executionId:id('EXECUTION')})
  .refine(v=>v.adapter!=='fixture'||v.mode==='fixture');
export const LifecycleConfigurationSchema = z.strictObject({stream,capabilities:z.array(capability).min(1).max(6)
  .refine(values=>values.includes('lifecycle')&&new Set(values).size===values.length)});
const usage = z.strictObject({inputTokens:count.optional(),outputTokens:count.optional(),reasoningTokens:count.optional(),
  cacheReadTokens:count.optional(),cacheWriteTokens:count.optional(),reportedCostMicroUsd:count.optional()})
  .refine(v=>Object.values(v).length>0&&Object.values(v).every(n=>n!==undefined));
const eventData = z.discriminatedUnion('kind',[
  z.strictObject({kind:z.literal('execution-started')}),z.strictObject({kind:z.literal('execution-completed')}),
  z.strictObject({kind:z.literal('execution-failed')}),z.strictObject({kind:z.literal('execution-interrupted')}),
  z.strictObject({kind:z.literal('step-finished'),outcome:stepOutcome}),z.strictObject({kind:z.literal('tool-finished'),outcome:toolOutcome}),
  z.strictObject({kind:z.literal('retry-observed')}),z.strictObject({kind:z.literal('compaction-observed')}),
  z.strictObject({kind:z.literal('usage-observed'),cumulative:usage})
]);
export const LifecycleEventSchema = z.strictObject({schemaVersion:z.literal(1),stream,sequence,observedAt:utc,event:eventData});
export const LifecycleReconciliationSchema = z.strictObject({schemaVersion:z.literal(1),stream,cursor:count,observedAt:utc,
  state:lifecycle,cumulative:usage.optional()}).refine(v=>!Object.hasOwn(v,'cumulative')||v.cumulative!==undefined);
export type LifecycleEvent = z.infer<typeof LifecycleEventSchema>;
export type LifecycleReconciliation = z.infer<typeof LifecycleReconciliationSchema>;
export type LifecycleConfiguration = z.infer<typeof LifecycleConfigurationSchema>;
type Lifecycle = z.infer<typeof lifecycle>;
type Usage = z.infer<typeof usage>;
export type LifecycleCapability = z.infer<typeof capability>;
type Latest<T> = {value:T;sequence:number;observedAt:string};
const usageKeys = ['inputTokens','outputTokens','reasoningTokens','cacheReadTokens','cacheWriteTokens','reportedCostMicroUsd'] as const;
type UsageKey = typeof usageKeys[number];
const eventCapabilities:Record<LifecycleEvent['event']['kind'],LifecycleCapability> = {'execution-started':'lifecycle','execution-completed':'lifecycle',
  'execution-failed':'lifecycle','execution-interrupted':'lifecycle','step-finished':'steps','tool-finished':'tools',
  'retry-observed':'retries','compaction-observed':'compaction','usage-observed':'usage'};
export function lifecycleEventCapability(event:LifecycleEvent['event']):LifecycleCapability {return eventCapabilities[event.kind];}
const same = (a:unknown,b:unknown) => canonicalDeliveryJson(a)===canonicalDeliveryJson(b);
const evidenceDigest = (event:LifecycleEvent) => deliveryDigest('evidence',{lifecycleEvent:event});
const reconciliationDigest = (snapshot:LifecycleReconciliation) => deliveryDigest('evidence',{lifecycleReconciliation:snapshot});
const lossReason = z.enum(['disconnect','overflow','incomplete-frame']);
type Loss = z.infer<typeof lossReason>|'invalid-event'|'identity-mismatch'|'unsupported-kind'|'sequence-gap'|'replay-conflict'|
  'time-regression'|'transition-conflict'|'usage-regression'|'counter-overflow'|'invalid-reconciliation';
export const LIFECYCLE_RETAINED_EVENTS = 64;

// Deterministic memory-only projector for exactly one registered stream. Counts
// are lower bounds on events actually observed, never inferred engine totals.
// Loss disables new event acceptance until authoritative snapshot reconciliation.
export class AgentLifecycleProjection {
  private readonly config:LifecycleConfiguration;
  private cursor = 0;
  private acceptedAt:string|null = null;
  private highWater = 0;
  private highWaterAt:string|null = null;
  private current:'unobserved'|'observed'|'unknown' = 'unobserved';
  private coverage:'none'|'contiguous'|'partial' = 'none';
  private loss:Loss|null = null;
  private lastReported:Latest<Lifecycle>|null = null;
  private lastSnapshot:{cursor:number;observedAt:string;digest:string}|null = null;
  private readonly retained:Array<{digest:string;value:LifecycleEvent}> = [];
  private observedEventCount = 0;
  private readonly totals = {steps:{succeeded:0,failed:0,cancelled:0,unknown:0},tools:{succeeded:0,failed:0,denied:0,cancelled:0,unknown:0},
    retries:0,compactions:0};
  private readonly usage:Record<UsageKey,Latest<number>|null> = {inputTokens:null,outputTokens:null,reasoningTokens:null,
    cacheReadTokens:null,cacheWriteTokens:null,reportedCostMicroUsd:null};
  constructor(value:unknown) {
    const parsed = LifecycleConfigurationSchema.safeParse(value);
    if (!parsed.success) throw new Error('Invalid lifecycle projection binding');
    this.config = parsed.data;
  }
  private lose(reason:Loss) {
    this.current = 'unknown'; this.coverage = 'partial'; this.loss = reason;
    return 'reconciliation-required' as const;
  }
  markLoss(reason:unknown) {
    const parsed = lossReason.safeParse(reason);
    return this.lose(parsed.success?parsed.data:'invalid-event');
  }
  private noteHighWater(seq:number,at:string) {
    this.highWater = Math.max(this.highWater,seq);
    if (this.highWaterAt===null || at>this.highWaterAt) this.highWaterAt=at;
  }
  private usageValid(sample:Usage) {
    return usageKeys.every(k=>sample[k]===undefined || this.usage[k]===null || sample[k]!>=this.usage[k]!.value);
  }
  private recordUsage(sample:Usage,seq:number,at:string) {
    for (const k of usageKeys) if (sample[k]!==undefined) this.usage[k]={value:sample[k]!,sequence:seq,observedAt:at};
  }
  private report(state:Lifecycle,seq:number,at:string) { this.lastReported={value:state,sequence:seq,observedAt:at}; }
  ingest(input:unknown) {
    const parsed = LifecycleEventSchema.safeParse(input);
    if (!parsed.success) return this.lose('invalid-event');
    const item = parsed.data;
    if (!same(item.stream,this.config.stream)) return this.lose('identity-mismatch');
    this.noteHighWater(item.sequence,item.observedAt);
    if (!this.config.capabilities.includes(lifecycleEventCapability(item.event))) return this.lose('unsupported-kind');
    // Identical retained replays are harmless even when lost, but cannot
    // establish reconnection. Evicted/unknown older entries are not trusted.
    if (item.sequence<=this.cursor) {
      const prior = this.retained.find(r=>r.value.sequence===item.sequence);
      if (prior?.digest===evidenceDigest(item)) return 'duplicate' as const;
      return this.lose('replay-conflict');
    }
    if (this.current==='unknown') return 'reconciliation-required' as const;
    if (item.sequence!==this.cursor+1) return this.lose('sequence-gap');
    if (this.acceptedAt!==null && item.observedAt<this.acceptedAt) return this.lose('time-regression');
    const event = item.event, state = this.lastReported?.value;
    if (event.kind==='execution-started' ? state!==undefined : event.kind==='usage-observed' ? state===undefined : state!=='running')
      return this.lose('transition-conflict');
    if (event.kind==='usage-observed' && !this.usageValid(event.cumulative)) return this.lose('usage-regression');
    if (this.observedEventCount===Number.MAX_SAFE_INTEGER ||
      event.kind==='step-finished' && this.totals.steps[event.outcome]===Number.MAX_SAFE_INTEGER ||
      event.kind==='tool-finished' && this.totals.tools[event.outcome]===Number.MAX_SAFE_INTEGER ||
      event.kind==='retry-observed' && this.totals.retries===Number.MAX_SAFE_INTEGER ||
      event.kind==='compaction-observed' && this.totals.compactions===Number.MAX_SAFE_INTEGER) return this.lose('counter-overflow');
    switch(event.kind) {
      case 'execution-started':this.report('running',item.sequence,item.observedAt);break;
      case 'execution-completed':this.report('completed',item.sequence,item.observedAt);break;
      case 'execution-failed':this.report('failed',item.sequence,item.observedAt);break;
      case 'execution-interrupted':this.report('interrupted',item.sequence,item.observedAt);break;
      case 'step-finished':this.totals.steps[event.outcome]++;break;
      case 'tool-finished':this.totals.tools[event.outcome]++;break;
      case 'retry-observed':this.totals.retries++;break;
      case 'compaction-observed':this.totals.compactions++;break;
      case 'usage-observed':this.recordUsage(event.cumulative,item.sequence,item.observedAt);break;
    }
    this.cursor=item.sequence;this.acceptedAt=item.observedAt;this.current='observed';
    if(this.coverage==='none')this.coverage='contiguous';
    this.observedEventCount++;
    this.retained.push({digest:evidenceDigest(item),value:item});
    if(this.retained.length>LIFECYCLE_RETAINED_EVENTS)this.retained.shift();
    return 'applied' as const;
  }
  reconcile(input:unknown) {
    const parsed = LifecycleReconciliationSchema.safeParse(input);
    if (!parsed.success) return this.lose('invalid-reconciliation');
    const snapshot = parsed.data;
    if (!same(snapshot.stream,this.config.stream)) return this.lose('identity-mismatch');
    if (snapshot.cumulative && !this.config.capabilities.includes('usage')) return this.lose('unsupported-kind');
    const digest = reconciliationDigest(snapshot);
    if (this.lastSnapshot?.digest===digest) return 'duplicate' as const;
    this.noteHighWater(snapshot.cursor,snapshot.observedAt);
    // A snapshot must cover all observed gaps and have new evidence if the
    // cursor did not move. An old cached snapshot cannot prove reconnection.
    if (snapshot.cursor<this.highWater || this.highWaterAt!==null && snapshot.observedAt<this.highWaterAt ||
      this.current==='unknown' && snapshot.cursor===this.cursor && this.acceptedAt!==null && snapshot.observedAt<=this.acceptedAt ||
      this.lastSnapshot?.cursor===snapshot.cursor && this.lastSnapshot.observedAt===snapshot.observedAt)
      return this.lose('invalid-reconciliation');
    const state = this.lastReported?.value;
    if (state!==undefined && state!==snapshot.state && (state!=='running'||snapshot.cursor===this.cursor))
      return this.lose('transition-conflict');
    if (snapshot.cumulative && !this.usageValid(snapshot.cumulative)) return this.lose('usage-regression');
    // Snapshot evidence can establish current state, but it does not fabricate
    // event history or repair historical completeness/counters across a gap.
    if (snapshot.cursor!==this.cursor || this.coverage==='none') this.coverage='partial';
    this.noteHighWater(snapshot.cursor,snapshot.observedAt);
    this.cursor=snapshot.cursor;this.acceptedAt=snapshot.observedAt;this.current='observed';this.loss=null;
    this.report(snapshot.state,snapshot.cursor,snapshot.observedAt);
    if (snapshot.cumulative) this.recordUsage(snapshot.cumulative,snapshot.cursor,snapshot.observedAt);
    this.lastSnapshot={cursor:snapshot.cursor,observedAt:snapshot.observedAt,digest};
    return 'reconciled' as const;
  }
  snapshot() {
    return structuredClone({schemaVersion:1,stream:this.config.stream,declaredCapabilities:this.config.capabilities,
      readOnly:true,executionAuthorized:false,taskBinding:null,observation:this.current,historyCoverage:this.coverage,
      reconciliationRequired:this.current==='unknown',loss:this.loss,cursor:this.cursor,highestSeenCursor:this.highWater,
      observedAt:this.acceptedAt,lastReportedLifecycle:this.lastReported,
      effectiveLifecycle:this.current==='observed'?this.lastReported?.value??'unknown':'unknown',
      observedEventCount:this.observedEventCount,omittedRetainedEvents:this.observedEventCount-this.retained.length,
      counts:this.totals,cumulativeUsage:this.usage,events:this.retained.map(r=>r.value)});
  }
}
