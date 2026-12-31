import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, writeFileSync, readFileSync, chmodSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  githubResponseFailure, inspectReleaseFixture, parseReleaseConfig, readReleaseConfig,
  releaseFailureDetails, requireFreshPublicRelease
} from './di-release-attestation.mjs';
const config={schemaVersion:1,repository:'fixture/di',repositoryId:'101',origin:'https://github.com/fixture/di.git',branch:'develop',workflowId:'200'};
const head='a'.repeat(40),other='b'.repeat(40),now='2026-01-01T10:00:00.000Z',base='/repos/fixture/di';
const refs=()=>({ref:'refs/heads/develop',object:{type:'commit',sha:head}});
const repository={id:101,full_name:'fixture/di',clone_url:config.origin,private:false,visibility:'public',archived:false,disabled:false,size:1000};
const run={id:300,workflow_id:200,path:'.github/workflows/ci.yml',head_branch:'develop',head_sha:head,event:'push',status:'completed',conclusion:'success',run_attempt:1,repository:{id:101,full_name:'fixture/di'},head_repository:{id:101,full_name:'fixture/di'},updated_at:now};
const gateNames=['Verify runtime versions','Install dependencies','DI self-check on exact materialized revision','Secret scan tree and commit range','Lint','Test','Build','Validate Compose PostgreSQL and run database tests','Smoke API and web','Web E2E tests'];
const jobs=()=>['22.22.3','24.24.0','26.15.1'].map((runtime,i)=>({id:900+i,run_id:300,run_attempt:1,head_sha:head,head_branch:'develop',workflow_name:'CI',name:`verify (${runtime})`,status:'completed',conclusion:'success',steps:gateNames.map(name=>({name,status:'completed',conclusion:'success'}))}));
function fixture(change=(v)=>v){const paths=[];return {paths,reader:async path=>{paths.push(path);let v;if(path===base)v=repository;else if(path===`${base}/git/ref/heads/develop`)v=refs();else if(path===`${base}/actions/workflows/200`)v={id:200,path:'.github/workflows/ci.yml',name:'CI',state:'active'};else if(path===`${base}/actions/workflows/200/runs?branch=develop&event=push&head_sha=${head}&per_page=20&page=1`)v={total_count:1,workflow_runs:[run]};else if(path===`${base}/actions/runs/300/attempts/1/jobs?per_page=100&page=1`)v={total_count:3,jobs:jobs()};else if(path===`${base}/actions/runs/300`)v=run;else throw Error('unexpected GET');return change(structuredClone(v),path,paths);}};}
const inspect=f=>inspectReleaseFixture(config,f.reader,()=>new Date(now));
test('closed config identity and explicit CLI read-only activation; private paths only, no raw error',()=>{
 assert.deepEqual(parseReleaseConfig(config),config);for(const v of [{...config,origin:'https://example.invalid/a'},{...config,repository:'fixture/../x'},{...config,branch:'main'},{...config,apiKey:'example-private'},{...config,repositoryId:'0'},{...config,workflowId:'9007199254740999'}])assert.throws(()=>parseReleaseConfig(v));
 const d=mkdtempSync(join(realpathSync(tmpdir()),'di-release-'));try{const p=join(d,'config.json');writeFileSync(p,JSON.stringify(config),{mode:0o600});assert.deepEqual(readReleaseConfig(p),config);chmodSync(p,0o644);assert.throws(()=>readReleaseConfig(p));chmodSync(p,0o600);symlinkSync(p,join(d,'alias.json'));assert.throws(()=>readReleaseConfig(join(d,'alias.json')));
 const script=new URL('./di-release-attestation.mjs',import.meta.url).pathname;const call=args=>spawnSync(process.execPath,[script,...args],{encoding:'utf8'});assert.equal(JSON.parse(call([]).stdout).network,false);assert.notEqual(call(['--config',p]).status,0);const r=call(['--config',join(d,'missing-private'),'--execute']);assert.notEqual(r.status,0);assert.doesNotMatch(r.stderr,/missing-private/);
 }finally{rmSync(d,{recursive:true,force:true});}
});
test('synthetic official API shape, exact successful attempt and all matrix gates, never a trusted permit',async()=>{
 const f=fixture(),v=await inspect(f);assert.equal(v.sha,head);assert.equal(v.ci.runId,'300');assert.equal(v.ci.jobs.length,3);assert.equal(v.executionAuthorized,false);assert.equal(v.providerIdentityVerified,false);assert.equal(f.paths.filter(x=>x.endsWith('/git/ref/heads/develop')).length,2);assert.equal(f.paths.length,7);assert.throws(()=>requireFreshPublicRelease(v,config,new Date(now)));assert.ok(Object.isFrozen(v.ci.jobs[0].checks));
});
test('deny public repository mismatch, private/archive/size, wrong ref/workflow, ambiguous or mismatched CI and rerun during inspection',async()=>{
 const failures=[v=>{if(v.full_name)v.id=99;return v;},v=>{if(v.private===false)v.private=true;return v;},v=>{if(v.archived===false)v.archived=true;return v;},v=>{if(v.size)v.size=100001;return v;},v=>{if(v.object)v.object.sha=other;return v;},v=>{if(v.state==='active')v.id=201;return v;},v=>{if(v.workflow_runs)v.total_count=2;return v;},v=>{if(v.workflow_runs)v.workflow_runs[0].event='pull_request';return v;},v=>{if(v.workflow_runs)v.workflow_runs[0].head_sha=other;return v;},v=>{if(v.workflow_runs)v.workflow_runs[0].conclusion='failure';return v;},v=>{if(v.workflow_runs)v.workflow_runs[0].head_repository.id=99;return v;},(v,path)=>{if(path===`${base}/actions/runs/300`)v.run_attempt=2;return v;},(v,path,paths)=>{if(v.object&&paths.filter(x=>x===path).length===2)v.object.sha=other;return v;}];
 for(const f of failures)await assert.rejects(inspect(fixture(f)));
});
test('reject missing/skipped/duplicate gate or runtime and wrong attempt, SHA or paginated count',async()=>{
  for(const mutate of [v=>{v.total_count=4;},v=>{v.jobs.pop();},v=>{v.jobs[1].name=v.jobs[0].name;},v=>{v.jobs[0].steps.pop();},v=>{v.jobs[0].steps[0].conclusion='skipped';},v=>{v.jobs[0].steps.push(v.jobs[0].steps[0]);},v=>{v.jobs[0].run_attempt=2;},v=>{v.jobs[0].head_sha=other;},v=>{v.jobs[0].conclusion=null;}])await assert.rejects(inspect(fixture(v=>{if(v.jobs)mutate(v);return v;})));
});

