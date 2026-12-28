import test from 'node:test';
import assert from 'node:assert/strict';
import {catalog,linkedIssue,planIssue,runWorkflow,makeApi} from './di-issue-workflow.mjs';

const repository = 'fixture-owner/fixture-repo';
const owner = 'fixture-owner';
const repo = {full_name:repository,owner:{type:'User',login:owner},fork:false,default_branch:'develop'};
const issue = (labels=[], props={}) => ({number:5,title:'Implementación',body:'',author_association:'OWNER',state:'open',state_reason:null,
  labels:labels.map(name=>({name})),assignees:[],...props});
const pr = (props={}) => ({number:20,title:'feat(agents): visible (#5)',body:'Refs #12',author_association:'OWNER',
  head:{repo:{full_name:repository}},base:{repo:{full_name:repository},ref:'develop'},state:'open',draft:false,merged:false,...props});
const plan = (labels,ctx={},props={}) => planIssue(issue(labels,props),{owner,...ctx});

test('one explicit primary issue; dependencies, fenced code, forks and untrusted authors never select a task',()=>{
  assert.equal(linkedIssue(pr(),repository),5);
  assert.equal(linkedIssue(pr({title:'No primary',body:'Refs #7\nDependencia #9'}),repository),7);
  for (const body of ['Refs #7\nRefs #8','See #7','Refs other/repo#7','\x60\x60\x60\nRefs #7\n\x60\x60\x60','  Refs #7','Refs #07','<!--\nRefs #7\n-->']) {
    assert.equal(linkedIssue(pr({title:'No primary',body}),repository),null);
  }
  assert.equal(linkedIssue(pr({author_association:'NONE'}),repository),null);
  assert.equal(linkedIssue(pr({head:{repo:{full_name:'other/repo'}}}),repository),null);
  assert.equal(linkedIssue(pr({base:{repo:{full_name:repository},ref:'main'}}),repository),null);
});

test('new issue gets owner and explicit triage, never trusts external priority text',()=>{
  const p = plan([],{}, {author_association:'NONE',title:'[P0] urgent',body:'P0'});
  assert.deepEqual(p.add,['status: backlog','priority: triage','type: triage','area: triage']);
  assert.equal(p.assign,true);
  assert.equal(plan([],{}, {title:'[P0 · bloqueo] something'}).priority,'priority: P0');
  assert.equal(plan([],{}, {body:'**Prioridad:** P2 (condicional)'}).priority,'priority: P2');
  assert.ok(plan([],{}, {title:'fix(agents): repair'}).add.includes('bug'));
  assert.ok(plan([],{}, {title:'[EPIC] roadmap'}).add.includes('epic'));
});

test('owner selection normalizes status and priority without removing unrelated labels',()=>{
  const labels=['status: blocked','status: in progress','status: review','priority: P0','priority: P2','bug','area: ui','area: triage','custom','type: triage','in progress'];
  const p=plan(labels,{requested:'status: in progress'},{assignees:[{login:owner},{login:'other'}]});
  assert.equal(p.status,'status: in progress');assert.equal(p.priority,'priority: P0');assert.equal(p.assign,false);
  assert.deepEqual(new Set(p.remove),new Set(['status: blocked','status: review','priority: P2','area: triage','type: triage','in progress']));
  assert.equal(plan(labels,{requested:'priority: P2'}).priority,'priority: P2');
  assert.equal(plan(['status: done']).status,'status: backlog');
});

