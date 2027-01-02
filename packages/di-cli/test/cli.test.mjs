import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn,spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync,mkdtempSync,existsSync,rmSync,writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { runCli,parseArgs,stateLocation } from '../lib/cli.mjs';
import { createHash } from 'node:crypto';
const bin=fileURLToPath(new URL('../bin/di.mjs',import.meta.url));
const version=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')).version;
const cli=(...args)=>spawnSync(process.execPath,[bin,...args],{encoding:'utf8',timeout:5000});
test('portable entrypoint reports its own package version; JSON is versioned and deterministic',()=>{
  assert.equal(cli('--version').stdout.trim(),version);
  const r=cli('version','--json');assert.equal(r.status,0);assert.equal(r.stderr,'');
  assert.deepEqual(JSON.parse(r.stdout),{schemaVersion:1,command:'version',ok:true,result:{name:'Developer Intelligence CLI',version},executionAuthorized:false,modelCalls:0});
  assert.equal(cli('--help').status,0);assert.match(cli().stdout,/di \[help\|version\|paths\|status\|quota\|metrics\|agents list\|project info\|project map\]/);
  assert.equal(JSON.parse(cli('help','--json').stdout).result.commands.length,18);
});
test('strict bounded arguments do not echo user input, errors are controllable',async()=>{
  for(const args of [['--json','version'],['version','--json','--json'],['unknown'],['--version','extra'],['paths','--execute'],['project'],['project','info','--execute'],['project','search','--json'],['project','map','--execute'],['secret-looking-argument','--json']]){
    const r=cli(...args);assert.equal(r.status,2);assert.equal(r.stdout,'');assert.doesNotMatch(r.stderr,/secret-looking-argument/);
  }
  assert.equal(JSON.parse(cli('not-a-command','--json').stderr).error.code,2);
  assert.throws(()=>parseArgs(['x'.repeat(81)]));assert.equal((await runCli(['version'],'invalid')).code,1);
});
test('native private state location proposals are lexical, reject relative paths and UNC',()=>{
  assert.equal(stateLocation('linux',{XDG_STATE_HOME:'/home/u/state'},'/home/u').stateDirectory,'/home/u/state/developer-intelligence/cli');
  assert.equal(stateLocation('linux',{XDG_STATE_HOME:'relative'},'/home/u').stateDirectory,'/home/u/.local/state/developer-intelligence/cli');
  assert.equal(stateLocation('darwin',{},'/Users/u').stateDirectory,'/Users/u/Library/Application Support/developer-intelligence/cli');
  assert.equal(stateLocation('win32',{LOCALAPPDATA:'C:\\Users\\u\\AppData\\Local'},'C:\\Users\\u').stateDirectory,'C:\\Users\\u\\AppData\\Local\\developer-intelligence\\cli');
  assert.equal(stateLocation('win32',{LOCALAPPDATA:'\\\\server\\share'},'C:\\Users\\u').source,'home');
  assert.equal(stateLocation('win32',{},'\\\\server\\share').stateDirectory,null);
  assert.equal(stateLocation('other',{},'/home/u').stateDirectory,null);
  const root=mkdtempSync(join(tmpdir(),'di-cli-path-'));try{
    const p=stateLocation('linux',{XDG_STATE_HOME:root},'/unknown');assert.equal(p.privateVerified,false);assert.equal(p.configured,false);assert.equal(existsSync(p.stateDirectory),false);
  }finally{rmSync(root,{recursive:true,force:true});}
});


