import { z } from 'zod/v4';
import { GitRevisionV1Schema, sha256 } from './contracts';
import { IssuePlannerInputV1Schema, previewIssuePlanner, type IssuePlannerInputV1 } from './issue-planner';
import { canonicalDeliveryJson, decodeDeliveryJson, deliveryDigest } from './snapshots';

export const SHADOW_RESERVATION_LIMIT = 128;
const issue = z.number().int().min(1).max(2147483647);
const agent = z.string().regex(/^AGENT-[A-Z0-9][A-Z0-9_-]{0,62}$/);
const ref = z.string().regex(/^REF-[A-Z0-9][A-Z0-9_-]{0,62}$/);
const repository = IssuePlannerInputV1Schema.shape.repository;
const scope = IssuePlannerInputV1Schema.shape.claims.element.shape.scope.unwrap();
const iso = z.string().refine(v => Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v);
const generation = z.number().int().min(1).max(SHADOW_RESERVATION_LIMIT);
const requestCommon = { mode:z.literal('shadow'), requestId:ref, expectedHead:sha256 };
const lease = { issueNumber:issue, agentId:agent };
const reconcile = { ...lease, claimGeneration:generation, stopEvidenceRef:ref,
  outcome:z.enum(['shadow-stopped','shadow-accepted']) };
const requestSchema = z.discriminatedUnion('kind', [
  z.strictObject({...requestCommon,kind:z.literal('reserve'),...lease,
    durationMs:z.number().int().min(1000).max(900000),inventory:IssuePlannerInputV1Schema}),
  z.strictObject({...requestCommon,kind:z.literal('reconcile'),...reconcile})
]);
const reservedSchema = z.strictObject({...lease,claimGeneration:generation,scope,base:GitRevisionV1Schema,
  reservedAt:iso,expiresAt:iso});
type Lease = z.infer<typeof reservedSchema>;
const entryCommon = {schemaVersion:z.literal(1), mode:z.literal('shadow'), repository, at:iso};
const journalSchema = z.discriminatedUnion('kind', [
  z.strictObject({...entryCommon,kind:z.literal('initialize'),sequence:z.literal(0),previous:z.null(),digest:sha256}),
  z.strictObject({...entryCommon,kind:z.literal('reserve'),sequence:generation,previous:sha256,
    requestId:ref,requestDigest:sha256,claim:reservedSchema,digest:sha256}),
  z.strictObject({...entryCommon,kind:z.literal('reconcile'),sequence:generation,previous:sha256,
    requestId:ref,requestDigest:sha256,...reconcile,digest:sha256})
]);
type Journal = z.infer<typeof journalSchema>;
type State = {repository:string;head:string;sequence:number;lastAt:string;active:Map<number,Lease>;
  requests:Map<string,{requestDigest:string;sequence:number}>};
