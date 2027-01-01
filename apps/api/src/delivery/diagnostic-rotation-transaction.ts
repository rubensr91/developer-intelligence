import { createHash } from 'node:crypto';
import { z } from 'zod';
import { parseRelayBinding, parseRelayEnvelope, type RelayBindingV1 } from './relay';
import { canonicalDeliveryJson, decodeDeliveryJson, deliveryDigest } from './snapshots';
import { CAPACITY_JOURNAL_CANDIDATE as capacity, encodeCapacityJournal } from './diagnostic-capacity-journal';
import { baseCapacitySelectionDigest } from './diagnostic-capacity-selection';

const MAX_EPOCHS=8; // Bounded planning evidence, not a new posting allowance.
const MAX_RECORDS=MAX_EPOCHS*4;
const hash=z.string().regex(/^[a-f0-9]{64}$/);
const msg=z.string().regex(/^MSG-[A-Z0-9_-]{1,59}$/);
const utc=z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  .refine(v=>Number.isFinite(Date.parse(v))&&new Date(Date.parse(v)).toISOString()===v);
const providerId=z.string().regex(/^[1-9][0-9]{0,20}$/);
const rawJournal=z.string().min(1).max(16384);
const binding=z.unknown().transform(parseRelayBinding);
const reservation=z.strictObject({id:msg,digest:hash});
const uniqueReservations=(a:Array<{id:string}>)=>new Set(a.map(r=>r.id)).size===a.length;
const journalBase={bindingDigest:hash,lastFingerprint:hash.nullable(),lastPostAt:utc.nullable(),
  posts:z.number().int().min(0).max(100),requests:z.array(reservation).max(100)};
const legacyJournalSchema=z.strictObject({schemaVersion:z.literal(1),...journalBase})
  .refine(j=>j.requests.length<=j.posts&&uniqueReservations(j.requests));
const activatedJournalSchema=z.strictObject({
  schemaVersion:z.literal(2),mode:z.literal('activated-diagnostic-journal'),...journalBase,
  ancestors:z.array(reservation).max(100),
}).refine(j=>j.requests.length<=j.posts&&uniqueReservations(j.requests)&&
  uniqueReservations(j.ancestors)&&!j.ancestors.some(a=>j.requests.some(r=>r.id===a.id)));