test('portable context request emits only a bounded v1 request, never starts a model or reads a file',()=>{
 const base=['--request','--context','CTX-TEST','--budget','4096'];
 for(const [command,tail,expected] of [
  [['project','search'],['--query','función café','--path-filter','src'],{operation:'search',query:'función café',mode:'literal',pathFilter:'src'}],
  [['context','skeleton'],['--path','src/my file.ts'],{operation:'skeleton',path:'src/my file.ts',includeDocs:false}],
  [['context','slice'],['--path','src/file.ts','--start','2','--end','8'],{operation:'slice',path:'src/file.ts',startLine:2,endLine:8}],
  [['tests','summarize'],['--output','OUT-TEST'],{operation:'output',outputRef:'OUT-TEST',kind:'test'}],
 ]){const r=cli(...command,...base,...tail);assert.equal(r.status,0,r.stderr);assert.equal(r.stderr,'');assert.deepEqual(JSON.parse(r.stdout),{schemaVersion:1,contextRef:'CTX-TEST',budget:{maxResponseBytes:4096},...expected});assert.equal(r.stdout.trim().split('\n').length,1);}
 for(const args of [
  ['project','search','--query','private-marker'],['project','search',...base,'--query','private-marker','--budget','2048'],['project','search',...base,'--query','private-marker','--context','CTX-OTHER'],
  ['project','search',...base,'--query','private-marker','--execute'],['project','search',...base,'--query','private-marker','--cursor','CUR-FOREIGN'],['project','search',...base,'--query','private-marker','--path-filter','../private'],
  ['context','slice',...base,'--path','/private','--start','2','--end','8'],['context','slice',...base,'--path','src/file.ts','--start','9','--end','8'],['context','slice',...base,'--path','src/file.ts','--start','1','--end','1001'],
  ['context','skeleton',...base,'--path','.git/config'],['context','skeleton',...base,'--path','src/file.ts','--include-docs','maybe'],['tests','summarize',...base,'--output','invalid'],
  ['tests','summarize','--request','--context','CTX-TEST','--budget','16385','--output','OUT-TEST'],['tests','summarize','--request','--context','CTX-TEST','--budget','1023','--output','OUT-TEST'],
 ]){const r=cli(...args);assert.equal(r.status,2);assert.equal(r.stdout,'');assert.doesNotMatch(r.stderr,/private-marker|CUR-FOREIGN|\/private/);}
});


