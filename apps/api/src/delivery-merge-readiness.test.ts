import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync,spawnSync } from 'node:child_process';
import { mkdirSync,mkdtempSync,rmSync,writeFileSync } from 'node:fs';
import { dirname,join } from 'node:path';
import { tmpdir } from 'node:os';
import { dogfoodCheck,dogfoodChecks,dogfoodRuntimes } from './delivery/dogfood';
import { assessMergeReadiness } from './delivery/merge-readiness';
const git=(repo:string,...args:string[])=>execFileSync('/usr/bin/git',['-c','user.name=Fixture','-c','user.email=fixture@example.invalid',...args],{cwd:repo,encoding:'utf8',env:{PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',LC_ALL:'C'},stdio:['ignore','pipe','pipe']}).trim();
const instant='2026-01-01T10:00:00.000Z',now=Date.parse(instant),later='2026-01-01T10:00:01.000Z';
const path='.github/di-scopes/TASK-DI-337/DEL-FIXTURE.json';
function fixture(file='apps/api/src/delivery/example.ts') {
  const root=mkdtempSync(join(tmpdir(),'di-merge-ready-'));
  git(root,'init','--object-format=sha1','-q','-b','develop');mkdirSync(join(root,dirname(file)),{recursive:true});writeFileSync(join(root,file),'base\n');git(root,'add','.');git(root,'commit','-qm','base');const base=git(root,'rev-parse','HEAD');
  git(root,'switch','-qc','feature');mkdirSync(join(root,dirname(path)),{recursive:true});
  writeFileSync(join(root,path),JSON.stringify({schemaVersion:1,taskId:'TASK-DI-337',base:{algorithm:'sha1',hash:base},allowedPrefixes:[path,file],sensitivePrefixes:['.github',...(file.endsWith('package.json')?[file]:[])],trace:{revision:1,objective:'Scope fixture',requirements:[{id:'REQ-FIXTURE',statement:'Observe local candidate',criteria:[{id:'AC-FIXTURE',expected:'Match manifest and CI',checks:['scope','test'],paths:[path,file]}]}]}}));
  writeFileSync(join(root,file),'candidate\n');git(root,'add','.');git(root,'commit','-qm','head');const head=git(root,'rev-parse','HEAD');git(root,'switch','-q','develop');git(root,'merge','--no-ff','-qm','candidate','feature');const candidate=git(root,'rev-parse','HEAD');
  const manifest=dogfoodCheck(root,base,candidate,head);
  return {root,base,head,candidate,manifest,clean:()=>rmSync(root,{recursive:true,force:true})};
}
function evidence(f:ReturnType<typeof fixture>,reduced:'full'|'compatibility'|'context'|'quota'|'cli'|'application'='full'){
  const refs={repositoryId:17,headRepositoryId:17,pr:12,baseRef:'develop',develop:f.base,prBase:f.base,head:f.head,candidate:f.candidate,at:instant,state:'open',draft:false,mergeable:true,reviews:'clear'};
  const steps=[...dogfoodChecks,'profile','profileContract','context','quota','cli','application','trace','artifact'];
  const jobs=dogfoodRuntimes.map(runtime=>{
    const profile=runtime==='26.15.1'?'full':reduced;
    const required=profile==='full'?[...dogfoodChecks,'profile','profileContract','trace','artifact']:profile==='context'?['build','smoke','profile','profileContract','context','artifact']:profile==='quota'?['secrets','scope','lint','build','smoke','profile','profileContract','quota','trace','artifact']:profile==='cli'?['secrets','scope','lint','build','smoke','profile','profileContract','cli','trace','artifact']:profile==='application'?['build','smoke','profile','profileContract','application','artifact']:['build','smoke','profile','profileContract','artifact'];
    return {runtime,profile,runAttempt:1,conclusion:'success',steps:Object.fromEntries(steps.map(k=>[k,required.some(r=>r===k)?'pass':'not-run'])),artifact:{name:`di-dogfood-${runtime}-${f.candidate}`,expired:false}};
  });
  return {schemaVersion:1,first:refs,last:{...refs,at:later},run:{repositoryId:17,pr:12,id:99,attempt:1,base:f.base,head:f.head,candidate:f.candidate,manifestDigest:f.manifest.manifest.manifestDigest,status:'completed',conclusion:'success',inventoryComplete:true,jobs}};
}
test('exact materialized candidate and all current gates are consistent but cannot authorize a merge',()=>{
  const f=fixture();try{const input=evidence(f),r=assessMergeReadiness(f.root,input,now+1000);assert.equal(r.status,'consistent-reported-only');assert.equal(r.scopeChecked,true);assert.equal(r.observedJobs,3);assert.equal(r.mergeAuthorized,false);assert.equal(r.atomicBaseGuard,false);assert.equal(r.providerAuthenticated,false);assert.equal(r.modelCalls,0);assert.doesNotMatch(JSON.stringify(r),new RegExp(f.root));
  }finally{f.clean();}
});
test('competing candidate changes develop; stale base, head, and CI candidate stop before reading checkout',()=>{
  const a=fixture();try{const input=evidence(a);
    // Real sibling feature from the exact same base, with a different tree.
    const declared=git(a.root,'show',`${a.head}:${path}`);git(a.root,'switch','--detach',a.base);
    git(a.root,'switch','-qc','other');mkdirSync(join(a.root,dirname(path)),{recursive:true});writeFileSync(join(a.root,path),declared);
    writeFileSync(join(a.root,'apps/api/src/delivery/example.ts'),'other candidate\n');git(a.root,'add','.');git(a.root,'commit','-qm','other head');const otherHead=git(a.root,'rev-parse','HEAD');
    git(a.root,'switch','--detach',a.base);git(a.root,'merge','--no-ff','-qm','other candidate','other');const otherCandidate=git(a.root,'rev-parse','HEAD');
    const otherManifest=dogfoodCheck(a.root,a.base,otherCandidate,otherHead);
    const second=evidence({...a,head:otherHead,candidate:otherCandidate,manifest:otherManifest});assert.equal(assessMergeReadiness(a.root,second,now+1000).status,'consistent-reported-only');
    git(a.root,'switch','-q','develop');assert.equal(git(a.root,'rev-parse','HEAD'),a.candidate);
    const stale=structuredClone(second);stale.last.develop=a.candidate;assert.equal(assessMergeReadiness('/unavailable',stale,now+1000).status,'stale-base');
    const moved=structuredClone(input);moved.last.head=otherHead;assert.equal(assessMergeReadiness('/unavailable',moved,now+1000).status,'stale-head');
    const staleRun=structuredClone(input);staleRun.run.candidate=otherCandidate;assert.equal(assessMergeReadiness('/unavailable',staleRun,now+1000).status,'stale-candidate');
    assert.equal(assessMergeReadiness(a.root,input,now+121000).status,'refs-unavailable');
  }finally{a.clean();}
});
test('only policy-admitted reduced profiles accepted; context needs its own focused check',()=>{
  for(const [file,profile] of [['README.md','compatibility'],['apps/api/src/delivery/context-gateway.ts','context']] as const){
    const f=fixture(file);try{const input=evidence(f,profile);assert.equal(assessMergeReadiness(f.root,input,now+1000).status,'consistent-reported-only');
      const wrong=structuredClone(input);wrong.run.jobs[0].profile='full';assert.equal(assessMergeReadiness(f.root,wrong,now+1000).status,'profile-mismatch');
      if(profile==='context'){input.run.jobs[0].steps.context='not-run';assert.equal(assessMergeReadiness(f.root,input,now+1000).status,'ci-incomplete');}
    }finally{f.clean();}
  }
  const f=fixture();try{assert.equal(assessMergeReadiness(f.root,evidence(f,'compatibility'),now+1000).status,'profile-mismatch');}finally{f.clean();}
});
test('quota reduced profile needs focused quota, secrets, scope, lint and trace; older full schema remains readable',()=>{
  const f=fixture('apps/api/src/delivery/quota-observation.ts');try{
    const input=evidence(f,'quota');assert.equal(assessMergeReadiness(f.root,input,now+1000).status,'consistent-reported-only');
    for(const gate of ['quota','secrets','scope','lint','trace']){
      const missing=structuredClone(input);missing.run.jobs[0].steps[gate]='not-run';assert.equal(assessMergeReadiness(f.root,missing,now+1000).status,'ci-incomplete',gate);
    }
    const missing=structuredClone(input);delete missing.run.jobs[0].steps.quota;assert.equal(assessMergeReadiness(f.root,missing,now+1000).status,'ci-incomplete');
  }finally{f.clean();}
  const legacy=fixture();try{const input=evidence(legacy);for(const j of input.run.jobs)delete j.steps.quota;assert.equal(assessMergeReadiness(legacy.root,input,now+1000).status,'consistent-reported-only');}finally{legacy.clean();}
});
test('review, malformed scope, mismatched artifacts, wrong digest, skipped gates, partial jobs and fork profile fail closed',()=>{
  const f=fixture();try{const base=evidence(f);const mutate=(fn:(v:ReturnType<typeof evidence>)=>void,reason:string)=>{const a=structuredClone(base);fn(a);assert.equal(assessMergeReadiness(f.root,a,now+1000).status,reason);};
    mutate(a=>{a.last.reviews='unknown';},'review-blocked');mutate(a=>{a.run.inventoryComplete=false;},'ci-incomplete');mutate(a=>{a.run.jobs[0].runAttempt=2;},'ci-incomplete');mutate(a=>{a.run.jobs[0].steps.scope='not-run';},'ci-incomplete');mutate(a=>{a.run.jobs[0].steps.test='fail';},'ci-failed');mutate(a=>{a.run.jobs[0].artifact.expired=true;},'ci-incomplete');mutate(a=>{a.run.manifestDigest='0'.repeat(64);},'scope-unverified');mutate(a=>{a.run.status='pending';},'ci-pending');mutate(a=>{a.run.jobs[1]=a.run.jobs[0];},'ci-incomplete');assert.equal(assessMergeReadiness(f.root,{...base,execute:true},now+1000).status,'invalid-input');
    const cli=join(__dirname,'delivery-cli.ts'),r=spawnSync(process.execPath,['--import','tsx',cli,'merge-readiness','--checkout',f.root],{input:JSON.stringify(base),encoding:'utf8'});assert.equal(r.status,0,r.stderr);assert.equal(JSON.parse(r.stdout).mergeAuthorized,false);const denied=spawnSync(process.execPath,['--import','tsx',cli,'merge-readiness','--checkout',f.root,'--execute'],{input:JSON.stringify(base),encoding:'utf8'});assert.notEqual(denied.status,0);
  }finally{f.clean();}
  const f2=fixture('README.md');try{const e=evidence(f2,'compatibility');e.first.headRepositoryId=18;e.last.headRepositoryId=18;assert.equal(assessMergeReadiness(f2.root,e,now+1000).status,'profile-mismatch');}finally{f2.clean();}
});

function cliEvidence(f:ReturnType<typeof fixture>,reduced:'full'|'cli'|'application'='cli'){
  return {...evidence(f,reduced),cliRun:{repositoryId:17,pr:12,id:100,attempt:1,workflow:'CLI compatibility',base:f.base,head:f.head,candidate:f.candidate,
    status:'completed',conclusion:'success',inventoryComplete:true,jobs:['ubuntu-latest','windows-latest','macos-latest'].map(os=>({os,runAttempt:1,conclusion:'success',contract:'pass',pack:'pass'}))}};
}
test('CLI focused profile requires all usual guards plus exact independent OS workflow',()=>{
  const f=fixture('packages/di-cli/lib/cli.mjs');try{
    const input=cliEvidence(f);assert.equal(assessMergeReadiness(f.root,input,now+1000).status,'consistent-reported-only');
    assert.equal(assessMergeReadiness(f.root,evidence(f,'cli'),now+1000).status,'ci-incomplete');
    for(const gate of ['cli','scope','secrets','lint','trace','build','smoke','artifact']){
      const missing=structuredClone(input);missing.run.jobs[0].steps[gate]='not-run';assert.equal(assessMergeReadiness(f.root,missing,now+1000).status,'ci-incomplete',gate);
    }
    const legacy=structuredClone(input);delete legacy.run.jobs[0].steps.cli;assert.equal(assessMergeReadiness(f.root,legacy,now+1000).status,'ci-incomplete');
    const change=(modify:(x:ReturnType<typeof cliEvidence>)=>void,reason:string)=>{const x=structuredClone(input);modify(x);assert.equal(assessMergeReadiness(f.root,x,now+1000).status,reason);};
    change(x=>{x.cliRun.base='0'.repeat(40);},'ci-incomplete');change(x=>{x.cliRun.head='0'.repeat(40);},'ci-incomplete');change(x=>{x.cliRun.candidate='0'.repeat(40);},'ci-incomplete');
    change(x=>{x.cliRun.id=x.run.id;},'ci-incomplete');change(x=>{x.cliRun.status='pending';},'ci-pending');
    change(x=>{x.cliRun.jobs[0]=x.cliRun.jobs[1];},'ci-incomplete');change(x=>{x.cliRun.jobs[0].runAttempt=2;},'ci-incomplete');
    change(x=>{x.cliRun.jobs[0].pack='fail';},'ci-failed');change(x=>{x.cliRun.jobs[0].contract='not-run';},'ci-incomplete');
    change(x=>{x.cliRun.inventoryComplete=false;},'ci-incomplete');change(x=>{x.cliRun.conclusion='failure';},'ci-failed');
    change(x=>{x.run.jobs[0].profile='full';},'profile-mismatch');
  }finally{f.clean();}
});
test('full main CI still needs separate OS evidence if the CLI workflow is triggered',()=>{
  for(const file of ['packages/di-cli/package.json','package.json','.github/workflows/cli-compatibility.yml']){
    const f=fixture(file);try{
      assert.equal(assessMergeReadiness(f.root,evidence(f),now+1000).status,'ci-incomplete');
      assert.equal(assessMergeReadiness(f.root,cliEvidence(f,'full'),now+1000).status,'consistent-reported-only');
    }finally{f.clean();}
  }
  const f=fixture();try{const input=evidence(f);for(const j of input.run.jobs)delete j.steps.cli;assert.equal(assessMergeReadiness(f.root,input,now+1000).status,'consistent-reported-only');}finally{f.clean();}
});

test('application compatibility cannot replace the primary full suite and requires exact focused and OS evidence',()=>{
  const f=fixture('apps/api/src/metrics/task-usage-http.ts');try{
    const input=evidence(f,'application');assert.equal(assessMergeReadiness(f.root,input,now+1000).status,'consistent-reported-only');
    const missing=structuredClone(input);delete missing.run.jobs[0].steps.application;assert.equal(assessMergeReadiness(f.root,missing,now+1000).status,'ci-incomplete');
    const skipped=structuredClone(input);skipped.run.jobs[0].steps.application='not-run';assert.equal(assessMergeReadiness(f.root,skipped,now+1000).status,'ci-incomplete');
    const primary=structuredClone(input);primary.run.jobs[2].steps.test='not-run';assert.equal(assessMergeReadiness(f.root,primary,now+1000).status,'ci-incomplete');
    const wrong=structuredClone(input);wrong.run.jobs[2].profile='application';assert.equal(assessMergeReadiness(f.root,wrong,now+1000).status,'profile-mismatch');
  }finally{f.clean();}
  const cli=fixture('packages/di-cli/lib/new-product.mjs');try{assert.equal(assessMergeReadiness(cli.root,evidence(cli,'application'),now+1000).status,'ci-incomplete');
    assert.equal(assessMergeReadiness(cli.root,cliEvidence(cli,'application'),now+1000).status,'consistent-reported-only');
    const failed=cliEvidence(cli,'application');failed.run.jobs[0].steps.application='fail';assert.equal(assessMergeReadiness(cli.root,failed,now+1000).status,'ci-failed');
  }finally{cli.clean();}
  const critical=fixture('apps/api/src/security.ts');try{assert.equal(assessMergeReadiness(critical.root,evidence(critical,'application'),now+1000).status,'profile-mismatch');}finally{critical.clean();}
});


test('selective CLI retry requires exact checkout evidence for each OS, not a repeated full matrix',()=>{
  const f=fixture('packages/di-cli/lib/cli.mjs');try{
    const e=cliEvidence(f);
    const mixed={...e,cliRun:{...e.cliRun,attempt:2,jobs:e.cliRun.jobs.map((j,i)=>{
      const runAttempt=i===2?2:1;
      return {...j,runAttempt,checkout:{source:'github-actions-checkout-log',jobId:1000+i,repositoryId:e.cliRun.repositoryId,
        runId:e.cliRun.id,runAttempt,base:f.base,head:f.head,candidate:f.candidate}};
    })}};
    const passed=assessMergeReadiness(f.root,mixed,now+1000);
    assert.equal(passed.status,'consistent-reported-only');assert.equal(passed.scopeChecked,true);
    assert.equal(passed.providerAuthenticated,false);assert.equal(passed.mergeAuthorized,false);
    const check=(change:(x:typeof mixed)=>void,reason='ci-incomplete')=>{const x=structuredClone(mixed);change(x);assert.equal(assessMergeReadiness(f.root,x,now+1000).status,reason);};
    check(x=>{x.cliRun.jobs[0].checkout=undefined as unknown as typeof mixed.cliRun.jobs[0]['checkout'];});
    check(x=>{x.cliRun.jobs[0].checkout.candidate='0'.repeat(40);});
    check(x=>{x.cliRun.jobs[0].checkout.base='0'.repeat(40);});
    check(x=>{x.cliRun.jobs[0].checkout.head='0'.repeat(40);});
    check(x=>{x.cliRun.jobs[0].checkout.runId=999;});
    check(x=>{x.cliRun.jobs[0].checkout.repositoryId=999;});
    check(x=>{x.cliRun.jobs[0].checkout.runAttempt=2;});
    check(x=>{x.cliRun.jobs[0].checkout.jobId=x.cliRun.jobs[1].checkout.jobId;});
    check(x=>{x.cliRun.jobs[2].runAttempt=3;x.cliRun.jobs[2].checkout.runAttempt=3;});
    check(x=>{x.cliRun.jobs[2].runAttempt=1;x.cliRun.jobs[2].checkout.runAttempt=1;});
    check(x=>{x.cliRun.inventoryComplete=false;});
    check(x=>{x.cliRun.jobs[1].pack='fail';},'ci-failed');
    check(x=>{x.cliRun.jobs[1].contract='not-run';});
    check(x=>{x.run.jobs[0].runAttempt=2;}); // main CI unchanged
    check(x=>{x.cliRun.jobs[1].conclusion='failure';},'ci-failed');
  }finally{f.clean();}
});