test('PR lifecycle remains distinct from issue completion, multiple PRs and explicit blockers',()=>{
  const draft=pr({draft:true}),ready=pr(),merged=pr({state:'closed',merged:true}),abandoned=pr({state:'closed',merged:false});
  assert.equal(plan(['status: backlog'],{pr:draft,active:[draft]}).status,'status: in progress');
  assert.equal(plan(['status: in progress'],{pr:ready,active:[ready,draft]}).status,'status: review');
  assert.equal(plan(['status: review'],{pr:merged}).status,'status: validation');
  assert.equal(plan(['status: review'],{pr:merged,active:[ready]}).status,'status: review');
  assert.equal(plan(['status: review'],{pr:abandoned}).status,'status: in progress');
  assert.equal(plan(['status: blocked'],{pr:ready,active:[ready]}).status,'status: blocked');
  assert.equal(plan(['status: review'],{pr:merged},{state:'closed',state_reason:'completed'}).status,'status: done');
  for(const reason of ['not_planned','duplicate',null]) assert.equal(plan(['status: review'],{},{state:'closed',state_reason:reason}).status,'status: closed');
  assert.equal(planIssue(issue([],{pull_request:{}}),{owner}),null);
});

function fixture({initial=issue(['status: backlog','priority: P1','enhancement','area: agents','custom']),pull=pr(),open=[pull]}={}) {
  const calls=[];
  let current=structuredClone(initial);
  const api=async(method,path,body)=>{
    calls.push({method,path,body});
    if(method==='GET'&&path==='/')return repo;
    if(method==='GET'&&path==='/pulls/20')return pull;
    if(method==='GET'&&path.startsWith('/pulls?'))return open;
    if(method==='GET'&&path.startsWith('/labels?'))return Object.values(catalog);
    if(method==='GET'&&path.startsWith('/issues?'))return [current,{number:99,pull_request:{}}];
    if(method==='GET'&&path==='/issues/5')return structuredClone(current);
    if(method==='POST'&&path==='/issues/5/labels') {
      current.labels.push(...body.labels.filter(n=>!current.labels.some(l=>l.name===n)).map(name=>({name})));return current.labels;
    }
    if(method==='DELETE'&&path.startsWith('/issues/5/labels/')) {
      current.labels=current.labels.filter(l=>l.name!==decodeURIComponent(path.split('/').at(-1)));return null;
    }
    if(method==='POST'&&path==='/issues/5/assignees') {current.assignees.push(...body.assignees.map(login=>({login})));return current;}
    throw new Error('unexpected operation');
  };
  return {api,calls,get current(){return current}};
}

test('trusted event fetches live PR, updates one issue, preserves custom labels and is idempotent',async()=>{
  const f=fixture();
  const run=()=>runWorkflow({eventName:'pull_request_target',event:{repository:repo,pull_request:pr()},repository,api:f.api});
  assert.deepEqual(await run(),{processed:1});
  assert.deepEqual(f.current.labels.map(l=>l.name).sort(),['area: agents','custom','enhancement','priority: P1','status: review'].sort());
  assert.deepEqual(f.current.assignees,[{login:owner}]);
  const writes=f.calls.filter(c=>c.method!=='GET').length;
  await run();
  assert.equal(f.calls.filter(c=>c.method!=='GET').length,writes);
});

test('untrusted/fork PR event, PR-as-issue, and repository mismatch do not write',async()=>{
  const f=fixture({pull:pr({head:{repo:{full_name:'other/repo'}}})});
  const run=event=>runWorkflow({eventName:'pull_request_target',event,repository,api:f.api});
  assert.deepEqual(await run({repository:repo,pull_request:pr()}),{processed:0});
  assert.deepEqual(await run({repository:repo,pull_request:pr({author_association:'NONE'})}),{processed:0});
  assert.equal(f.calls.filter(c=>c.method!=='GET').length,0);
  await assert.rejects(run({repository:{full_name:'other/repo'},pull_request:pr()}));
  assert.deepEqual(await runWorkflow({eventName:'issues',event:{repository:repo,issue:{number:7,pull_request:{}}},repository,api:f.api}),{processed:0});
});