const journalSchema=z.discriminatedUnion('schemaVersion',[legacyJournalSchema,activatedJournalSchema]);
const planSchema=z.strictObject({
  schemaVersion:z.literal(1),mode:z.literal('offline-first-rotation-plan'),planDigest:hash,
  priorJournalSha256:hash,priorConfigSha256:hash,nextConfigSha256:hash,priorBindingDigest:hash,nextBindingDigest:hash,
  priorPosts:z.number().int().min(1).max(100),priorReservedRequests:z.number().int().min(0).max(100),
  priorJournalRetained:z.literal(true),providerVerified:z.literal(false),executionAuthorized:z.literal(false),externalNetworkUsed:z.literal(false),
});
const provider=z.strictObject({
  repository:z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/),
  appId:providerId,appSlug:z.string().regex(/^[a-z0-9-]{1,100}$/),installationId:providerId,
});
const intent=z.strictObject({
  kind:z.literal('intent'),observedAt:utc,operatorConsentDigest:hash,provider,plan:planSchema,
  priorBinding:binding,nextBinding:binding,priorJournalRaw:rawJournal,
});
const evidence={observedAt:utc,intentDigest:hash,evidenceDigest:hash,priorJournalSha256:hash};
const retirement=z.strictObject({
  kind:z.literal('retirement-evidence'),...evidence,
  declaration:z.literal('operator-reported-source-retired-and-restart-blocked'),
});
const destination=z.strictObject({
  kind:z.literal('destination-evidence'),...evidence,
  declaration:z.literal('operator-reported-target-staged-not-started'),
  nextConfigSha256:hash,nextJournalRaw:rawJournal,
});
const reconcile=z.strictObject({
  kind:z.literal('reconciliation-evidence'),...evidence,
  declaration:z.literal('operator-reported-retention-and-target-review'),
  nextConfigSha256:hash,nextJournalSha256:hash,
});
const eventSchema=z.discriminatedUnion('kind',[intent,retirement,destination,reconcile]);
const recordSchema=z.strictObject({
  schemaVersion:z.literal(1),sequence:z.number().int().min(1).max(MAX_RECORDS),previousDigest:hash.nullable(),
  event:eventSchema,recordDigest:hash,
});
type Intent=z.infer<typeof intent>;
type RecordV1=z.infer<typeof recordSchema>;
type Journal=z.infer<typeof journalSchema>;
const invalid=():never=>{throw new Error('Invalid diagnostic rotation transaction');};
const bytesDigest=(v:string)=>createHash('sha256').update(v,'utf8').digest('hex');
const bindingDigest=(v:RelayBindingV1)=>bytesDigest(JSON.stringify(parseRelayBinding(v)));
const copy=(v:unknown)=>decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(v),'utf8'));
const same=(a:unknown,b:unknown)=>canonicalDeliveryJson(a)===canonicalDeliveryJson(b);
const recordDigest=(r:Omit<RecordV1,'recordDigest'>)=>deliveryDigest('evidence',{diagnosticRotationRecord:r});
function parseJournal(raw:string,b:RelayBindingV1):Journal{
  const bytes=Buffer.from(raw,'utf8');
  if(bytes.length>16384||bytes.toString('utf8')!==raw)return invalid();
  const j=journalSchema.parse(decodeDeliveryJson(bytes));
  if(j.bindingDigest!==bindingDigest(b))return invalid();
  return j;
}
function samePrincipal(a:RelayBindingV1,b:RelayBindingV1){
  return a.repositoryId===b.repositoryId&&a.dotPrincipalId===b.dotPrincipalId&&a.agentPrincipalId===b.agentPrincipalId&&
    a.sessionId===b.sessionId&&a.taskId===b.taskId&&a.runId===b.runId&&a.attempt===b.attempt;
}