test('only an exact release run gets a precise CI outcome before jobs or activation', async () => {
  const cases = [
    [{ total_count: 0, workflow_runs: [] }, 'ci-not-found'],
    [{ total_count: 1, workflow_runs: [{ ...run, status: 'queued', conclusion: null }] }, 'ci-pending'],
    [{ total_count: 1, workflow_runs: [{ ...run, conclusion: 'failure' }] }, 'ci-not-successful'],
    [{ total_count: 1, workflow_runs: [{ ...run, conclusion: 'cancelled' }] }, 'ci-not-successful'],
    [{ total_count: 1, workflow_runs: [{ ...run, head_sha: other, status: 'queued', conclusion: null }] }, 'release-evidence-unverified'],
    [{ total_count: 1, workflow_runs: [{ ...run, status: 'queued', conclusion: 'success' }] }, 'release-evidence-unverified'],
    [{ total_count: 2, workflow_runs: [run] }, 'release-evidence-unverified']
  ];
  for (const [result, reason] of cases) {
    const f = fixture(v => v.workflow_runs ? result : v);
    await assert.rejects(inspect(f), error => {
      assert.deepEqual(releaseFailureDetails(error), { reason });
      return true;
    });
    assert.equal(f.paths.some(path => path.includes('/attempts/')), false);
  }
});

test('GitHub cooldown uses the later provider bound and never exposes HTTP bodies or headers', () => {
  const at = Date.parse(now);
  const retryAt = seconds => new Date(at + seconds * 1000).toISOString();
  const failure = (status, headers) => releaseFailureDetails(githubResponseFailure(status, headers, at));
  assert.deepEqual(failure(403, {
    'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(at / 1000 + 2400), 'retry-after': '60'
  }), { reason: 'github-rate-limited', retryAt: retryAt(2400) });
  assert.deepEqual(failure(403, { 'retry-after': new Date(at + 120000).toUTCString() }),
    { reason: 'github-rate-limited', retryAt: retryAt(120) });
  assert.deepEqual(failure(429, { 'retry-after': 'arbitrary text' }),
    { reason: 'github-rate-limited', retryAt: retryAt(900) });
  assert.deepEqual(failure(403, { 'x-ratelimit-remaining': '31', 'x-ratelimit-reset': String(at / 1000 + 60) }),
    { reason: 'release-evidence-unverified' });
  assert.deepEqual(failure(403, {}), { reason: 'release-evidence-unverified' });
  assert.deepEqual(failure(503, {}), { reason: 'github-unavailable' });
  assert.equal(failure(200, {}), null);
  assert.equal(releaseFailureDetails({ reason: 'github-rate-limited', retryAt: 'anything' }), null);
});