test('reconciliation takes only open issues, not PRs or arbitrary inputs',async()=>{
  const f=fixture({initial:issue(['status: validation','priority: P1','bug','area: ui'],{assignees:[{login:owner}]}),open:[]});
  assert.deepEqual(await runWorkflow({eventName:'workflow_dispatch',event:{repository:repo,inputs:{issue_number:''}},repository,api:f.api}),{processed:1});
  assert.equal(f.calls.filter(c=>c.method!=='GET').length,0);
  await assert.rejects(runWorkflow({eventName:'workflow_dispatch',event:{repository:repo,inputs:{issue_number:'5/labels'}},repository,api:f.api}));
});

test('API fixed origin, metadata route, redirect rejection, no arbitrary route',async()=>{
  const calls=[];
  const api=makeApi(repository,'fixture-authentication-value',async(url,opts)=>{calls.push({url,opts});return {ok:true,status:204};});
  await api('DELETE','/issues/5/labels/status%3A%20review');
  assert.equal(calls[0].url,'https://api.github.com/repos/'+repository+'/issues/5/labels/status%3A%20review');
  assert.equal(calls[0].opts.redirect,'error');
  await assert.rejects(api('GET','/actions/secrets'));
  await assert.rejects(api('GET','/../issues/5'));
  await assert.rejects(api('PATCH','/issues/5',{state:'closed'}));
  await assert.rejects(api('PUT','/pulls/20',{merged:true}));
  assert.throws(()=>makeApi('../repo','fixture-value'));
  assert.equal(calls.length,1);
});

test('daily reconciliation repairs missed active-PR review without inventing closed acceptance',async()=>{
  const f=fixture({initial:issue(['status: backlog','priority: P2','enhancement','area: agents'],{assignees:[{login:owner}]})});
  await runWorkflow({eventName:'schedule',event:{},repository,api:f.api});
  assert.ok(f.current.labels.some(l=>l.name==='status: review'));
  assert.ok(!f.current.labels.some(l=>l.name==='status: done'));
});

test('labels on a closed issue respect observed state, explicit owner label changes unblock',async()=>{
  const f=fixture({initial:issue(['status: blocked','status: in progress','priority: P1','bug','area: agents'],{assignees:[{login:owner}]})});
  await runWorkflow({eventName:'issues',event:{repository:repo,action:'labeled',sender:{login:owner},issue:{number:5},label:{name:'status: in progress'}},repository,api:f.api});
  assert.ok(f.current.labels.some(l=>l.name==='status: in progress'));
  assert.ok(!f.current.labels.some(l=>l.name==='status: blocked'));
  const closed=fixture({initial:issue(['status: review','priority: P1','bug','area: agents'],{state:'closed',state_reason:'completed',assignees:[{login:owner}]})});
  await runWorkflow({eventName:'issues',event:{repository:repo,action:'closed',issue:{number:5}},repository,api:closed.api});
  assert.ok(closed.current.labels.some(l=>l.name==='status: done'));
});

test('catalog initialization creates missing labels, recolors only managed labels, preserves other tags',async()=>{
  const changes=[];
  const old = [{name:'status: backlog',color:'ededed',description:null},{name:'custom',color:'ffffff',description:'custom'}];
  const api=async(method,path,body)=>{
    if(method==='GET'&&path==='/')return repo;
    if(method==='GET'&&path.startsWith('/labels?'))return old;
    if(method==='GET'&&(path.startsWith('/issues?')||path.startsWith('/pulls?')))return [];
    changes.push({method,path,body});
    return {};
  };
  await runWorkflow({eventName:'push',event:{repository:repo,ref:'refs/heads/develop'},repository,api});
  assert.equal(changes.length,Object.keys(catalog).length);
  assert.deepEqual(changes.filter(c=>c.method==='PATCH'),[{method:'PATCH',path:'/labels/status%3A%20backlog',body:{color:catalog['status: backlog'].color,description:catalog['status: backlog'].description}}]);
  assert.ok(changes.every(c=>c.method==='PATCH'||c.method==='POST'));
  await assert.rejects(runWorkflow({eventName:'push',event:{repository:repo,ref:'refs/heads/untrusted'},repository,api}));
});
