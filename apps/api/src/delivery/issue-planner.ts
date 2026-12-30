import { z } from 'zod/v4';
import { DELIVERY_MAX_BYTES, GitRevisionV1Schema, RelativePrefixV1Schema } from './contracts';
import { withinPrefix } from './policy-scope';
import { canonicalDeliveryJson, decodeDeliveryJson } from './snapshots';

const issueNumber = z.number().int().min(1).max(2147483647);
const profileId = z.string().regex(/^PROFILE-[A-Z0-9][A-Z0-9_-]{0,62}$/);
const agentId = z.string().regex(/^AGENT-[A-Z0-9][A-Z0-9_-]{0,62}$/);
const repoId = z.string().regex(/^REPO-[A-Z0-9][A-Z0-9_-]{0,62}$/);
const resource = z.string().regex(/^RESOURCE-[A-Z0-9][A-Z0-9_-]{0,62}$/);
const iso = z.string().refine(value => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
const unique = <T>(a: T[]) => new Set(a).size === a.length;
const safePrefix = RelativePrefixV1Schema.refine(p => !p.split('/').some(part => {
  const name = part.toLowerCase();
  return ['.ssh','.aws','.gnupg','node_modules','.env'].includes(name) || name.startsWith('.env.');
}));
const scopeSchema = z.strictObject({
  // Only functional write scope. The separate change-scope declaration is
  // checked during integration; never grant a broad CI/config exception.
  paths: z.array(safePrefix).min(1).max(32).refine(a => unique(a.map(p=>p.toLowerCase()))),
  resources: z.array(resource).max(16).refine(unique),
  exclusive: z.boolean()
});
const issueSchema = z.strictObject({
  number:issueNumber, kind:z.enum(['task','epic','roadmap','unknown']),
  status:z.enum(['backlog','in-progress','blocked','review','validation','done','unknown']),
  priority:z.enum(['P0','P1','P2','unknown']), createdAt:iso,
  acceptance:z.enum(['accepted','not-accepted','unknown']),
  // GitHub assignee is separate from execution ownership.
  assignee:z.enum(['operator','other','unknown']),
  ownership:z.enum(['unclaimed','active','unknown']),
  branch:z.enum(['none','branch-only','open-pr','unknown']),
  dependencies:z.array(issueNumber).max(32).refine(unique),
  profileId:profileId.nullable(), scope:scopeSchema.nullable()
}).refine(row => !row.dependencies.includes(row.number) && (row.status==='done'||row.acceptance!=='accepted'));
const claimSchema = z.strictObject({
  issueNumber, agentId:agentId.nullable(), generation:z.number().int().min(1).max(10000),
  state:z.enum(['held','expired-unreconciled','unknown']), scope:scopeSchema.nullable()
});
const agentSchema = z.strictObject({
  agentId, profileIds:z.array(profileId).min(1).max(16).refine(unique),
  observedAt:iso,
  // This is a declared, normalized capacity observation, NOT a derivation
  // from an IDE session's "idle" state and never an authorization.
  readiness:z.enum(['verified-available','busy','unknown']),
  permission:z.enum(['eligible','denied','unknown']),
  budget:z.enum(['available','exhausted','unknown'])
});
export const IssuePlannerInputV1Schema = z.strictObject({
  schemaVersion:z.literal(1), repository:repoId, base:GitRevisionV1Schema,
  observedAt:iso, coverage:z.enum(['complete','partial','unavailable']), paused:z.boolean(),
  maxParallel:z.number().int().min(1).max(8),
  issues:z.array(issueSchema).max(128).refine(a=>unique(a.map(i=>i.number))),
  claims:z.array(claimSchema).max(128).refine(a=>unique(a.map(i=>i.issueNumber))),
  agents:z.array(agentSchema).max(32).refine(a=>unique(a.map(i=>i.agentId)))
});
export type IssuePlannerInputV1 = z.infer<typeof IssuePlannerInputV1Schema>;
type Scope = z.infer<typeof scopeSchema>;
type Issue = z.infer<typeof issueSchema>;
type Agent = z.infer<typeof agentSchema>;
type Reason = 'paused'|'inventory-incomplete'|'inventory-stale'|'non-task'|'not-backlog'|'unknown-priority'|'issue-time-unverified'|
  'assignee-unverified'|'ownership-unverified'|'branch-unverified'|'unaccepted-dependency'|'profile-unknown'|
  'scope-unknown'|'unresolved-claim'|'other-work-scope-unknown'|'scope-conflict'|'capacity-full'|'no-compatible-verified-agent';
type Decision = {issueNumber:number;status:'candidate'|'excluded';reason:Reason|null;blockingIssues:number[];agentId:string|null};
const freshnessMs = 120_000;
const invalid = () => new Error('Invalid issue planner inventory');
const compare = (a:string,b:string) => a<b?-1:a>b?1:0;
const sortedNumbers=(a:number[])=>[...new Set(a)].sort((x,y)=>x-y);

function fresh(at:string,now:number) {
  const age=now-Date.parse(at);return age>=0&&age<=freshnessMs;
}
function serializeAll(scope:Scope) {
  // Critical shared resources are conservative even if the caller forgot
  // to mark a narrow path exclusive; explicit resources cover other risks.
  return scope.exclusive || scope.paths.some(path => path.toLowerCase().split('/').some(part=>
    ['.github','migrations','package.json','pnpm-lock.yaml','package-lock.json','yarn.lock','bun.lock','bun.lockb','.npmrc','dockerfile','compose.yml','compose.yaml','docker-compose.yml','docker-compose.yaml'].includes(part)));
}
function overlap(a:Scope,b:Scope) {
  return serializeAll(a)||serializeAll(b)||a.resources.some(r=>b.resources.includes(r))||
    a.paths.some(p=>b.paths.some(q=>withinPrefix(p.toLowerCase(),q.toLowerCase())||withinPrefix(q.toLowerCase(),p.toLowerCase())));
}
function order(a:Issue,b:Issue) {
  const priority={P0:0,P1:1,P2:2,unknown:3};
  return priority[a.priority]-priority[b.priority]||compare(a.createdAt,b.createdAt)||a.number-b.number;
}
/** Read-only planning over explicitly supplied bounded metadata. Not a GitHub
 * lock, permission proof, live inventory, claim, budget reservation or dispatch.
 * Never interprets issue text or uses a model. */
export function previewIssuePlanner(input:unknown,now=Date.now()) {
  let data:IssuePlannerInputV1;
  try {
    if(!Number.isSafeInteger(now)||now<0||now>8_640_000_000_000_000)throw invalid();
    const raw=canonicalDeliveryJson(input);
    if(Buffer.byteLength(raw)>DELIVERY_MAX_BYTES)throw invalid();
    data=IssuePlannerInputV1Schema.parse(decodeDeliveryJson(Buffer.from(raw,'utf8')));
  }catch{throw invalid();}
  const byIssue=new Map(data.issues.map(i=>[i.number,i]));
  const active=new Map<number,Scope|null>();
  const claimed=new Set<number>();
  const busyAgents=new Set<string>();
  for(const claim of data.claims){
    claimed.add(claim.issueNumber);
    if(claim.agentId)busyAgents.add(claim.agentId);
    // Expiration alone never frees a claim. Use both current and reserved
    // scope; if the issue/claim changed, treat that uncertainty as blocking.
    const current=byIssue.get(claim.issueNumber)?.scope;
    if(current&&claim.scope){
      active.set(claim.issueNumber,{paths:[...current.paths,...claim.scope.paths],
        resources:[...current.resources,...claim.scope.resources],exclusive:current.exclusive||claim.scope.exclusive});
    }else active.set(claim.issueNumber,null);
  }
  for(const issue of data.issues){
    // Pending validation is not automatically live work after an integrated
    // PR. But uncertain ownership or an unmerged branch remains a conflict.
    if(issue.status==='in-progress'||issue.ownership!=='unclaimed'||issue.branch!=='none'||issue.status==='unknown'){
      if(!active.has(issue.number))active.set(issue.number,issue.scope);
    }
  }
  const occupied=active.size;
  const slots=Math.max(0,data.maxParallel-occupied);
  const available=data.agents.filter(a=>a.readiness==='verified-available'&&a.permission==='eligible'&&
    a.budget==='available'&&fresh(a.observedAt,now)&&!busyAgents.has(a.agentId))
    .sort((a,b)=>a.profileIds.length-b.profileIds.length||compare(a.agentId,b.agentId));
  const unknownWork=sortedNumbers([...active].filter(([,scope])=>scope===null).map(([id])=>id));
  const pauseReason:Reason|null=data.paused?'paused':data.coverage!=='complete'?'inventory-incomplete':
    !fresh(data.observedAt,now)?'inventory-stale':null;
  const selected=new Map<number,Issue>();
  const assignments=new Map<number,Agent>();
  const agentAssignments=new Map<string,number>();
  // Augment the preview matching so a broad-profile agent can be reassigned
  // to a lower-priority issue while retaining an earlier suggestion. This
  // is a change to an in-memory proposal, never a real agent assignment.
  const match=(issue:Issue,seen:Set<string>):boolean=>{
    const candidates=[...available].sort((a,b)=>Number(agentAssignments.has(a.agentId))-Number(agentAssignments.has(b.agentId)));
    for(const agent of candidates){
      if(seen.has(agent.agentId)||!issue.profileId||!agent.profileIds.includes(issue.profileId))continue;
      seen.add(agent.agentId);
      const old=agentAssignments.get(agent.agentId);
      if(old!==undefined&&!match(selected.get(old)!,seen))continue;
      assignments.set(issue.number,agent);agentAssignments.set(agent.agentId,issue.number);
      return true;
    }
    return false;
  };
  const decisions:Decision[]=[];
  for(const issue of [...data.issues].sort(order)){
    let reason:Reason|null=pauseReason;
    let blockers:number[]=[];
    if(!reason){
      if(issue.kind!=='task')reason='non-task';
      else if(claimed.has(issue.number))reason='unresolved-claim';
      else if(issue.status!=='backlog')reason='not-backlog';
      else if(issue.priority==='unknown')reason='unknown-priority';
      else if(Date.parse(issue.createdAt)>now)reason='issue-time-unverified';
      else if(issue.assignee!=='operator')reason='assignee-unverified';
      else if(issue.ownership!=='unclaimed')reason='ownership-unverified';
      else if(issue.branch!=='none')reason='branch-unverified';
      else if((blockers=sortedNumbers(issue.dependencies.filter(id=>{
        const dep=byIssue.get(id);return dep?.status!=='done'||dep.acceptance!=='accepted';
      }))).length)reason='unaccepted-dependency';
      else if(!issue.profileId)reason='profile-unknown';
      else if(!issue.scope)reason='scope-unknown';
      else if(unknownWork.length){reason='other-work-scope-unknown';blockers=unknownWork;}
      else if((blockers=sortedNumbers([...active,...[...selected].map(([id,row])=>[id,row.scope] as const)]
        .filter(([,scope])=>scope!==null&&overlap(issue.scope!,scope)).map(([id])=>id))).length)reason='scope-conflict';
      else if(selected.size>=slots)reason='capacity-full';
      else if(!match(issue,new Set()))reason='no-compatible-verified-agent';
      else selected.set(issue.number,issue);
    }
    decisions.push({issueNumber:issue.number,status:reason?'excluded':'candidate',reason,blockingIssues:blockers,agentId:null});
  }
  for(const row of decisions)if(row.status==='candidate')row.agentId=assignments.get(row.issueNumber)!.agentId;
  return {schemaVersion:1,mode:'offline-issue-planner-preview',trust:'caller-declared-unverified',
    repository:data.repository,base:data.base,observedAt:data.observedAt,checkedAt:new Date(now).toISOString(),
    inventoryCoverage:data.coverage,paused:data.paused,
    occupiedSlots:data.coverage==='complete'&&fresh(data.observedAt,now)?occupied:null,maxParallel:data.maxParallel,
    verifiedCapacityDeclarations:available.length,remainingSlotsAfterPreview:pauseReason||unknownWork.length?null:Math.max(0,slots-selected.size),
    decisions,claimsCreated:false,worktreesCreated:false,dispatchAuthorized:false,executionAuthorized:false,
    networkUsed:false,modelCalls:0} as const;
}
