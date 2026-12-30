import { z } from 'zod/v4';
import { DELIVERY_MAX_BYTES, GitRevisionV1Schema } from './contracts';
import { IssuePlannerInputV1Schema, previewIssuePlanner } from './issue-planner';
import { canonicalDeliveryJson, decodeDeliveryJson } from './snapshots';

const positive = z.number().int().min(1).max(2147483647);
const providerId = z.string().regex(/^[1-9][0-9]{0,19}$/);
const iso = z.string().refine(value => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
const unique = <T>(a: T[]) => new Set(a).size === a.length;
const label = z.enum(['enhancement','bug','epic','roadmap','status: backlog','status: in progress','status: blocked',
  'status: review','status: validation','status: done','priority: P0','priority: P1','priority: P2']);
const issue = z.strictObject({number:positive,createdAt:iso,state:z.enum(['open','closed']),
  labels:z.array(label).max(13).refine(unique),assigneeIds:z.array(providerId).max(16).refine(unique)});
const pr = z.strictObject({number:positive,state:z.enum(['open','closed']),linkedIssue:positive.nullable(),
  sameRepository:z.boolean(),baseMatches:z.boolean()});
// Metadata only, never issue text, commit messages, paths, branch names,
// arbitrary provider labels, credentials, or agent session content.
export const IssueInventoryObservationV1Schema = z.strictObject({
  schemaVersion:z.literal(1),repositoryId:providerId,repository:z.string().regex(/^REPO-[A-Z0-9][A-Z0-9_-]{0,62}$/),
  base:GitRevisionV1Schema,operatorId:providerId,observedAt:iso,
  transport:z.enum(['caller-supplied-github-metadata','fixture']),
  issuePagesComplete:z.boolean(),pullRequestPagesComplete:z.boolean(),
  issues:z.array(issue).max(128).refine(a=>unique(a.map(i=>i.number))),
  pullRequests:z.array(pr).max(128).refine(a=>unique(a.map(i=>i.number)))
});
export type IssueInventoryObservationV1=z.infer<typeof IssueInventoryObservationV1Schema>;
const invalid=()=>new Error('Invalid issue inventory observation');
/** Conservative projection of normalized issue and explicit PR-link metadata.
 * Page completeness is a declaration, not provider proof. No negative ownership,
 * dependency acceptance, local worktree, scope or capacity can be inferred from
 * a GitHub list. Never produce a complete inventory or create a reservation. */
export function projectIssueInventory(input:unknown,now=Date.now()) {
  let data:IssueInventoryObservationV1;
  try {
    if(!Number.isSafeInteger(now)||now<0||now>8_640_000_000_000_000)throw invalid();
    const raw=canonicalDeliveryJson(input);
    if(Buffer.byteLength(raw)>DELIVERY_MAX_BYTES)throw invalid();
    data=IssueInventoryObservationV1Schema.parse(decodeDeliveryJson(Buffer.from(raw,'utf8')));
  }catch{throw invalid();}
  const age=now-Date.parse(data.observedAt);
  const fresh=age>=0&&age<=120_000;
  const inputIssues=data.issues.map(row=>{
    const kinds=row.labels.filter(l=>['enhancement','bug','epic','roadmap'].includes(l));
    // Enhancement+bug are both task classifications; epic/roadmap conflict
    // with an actionable type. Conflicting metadata is never resolved by guess.
    const task=kinds.includes('enhancement')||kinds.includes('bug');
    const epic=kinds.includes('epic');const roadmap=kinds.includes('roadmap');
    const kind=Number(task)+Number(epic)+Number(roadmap)!==1?'unknown':task?'task':epic?'epic':'roadmap';
    const statuses=row.labels.filter(l=>l.startsWith('status: '));
    const statusMap={'status: backlog':'backlog','status: in progress':'in-progress','status: blocked':'blocked',
      'status: review':'review','status: validation':'validation','status: done':'done'} as const;
    const declared=statuses.length===1?statusMap[statuses[0] as keyof typeof statusMap]:'unknown';
    const status=row.state==='closed'?(declared==='done'?'done':'unknown'):(declared==='done'?'unknown':declared);
    const priorities=row.labels.filter(l=>l.startsWith('priority: '));
    const priority=priorities.length===1?priorities[0].slice(10):'unknown';
    const assignee=row.assigneeIds.length===1&&row.assigneeIds[0]===data.operatorId?'operator':
      row.assigneeIds.length&&!row.assigneeIds.includes(data.operatorId)?'other':'unknown';
    const openPR=data.pullRequests.some(p=>p.state==='open'&&p.sameRepository&&p.baseMatches&&p.linkedIssue===row.number);
    return {number:row.number,kind,status,priority,createdAt:row.createdAt,assignee,
      acceptance:'unknown',ownership:'unknown',branch:openPR&&fresh?'open-pr':'unknown',dependencies:[],profileId:null,scope:null};
  });
  const plannerInput=IssuePlannerInputV1Schema.parse({schemaVersion:1,repository:data.repository,base:data.base,
    observedAt:data.observedAt,coverage:fresh?'partial':'unavailable',paused:false,maxParallel:1,
    issues:inputIssues,claims:[],agents:[]});
  return {schemaVersion:1,mode:'read-only-issue-inventory-projection',trust:'caller-declared-unverified',
    source:data.transport,observedAt:data.observedAt,fresh,issuePagesDeclaredComplete:data.issuePagesComplete,
    pullRequestPagesDeclaredComplete:data.pullRequestPagesComplete,issuesObserved:inputIssues.length,
    linkedOpenPrIssues:inputIssues.filter(r=>r.branch==='open-pr').length,
    missingEvidence:['provider-identity','local-worktrees','execution-ownership','dependencies-and-acceptance','functional-scopes','agent-capacity'],
    plannerInput,preview:previewIssuePlanner(plannerInput,now),executionAuthorized:false,networkUsed:false,modelCalls:0} as const;
}