const v2Full='DI release policy v2 full',v2Compat='DI release policy v2 compatibility',v2Test='DI release policy v2 runtime compatibility tests';
const v2Common=['Select CI validation profile','CI profile contract tests','Record DI dogfood observations','Save DI dogfood observations'];
const omitted=['DI self-check on exact materialized revision','Secret scan tree and commit range','Lint','Test','Validate Compose PostgreSQL and run database tests','Web E2E tests'];
const step=(name,conclusion='success')=>({name,status:'completed',conclusion});
function profileV2(v,secondary=[true,true]){
  if(!v.jobs)return v;
  v.jobs.forEach((j,i)=>{
    const compat=i<2&&secondary[i];
    if(compat)for(const g of j.steps)if(omitted.includes(g.name))g.conclusion='skipped';
    j.steps.push(...v2Common.map(name=>step(name)),step(v2Full,compat?'skipped':'success'),step(v2Compat,compat?'success':'skipped'),step(v2Test,compat?'success':'skipped'),step('Build DI criterion trace report',compat?'skipped':'success'));
  });
  return v;
}
test('v2 exact successful primary plus two explicit compatibility jobs; omitted gates honestly not-run',async()=>{
  const evidence=await inspect(fixture(v=>profileV2(v)));
  assert.equal(evidence.schemaVersion,2);assert.equal(evidence.ci.validationPolicy,'profiled-v2');
  for(const [i,j] of evidence.ci.jobs.entries()){
    assert.equal(j.profile,i===2?'full':'compatibility');
    assert.equal(j.compatibilityTests,i===2?'not-run':'pass');
    for(const [name,outcome] of Object.entries(j.checks))assert.equal(outcome,i===2||name==='build'||name==='smoke'?'pass':'not-run');
  }
  assert.equal(evidence.executionAuthorized,false);assert.equal(evidence.providerIdentityVerified,false);assert.throws(()=>requireFreshPublicRelease(evidence,config,new Date(now)));
  const historical=await inspect(fixture());assert.equal(historical.schemaVersion,1);assert.equal(historical.ci.validationPolicy,undefined);assert.equal(historical.ci.jobs[0].profile,undefined);
});
test('v2 all-full matrix remains valid and does not skip any gate',async()=>{
  const evidence=await inspect(fixture(v=>profileV2(v,[false,false])));
  assert.equal(evidence.schemaVersion,2);assert.ok(evidence.ci.jobs.every(j=>j.profile==='full'&&j.compatibilityTests==='not-run'&&Object.values(j.checks).every(x=>x==='pass')));
});
test('v2 refuses inconsistent profiles, primary compatibility, missing/duplicate markers, missing gates, false skips, stale jobs and downgrade',async()=>{
  const find=(j,name)=>j.steps.find(s=>s.name===name);
  const remove=(j,name)=>{j.steps=j.steps.filter(s=>s.name!==name);};
  const negatives=[
    v=>{profileV2(v,[true,false]);},
    v=>{profileV2(v);const j=v.jobs[2];find(j,v2Full).conclusion='skipped';find(j,v2Compat).conclusion='success';find(j,v2Test).conclusion='success';for(const name of omitted)find(j,name).conclusion='skipped';find(j,'Build DI criterion trace report').conclusion='skipped';},
    v=>{profileV2(v);remove(v.jobs[0],v2Full);},
    v=>{profileV2(v);remove(v.jobs[1],v2Compat);},
    v=>{profileV2(v);v.jobs[0].steps.push(step(v2Compat));},
    v=>{profileV2(v);find(v.jobs[0],v2Full).conclusion='success';},
    v=>{profileV2(v);find(v.jobs[0],v2Compat).status='in_progress';},
    v=>{profileV2(v);find(v.jobs[0],v2Test).conclusion='skipped';},
    v=>{profileV2(v);remove(v.jobs[0],v2Test);},
    v=>{profileV2(v);find(v.jobs[0],'Build').conclusion='failure';},
    v=>{profileV2(v);find(v.jobs[1],'Smoke API and web').conclusion='skipped';},
    v=>{profileV2(v);find(v.jobs[1],'Install dependencies').conclusion='skipped';},
    v=>{profileV2(v);remove(v.jobs[0],'Secret scan tree and commit range');},
    v=>{profileV2(v);find(v.jobs[0],'Lint').conclusion='success';},
    v=>{profileV2(v);find(v.jobs[2],'Test').conclusion='skipped';},
    v=>{profileV2(v);find(v.jobs[2],'DI self-check on exact materialized revision').conclusion='skipped';},
    v=>{profileV2(v);remove(v.jobs[2],'Build DI criterion trace report');},
    v=>{profileV2(v);find(v.jobs[1],'Save DI dogfood observations').conclusion='skipped';},
    v=>{profileV2(v);find(v.jobs[0],'CI profile contract tests').conclusion='failure';},
    v=>{profileV2(v);v.jobs[1].run_attempt=2;},
    v=>{profileV2(v);v.jobs[0].head_sha=other;},
    v=>{profileV2(v);v.jobs[1].id=v.jobs[0].id;},
    v=>{profileV2(v);v.jobs[0].steps=v.jobs[0].steps.filter(s=>![v2Full,v2Compat,v2Test].includes(s.name));},
    v=>{profileV2(v);for(const j of v.jobs)j.steps=j.steps.filter(s=>![v2Full,v2Compat,v2Test].includes(s.name));},
    v=>{v.jobs[0].steps.push(step(v2Test,'skipped'));}
  ];
  for(const [i,mutate] of negatives.entries())await assert.rejects(inspect(fixture(v=>{if(v.jobs)mutate(v);return v;})),undefined,`negative ${i}`);
});

