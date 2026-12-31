import { lstatSync,realpathSync } from 'node:fs';
import { isAbsolute,relative,resolve,sep } from 'node:path';
import { AgentRegistry } from './agent-registry';
import { AgentConsoleHealth } from './agent-console-health';
import { observePlannerCheckout } from './git-manifest';
import { projectIssueInventory } from './issue-inventory';
import { previewIssuePlanner } from './issue-planner';
import { ShadowIssueReservationStore } from './private-store';
import { readQuotaCache } from './quota-cache';
import { readRelayConversationHistory } from './relay-conversation-history-store';

type Options={checkout:string;registry?:string;shadow?:string;quotaCache?:string};
const invalid=()=>new Error('Invalid planner readiness selection');
const under=(root:string,path:string)=>{const r=relative(root,path);return r===''||(!isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+sep));};
const overlap=(a:string,b:string)=>under(a,b)||under(b,a);
function pin(path:string,privateRoot:boolean){
  if(typeof path!=='string'||path.length>4096||!isAbsolute(path)||resolve(path)!==path||path===resolve(path,'..')||realpathSync(path)!==path||!process.getuid)throw invalid();
  const st=lstatSync(path);if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==process.getuid()||(privateRoot?(st.mode&0o7777)!==0o700:(st.mode&0o022)!==0))throw invalid();
  return {path,dev:st.dev,ino:st.ino};
}
function samePin(before:ReturnType<typeof pin>,privateRoot:boolean){
  const next=pin(before.path,privateRoot);if(before.dev!==next.dev||before.ino!==next.ino)throw invalid();
}
const trust={capacityVerified:false,executionAuthorized:false,dispatchAuthorized:false,claimsCreated:false,networkUsed:false,modelCalls:0} as const;

/** Explicitly selected local evidence only. No account aliases, paths,
 * session IDs, prompts, model IDs or scopes returned. All observations can
 * block or explain abstention; none grant permission or prove free capacity. */
export function inspectIssuePlanning(input:unknown,options:Options,now=Date.now()){
  const inventory=projectIssueInventory(input,now);
  const selected={checkout:pin(options.checkout,false),registry:options.registry===undefined?null:pin(options.registry,true),
    shadow:options.shadow===undefined?null:pin(options.shadow,true),quotaCache:options.quotaCache===undefined?null:pin(options.quotaCache,true)};
  const roots=Object.values(selected).filter(p=>p!==null);
  if(roots.some((p,i)=>roots.some((q,j)=>i!==j&&overlap(p.path,q.path))))throw invalid();
  const date=new Date(now),clock=()=>date;
  let checkout=observePlannerCheckout(selected.checkout.path,inventory.plannerInput.base);
  try{samePin(selected.checkout,false);}catch{checkout={baseStatus:'unavailable',worktrees:null,repositoryIdentityVerified:false};}
  let registry:ReturnType<AgentConsoleHealth['snapshot']>['registry']=null;
  if(selected.registry)try{
    const reader=new AgentRegistry(selected.registry.path,clock);
    registry=new AgentConsoleHealth(reader,{snapshot:()=>({...readRelayConversationHistory(undefined,selected.checkout.path,date),checkedAt:date.toISOString()})},true).snapshot().registry;
    samePin(selected.registry,true);
  }catch{registry=null;}
  let quota:{status:string;total:number|null;fresh:number|null;warning:number|null;checkpoint:number|null;exhausted:number|null;unknown:number|null;operatorRequired:number|null}|null=null;
  if(selected.quotaCache)try{
    const q=readQuotaCache(selected.quotaCache.path,now);samePin(selected.quotaCache,true);
    if(q.state==='ok'){
      const count=(level:string)=>q.pools.filter(p=>p.reportedLevel===level).length;
      quota={status:'ok',total:q.pools.length,fresh:q.pools.filter(p=>p.state==='fresh-complete'||p.state==='fresh-partial').length,warning:count('warning'),checkpoint:count('checkpoint'),exhausted:count('exhausted'),unknown:count('unknown'),operatorRequired:q.pools.filter(p=>p.operatorRequired).length};
    }else quota={status:q.state,total:null,fresh:null,warning:null,checkpoint:null,exhausted:null,unknown:null,operatorRequired:null};
  }catch{quota=null;}
  let claims:typeof inventory.plannerInput.claims=[];
  let shadow:{status:'observed'|'repository-mismatch'|'unavailable'|'not-configured';held:number|null;expiredUnreconciled:number|null;generation:number|null}
    ={status:selected.shadow?'unavailable':'not-configured',held:null,expiredUnreconciled:null,generation:null};
  if(selected.shadow)try{
    const view=new ShadowIssueReservationStore(selected.shadow.path,selected.checkout.path).read(now);samePin(selected.shadow,true);
    if(view.repository!==inventory.plannerInput.repository)shadow={...shadow,status:'repository-mismatch'};
    else{
      claims=view.claims;shadow={status:'observed',held:claims.filter(c=>c.state==='held').length,
        expiredUnreconciled:claims.filter(c=>c.state==='expired-unreconciled').length,generation:view.generation};
    }
  }catch{/* never repair or prune reservations */}
  try{samePin(selected.checkout,false);}catch{checkout={baseStatus:'unavailable',worktrees:null,repositoryIdentityVerified:false};}
  const preview=previewIssuePlanner({...inventory.plannerInput,claims},now);
  const observed=new Map(inventory.plannerInput.issues.map(issue=>[issue.number,issue]));
  // Even a fresh idle observation and positive quota report do not prove
  // eligibility, a shared account identity, authority, or absence of other work.
  const blockers=['provider-identity','global-worktree-coverage','execution-ownership','dependencies-and-acceptance','functional-scopes','verified-agent-permission-budget'];
  if(checkout.baseStatus!=='matches')blockers.push('checkout-base-unverified');
  if(!registry||registry.status!=='ok')blockers.push('local-registry-unverified');
  else if(registry.external.total===0)blockers.push('no-external-agent-observations');
  if(!quota||quota.status!=='ok'||quota.fresh===0)blockers.push('local-quota-unverified');
  else if((quota.exhausted??0)+(quota.checkpoint??0)+(quota.unknown??0)+(quota.operatorRequired??0)>0)blockers.push('quota-attention-reported');
  if(shadow.status!=='observed')blockers.push('shadow-reservations-unverified');
  return {schemaVersion:1,mode:'read-only-issue-readiness-inspection',trust:'local-observations-and-caller-declarations-unverified',
    checkedAt:date.toISOString(),inventory:{fresh:inventory.fresh,coverage:inventory.plannerInput.coverage,issues:inventory.issuesObserved,
      linkedOpenPrIssues:inventory.linkedOpenPrIssues,issuePagesDeclaredComplete:inventory.issuePagesDeclaredComplete,pullRequestPagesDeclaredComplete:inventory.pullRequestPagesDeclaredComplete},
    checkout,registry:registry??{status:selected.registry?'unavailable':'not-configured'},
    quota:quota??{status:selected.quotaCache?'unavailable':'not-configured'},shadow,
    decisions:preview.decisions.map(d=>({issueNumber:d.issueNumber,status:d.status,reason:d.reason,issueStatus:observed.get(d.issueNumber)?.status??'unknown',priority:observed.get(d.issueNumber)?.priority??'unknown',linkedOpenPr:observed.get(d.issueNumber)?.branch==='open-pr',shadowClaim:claims.some(c=>c.issueNumber===d.issueNumber)})),
    candidateCount:preview.decisions.filter(d=>d.status==='candidate').length,missingEvidence:blockers,...trust} as const;
}
