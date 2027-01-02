import assert from 'node:assert/strict';
import { mkdtempSync,mkdirSync,readFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
const packRoot=fileURLToPath(new URL('..',import.meta.url));
const metadata=JSON.parse(readFileSync(join(packRoot,'package.json'),'utf8'));
const rootMeta=JSON.parse(readFileSync(new URL('../../../package.json',import.meta.url),'utf8'));
assert.equal(metadata.version,rootMeta.version);assert.equal(metadata.engines.node,rootMeta.engines.node);
const npm=process.env.npm_execpath;if(!npm||!npm.endsWith('npm-cli.js'))throw Error('Use npm run test:pack; native npm CLI required.');
const tmp=mkdtempSync(join(tmpdir(),'di-cli-pack-')),prefix=join(tmp,'prefix');
const env={...process.env,npm_config_cache:join(tmp,'cache'),npm_config_ignore_scripts:'true',npm_config_offline:'true',npm_config_audit:'false',npm_config_fund:'false',npm_config_update_notifier:'false'};
const call=(command,args,options={})=>{const r=spawnSync(command,args,{encoding:'utf8',timeout:30000,env,...options});assert.equal(r.status,0,r.stderr||r.error?.message);return r.stdout;};
const npmCall=(args)=>call(process.execPath,[npm,...args],{cwd:packRoot});
try{
  mkdirSync(prefix);
  const packed=JSON.parse(npmCall(['pack','--json','--pack-destination',tmp]));
  assert.equal(packed.length,1);assert.ok(/^[A-Za-z0-9._-]+\.tgz$/.test(packed[0].filename));
  const names=packed[0].files.map(f=>f.path).sort();assert.deepEqual(names,['LICENSE','README.md','bin/di.mjs','lib/agents.mjs','lib/change-analysis.mjs','lib/cli.mjs','lib/diagnose.mjs','lib/flat-tap.mjs','lib/metrics.mjs','lib/package-impact.mjs','lib/project.mjs','lib/quota.mjs','lib/request.mjs','lib/status.mjs','lib/task-plan.mjs','package.json']);
  npmCall(['install','--prefix',prefix,'--offline','--ignore-scripts','--no-audit','--no-fund','--no-save','--package-lock=false',join(tmp,packed[0].filename)]);
  const installed=join(prefix,'node_modules','.bin','di'),checks=[];
  const samples=[];let bytes;
  // The actual npm shim is used without a shell on Unix. On Windows only
  // the controlled temporary .cmd shim is invoked by the OS shell; the CLI
  // itself never executes a shell or forwards user arguments.
  let execute;
  if(process.platform==='win32'){
    const cmd=process.env.ComSpec??'cmd.exe',shim=installed+'.cmd';
    execute=(args,options={})=>call(cmd,['/d','/s','/c',`""${shim}" ${args.join(' ')}"`],{...options,windowsVerbatimArguments:true});
    checks.push('cmd');
    const ps=call('pwsh',['-NoProfile','-NonInteractive','-Command','& $env:DI_TEST_SHIM --version'],{env:{...env,DI_TEST_SHIM:shim}});
    assert.equal(ps.trim(),metadata.version);
    const psHelp=call('pwsh',['-NoProfile','-NonInteractive','-Command','& $env:DI_TEST_SHIM --help'],{env:{...env,DI_TEST_SHIM:shim}});
    assert.match(psHelp,/Developer Intelligence/);checks.push('powershell-cmd-shim','powershell-help');
  }else{execute=(args,options={})=>call(installed,args,options);checks.push('native-npm-shim');}
  const own=JSON.parse(execute(['project','info','--json']));assert.equal(own.command,'project-info');assert.equal(own.executionAuthorized,false);assert.equal(own.result.name,metadata.name);assert.equal(own.result.version,metadata.version);checks.push('project-info');
  const map=JSON.parse(execute(['project','map','--json']));assert.equal(map.result.status,'observed');assert.equal(map.result.contentsRead,false);assert.equal(map.executionAuthorized,false);checks.push('project-map');
  const changes=JSON.parse(execute(['project','analyze','--stdin','--json'],{input:Buffer.from('2\t1\tfile.ts\0-\t-\tasset.bin\0')}));
  assert.deepEqual(changes.result.totals,{files:2,binaryFiles:1,addedTextLines:2,deletedTextLines:1});assert.equal(changes.result.pathsIncluded,false);checks.push('project-analyze');
  const impact=JSON.parse(execute(['project','impact','--stdin','--json'],{input:Buffer.from(JSON.stringify({schemaVersion:1,packages:[{root:'p/lib',name:'lib',dependencies:[]},{root:'p/app',name:'app',dependencies:['lib']}],changes:['p/lib/a.ts']}))}));
  assert.equal(impact.result.directPackages,1);assert.equal(impact.result.possibleConsumers,1);assert.equal(impact.result.resolutionVerified,false);checks.push('project-impact');
  const tap=Buffer.from("TAP version 13\n# Subtest: data-omitted\nok 1 - data-omitted\n  ---\n  duration_ms: 1\n  type: 'test'\n  ...\n1..1\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 2\n");
  const tapView=JSON.parse(execute(['tests','summarize','--stdin','--json'],{input:tap}));
  assert.deepEqual(tapView.result.summary,{total:1,passed:1,failed:0});assert.equal(tapView.result.sourceTextIncluded,false);assert.equal(tapView.result.processExitCode,null);checks.push('tests-summarize');
  // The actual endpoint may not run on the runner; help remains local.
  assert.match(execute(['--help']),/quota/);checks.push('quota-help');assert.match(execute(['--help']),/metrics/);checks.push('metrics-help');assert.match(execute(['--help']),/agents list/);checks.push('agents-list-help');assert.match(execute(['--help']),/tasks plan --stdin/);checks.push('tasks-plan-help');assert.match(execute(['--help']),/diagnose --stdin/);checks.push('diagnose-help');const query=JSON.parse(execute(['project','search','--request','--context','CTX-TEST','--budget','2048','--query','example']));assert.equal(query.operation,'search');assert.equal(query.budget.maxResponseBytes,2048);checks.push('gateway-request');
  assert.equal(execute(['--version']).trim(),metadata.version);assert.match(execute(['--help']),/Developer Intelligence/);
  for(let i=0;i<3;i++){const start=performance.now(),out=execute(['version','--json']);samples.push(Math.round((performance.now()-start)*100)/100);const parsed=JSON.parse(out);assert.equal(parsed.result.version,metadata.version);assert.equal(parsed.executionAuthorized,false);bytes=Buffer.byteLength(out);}
  console.log(JSON.stringify({schemaVersion:1,platform:process.platform,node:process.version,checks,artifactFiles:names.length,samplesMs:samples,jsonBytes:bytes,modelCalls:0,networkUsed:false,globalInstall:false}));
}finally{rmSync(tmp,{recursive:true,force:true});}