type State='empty'|'intent-recorded'|'retirement-declared'|'destination-declared'|'reconciliation-declared';
interface Epoch{intent:Intent;digest:string;prior:Journal;nextJournalSha256:string|null;nextJournalVersion:1|2|null;state:State;}
type AncestralGuarantee='none'|'legacy-v1-unspecified'|'activated-v2-exact';
interface LatestIntentProvider{
  repository:string;appId:string;appSlug:string;installationId:string;
}
interface LatestIntentBinding{
  planDigest:string;operatorConsentDigest:string;provider:LatestIntentProvider;
  priorConfigSha256:string;nextConfigSha256:string;
  priorBindingDigest:string;nextBindingDigest:string;priorJournalSha256:string;
  nextJournalSha256:string|null;
}
interface Recovery{
  schemaVersion:1;state:State;head:string|null;epochs:number;retainedRequests:number;lastPriorPostAt:string|null;
  priorJournalVersion:1|2|null;nextJournalVersion:1|2|null;ancestralGuarantee:AncestralGuarantee;
  latestIntent:LatestIntentBinding|null;
  requiredReview:'explicit-intent'|'verify-source-retirement'|'verify-destination-staging'|'reconcile-retained-evidence'|'independent-activation-gates';
  evidence:'caller-declared-unverified';providerVerified:false;retirementVerified:false;executionAuthorized:false;
  automaticReplay:false;automaticActivation:false;
}
function derive(records:readonly unknown[],pinnedHead:unknown){
  if(!Array.isArray(records)||records.length>MAX_RECORDS)return invalid();
  // Re-copy through bounded canonical JSON: rejects accessors/aliases without
  // reading getters. Other caller-owned JS inputs are outside the text boundary.
  const list=z.array(recordSchema).max(MAX_RECORDS).parse(copy(records));
  const expected=hash.nullable().parse(pinnedHead);
  let head:string|null=null,previousTime:string|null=null;
  const epochs:Epoch[]=[];
  const requestIds=new Set<string>(),ancestors:Array<{id:string;digest:string}>=[];
  const mailboxes=new Set<string>(),prs=new Set<number>(),plans=new Set<string>(),configs=new Set<string>(),evidenceIds=new Set<string>();
  for(const [i,r] of list.entries()){
    const {recordDigest:actual,...content}=r;
    if(r.sequence!==i+1||r.previousDigest!==head||recordDigest(content)!==actual||
      (previousTime!==null&&r.event.observedAt<=previousTime))return invalid();
    head=actual;previousTime=r.event.observedAt;
    const event=r.event,priorEpoch=epochs.at(-1);
    if(event.kind==='intent'){
      if(epochs.length>=MAX_EPOCHS||(priorEpoch&&priorEpoch.state!=='reconciliation-declared')||
        plans.has(event.plan.planDigest)||evidenceIds.has(event.operatorConsentDigest))return invalid();
      const p=event.plan,a=event.priorBinding,b=event.nextBinding,j=parseJournal(event.priorJournalRaw,a);
      if(j.schemaVersion===2&&!same(j.ancestors,ancestors))return invalid();
      if(!samePrincipal(a,b)||a.mailboxId===b.mailboxId||a.pullRequestNumber===b.pullRequestNumber||
        p.priorConfigSha256===p.nextConfigSha256||p.priorBindingDigest!==bindingDigest(a)||p.nextBindingDigest!==bindingDigest(b)||
        p.priorJournalSha256!==bytesDigest(event.priorJournalRaw)||p.priorPosts!==j.posts||p.priorReservedRequests!==j.requests.length||
        j.posts===0||j.lastPostAt===null||j.lastFingerprint===null||j.lastPostAt>event.observedAt)return invalid();
      if(priorEpoch){
        if(!same(priorEpoch.intent.nextBinding,a)||!same(priorEpoch.intent.provider,event.provider)||
          priorEpoch.intent.plan.nextConfigSha256!==p.priorConfigSha256||j.lastPostAt<=priorEpoch.prior.lastPostAt!)return invalid();
      }else{mailboxes.add(a.mailboxId);prs.add(a.pullRequestNumber);configs.add(p.priorConfigSha256);}
      if(mailboxes.has(b.mailboxId)||prs.has(b.pullRequestNumber)||configs.has(p.nextConfigSha256)||j.requests.some(r=>requestIds.has(r.id)))return invalid();
      for(const r of j.requests){requestIds.add(r.id);ancestors.push({id:r.id,digest:r.digest});}
      mailboxes.add(b.mailboxId);prs.add(b.pullRequestNumber);plans.add(p.planDigest);configs.add(p.nextConfigSha256);evidenceIds.add(event.operatorConsentDigest);
      epochs.push({intent:event,digest:actual,prior:j,nextJournalSha256:null,nextJournalVersion:null,state:'intent-recorded'});
      continue;
    }
    if(!priorEpoch||event.intentDigest!==priorEpoch.digest||
      event.priorJournalSha256!==priorEpoch.intent.plan.priorJournalSha256||evidenceIds.has(event.evidenceDigest))return invalid();
    evidenceIds.add(event.evidenceDigest);
    if(event.kind==='retirement-evidence'){
      if(priorEpoch.state!=='intent-recorded')return invalid();
      priorEpoch.state='retirement-declared';
    }else if(event.kind==='destination-evidence'){
      if(priorEpoch.state!=='retirement-declared'||event.nextConfigSha256!==priorEpoch.intent.plan.nextConfigSha256)return invalid();
      const next=parseJournal(event.nextJournalRaw,priorEpoch.intent.nextBinding);
      // An empty new mailbox is not a reset of replay or cooldown. Exact
      // inherited timestamp/fingerprint and ancestor reservations retained.
      if(next.posts!==0||next.requests.length!==0||next.lastPostAt!==priorEpoch.prior.lastPostAt||
        next.lastFingerprint!==priorEpoch.prior.lastFingerprint||
        (next.schemaVersion===2&&!same(next.ancestors,ancestors)))return invalid();
      priorEpoch.nextJournalSha256=bytesDigest(event.nextJournalRaw);
      priorEpoch.nextJournalVersion=next.schemaVersion;
      priorEpoch.state='destination-declared';
    }else{
      if(priorEpoch.state!=='destination-declared'||event.nextConfigSha256!==priorEpoch.intent.plan.nextConfigSha256||
        event.nextJournalSha256!==priorEpoch.nextJournalSha256)return invalid();
      priorEpoch.state='reconciliation-declared';
    }
  }
  // An externally retained, independently pinned head is mandatory. A valid
  // earlier prefix alone cannot prove completeness after an interrupted write.
  if(expected!==head)return invalid();
  const epoch=epochs.at(-1);
  const state=epoch?.state??'empty';
  const review:Record<State,Recovery['requiredReview']>={
    empty:'explicit-intent','intent-recorded':'verify-source-retirement','retirement-declared':'verify-destination-staging',
    'destination-declared':'reconcile-retained-evidence','reconciliation-declared':'independent-activation-gates',
  };
  const nextJournalVersion=epoch?.nextJournalVersion??null;
  const ancestralGuarantee:AncestralGuarantee=nextJournalVersion===2?'activated-v2-exact':
    nextJournalVersion===1?'legacy-v1-unspecified':'none';
  const latestIntent:LatestIntentBinding|null=epoch?{
    planDigest:epoch.intent.plan.planDigest,operatorConsentDigest:epoch.intent.operatorConsentDigest,
    provider:Object.freeze({...epoch.intent.provider}),
    priorConfigSha256:epoch.intent.plan.priorConfigSha256,nextConfigSha256:epoch.intent.plan.nextConfigSha256,
    priorBindingDigest:epoch.intent.plan.priorBindingDigest,nextBindingDigest:epoch.intent.plan.nextBindingDigest,
    priorJournalSha256:epoch.intent.plan.priorJournalSha256,nextJournalSha256:epoch.nextJournalSha256,
  }:null;
  const recovery:Recovery={schemaVersion:1,state,head,epochs:epochs.length,retainedRequests:requestIds.size,
    lastPriorPostAt:epoch?.prior.lastPostAt??null,priorJournalVersion:epoch?.prior.schemaVersion??null,
    nextJournalVersion,ancestralGuarantee,...(latestIntent?{latestIntent:Object.freeze(latestIntent)}:{latestIntent:null}),
    requiredReview:review[state],evidence:'caller-declared-unverified',
    providerVerified:false,retirementVerified:false,executionAuthorized:false,automaticReplay:false,automaticActivation:false};
  return {list,recovery,requestIds,epoch};
}