const deny = (): never => {throw new Error('Shadow reservation blocked');};
function parse<T>(schema:z.ZodType<T>,input:unknown):T {
  try {return schema.parse(decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(input),'utf8')));}
  catch {return deny();}
}
const digest = (body:unknown) => deliveryDigest('event',{domain:'issue-reservation-shadow',record:body});
function stamp(now:number) {
  if (!Number.isSafeInteger(now)||now<0||now>8_640_000_000_000_000) return deny();
  return new Date(now).toISOString();
}
function seal(record:object):Journal {return parse(journalSchema,{...record,digest:digest(record)});}
export function createShadowReservationJournal(repo:unknown,now:number) {
  return seal({schemaVersion:1,mode:'shadow',repository:parse(repository,repo),at:stamp(now),kind:'initialize',sequence:0,previous:null});
}
function fold(entries:unknown[]):State {
  if(!entries.length||entries.length>SHADOW_RESERVATION_LIMIT+1)return deny();
  let state:State|undefined;
  for(const [index, raw] of entries.entries()) {
    const entry=parse(journalSchema,raw);
    const {digest:actual,...body}=entry;
    if(actual!==digest(body)||entry.sequence!==index)return deny();
    if(index===0){
      if(entry.kind!=='initialize')return deny();
      state={repository:entry.repository,head:actual,sequence:0,lastAt:entry.at,active:new Map(),requests:new Map()};
      continue;
    }
    if(!state||entry.kind==='initialize'||entry.previous!==state.head||entry.repository!==state.repository||
      entry.at<state.lastAt||state.requests.has(entry.requestId))return deny();
    if(entry.kind==='reserve'){
      const claim=entry.claim;
      const duration=Date.parse(claim.expiresAt)-Date.parse(claim.reservedAt);
      if(claim.claimGeneration!==entry.sequence||claim.reservedAt!==entry.at||duration<1000||duration>900000||
        state.active.size>=8||state.active.has(claim.issueNumber)||
        [...state.active.values()].some(c=>c.agentId===claim.agentId))return deny();
      state.active.set(claim.issueNumber,claim);
    }else{
      const claim=state.active.get(entry.issueNumber);
      if(!claim||claim.claimGeneration!==entry.claimGeneration||claim.agentId!==entry.agentId)return deny();
      state.active.delete(entry.issueNumber);
    }
    state.requests.set(entry.requestId,{sequence:entry.sequence,requestDigest:entry.requestDigest});
    state.head=actual;state.sequence=index;state.lastAt=entry.at;
  }
  return state??deny();
}
function view(state:State,now:number){
  const at=stamp(now);
  if(at<state.lastAt)return deny();
  const claims:IssuePlannerInputV1['claims']=[...state.active.values()].map(c=>({
    issueNumber:c.issueNumber,agentId:c.agentId,generation:c.claimGeneration,
    state:at>=c.expiresAt?'expired-unreconciled':'held',scope:c.scope
  }));
  return {schemaVersion:1,mode:'shadow-reservation-journal',repository:state.repository,
    head:state.head,generation:state.sequence,claims,spendReserved:false,worktreesCreated:false,
    dispatchAuthorized:false,executionAuthorized:false,externalOwnershipVerified:false,modelCalls:0} as const;
}
export function readShadowReservations(entries:unknown[],now:number) {
  return view(fold(entries),now);
}
/** Evaluate under the private store's exclusive lock. This does not claim
 * real work, verify a supplied inventory or settle budget. Only the next
 * durable journal entry grants a shadow reservation to this logical store. */
export function prepareShadowReservation(entries:unknown[],input:unknown,now:number){
  const state=fold(entries),at=stamp(now),current=view(state,now);
  const request=parse(requestSchema,input);
  const requestDigest=deliveryDigest('event',{domain:'issue-reservation-shadow-request',request});
  const prior=state.requests.get(request.requestId);
  if(prior){
    if(prior.requestDigest!==requestDigest)return deny();
    return {entry:null,result:{...current,outcome:'replayed' as const,operationGeneration:prior.sequence}};
  }
  if(request.expectedHead!==state.head||state.sequence>=SHADOW_RESERVATION_LIMIT)return deny();
  const common={schemaVersion:1,mode:'shadow',repository:state.repository,at,sequence:state.sequence+1,
    previous:state.head,requestId:request.requestId,requestDigest};
  let entry:Journal;
  if(request.kind==='reserve'){
    const inventory=request.inventory;
    if(inventory.repository!==state.repository)return deny();
    // External claims are declared separately, never replaced by local shadow
    // leases. Duplicate IDs intentionally fail the planner schema.
    const preview=previewIssuePlanner({...inventory,claims:[...inventory.claims,...current.claims]},now);
    const candidate=preview.decisions.find(d=>d.issueNumber===request.issueNumber);
    const row=inventory.issues.find(i=>i.number===request.issueNumber);
    if(candidate?.status!=='candidate'||candidate.agentId!==request.agentId||!row?.scope)return deny();
    entry=seal({...common,kind:'reserve',claim:{issueNumber:request.issueNumber,agentId:request.agentId,
      claimGeneration:common.sequence,scope:row.scope,base:inventory.base,reservedAt:at,
      expiresAt:stamp(now+request.durationMs)}});
  }else{
    const c=state.active.get(request.issueNumber);
    if(!c||c.agentId!==request.agentId||c.claimGeneration!==request.claimGeneration)return deny();
    entry=seal({...common,kind:'reconcile',issueNumber:request.issueNumber,agentId:request.agentId,
      claimGeneration:request.claimGeneration,stopEvidenceRef:request.stopEvidenceRef,outcome:request.outcome});
  }
  const next=readShadowReservations([...entries,entry],now);
  return {entry,result:{...next,outcome:'recorded' as const,operationGeneration:common.sequence}};
}
