import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync,spawnSync } from 'node:child_process';
import { mkdtempSync,mkdirSync,writeFileSync,rmSync,realpathSync,symlinkSync,readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { inspectIssuePlanning } from './delivery/issue-planner-readiness';
import { ShadowIssueReservationStore } from './delivery/private-store';
import { createGoQuotaObserver } from './delivery/go-quota-reader';
import { recordQuotaCache } from './delivery/quota-cache';
import type { IssuePlannerInputV1 } from './delivery/issue-planner';
const now=Date.parse('2026-12-30T12:00:00.000Z'),at=new Date(now).toISOString();
const skip=!process.getuid;
function setup(){
 const parent=mkdtempSync(join(realpathSync(tmpdir()),'di-readiness-test-')),checkout=join(parent,'private-checkout'),registry=join(parent,'private-registry'),shadow=join(parent,'private-shadow'),quotaCache=join(parent,'private-quota');
 for(const p of [checkout,registry,shadow,quotaCache])mkdirSync(p,{mode:0o700});
 const git=(...args:string[])=>execFileSync('/usr/bin/git',['-c','user.name=Fixture','-c','user.email=fixture@example.invalid',...args],{cwd:checkout,encoding:'utf8',env:{PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',LC_ALL:'C'},stdio:['ignore','pipe','pipe']}).trim();
 git('init','--object-format=sha1','-q','-b','develop');writeFileSync(join(checkout,'file.txt'),'base');git('add','.');git('commit','-qm','base');
 const base={algorithm:'sha1' as const,hash:git('rev-parse','HEAD')};
 const inventory={schemaVersion:1,repositoryId:'1234',repository:'REPO-DI',base,operatorId:'12',observedAt:at,transport:'fixture',issuePagesComplete:true,pullRequestPagesComplete:true,
   issues:[{number:1,createdAt:at,state:'open',labels:['enhancement','status: backlog','priority: P1'],assigneeIds:['12']}],pullRequests:[]};
 return {parent,checkout,registry,shadow,quotaCache,git,base,inventory,clean:()=>rmSync(parent,{recursive:true,force:true})};
}
test('real local checkout, idle registry and quota stay observations, not available capacity',{skip},async()=>{
 const f=setup();try{
   f.git('worktree','add','-qb','private-feature',join(f.parent,'private-tree'));
   const reg={instanceId:'INSTANCE-PRIVATE',adapter:'opencode',version:'2.7.0',mode:'external'};
   writeFileSync(join(f.registry,'registry.json'),JSON.stringify({schemaVersion:1,sources:[reg]}),{mode:0o600});
   const session={sessionId:'SESSION-PRIVATE',agentId:'AGENT-PRIVATE',binding:null,model:'example/model',observedRole:'coder',startedAt:at,heartbeatAt:at,lastActivityAt:at,state:'idle',revision:1,declaredCapabilities:['observe'],probedCapabilities:['observe'],usage:null,events:[{revision:1,at,state:'idle',kind:'registered',referenceId:null}]};
   writeFileSync(join(f.registry,'INSTANCE-PRIVATE.json'),JSON.stringify({schemaVersion:1,instanceId:reg.instanceId,adapter:reg.adapter,version:reg.version,sequence:1,observedAt:at,kind:'snapshot',sessions:[session]}),{mode:0o600});
   const binding={provider:'opencode-go' as const,accountId:'ACCOUNT-PRIVATE',poolId:'POOL-PRIVATE'};
   const body=Buffer.from(JSON.stringify({usage:Object.fromEntries(['rolling','weekly','monthly'].map(w=>[w,{status:'ok',percent:92,resetsAt:'2026-12-31T00:00:00.000Z'}]))}));
   const q=await createGoQuotaObserver(binding,()=> 'fixture-only',async()=>({httpStatus:200,retryAfter:null,body}),()=>now).observe();
   assert.equal(recordQuotaCache(f.quotaCache,binding,q,now).state,'recorded');
   const r=inspectIssuePlanning(f.inventory,{checkout:f.checkout,registry:f.registry,quotaCache:f.quotaCache},now);
   assert.equal(r.checkout.baseStatus,'matches');assert.equal(r.checkout.worktrees?.registeredWorktrees,2);
   assert.equal('external' in r.registry&&r.registry.external.total,1);
   assert.equal('external' in r.registry&&r.registry.external.byState.idle,1);
   assert.equal('checkpoint' in r.quota&&r.quota.checkpoint,1);
   assert.equal(r.shadow.status,'not-configured');assert.equal(r.candidateCount,0);
   assert.equal(r.capacityVerified,false);assert.equal(r.dispatchAuthorized,false);assert.equal(r.claimsCreated,false);
   assert.doesNotMatch(JSON.stringify(r),/private-checkout|private-feature|SESSION-PRIVATE|AGENT-PRIVATE|ACCOUNT-PRIVATE|POOL-PRIVATE|example\/model/);
 }finally{f.clean();}
});
test('actual private shadow store, held and expired claim remain visible without granting capacity',{skip},()=>{
 const f=setup();try{
   const store=new ShadowIssueReservationStore(f.shadow,f.checkout),initial=store.initialize('REPO-DI',now);
   const synthetic:IssuePlannerInputV1={schemaVersion:1,repository:'REPO-DI',base:f.base,observedAt:at,coverage:'complete',paused:false,maxParallel:1,
     issues:[{number:1,kind:'task',status:'backlog',priority:'P1',createdAt:at,acceptance:'not-accepted',assignee:'operator',ownership:'unclaimed',branch:'none',dependencies:[],profileId:'PROFILE-FE',scope:{paths:['private-source'],resources:[],exclusive:false}}],
     claims:[],agents:[{agentId:'AGENT-PRIVATE',profileIds:['PROFILE-FE'],observedAt:at,readiness:'verified-available',permission:'eligible',budget:'available'}]};
   store.mutate({mode:'shadow',kind:'reserve',expectedHead:initial.head,requestId:'REF-PRIVATE',issueNumber:1,agentId:'AGENT-PRIVATE',inventory:synthetic,durationMs:1000},now);
   const before=readdirSync(f.shadow).sort();
   const r=inspectIssuePlanning(f.inventory,{checkout:f.checkout,shadow:f.shadow},now);
   assert.equal(r.shadow.held,1);assert.equal(r.decisions[0].shadowClaim,true);assert.equal(r.candidateCount,0);
   assert.equal(r.capacityVerified,false);assert.equal(r.dispatchAuthorized,false);assert.equal(r.claimsCreated,false);
   assert.deepEqual(readdirSync(f.shadow).sort(),before);
   assert.doesNotMatch(JSON.stringify(r),/private-checkout|private-feature|private-source|SESSION-PRIVATE|AGENT-PRIVATE|ACCOUNT-PRIVATE|POOL-PRIVATE|example\/model/);
   const later=inspectIssuePlanning(f.inventory,{checkout:f.checkout,shadow:f.shadow},now+1000);
   assert.equal(later.shadow.expiredUnreconciled,1);assert.equal(later.decisions[0].shadowClaim,true);assert.equal(later.candidateCount,0);
 }finally{f.clean();}
});
test('stale inventory, different checkout and empty shadow abstain; unconfigured roots not zero capacity',{skip},()=>{
 const f=setup();try{
   const r=inspectIssuePlanning({...f.inventory,base:{algorithm:'sha1',hash:'a'.repeat(40)}},{checkout:f.checkout,shadow:f.shadow},now+120001);
   assert.equal(r.inventory.coverage,'unavailable');assert.equal(r.checkout.baseStatus,'mismatch');assert.equal(r.checkout.repositoryIdentityVerified,false);
   assert.equal(r.shadow.status,'unavailable');assert.equal(r.shadow.held,null);assert.equal(r.decisions[0].shadowClaim,false);
   assert.equal(r.registry.status,'not-configured');assert.equal(r.quota.status,'not-configured');assert.equal(r.candidateCount,0);
 }finally{f.clean();}
});
test('actual shadow journal for different repository never supplies claims',{skip},()=>{
 const f=setup();try{
   new ShadowIssueReservationStore(f.shadow,f.checkout).initialize('REPO-OTHER',now);
   const r=inspectIssuePlanning(f.inventory,{checkout:f.checkout,shadow:f.shadow},now);
   assert.equal(r.shadow.status,'repository-mismatch');assert.equal(r.shadow.held,null);assert.equal(r.decisions[0].shadowClaim,false);
   assert.equal(r.candidateCount,0);
 }finally{f.clean();}
});
test('private disjoint grants, symlink rejection and CLI fail closed without echoing arbitrary arguments',{skip},()=>{
 const f=setup();try{
   symlinkSync(f.registry,join(f.parent,'registry-link'));
   assert.throws(()=>inspectIssuePlanning(f.inventory,{checkout:f.checkout,registry:join(f.parent,'registry-link')},now));
   assert.throws(()=>inspectIssuePlanning(f.inventory,{checkout:f.checkout,registry:f.registry,shadow:f.registry},now));
   assert.deepEqual(readdirSync(f.shadow),[]);
   const cli=join(__dirname,'issue-planner-cli.ts'),input=JSON.stringify({...f.inventory,observedAt:new Date().toISOString()});
   const a=spawnSync(process.execPath,['--import','tsx',cli,'--inspect','--checkout',f.checkout],{input,encoding:'utf8'});
   assert.equal(a.status,0,a.stderr);const r=JSON.parse(a.stdout);assert.equal(r.candidateCount,0);assert.equal(r.checkout.baseStatus,'matches');assert.equal(r.executionAuthorized,false);
   const b=spawnSync(process.execPath,['--import','tsx',cli,'--inspect','--checkout',f.checkout,'--execute','private-argument'],{input,encoding:'utf8'});
   assert.notEqual(b.status,0);assert.doesNotMatch(b.stderr,/private-argument|private-checkout/);
 }finally{f.clean();}
});


test('portable tasks plan consumes actual runtime inspection, never grants capacity',{skip},()=>{
 const f=setup();try{
   const fresh={...f.inventory,observedAt:new Date().toISOString()};
   const runtime=spawnSync(process.execPath,['--import','tsx',resolve(__dirname,'issue-planner-cli.ts'),'--inspect','--checkout',f.checkout],{encoding:'utf8',input:JSON.stringify(fresh),timeout:10000});
   assert.equal(runtime.status,0,runtime.stderr);
   const cli=spawnSync(process.execPath,[resolve(__dirname,'../../../packages/di-cli/bin/di.mjs'),'tasks','plan','--stdin','--json'],{encoding:'utf8',input:runtime.stdout,timeout:10000});
   assert.equal(cli.status,0,cli.stderr);const r=JSON.parse(cli.stdout).result;
   assert.equal(r.checkout,'matches');assert.equal(r.registeredWorktrees,1);assert.equal(r.issueCount,1);assert.equal(r.inventoryCoverage,'partial');assert.equal(r.decisions[0].reason,'inventory-incomplete');assert.equal(r.candidateCount,0);assert.equal(r.executionAuthorized,false);assert.equal(r.capacityVerified,false);assert.equal(r.modelCalls,0);
 }finally{f.clean();}
});