/** Observe a pinned, immutable transaction prefix only; never grant authority. */
export function inspectDiagnosticRotationTransaction(records:readonly unknown[],pinnedHead:unknown):Recovery{
  try{return Object.freeze(derive(records,pinnedHead).recovery);}catch{return invalid();}
}
/** Build the next exact canonical record for persistence by a future exclusive
 * durable writer. Caller must pin the resulting head independently only after
 * fsync; no disk writes, lock manipulation, or execution here. */
export function appendDiagnosticRotationRecord(records:readonly unknown[],pinnedHead:unknown,eventInput:unknown){
  try{
    const {list,recovery}=derive(records,pinnedHead);
    const event=eventSchema.parse(copy(eventInput));
    const content={schemaVersion:1 as const,sequence:list.length+1,previousDigest:recovery.head,event};
    const record={...content,recordDigest:recordDigest(content)};
    const next=derive([...list,record],record.recordDigest);
    return Object.freeze({recordJson:canonicalDeliveryJson(record),recordDigest:record.recordDigest,
      recovery:Object.freeze(next.recovery)});
  }catch{return invalid();}
}
/** No candidate can send; an ancestor reservation blocks this identity even
 * after a new mailbox changes the envelope digest. */
export function checkDiagnosticRotationTransactionRequest(records:readonly unknown[],pinnedHead:unknown,body:string){
  try{
    const {epoch,requestIds}=derive(records,pinnedHead);
    const m=parseRelayEnvelope(body);
    if(!epoch||m.kind!=='diagnostic-request'&&m.kind!=='agent-observation-request'&&m.kind!=='agent-pilot-request')return invalid();
    const b=epoch.intent.nextBinding;
    if(m.mailboxId!==b.mailboxId||m.sessionId!==b.sessionId||m.taskId!==b.taskId||m.runId!==b.runId||m.attempt!==b.attempt)return invalid();
    return Object.freeze({state:requestIds.has(m.messageId)?'blocked-ancestor-request':
      epoch.state==='reconciliation-declared'?'unverified-candidate':'blocked-unreconciled',
      providerVerified:false,executionAuthorized:false,automaticReplay:false});
  }catch{return invalid();}
}

