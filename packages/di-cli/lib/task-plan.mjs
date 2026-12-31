import { readSync } from 'node:fs';

// The installed portable client never launches a repository's code or reads
// its private stores. Its only input is the explicit, bounded stdout of the
// operator-selected DI issue-planner --inspect runtime.
const MAX=64*1024;
const invalid=()=>new Error('Invalid planner report');
const keys=(v,k)=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).sort().join('|')===k.split(' ').sort().join('|');
const count=(n,max=1024)=>Number.isInteger(n)&&n>=0&&n<=max;
const oneOf=(v,values)=>values.includes(v);
const iso=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(Date.parse(v)).toISOString()===v;
const blockers=['provider-identity','global-worktree-coverage','execution-ownership','dependencies-and-acceptance','functional-scopes','verified-agent-permission-budget','checkout-base-unverified','local-registry-unverified','no-external-agent-observations','local-quota-unverified','quota-attention-reported','shadow-reservations-unverified'];
const reasons=['paused','inventory-incomplete','inventory-stale','non-task','not-backlog','unknown-priority','issue-time-unverified','assignee-unverified','ownership-unverified','branch-unverified','unaccepted-dependency','profile-unknown','scope-unknown','unresolved-claim','other-work-scope-unknown','scope-conflict','capacity-full','no-compatible-verified-agent'];
export const isTaskPlanCommand=args=>Array.isArray(args)&&args[0]==='tasks'&&args[1]==='plan';
export function readTaskPlanStdin(){
  // Refuse interactive input rather than waiting for an accidental terminal.
  if(process.stdin.isTTY)throw invalid();
  const buffer=Buffer.alloc(MAX+1);let length=0;
  while(length<buffer.length){const n=readSync(0,buffer,length,buffer.length-length,null);if(!n)return buffer.subarray(0,length);length+=n;}
  throw invalid();
}
export function projectTaskPlan(input,now=Date.now()){
  if(!Buffer.isBuffer(input)||input.length>MAX||!Number.isSafeInteger(now))throw invalid();
  const raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(input).replace(/\r?\n$/,'');
  const r=JSON.parse(raw);
  // The trusted runtime emits compact JSON. This also rejects duplicate keys,
  // multiple reports, noncanonical numbers and invisible trailing content.
  if(JSON.stringify(r)!==raw||!keys(r,'schemaVersion mode trust checkedAt inventory checkout registry quota shadow decisions candidateCount missingEvidence capacityVerified executionAuthorized dispatchAuthorized claimsCreated networkUsed modelCalls')||r.schemaVersion!==1||
    r.mode!=='read-only-issue-readiness-inspection'||r.trust!=='local-observations-and-caller-declarations-unverified'||!iso(r.checkedAt)||Date.parse(r.checkedAt)>now||
    !['capacityVerified','executionAuthorized','dispatchAuthorized','claimsCreated','networkUsed'].every(k=>r[k]===false)||r.modelCalls!==0)throw invalid();
  const inv=r.inventory;
  if(!keys(inv,'fresh coverage issues linkedOpenPrIssues issuePagesDeclaredComplete pullRequestPagesDeclaredComplete')||typeof inv.fresh!=='boolean'||!oneOf(inv.coverage,['partial','unavailable'])||inv.fresh!==(inv.coverage==='partial')||!count(inv.issues,128)||!count(inv.linkedOpenPrIssues,inv.issues)||typeof inv.issuePagesDeclaredComplete!=='boolean'||typeof inv.pullRequestPagesDeclaredComplete!=='boolean')throw invalid();
  // In this conservative real-inventory mode, provider lists cannot prove
  // ownership/capacity. Never promote a forged "candidate" to runnable work.
  if(r.candidateCount!==0||!Array.isArray(r.decisions)||r.decisions.length!==inv.issues)throw invalid();
  const seen=new Set(),decisions=[];
  for(const d of r.decisions){
    if(!keys(d,'issueNumber status reason issueStatus priority linkedOpenPr shadowClaim')||!count(d.issueNumber,2147483647)||d.issueNumber===0||seen.has(d.issueNumber)||d.status!=='excluded'||!reasons.includes(d.reason)||!oneOf(d.issueStatus,['backlog','in-progress','blocked','review','validation','done','unknown'])||!oneOf(d.priority,['P0','P1','P2','unknown'])||typeof d.linkedOpenPr!=='boolean'||typeof d.shadowClaim!=='boolean')throw invalid();
    seen.add(d.issueNumber);decisions.push({issueNumber:d.issueNumber,priority:d.priority,issueStatus:d.issueStatus,reason:d.reason,linkedOpenPr:d.linkedOpenPr,shadowClaim:d.shadowClaim});
  }
  if(!Array.isArray(r.missingEvidence)||r.missingEvidence.length<6||r.missingEvidence.length>blockers.length||new Set(r.missingEvidence).size!==r.missingEvidence.length||r.missingEvidence.some(x=>!blockers.includes(x))||blockers.slice(0,6).some(x=>!r.missingEvidence.includes(x)))throw invalid();
  // Only display fixed enums/counts from closed nested observations; never
  // serialize private records into the CLI output.
  if(!keys(r.checkout,'baseStatus worktrees repositoryIdentityVerified')||r.checkout.repositoryIdentityVerified!==false||!oneOf(r.checkout.baseStatus,['matches','mismatch','unavailable']))throw invalid();
  const worktrees=r.checkout.worktrees;
  let registered=null;
  if(worktrees!==null){
    if(!keys(worktrees,'schemaVersion mode globalCoverage liveness ownership capacity worktreesCreated executionAuthorized networkUsed modelCalls status registeredWorktrees linkedRegistrations symbolicHeads detachedHeads lockedLinkedRegistrations duplicateSymbolicRefs')||worktrees.schemaVersion!==1||worktrees.mode!=='read-only-registered-worktree-inventory'||worktrees.globalCoverage!=='partial'||worktrees.liveness!=='unknown'||worktrees.ownership!=='unknown'||worktrees.capacity!==null||worktrees.worktreesCreated!==false||worktrees.executionAuthorized!==false||worktrees.networkUsed!==false||worktrees.modelCalls!==0||worktrees.status!=='observed'||!count(worktrees.registeredWorktrees,65536)||worktrees.registeredWorktrees<1||worktrees.linkedRegistrations!==worktrees.registeredWorktrees-1||!count(worktrees.symbolicHeads,worktrees.registeredWorktrees)||worktrees.detachedHeads!==worktrees.registeredWorktrees-worktrees.symbolicHeads||!count(worktrees.lockedLinkedRegistrations,worktrees.linkedRegistrations)||!count(worktrees.duplicateSymbolicRefs,worktrees.symbolicHeads))throw invalid();
    registered=worktrees.registeredWorktrees;
  }
  if((r.checkout.baseStatus==='unavailable')!==(registered===null))throw invalid();
  const rr=r.registry,qq=r.quota;
  const states=['active','idle','waiting-for-human','paused','stop-requested','stopped','failed','unknown','stale'];
  const sessionCounts=v=>keys(v,'total byState')&&count(v.total)&&keys(v.byState,states.join(' '))&&states.every(k=>count(v.byState[k]))&&states.reduce((n,k)=>n+v.byState[k],0)===v.total;
  if(keys(rr,'status')){if(!oneOf(rr.status,['unavailable','not-configured']))throw invalid();}
  else if(!keys(rr,'status checkedAt sources external fixture')||!oneOf(rr.status,['ok','partial','unavailable','not-configured'])||!iso(rr.checkedAt)||Date.parse(rr.checkedAt)>now||!keys(rr.sources,'total observed stale unknown')||!Object.values(rr.sources).every(v=>count(v,16))||rr.sources.total!==rr.sources.observed+rr.sources.stale+rr.sources.unknown||!sessionCounts(rr.external)||!sessionCounts(rr.fixture)||rr.external.total+rr.fixture.total>rr.sources.total*64)throw invalid();
  if(keys(qq,'status')){if(!oneOf(qq.status,['unavailable','not-configured']))throw invalid();}
  else if(!keys(qq,'status total fresh warning checkpoint exhausted unknown operatorRequired')||!oneOf(qq.status,['ok','unavailable','not-configured'])||
    (qq.status==='ok'?(!count(qq.total)||!['fresh','warning','checkpoint','exhausted','unknown','operatorRequired'].every(k=>count(qq[k],qq.total))):['total','fresh','warning','checkpoint','exhausted','unknown','operatorRequired'].some(k=>qq[k]!==null)))throw invalid();
  if(!keys(r.shadow,'status held expiredUnreconciled generation')||!oneOf(r.shadow.status,['observed','repository-mismatch','unavailable','not-configured']))throw invalid();
  if(r.shadow.status==='observed'?(!count(r.shadow.held)||!count(r.shadow.expiredUnreconciled)||!count(r.shadow.generation,Number.MAX_SAFE_INTEGER)):[r.shadow.held,r.shadow.expiredUnreconciled,r.shadow.generation].some(x=>x!==null))throw invalid();
  const stale=now-Date.parse(r.checkedAt)>120000;
  return {mode:'read-only-task-plan-view',trust:'reported-inspection-unverified',status:stale?'stale':'reported-blocked',checkedAt:r.checkedAt,inventoryCoverage:stale?'unavailable':inv.coverage,issueCount:inv.issues,linkedOpenPrIssues:inv.linkedOpenPrIssues,checkout:r.checkout.baseStatus,registeredWorktrees:registered,registry:r.registry.status,quota:r.quota.status,shadow:r.shadow.status,held:r.shadow.held,expiredUnreconciled:r.shadow.expiredUnreconciled,missingEvidence:r.missingEvidence,decisions,candidateCount:0,capacityVerified:false,claimsCreated:false,dispatchAuthorized:false,executionAuthorized:false,networkUsed:false,modelCalls:0};
}
export function renderTaskPlan(r){return [`Plan DI: ${r.status}; issues ${r.issueCount}; candidatos 0`, `Checkout ${r.checkout}; registro ${r.registry}; cuotas ${r.quota}; reservas ${r.shadow}`, `Evidencia pendiente: ${r.missingEvidence.join(', ')}`, ...r.decisions.map(d=>`#${d.issueNumber} ${d.priority} ${d.issueStatus}: ${d.reason}${d.linkedOpenPr?' (PR abierta)':''}${d.shadowClaim?' (reserva observada)':''}`), 'Informe declarado, no capacidad ni permiso de ejecución.'].join('\n');}
