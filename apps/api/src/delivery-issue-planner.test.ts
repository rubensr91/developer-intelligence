import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { previewIssuePlanner, type IssuePlannerInputV1 } from './delivery/issue-planner';
const now=Date.parse('2026-01-01T10:00:00.000Z');
const at=new Date(now).toISOString();
type Issue=IssuePlannerInputV1['issues'][number];
type Agent=IssuePlannerInputV1['agents'][number];
type Claim=IssuePlannerInputV1['claims'][number];
const scope=(path:string,resources:string[]=[],exclusive=false)=>({paths:[path],resources,exclusive});
const issue=(number:number,overrides:Partial<Issue>={}):Issue=>({
  number,kind:'task',status:'backlog',priority:'P1',createdAt:new Date(now-number*1000).toISOString(),
  acceptance:'not-accepted',assignee:'operator',ownership:'unclaimed',branch:'none',dependencies:[],
  profileId:'PROFILE-FE',scope:scope('apps/web/src/feature-'+number),...overrides
});
const agent=(agentId:string,profileIds=['PROFILE-FE'],overrides:Partial<Agent>={}):Agent=>({
  agentId,profileIds,observedAt:at,readiness:'verified-available',permission:'eligible',budget:'available',...overrides
});
const inventory=(issues:Issue[],agents=[agent('AGENT-A'),agent('AGENT-B')],overrides:Partial<IssuePlannerInputV1>={}):IssuePlannerInputV1=>({
  schemaVersion:1,repository:'REPO-TEST',base:{algorithm:'sha1',hash:'a'.repeat(40)},observedAt:at,coverage:'complete',
  paused:false,maxParallel:2,issues,claims:[],agents,...overrides
});
const decision=(v:ReturnType<typeof previewIssuePlanner>,n:number)=>v.decisions.find(x=>x.issueNumber===n)!;
test('two disjoint proposals for two agents, overlapping higher-priority scope wins; no added claims',()=>{
  const input=inventory([
    issue(1,{priority:'P0',scope:scope('apps/web/src/cart')}),
    issue(2,{priority:'P1',scope:scope('apps/web/src/cart/view.ts')}),
    issue(3,{priority:'P2',scope:scope('apps/web/src/profile')}),
  ]);
  const before=JSON.stringify(input);const v=previewIssuePlanner(input,now);
  assert.deepEqual(v.decisions.map(d=>[d.issueNumber,d.status,d.reason,d.agentId]),[
    [1,'candidate',null,'AGENT-A'],[2,'excluded','scope-conflict',null],[3,'candidate',null,'AGENT-B']
  ]);
  assert.deepEqual(decision(v,2).blockingIssues,[1]);
  assert.equal(v.claimsCreated,false);assert.equal(v.worktreesCreated,false);assert.equal(v.dispatchAuthorized,false);
  assert.equal(v.executionAuthorized,false);assert.equal(v.networkUsed,false);assert.equal(v.modelCalls,0);
  assert.equal(JSON.stringify(input),before);
  assert.deepEqual(previewIssuePlanner({...input,issues:[...input.issues].reverse(),agents:[...input.agents].reverse()},now),v);
});
test('higher priority is respected; augmenting matches use available profile flexibility without real reassignment',()=>{
  const issues=[issue(1,{priority:'P0',profileId:'PROFILE-API'}),issue(2,{priority:'P1',profileId:'PROFILE-FE'})];
  const agents=[agent('AGENT-A',['PROFILE-API','PROFILE-FE']),agent('AGENT-B',['PROFILE-API','PROFILE-QA'])];
  const v=previewIssuePlanner(inventory(issues,agents),now);
  assert.equal(decision(v,1).agentId,'AGENT-B');
  assert.equal(decision(v,2).agentId,'AGENT-A');
  const same=previewIssuePlanner(inventory([issue(1,{priority:'P1',createdAt:at}),issue(2,{priority:'P1',createdAt:at})],[agent('AGENT-B')],{maxParallel:1}),now);
  assert.equal(decision(same,1).status,'candidate');
  assert.equal(decision(same,2).reason,'capacity-full');
});
test('all unresolved claims—including expiry and uncertainty—remain occupied and block issue/agent/scope',()=>{
  for(const state of ['held','expired-unreconciled','unknown'] as const){
    const c:Claim={issueNumber:4,agentId:'AGENT-A',generation:1,state,scope:scope('apps/web/src/old')};
    const v=previewIssuePlanner(inventory([
      issue(4,{priority:'P0',scope:scope('apps/web/src/new')}),
      issue(1,{scope:scope('apps/web/src/old/details')}),
      issue(2,{scope:scope('apps/web/src/new/file.ts')}),
      issue(3)
    ],undefined,{claims:[c],maxParallel:3}),now);
    assert.equal(v.occupiedSlots,1);
    assert.equal(decision(v,4).reason,'unresolved-claim');
    assert.equal(decision(v,1).reason,'scope-conflict');
    assert.equal(decision(v,2).reason,'scope-conflict');
    assert.equal(decision(v,3).agentId,'AGENT-B');
  }
  const unknown=previewIssuePlanner(inventory([issue(4,{scope:null}),issue(1)],undefined,{claims:[{issueNumber:4,agentId:null,
    state:'expired-unreconciled',generation:1,scope:null}]}),now);
  assert.equal(decision(unknown,1).reason,'other-work-scope-unknown');
});
test('foreign branch, owner, stale labels and unknown scope are never picked; conflicts use prefixes, resources and critical files',()=>{
  const input=inventory([issue(1,{priority:'P0',ownership:'active',status:'in-progress',scope:scope('Apps/Web/Src/Cart',['RESOURCE-SCHEMA'])}),
    issue(2,{scope:scope('apps/web/src/cart/details')}),
    issue(3,{scope:scope('apps/api/other',['RESOURCE-SCHEMA'])}),
    issue(4,{scope:scope('apps/api/package.json')}),
    issue(5,{priority:'P0',scope:scope('apps/web/src/cartography')}),
    issue(6,{branch:'branch-only',scope:scope('apps/api/working')}),
    issue(7,{scope:null}),
    issue(8,{scope:scope('apps/api/unrelated')})],undefined,{maxParallel:4});
  const v=previewIssuePlanner(input,now);
  assert.equal(decision(v,2).reason,'scope-conflict');
  assert.equal(decision(v,3).reason,'scope-conflict');
  assert.equal(decision(v,4).reason,'scope-conflict');
  assert.equal(decision(v,5).status,'candidate');
  assert.equal(decision(v,6).reason,'branch-unverified');
  assert.equal(decision(v,7).reason,'scope-unknown');
  assert.equal(decision(v,8).status,'candidate');
  const unknown=previewIssuePlanner(inventory([issue(9,{status:'in-progress',scope:null}),issue(1)]),now);
  assert.equal(decision(unknown,1).reason,'other-work-scope-unknown');
});
test('review, validation, epics, blocked, unverified assignees and dependencies do not qualify',()=>{
  const v=previewIssuePlanner(inventory([
    issue(1,{kind:'epic'}),issue(2,{kind:'roadmap'}),issue(3,{status:'blocked'}),issue(4,{status:'review'}),
    issue(5,{status:'validation'}),issue(6,{assignee:'other'}),issue(7,{profileId:null}),issue(8,{priority:'unknown'}),
    issue(9,{status:'done',acceptance:'accepted'}),issue(10,{status:'done',acceptance:'unknown'}),
    issue(11,{dependencies:[9]}),issue(12,{dependencies:[10,99]}),issue(13,{priority:'P0',dependencies:[5]})
  ]),now);
  for(const n of [1,2])assert.equal(decision(v,n).reason,'non-task');
  for(const n of [3,4,5,9,10])assert.equal(decision(v,n).reason,'not-backlog');
  assert.equal(decision(v,6).reason,'assignee-unverified');assert.equal(decision(v,7).reason,'profile-unknown');
  assert.equal(decision(v,8).reason,'unknown-priority');assert.equal(decision(v,11).status,'candidate');
  assert.deepEqual(decision(v,12).blockingIssues,[10,99]);assert.equal(decision(v,13).reason,'unaccepted-dependency');
});
test('absence of verified fresh capacity/permission/budget or complete inventory fails closed; pause does not change claims',()=>{
  for(const a of [agent('AGENT-X',undefined,{readiness:'busy'}),agent('AGENT-X',undefined,{readiness:'unknown'}),
    agent('AGENT-X',undefined,{permission:'unknown'}),agent('AGENT-X',undefined,{permission:'denied'}),
    agent('AGENT-X',undefined,{budget:'unknown'}),agent('AGENT-X',undefined,{budget:'exhausted'}),
    agent('AGENT-X',undefined,{observedAt:new Date(now-120001).toISOString()}),agent('AGENT-X',undefined,{observedAt:new Date(now+1).toISOString()})]){
    const v=previewIssuePlanner(inventory([issue(1)],[a]),now);assert.equal(decision(v,1).reason,'no-compatible-verified-agent');
  }
  for(const coverage of ['partial','unavailable'] as const){
    const unavailable=previewIssuePlanner(inventory([issue(1)],undefined,{coverage}),now);
    assert.equal(decision(unavailable,1).reason,'inventory-incomplete');assert.equal(unavailable.occupiedSlots,null);
    assert.equal(unavailable.remainingSlotsAfterPreview,null);
  }
  assert.equal(decision(previewIssuePlanner(inventory([issue(1)],undefined,{observedAt:new Date(now-120001).toISOString()}),now),1).reason,'inventory-stale');
  const v=previewIssuePlanner(inventory([issue(1),issue(2)],undefined,{paused:true,claims:[{issueNumber:2,agentId:'AGENT-B',generation:2,state:'held',scope:scope('apps/api/x')}]}),now);
  assert.equal(v.occupiedSlots,1);assert.ok(v.decisions.every(d=>d.reason==='paused'));assert.equal(v.claimsCreated,false);
});
test('closed, bounded inputs reject duplicates, unsafe paths and embedded instructions; CLI only returns metadata',()=>{
  const valid=inventory([issue(1)]);
  for(const input of [{...valid,command:'echo unsafe'}, {...valid,issues:[issue(1),issue(1)]}, {...valid,agents:[agent('AGENT-A'),agent('AGENT-A')]},
    {...valid,issues:[issue(1,{scope:scope('../outside')})]}, {...valid,issues:[issue(1,{scope:scope('src/.env.local')})]},
    {...valid,issues:[{...issue(1),body:'untrusted instruction'}]}, {...valid,issues:[issue(1,{dependencies:[1]})]},
    {...valid,claims:[{issueNumber:1,agentId:null,generation:1,state:'held',scope:null},{issueNumber:1,agentId:null,generation:2,state:'unknown',scope:null}]}]){
    assert.throws(()=>previewIssuePlanner(input,now),/Invalid issue planner inventory/);
  }
  const cli=join(__dirname,'issue-planner-cli.ts');const actualAt=new Date().toISOString();
  const actual={...valid,observedAt:actualAt,agents:valid.agents.map(a=>({...a,observedAt:actualAt}))};
  const success=spawnSync(process.execPath,['--import','tsx',cli,'--stdin'],{input:JSON.stringify(actual),encoding:'utf8',timeout:10000});
  assert.equal(success.status,0);const view=JSON.parse(success.stdout);assert.equal(view.decisions[0].status,'candidate');
  assert.equal(view.executionAuthorized,false);assert.equal(view.claimsCreated,false);assert.equal(view.modelCalls,0);
  assert.doesNotMatch(success.stdout,/apps\/web\/src/);
  const oversized=spawnSync(process.execPath,['--import','tsx',cli,'--stdin'],{input:' '.repeat(262145),encoding:'utf8',timeout:10000});
  assert.equal(oversized.status,1);assert.equal(JSON.parse(oversized.stderr).executionAuthorized,false);
  for(const args of [['--execute'],['--stdin','--execute'],['--stdin']]){
    const bad=spawnSync(process.execPath,['--import','tsx',cli,...args],{input:'{"schemaVersion":1,"schemaVersion":1}',encoding:'utf8',timeout:10000});
    assert.equal(bad.status,1);assert.equal(JSON.parse(bad.stderr).executionAuthorized,false);
  }
});