test('task plan projects only bounded inspection, never executes claims or echoes malformed data',async()=>{
 const report={schemaVersion:1,mode:'read-only-issue-readiness-inspection',trust:'local-observations-and-caller-declarations-unverified',checkedAt:new Date().toISOString(),inventory:{fresh:true,coverage:'partial',issues:1,linkedOpenPrIssues:0,issuePagesDeclaredComplete:true,pullRequestPagesDeclaredComplete:true},checkout:{baseStatus:'unavailable',worktrees:null,repositoryIdentityVerified:false},registry:{status:'not-configured'},quota:{status:'not-configured'},shadow:{status:'not-configured',held:null,expiredUnreconciled:null,generation:null},decisions:[{issueNumber:281,status:'excluded',reason:'inventory-incomplete',issueStatus:'backlog',priority:'P1',linkedOpenPr:false,shadowClaim:false}],candidateCount:0,missingEvidence:['provider-identity','global-worktree-coverage','execution-ownership','dependencies-and-acceptance','functional-scopes','verified-agent-permission-budget','checkout-base-unverified','local-registry-unverified','local-quota-unverified','shadow-reservations-unverified'],capacityVerified:false,executionAuthorized:false,dispatchAuthorized:false,claimsCreated:false,networkUsed:false,modelCalls:0};
 const invoke=(input,args=['tasks','plan','--stdin','--json'])=>spawnSync(process.execPath,[bin,...args],{encoding:'utf8',input,timeout:5000});
 const r=invoke(JSON.stringify(report)+'\n');assert.equal(r.status,0,r.stderr);const view=JSON.parse(r.stdout).result;assert.equal(view.candidateCount,0);assert.equal(view.decisions[0].reason,'inventory-incomplete');assert.equal(view.capacityVerified,false);assert.equal(view.registry,'not-configured');assert.equal(view.modelCalls,0);
 const t=invoke(JSON.stringify(report),['tasks','plan','--stdin']);assert.match(t.stdout,/#281 P1 backlog: inventory-incomplete/);
 const stale=invoke(JSON.stringify({...report,checkedAt:'2000-01-01T00:00:00.000Z'}));assert.equal(stale.status,1);assert.equal(JSON.parse(stale.stdout).result.status,'stale');
 for(const body of [JSON.stringify({...report,dispatchAuthorized:true}),JSON.stringify({...report,candidateCount:1}),JSON.stringify({...report,private:'marker-private'}),JSON.stringify({...report,decisions:[{...report.decisions[0],issueStatus:'marker-private'}]}),JSON.stringify(report).replace('{','{"schemaVersion":1,'),'x'.repeat(65537),'{invalid','']){const result=invoke(body);assert.equal(result.status,1);assert.equal(result.stdout,'');assert.doesNotMatch(result.stderr,/marker-private/);}
 assert.equal(invoke('', ['tasks','plan','--execute']).status,2);
 const injected=await runCli(['tasks','plan','--stdin','--json'],version,{taskPlanInput:()=>Buffer.from(JSON.stringify({...report,registry:{status:'ok',extra:'marker-private'}}))});assert.equal(injected.code,1);assert.equal(injected.stdout,'');assert.doesNotMatch(injected.stderr,/marker-private/);
});

test('diagnose projects supervisor report without authorizing or leaking unknown input',()=>{
 const healthy=reason=>({state:'healthy',reason});
 const report={enabled:true,updatePending:false,
   release:{...healthy('up-to-date'),sha:'a'.repeat(40)},
   ui:healthy('api-ui-proxy-agents-health'),opencode:healthy('authenticated-shared-loopback'),
   observer:healthy('registry-observed'),history:healthy('history-fresh'),inbox:healthy('private-inbox-observed'),
   diagnostics:{...healthy('diagnostic-mailbox-checked'),running:true,ready:true,supervisorLinked:true},agentObservation:healthy('agent-observation-grant-authenticated'),
   relay:{...healthy('correlated-round-trip'),remaining:26},metrics:healthy('local-task-snapshot-readable'),
   logs:healthy('redacted-event-log'),diagnosticsEpoch:{state:'not-configured'}};
 const invoke=(input,args=['diagnose','--stdin','--json'])=>spawnSync(process.execPath,[bin,...args],{encoding:'utf8',input,timeout:5000});
 const ok=invoke(JSON.stringify(report)+'\n');assert.equal(ok.status,0,ok.stderr);
 const view=JSON.parse(ok.stdout).result;assert.equal(view.status,'reported-components-healthy');assert.equal(view.reportedHealthy.length,11);
 assert.equal(view.gateway,'not-observed');assert.equal(view.quota,'not-observed');assert.equal(view.freshness,'not-observed');assert.equal(view.executionAuthorized,false);assert.equal(view.relayRemaining,26);
 const disabled=invoke(JSON.stringify({...report,enabled:false}));assert.equal(disabled.status,1);
 const unknown=invoke(JSON.stringify({...report,diagnostics:{...report.diagnostics,ready:false}}));assert.equal(unknown.status,1);assert.equal(JSON.parse(unknown.stdout).result.attention[0].reason,'unverified-diagnostic-lifecycle');
 const bad={...report,release:{state:'degraded',reason:'journal-capacity'},diagnostics:{state:'blocked',reason:'rotation-startup-guard'},
  observer:{state:'healthy',reason:'marker-private'},metrics:{state:'not-configured',reason:'optional-task-metrics'},relay:{state:'degraded',reason:'no-current-round-trip',remaining:2,ignored:'marker-private'}};
 const result=invoke(JSON.stringify(bad));assert.equal(result.status,1);assert.doesNotMatch(result.stdout,/marker-private/);
 const projected=JSON.parse(result.stdout).result;assert.equal(projected.status,'reported-attention');
 assert.equal(projected.attention.find(x=>x.component==='observer').state,'unknown');
 assert.equal(projected.attention.find(x=>x.component==='diagnostics').nextCheck,'verify-owned-process-and-guard');
 assert.equal(projected.attention.find(x=>x.component==='release').nextCheck,'verify-capacity-and-preserve-history');
 assert.match(invoke(JSON.stringify(bad),['diagnose','--stdin']).stdout,/conservar histórico/);
 const stopped=invoke(JSON.stringify({state:'degraded',reason:'di-not-running',diagnosticsEpoch:{state:'not-configured'}}));assert.equal(stopped.status,1);assert.equal(JSON.parse(stopped.stdout).result.status,'supervisor-not-observed');
 for(const input of ['', 'x'.repeat(65537), JSON.stringify({...report,extra:'marker-private'}),JSON.stringify(report).replace('{','{"enabled":true,'),JSON.stringify({...report,observer:null}),JSON.stringify(report)+'\n{}']){
   const x=invoke(input);assert.equal(x.status,1);assert.equal(x.stdout,'');assert.doesNotMatch(x.stderr,/marker-private/);
 }
 assert.equal(invoke('', ['diagnose','--execute']).status,2);
});

test('diagnose waits for a delayed producer and accepts a report across pipe chunks',async()=>{
 const launcher=`
   const {runCli}=await import(${JSON.stringify(new URL('../lib/cli.mjs',import.meta.url).href)});
   process.stderr.write('ready\\n');
   const result=await runCli(['diagnose','--stdin','--json'],${JSON.stringify(version)});
   process.stdout.write(result.stdout);
   process.stderr.write(result.stderr);
   process.exitCode=result.code;
 `;
 const child=spawn(process.execPath,['--input-type=module','-e',launcher],{timeout:5000});
 const done=once(child,'close');
 child.stdin.on('error',()=>{});
 let stdout='',stderr='';
 child.stdout.setEncoding('utf8').on('data',chunk=>{stdout+=chunk;});
 child.stderr.setEncoding('utf8').on('data',chunk=>{stderr+=chunk;});
 await once(child.stderr,'data');
 await delay(80);
 child.stdin.write('{"state":"degraded",');
 await delay(30);
 child.stdin.end('"reason":"di-not-running"}\n');
 assert.deepEqual(await done,[1,null]);
 assert.equal(stderr,'ready\n');
 assert.equal(JSON.parse(stdout).result.status,'supervisor-not-observed');
});

test('diagnose recognizes live release reasons without inferring freshness',async()=>{
 const components=['ui','opencode','observer','history','inbox','diagnostics','agentObservation','relay','metrics','logs'];
 const report={enabled:true,updatePending:false,
   ...Object.fromEntries(components.map(name=>[name,{state:'degraded',reason:'not-running'}]))};
 const project=async release=>JSON.parse((await runCli(['diagnose','--stdin','--json'],version,
   {diagnoseInput:()=>Buffer.from(JSON.stringify({...report,release}))})).stdout).result;

 const running=await project({state:'healthy',reason:'running',sha:'a'.repeat(40)});
 assert.ok(running.reportedHealthy.includes('release'));
 assert.equal(running.freshness,'not-observed');
 assert.equal(running.executionAuthorized,false);
 const invalid=await project({state:'healthy',reason:'running'});
 assert.equal(invalid.attention[0].reason,'unverified-release-revision');

 for(const reason of ['ci-pending','ci-not-found','ci-not-successful','release-evidence-unverified']){
   const attention=await project({state:'degraded',reason,sha:'a'.repeat(40)});
   assert.deepEqual(attention.attention[0],{component:'release',state:'degraded',reason,nextCheck:'verify-release-attestation'});
 }
});

test('project analyze aggregates NUL numstat, without paths or coverage claims',()=>{
 const input=Buffer.from([
   '3\t2\tapps/api/src/código privado.ts','0\t1\tapps/web/src/app.spec.ts',
   '-\t-\tassets/design.png','8\t0\t.github/workflows/check.yml','2\t1\tpackage.json',
   '1\t2\tdocs/notes.md','0\t0\tunknown-file','1\t1\tconfig/setting.json'
 ].join('\0')+'\0');
 const r=spawnSync(process.execPath,[bin,'project','analyze','--stdin','--json'],{encoding:'utf8',input,timeout:5000});
 assert.equal(r.status,0,r.stderr);
 const e=JSON.parse(r.stdout),v=e.result;
 assert.equal(e.command,'project-analyze');
 assert.deepEqual(v.totals,{files:8,binaryFiles:1,addedTextLines:15,deletedTextLines:7});
 assert.deepEqual(v.categories.map(x=>[x.kind,x.files]),[['ci-policy',1],['dependencies',1],['tests',1],['documentation',1],['source',1],['configuration',1],['other',2]]);
 assert.equal(v.inputSha256,createHash('sha256').update(input).digest('hex'));
 assert.equal(v.inputBytes,input.length);
 assert.equal(v.repositoryCoverage,'unknown');assert.equal(v.checkoutVerified,false);
 assert.equal(v.untracked,'not-observed');assert.equal(v.dependencyGraph,'not-observed');
 assert.equal(v.testCoverage,'not-observed');assert.equal(v.testsRun,false);
 assert.equal(e.executionAuthorized,false);assert.equal(v.executionAuthorized,false);assert.equal(v.networkUsed,false);assert.equal(v.modelCalls,0);
 assert.doesNotMatch(r.stdout,/privado|app\.spec|design\.png|workflows|package\.json|notes\.md|unknown-file|setting\.json/);
 const plain=spawnSync(process.execPath,[bin,'project','analyze','--stdin'],{encoding:'utf8',input,timeout:5000});
 assert.equal(plain.status,0);assert.match(plain.stdout,/8 archivos, \+15\/-7/);assert.doesNotMatch(plain.stdout,/privado/);
});

test('project analyze rejects truncated, renamed, duplicate, malformed and oversized reports',async()=>{
 const marker='private-marker';
 const invoke=input=>runCli(['project','analyze','--stdin','--json'],version,{changeAnalysisInput:()=>input});
 const inputs=[
   '1\t2\t'+marker,'1\t2\t\0old\0new\0','1\t2\t'+marker+'\0'+'1\t2\t'+marker+'\0',
   '1\t-\t'+marker+'\0','01\t2\t'+marker+'\0','-1\t2\t'+marker+'\0','1000000000\t2\t'+marker+'\0',
   '1\t2\t/'+marker+'\0','1\t2\t../'+marker+'\0','1\t2\tC:/'+marker+'\0',
   '1\t2\t'+marker+'\nfile\0','1\t2\t'+marker+'\\file\0','1\t2\t'+marker+'\0\0',
   '1\t2\t'+marker.repeat(100)+'\0','x'.repeat(65537),
   Array.from({length:1025},(_,i)=>'1\t2\tf'+i+'\0').join('')
 ].map(x=>Buffer.from(x));
 inputs.push(Buffer.from([49,9,50,9,0xc0,0x80,0]));
 for(const input of inputs){
   const result=await invoke(input);
   assert.equal(result.code,1);assert.equal(result.stdout,'');assert.doesNotMatch(result.stderr,/private-marker/);
 }
 const empty=JSON.parse((await invoke(Buffer.alloc(0))).stdout).result;
 assert.equal(empty.status,'reported-empty');assert.equal(empty.totals.files,0);assert.equal(empty.checkoutVerified,false);
 assert.equal(empty.repositoryCoverage,'unknown');
 for(const args of [['project','analyze'],['project','analyze','--execute'],['project','analyze','--stdin','--json','extra']])
   assert.equal((await runCli(args,version,{changeAnalysisInput:()=>{throw Error('must not read');}})).code,2);
});
test('project analyze waits for delayed multi-chunk binary stdin',async()=>{
 const child=spawn(process.execPath,[bin,'project','analyze','--stdin','--json'],{timeout:5000});
 const done=once(child,'close');child.stdin.on('error',()=>{});
 let stdout='',stderr='';child.stdout.setEncoding('utf8').on('data',x=>{stdout+=x;});
 child.stderr.setEncoding('utf8').on('data',x=>{stderr+=x;});
 await delay(80);child.stdin.write(Buffer.from('1\t2\tfile.ts\0-\t'));
 await delay(40);child.stdin.end(Buffer.from('-\tasset.bin\0'));
 assert.deepEqual(await done,[0,null]);assert.equal(stderr,'');
 assert.deepEqual(JSON.parse(stdout).result.totals,{files:2,binaryFiles:1,addedTextLines:1,deletedTextLines:2});
});

test('portable TAP identifies exact failure anchors, omits all source content, and reports unknown for malformed input',()=>{
  const dir=mkdtempSync(join(tmpdir(),'di-portable-tap-'));
  try{
    const fixture=join(dir,'fixture.test.mjs'),env={...process.env};delete env.NODE_TEST_CONTEXT;
    writeFileSync(fixture,"import {test} from 'node:test';\nimport assert from 'node:assert/strict';\nfor(let i=0;i<30;i++)test('private-report-'+i,()=>assert.ok(true));\ntest('private-failure-a',()=>assert.equal(1,2,'private-cause-a'));\ntest('private-failure-b',()=>assert.equal(3,4,'private-cause-b'));\n");
    const run=spawnSync(process.execPath,['--test','--test-reporter=tap',fixture],{encoding:'utf8',env,timeout:10000});
    assert.equal(run.status,1,run.stderr);assert.ok(run.stdout.startsWith('TAP version 13'));
    const invoke=(input,args=['tests','summarize','--stdin','--json'])=>spawnSync(process.execPath,[bin,...args],{encoding:'utf8',input,timeout:5000});
    const result=invoke(run.stdout);assert.equal(result.status,0,result.stderr);
    const view=JSON.parse(result.stdout).result,lines=run.stdout.replace(/\r\n/g,'\n').split('\n');
    assert.deepEqual(view.summary,{total:32,passed:30,failed:2});assert.equal(view.status,'reported-fail');
    assert.equal(view.sourceDigest,createHash('sha256').update(run.stdout).digest('hex'));
    assert.equal(view.processExitCode,null);assert.equal(view.taskAcceptance,null);assert.equal(view.contentSafetyVerified,false);
    assert.equal(view.executionAuthorized,false);assert.equal(view.modelCalls,0);assert.equal(view.sourceTextIncluded,false);
    assert.equal(view.failures.length,2);
    for(const [i,f] of view.failures.entries()){
      assert.match(lines[f.line-1],new RegExp('^not ok '+(i+31)+' - private-failure-'));
      assert.ok(f.diagnosticRanges.flatMap(x=>lines.slice(x.startLine-1,x.endLine)).some(line=>line.includes('private-cause-')));
    }
    const rendered=invoke(run.stdout,['tests','summarize','--stdin']);
    assert.equal(rendered.status,0);assert.match(rendered.stdout,/2 fallidas/);
    assert.doesNotMatch(result.stdout+rendered.stdout+result.stderr+rendered.stderr,/private-|fixture\.test/);
    assert.ok(Buffer.byteLength(rendered.stdout)<Buffer.byteLength(run.stdout));
    // CRLF transport preserves line anchors but changes the source identity.
    const windows=run.stdout.replace(/\r?\n/g,'\r\n');
    const w=JSON.parse(invoke(windows).stdout).result;assert.deepEqual(w.failures,view.failures);
    assert.equal(w.sourceDigest,createHash('sha256').update(windows).digest('hex'));
    for(const bad of [run.stdout.replace('# fail 2','# fail 0'),run.stdout.replace('# suites 0','# suites 1'),
      run.stdout.replace('not ok 31','not ok 30'),run.stdout.slice(0,-1),run.stdout.replace('  failureType:','  unexpected:'),
      'TAP version 13\n# private-input\n',Buffer.from([255,254])]){
      const r=invoke(bad);assert.equal(r.status,1,r.stderr);const v=JSON.parse(r.stdout).result;
      assert.equal(v.status,'unavailable');assert.equal(v.summary,null);assert.deepEqual(v.failures,[]);
      assert.doesNotMatch(r.stdout+r.stderr,/private-/);
    }
    assert.equal(invoke(Buffer.alloc(256*1024+1,65)).status,1);
    assert.equal(invoke('', ['tests','summarize','--execute']).status,2);
    // Producer status and acceptance are not inferred even from a full pass.
    writeFileSync(fixture,"import {test} from 'node:test';\ntest('private-pass',()=>{});\n");
    const pass=spawnSync(process.execPath,['--test','--test-reporter=tap',fixture],{encoding:'utf8',env,timeout:10000});
    assert.equal(pass.status,0,pass.stderr);
    const green=JSON.parse(invoke(pass.stdout).stdout).result;
    assert.deepEqual(green.summary,{total:1,passed:1,failed:0});assert.equal(green.processExitCode,null);
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('declared package impact uses reverse shortest distances, exact roots and partial coverage without revealing paths',()=>{
  const report={schemaVersion:1,packages:[
    {root:'pkg/secret-lib',name:'@x/secret-lib',dependencies:['@x/cycle']},
    {root:'pkg/a',name:'@x/a',dependencies:['@x/secret-lib','external-private']},
    {root:'pkg/b',name:'@x/b',dependencies:['@x/secret-lib']},
    {root:'pkg/cycle',name:'@x/cycle',dependencies:['@x/a','@x/b']},
    {root:'pkg/far',name:'@x/far',dependencies:['@x/cycle']},
    {root:'pkg/unrelated',name:'@x/unrelated',dependencies:[]},
  ],changes:['pkg/secret-lib/src/a.ts','pkg/secret-lib/package.json','pkg/secret-lib-copy/hidden','README.md']};
  const invoke=(input,args=['project','impact','--stdin','--json'])=>spawnSync(process.execPath,[bin,...args],{encoding:'utf8',input,timeout:5000});
  const raw=JSON.stringify(report)+'\n',run=invoke(raw);
  assert.equal(run.status,0,run.stderr);
  const v=JSON.parse(run.stdout).result;
  assert.equal(v.inputSha256,createHash('sha256').update(raw).digest('hex'));
  assert.equal(v.directPackages,1);assert.equal(v.possibleConsumers,4);assert.equal(v.nameMatchedEdges,6);
  assert.equal(v.changedPaths,4);assert.equal(v.outsideSelectedRoots,2);
  assert.deepEqual(v.packages.map(p=>[p.packageIndex,p.state,p.distance,p.directChanges,p.unmatchedDependencyNames]),[
    [1,'direct-change',0,2,0],[2,'possible-consumer',1,0,1],[3,'possible-consumer',1,0,0],
    [4,'possible-consumer',2,0,0],[5,'possible-consumer',3,0,0],[6,'no-declared-path',null,0,0]]);
  assert.equal(v.coverage,'partial');assert.equal(v.resolutionVerified,false);assert.equal(v.sourceImportsObserved,false);
  assert.equal(v.unaffectedVerified,false);assert.equal(v.testsSelected,false);assert.equal(v.modelCalls,0);
  assert.doesNotMatch(run.stdout+run.stderr,/secret-lib|external-private|README\.md|pkg\//);
  const text=invoke(raw,['project','impact','--stdin']);
  assert.match(text.stdout,/Paquete #5: possible-consumer, distancia 3/);
  assert.doesNotMatch(text.stdout+text.stderr,/secret-lib|external-private|README\.md|pkg\//);
  // Another directly touched consumer stays a direct seed, even with a cycle.
  const multi=JSON.parse(invoke(JSON.stringify({...report,changes:['pkg/secret-lib/a.ts','pkg/cycle/a.ts']})).stdout).result;
  assert.deepEqual(multi.packages.map(p=>p.distance),[0,1,1,0,1,null]);
  const empty=JSON.parse(invoke(JSON.stringify({...report,changes:[]})).stdout).result;
  assert.equal(empty.directPackages,0);assert.equal(empty.possibleConsumers,0);assert.equal(empty.unaffectedVerified,false);
  // Invalid and ambiguous input must never disclose its contents.
  for(const bad of [
    {...report,changes:['pkg/secret-lib/x','pkg/secret-lib/x']},
    {...report,changes:['../private-source']},
    {...report,changes:['C:/private-source']},
    {...report,packages:[report.packages[0],{...report.packages[1],root:'PKG/secret-lib/deep'}]},
    {...report,packages:[report.packages[0],{...report.packages[1],name:report.packages[0].name}]},
    {...report,packages:[{...report.packages[0],dependencies:['@x/secret-lib']}]},
    {...report,packages:[{...report.packages[0],dependencies:['a','a']}]},
    {...report,packages:[{...report.packages[0],other:'private-source'}]},
    {...report,packages:[]},
    {...report,changes:Array.from({length:1025},(_,i)=>'path'+i)},
  ]){
    const r=invoke(JSON.stringify(bad));assert.equal(r.status,1);assert.equal(r.stdout,'');assert.doesNotMatch(r.stderr,/private-source|secret-lib/);
  }
  for(const invalid of [raw.replace('{','{"schemaVersion":1,'),' x',Buffer.from([255]),Buffer.alloc(64*1024+1,65)]){
    const r=invoke(invalid);assert.equal(r.status,1);assert.equal(r.stdout,'');
  }
  assert.equal(invoke(raw,['project','impact','--execute']).status,2);
});