test('PR-only application gate collision: legacy full push with all skipped is accepted, never partial or mixed evidence',async()=>{
 const names=['Runtime compatibility tests','Application compatibility tests'];
 for(const name of names){
  const legacy=v=>{if(v.jobs)for(const j of v.jobs)j.steps.push(step(name,'skipped'));return v;};
  const verified=await inspect(fixture(legacy));
  assert.equal(verified.schemaVersion,1);
  assert.ok(verified.ci.jobs.every(j=>Object.values(j.checks).every(x=>x==='pass')));
  const negative=[
   v=>{legacy(v);v.jobs[0].steps.find(s=>s.name===name).conclusion='success';},
   v=>{legacy(v);v.jobs[1].steps=v.jobs[1].steps.filter(s=>s.name!==name);},
   v=>{legacy(v);v.jobs[0].steps.push(step(name,'skipped'));},
   v=>{legacy(v);v.jobs[0].steps.find(s=>s.name==='Test').conclusion='skipped';},
   v=>{legacy(v);v.jobs[0].steps.find(s=>s.name===name).status='in_progress';},
   v=>{legacy(v);for(const j of v.jobs)j.steps.push(step(names.find(n=>n!==name),'skipped'));},
   v=>{legacy(v);v.jobs[0].steps.push(step(v2Test,'skipped'));},
  ];
  for(const mutate of negative)await assert.rejects(inspect(fixture(v=>{if(v.jobs)mutate(v);return v;})));
 }
 // Even a complete v2 marker set may not mix with the historical alias.
 await assert.rejects(inspect(fixture(v=>{profileV2(v);if(v.jobs)for(const j of v.jobs)j.steps.push(step(names[0],'skipped'));return v;})));
 const future=await inspect(fixture(v=>{profileV2(v);if(v.jobs)for(const j of v.jobs)j.steps.push(step(names[1],'skipped'));return v;}));
 assert.equal(future.schemaVersion,2);
});

test('current CI PR application gate never emits the historical alias or reserved release v2 gate names',()=>{
 const workflow=readFileSync(new URL('../workflows/ci.yml',import.meta.url),'utf8');
 const names=[...workflow.matchAll(/^\s*- name: ([^\r\n]+)$/gm)].map(match=>match[1].trim());
 assert.equal(names.filter(n=>n==='Application compatibility tests').length,1);
 for(const name of ['Runtime compatibility tests',v2Full,v2Compat,v2Test])assert.ok(!names.includes(name),name);
});