// Separate caller-supplied migration source commitment. The old rotation
// head alone does not bind the mutable live journal. Do not generate a
// trusted source pin locally, infer history from a counter, or treat a
// previously restored pair of snapshots as a proof of freshness.
const migrationSourceSchema=z.strictObject({
  schemaVersion:z.literal(1),mode:z.literal('offline-capacity-migration-source'),
  lineage:z.enum(['initial-v1','activated-v2']),installationDigest:hash,
  rootBindingDigest:hash,currentBindingDigest:hash,
  historyHead:hash.nullable(),recordCount:z.number().int().min(0).max(MAX_RECORDS),liveSha256:hash,
});
const migrationDigest=(domain:string,value:unknown)=>bytesDigest(domain+'\n'+canonicalDeliveryJson(value));

/** Project an explicitly pinned legacy source into the V3 candidate codec.
 * The immutable chain AND live source must match a caller-supplied external
 * commitment. This is a read-only proposal; no authenticated pin read,
 * migration write, new chain anchor, send permission or replay.
 * Retain the original record inventory and raw live bytes separately, as
 * cited by the manifest. The candidate is not a valid empty V3 genesis.
 */
export function prepareDiagnosticCapacityMigration(records:readonly unknown[],bindingInput:unknown,
  liveInput:Uint8Array,sourceInput:unknown){
  try{
    const source=migrationSourceSchema.parse(copy(sourceInput)),currentBinding=parseRelayBinding(copy(bindingInput));
    if(!(liveInput instanceof Uint8Array)||liveInput.byteLength===0||liveInput.byteLength>16384||
      !Array.isArray(records)||records.length!==source.recordCount||bindingDigest(currentBinding)!==source.currentBindingDigest)return invalid();
    const raw=Buffer.from(liveInput),text=raw.toString('utf8');
    if(!Buffer.from(text,'utf8').equals(raw)||bytesDigest(text)!==source.liveSha256)return invalid();
    const live=parseJournal(text,currentBinding);
    const {list,recovery,epoch}=derive(records,source.historyHead);
    const intents=list.flatMap(r=>r.event.kind==='intent'?[r.event]:[]);
    const priorReservations:Array<{id:string;digest:string}>=[];
    const destinations=list.flatMap(r=>r.event.kind==='destination-evidence'?[r.event]:[]);
    const history=intents.map((event,index)=>{
      const prior=parseJournal(event.priorJournalRaw,event.priorBinding);
      // The pinned origin is explicitly V1. A previously staged V2
      // cannot subsequently lose its declared ancestry via a V1 downgrade.
      if(index===0&&prior.schemaVersion!==1)return invalid();
      if(index>0){
        const staged=parseJournal(destinations[index-1].nextJournalRaw,intents[index-1].nextBinding);
        if(staged.schemaVersion!==prior.schemaVersion)return invalid();
      }
      priorReservations.push(...prior.requests.map(({id,digest})=>({id,digest})));
      return Object.freeze({bindingDigest:prior.bindingDigest,journalSha256:event.plan.priorJournalSha256,
        posts:prior.posts,requests:prior.requests.length,lastPostAt:prior.lastPostAt,lastFingerprint:prior.lastFingerprint});
    });
    if((live.lastPostAt===null)!==(live.lastFingerprint===null)||(live.posts>0&&live.lastPostAt===null))return invalid();
    if(source.lineage==='initial-v1'){
      // Explicit origin only. Refuse V1 after rotation: a V1 live diary
      // does not independently account for inherited replay reservations.
      if(live.schemaVersion!==1||list.length!==0||source.historyHead!==null||
        source.rootBindingDigest!==source.currentBindingDigest||
        (live.posts===0&&live.lastPostAt!==null))return invalid();
    }else{
      if(live.schemaVersion!==2||!epoch||recovery.state!=='reconciliation-declared'||
        recovery.ancestralGuarantee!=='activated-v2-exact'||intents.length===0||
        bindingDigest(intents[0].priorBinding)!==source.rootBindingDigest||
        !same(epoch.intent.nextBinding,currentBinding)||!same(live.ancestors,priorReservations))return invalid();
      const last=epoch.prior;
      if(live.posts===0){
        if(live.lastPostAt!==last.lastPostAt||live.lastFingerprint!==last.lastFingerprint)return invalid();
      }else if(live.lastPostAt===null||last.lastPostAt===null||live.lastPostAt<=last.lastPostAt)return invalid();
    }
    const candidate=encodeCapacityJournal({schemaVersion:capacity.schemaVersion,mode:'offline-capacity-journal',
      profile:capacity.profile,bindingDigest:live.bindingDigest,lastFingerprint:live.lastFingerprint,
      lastPostAt:live.lastPostAt,posts:live.posts,ancestors:priorReservations,requests:live.requests});
    const selection=Object.freeze({schemaVersion:1,profile:capacity.profile,
      installationDigest:source.installationDigest,firstBindingDigest:live.bindingDigest});
    const manifest=Object.freeze({schemaVersion:1,mode:'offline-capacity-migration-manifest' as const,
      lineage:source.lineage,sourceCommitmentDigest:migrationDigest('di:offline-capacity-migration-source:v1',source),
      historyHead:source.historyHead,recordCount:source.recordCount,rootBindingDigest:source.rootBindingDigest,
      currentBindingDigest:source.currentBindingDigest,liveSha256:source.liveSha256,liveBytes:raw.length,
      selectionDigest:baseCapacitySelectionDigest(selection),historicalEpochs:Object.freeze(history),
      historicalPosts:history.reduce((sum,h)=>sum+h.posts,0),historicalReservations:priorReservations.length,
      livePosts:live.posts,liveReservations:live.requests.length,lastPostAt:live.lastPostAt,lastFingerprint:live.lastFingerprint,
      candidateSha256:bytesDigest(candidate.toString('utf8')),candidateBytes:candidate.length});
    return Object.freeze({schemaVersion:1,mode:'offline-capacity-migration-proposal' as const,selection,manifest,
      manifestDigest:migrationDigest('di:offline-capacity-migration-manifest:v1',manifest),candidate,
      sourceRetentionRequired:true,historyCompleteness:'caller-declared-only' as const,externalPinAuthenticated:false,
      pinPersistenceVerified:false,retirementVerified:false,providerVerified:false,liveRollbackVerified:false,
      executionAuthorized:false,relayPostAuthorized:false,automaticReplay:false,automaticActivation:false});
  }catch{return invalid();}
}
