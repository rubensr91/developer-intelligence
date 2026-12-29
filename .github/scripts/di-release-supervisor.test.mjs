import test from 'node:test';
import assert from 'node:assert/strict';
import { lstatSync,mkdtempSync,mkdirSync,rmSync,readFileSync,realpathSync,writeFileSync,chmodSync,symlinkSync } from 'node:fs';
import { dirname,join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import directoryLock from '../../apps/api/src/delivery/directory-lock.js';
import { guardedReleaseSpawn, parseSupervisorArgs, ownedCommand, recordMatches,releasePollAction,selectCandidate,signalOwnedChildren,supervisorFailureReport,supervisorRotationGuard,validateObservationDirs } from './di-release-supervisor.mjs';
import { openSupervisorJournal,withSupervisorLock } from './di-release-state.mjs';
import { probeRotationStartupGuard, revalidateRotationStartupAfter } from './di-rotation-startup-guard.mjs';
import './di-rotation-startup-guard.test.mjs';
const a='a'.repeat(40),b='b'.repeat(40),c='c'.repeat(40);
const config={schemaVersion:1,repository:'example/di',repositoryId:'1234',origin:'https://github.com/example/di.git',branch:'develop',workflowId:'5678'};
function fixture(t){const base=mkdtempSync(join(tmpdir(),'di-supervisor-')),root=join(base,'root'),dir=join(base,'state');mkdirSync(root,{mode:0o700});mkdirSync(dir,{mode:0o700});t.after(()=>rmSync(base,{recursive:true,force:true}));return {root,dir};}
test('explicit flags and fixed local no-provider environment',()=>{
 const values=['--config','/a','--state-dir','/b','--diagnostic-dir','/c','--pnpm','/d','--allow-network-install','--allow-start','--execute'];
 assert.equal(parseSupervisorArgs([]),null);assert.throws(()=>parseSupervisorArgs(values.slice(0,-1)));assert.throws(()=>parseSupervisorArgs([...values,'--command','bad']));assert.throws(()=>parseSupervisorArgs([...values,'--execute']));
 assert.deepEqual(parseSupervisorArgs(values),{configPath:'/a',stateDir:'/b',diagnosticDir:'/c',pnpmPath:'/d'});
 assert.equal(parseSupervisorArgs([...values,'--allow-journal-rotation']).allowJournalRotation,true);assert.throws(()=>parseSupervisorArgs([...values,'--allow-journal-rotation','--allow-journal-rotation']));
 assert.equal(parseSupervisorArgs([...values,'--relay-config','/e']).relayConfig,'/e');
 assert.equal(parseSupervisorArgs([...values,'--control-dir','/f']).controlDir,'/f');
 assert.throws(()=>parseSupervisorArgs([...values,'--relay-config','--allow-start']));
 const plan=ownedCommand({repo:'/a/repo',sha:a,stageVerified:true},'api','/diag');
 assert.deepEqual(plan.args,['/a/repo/.github/scripts/di-doctor.mjs','run','--service','api','--state-dir','/diag','--execute']);
 assert.equal(plan.env.AI_PROVIDER,'none');assert.equal(plan.env.DATABASE_URL,'');assert.equal(plan.env.OPENAI_API_KEY,undefined);assert.equal(plan.env.DI_CONFIG_PATH,undefined);assert.equal(plan.env.DI_TASK_METRICS_DIR,undefined);
 assert.throws(()=>ownedCommand({stageVerified:true},'arbitrary','/diag'));assert.throws(()=>ownedCommand({stageVerified:false},'api','/diag'));
});

function guardFixture(t){
 const base=mkdtempSync(join(tmpdir(),'di-supervisor-guard-')),stateDir=join(base,'state'),diagnosticDir=join(base,'diagnostic'),
  controlDir=join(base,'control'),relayDir=join(base,'relay'),relayConfig=join(relayDir,'relay.json');
 for(const dir of [stateDir,diagnosticDir,controlDir,relayDir])mkdirSync(dir,{mode:0o700});
 writeFileSync(relayConfig,'{}',{mode:0o600});
 t.after(()=>rmSync(base,{recursive:true,force:true}));
 return {base,stateDir,diagnosticDir,controlDir,relayConfig,opts:{stateDir,diagnosticDir,controlDir,relayConfig}};
}

test('supervisor guard covers controlDir when passed; direct CLI omission is explicit', t => {
 const f=guardFixture(t);
 writeFileSync(join(f.controlDir,'diagnostic-epoch-selection.json'),'{}',{mode:0o600});
 const blocked=supervisorRotationGuard(f.opts);
 assert.equal(blocked.state,'blocked');
 assert.equal(blocked.reason,'rotation-selection-marker');
 const omitted=supervisorRotationGuard({stateDir:f.stateDir,diagnosticDir:f.diagnosticDir,relayConfig:f.relayConfig});
 assert.equal(omitted.state,'clear');
});

test('markers during ports/verify/stop await deny spawn and rollback without mock children launched', async t => {
 const f=guardFixture(t),signal=new AbortController().signal;
 let spawnCalls=0;
 const denied=await guardedReleaseSpawn(f.opts,signal,()=>Promise.resolve().then(()=>{
  writeFileSync(join(f.diagnosticDir,'di-relay-diagnostic-retired.json'),'{}',{mode:0o600});
  return true;
 }),()=>{spawnCalls++;return [{mock:'child'}];});
 assert.equal(denied.started,false);
 assert.equal(denied.denied,'rotation-retired');
 assert.deepEqual(denied.children,[]);
 assert.equal(spawnCalls,0);
 const revalidated=await revalidateRotationStartupAfter(f.opts,Promise.resolve().then(()=>{
  return {stoppedOwnMockChild:true};
 }));
 assert.equal(revalidated.value.stoppedOwnMockChild,true);
 assert.equal(revalidated.decision.state,'blocked');
 assert.equal(revalidated.decision.reason,'rotation-retired');
 const rollbackDenied=await guardedReleaseSpawn(f.opts,signal,()=>Promise.resolve(true),()=>{spawnCalls++;return [{mock:'previous'}];});
 assert.equal(rollbackDenied.started,false);
 assert.equal(spawnCalls,0);

 const g=guardFixture(t);
 const spawned=await guardedReleaseSpawn(g.opts,signal,()=>Promise.resolve(true),register=>{
  assert.equal(probeRotationStartupGuard(g.opts).reason,'rotation-state-busy');
  register({mock:'child'});
 });
 assert.equal(spawned.started,true);
 assert.deepEqual(spawned.children,[{mock:'child'}]);
 assert.equal(spawned.exclusion,'held');
 assert.equal(probeRotationStartupGuard(g.opts).state,'clear');
});

function syntheticWatcherFixture(t,f){
 const pid=61001, repo=join(f.stateDir,`release-${'a'.repeat(40)}`,'repo');
 const script=join(repo,'.github/scripts/di-diagnostic-relay.mjs');
 mkdirSync(dirname(script),{recursive:true,mode:0o700});writeFileSync(script,'// synthetic\n',{mode:0o600});
 const cwd=join(repo,'apps/api');mkdirSync(cwd,{recursive:true,mode:0o700});
 const procRoot=mkdtempSync(join(tmpdir(),'di-supervisor-proc-'));
 t.after(()=>rmSync(procRoot,{recursive:true,force:true}));
 mkdirSync(join(procRoot,'sys/kernel/random'),{recursive:true,mode:0o700});
 writeFileSync(join(procRoot,'sys/kernel/random/boot_id'),'synthetic-boot\n',{mode:0o600});
 const pdir=join(procRoot,String(pid));mkdirSync(join(pdir,'fd'),{recursive:true,mode:0o700});mkdirSync(join(pdir,'fdinfo'),{recursive:true,mode:0o700});
 const uid=process.getuid();
 writeFileSync(join(pdir,'status'),`Name:\tnode\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`,{mode:0o600});
 const rest=new Array(20).fill('0');rest[0]='S';rest[19]='90001';
 writeFileSync(join(pdir,'stat'),`${pid} (node) ${rest.join(' ')}\n`,{mode:0o600});
 symlinkSync(realpathSync(process.execPath),join(pdir,'exe'));symlinkSync(cwd,join(pdir,'cwd'));
 const args=[realpathSync(process.execPath),'--import','tsx',script,'--config',f.relayConfig,'--state-dir',f.diagnosticDir,'--expect','api,web','--execute'];
 writeFileSync(join(pdir,'cmdline'),Buffer.from(args.join('\0')+'\0','utf8'),{mode:0o600});
 symlinkSync(f.diagnosticDir,join(pdir,'fd','17'));
 const info=lstatSync(f.diagnosticDir,{bigint:true});
 const major=((info.dev>>8n)&0xfffn)|((info.dev>>32n)&~0xfffn),minor=(info.dev&0xffn)|((info.dev>>12n)&~0xfffn);
 const line=`FLOCK  ADVISORY  WRITE ${pid+1} ${major.toString(16)}:${minor.toString(16)}:${info.ino} 0 EOF`;
 writeFileSync(join(procRoot,'locks'),`1: ${line}\n`,{mode:0o600});
 writeFileSync(join(pdir,'fdinfo','17'),`pos:\t0\nlock:\t1: ${line}\n`,{mode:0o600});
 return {procRoot,pid};
}

test('unauthenticated live watcher lock denies supervisor spawn and rollback without touching lock', async t => {
 const f=guardFixture(t),signal=new AbortController().signal;
 writeFileSync(join(f.diagnosticDir,'di-relay-diagnostic-journal.json'),JSON.stringify({
  schemaVersion:1,bindingDigest:'a'.repeat(64),lastFingerprint:null,lastPostAt:null,posts:0,requests:[]
 }),{mode:0o600});
 const watcher=directoryLock.acquireDirectoryLocks([f.diagnosticDir]);
 try{
  assert.equal(supervisorRotationGuard(f.opts).state,'clear');
  assert.equal((await revalidateRotationStartupAfter(f.opts,Promise.resolve(true))).decision.state,'clear');
  let spawnCalls=0;
  const result=await guardedReleaseSpawn(f.opts,signal,()=>Promise.resolve(true),register=>{
   spawnCalls++;register({mock:'must-not-spawn'});
  });
  assert.equal(result.started,false);
  assert.equal(spawnCalls,0);
  assert.equal(result.denied,'rotation-state-busy');
  assert.equal(result.coordinated,false);
  assert.equal(result.exclusion,'busy');
  assert.deepEqual(result.children,[]);
  assert.equal(probeRotationStartupGuard(f.opts).reason,'rotation-state-busy');
  const rollback=await guardedReleaseSpawn(f.opts,signal,()=>Promise.resolve(true),()=>{spawnCalls++;return [{mock:'previous'}];});
  assert.equal(rollback.started,false);
  assert.equal(rollback.denied,'rotation-state-busy');
  assert.equal(spawnCalls,0);
  assert.equal(probeRotationStartupGuard(f.opts).reason,'rotation-state-busy');
 }finally{watcher.releaseAll();}
 assert.equal(probeRotationStartupGuard(f.opts).state,'clear');
});

test('authenticated watcher is coordinated before gate and spawn holds that gate', async t => {
 const f=guardFixture(t),signal=new AbortController().signal;
 writeFileSync(join(f.diagnosticDir,'di-relay-diagnostic-journal.json'),JSON.stringify({
  schemaVersion:1,bindingDigest:'a'.repeat(64),lastFingerprint:null,lastPostAt:null,posts:0,requests:[]
 }),{mode:0o600});
 const {procRoot,pid}=syntheticWatcherFixture(t,f);
 const watcher=directoryLock.acquireDirectoryLocks([f.diagnosticDir]);
 const signals=[];
 try{
  let spawnCalls=0;
  const result=await guardedReleaseSpawn(f.opts,signal,()=>Promise.resolve(true),register=>{
   spawnCalls++;
   assert.equal(probeRotationStartupGuard(f.opts).reason,'rotation-state-busy');
   register({mock:'legacy-child'});
  },{procRoot,signal:(id,name)=>{signals.push([id,name]);watcher.releaseAll();}});
  assert.equal(result.started,true);
  assert.equal(spawnCalls,1);
  assert.equal(result.denied,null);
  assert.equal(result.coordinated,true);
  assert.equal(result.exclusion,'held');
  assert.equal(result.decision.reason,'legacy-no-rotation');
  assert.deepEqual(result.observation.state,'clear');
  assert.deepEqual(signals,[[pid,'SIGTERM']]);
  assert.deepEqual(result.children,[{mock:'legacy-child'}]);
 }finally{watcher.releaseAll();}
 assert.equal(probeRotationStartupGuard(f.opts).state,'clear');
});

test('partial supervisor spawn retains first handle and cleanup never signals foreign mock', async t => {
 const f=guardFixture(t),signal=new AbortController().signal;
 let attempts=0;
 const owned1={closed:false,errored:false,child:{exitCode:null,signalCode:null,kill(signal){this.killed=signal;return true;}}};
 const foreign={closed:false,errored:false,child:{exitCode:null,signalCode:null,kill(){throw new Error('foreign killed');}}};
 const result=await guardedReleaseSpawn(f.opts,signal,()=>Promise.resolve(true),register=>{
  register(owned1);
  attempts++;
  throw new Error('second child failed');
 });
 assert.equal(result.started,false);
 assert.equal(attempts,1);
 assert.deepEqual(result.children,[owned1]);
 assert.equal(result.exclusion,'held');
 assert.equal(result.denied,null);
 assert.equal(probeRotationStartupGuard(f.opts).state,'clear');
 const kills=[];
 const signalled=signalOwnedChildren(result.children,(child,signalName)=>{
  kills.push([child,signalName]);
  child.killed=signalName;
  return true;
 });
 assert.equal(signalled,true);
 assert.deepEqual(kills,[[owned1.child,'SIGINT']]);
 assert.equal(owned1.child.killed,'SIGINT');
 assert.equal(foreign.child.killed,undefined);
});

test('a provider cooldown defers explicit and periodic polls until the retry bound', () => {
 const next=1000,notBefore=2000;
 assert.equal(releasePollAction(1200,next,notBefore,false),'wait');
 assert.equal(releasePollAction(1200,next,notBefore,true),'report-deferred');
 assert.equal(releasePollAction(2000,next,notBefore,false),'poll');
 assert.equal(releasePollAction(500,next,0,false),'wait');
 assert.equal(releasePollAction(500,next,0,true),'poll');
});
test('fresh records need exact checkout and distinct attempt with readiness marker',()=>{
 const record={status:'observed',record:{checkoutSha:a,startedAt:'2026-01-01T00:00:01.000Z',attempt:'new',stage:'running',logs:{counts:{'ready-marker':1}}}},start='2026-01-01T00:00:00.000Z';
 assert(recordMatches(record,a,start,'old'));assert(!recordMatches(record,b,start,'old'));assert(!recordMatches(record,a,start,'new'));assert(!recordMatches(record,a,start,'old','different'));
 assert(!recordMatches({...record,status:'historical'},a,start,'old'));
 assert(!recordMatches({...record,record:{...record.record,logs:{counts:{'ready-marker':0}}}},a,start,'old'));
 assert(!recordMatches(record,a,start,'old','new','stopped'));
 assert(recordMatches({...record,record:{...record.record,stage:'stopped'}},a,start,'old','new','stopped'));
});
test('candidate selection denies attempted, unverified ancestry and unknown stage',()=>{
 const state={active:a,failed:[b]},stage={records:[]};
 assert.equal(selectCandidate(a,stage,state),'skip');assert.equal(selectCandidate(b,stage,state),'skip');assert.equal(selectCandidate(c,stage,state),'prepare');
 assert.equal(selectCandidate(c,{records:[{sha:c,state:'ready',previous:a}]},state),'ready');
 assert.equal(selectCandidate(c,{records:[{sha:c,state:'ready',previous:b}]},state),'skip');
 assert.equal(selectCandidate(c,{records:[{sha:b,state:'unknown'}]},state),'skip');
});
test('journal persists attempt before start and crash cannot be treated stopped',t=>{
 const {root,dir}=fixture(t),j=openSupervisorJournal(dir,root,config);
 assert.equal(j.read().phase,'stopped');assert.throws(()=>j.set('running','verified',{active:a}));
 j.set('starting','starting',{candidate:a});const after=openSupervisorJournal(dir,root,config);
 assert.equal(after.read().phase,'starting');assert.equal(after.read().candidate,a);
 assert.throws(()=>openSupervisorJournal(dir,root,{...config,workflowId:'5'}));
});
test('rollback once to verified prior and failed SHA cannot restart',t=>{
 const {root,dir}=fixture(t),j=openSupervisorJournal(dir,root,config);
 j.set('starting','starting',{candidate:a});j.set('running','verified',{active:a,candidate:null});
 j.set('stopping','switch',{candidate:b});j.set('starting','starting',{candidate:b,active:a});
 j.set('stopping','candidate-failed');j.set('rollback','rollback',{active:null,previous:null,candidate:a,failed:[b]});
 j.set('running','verified',{active:a,candidate:null,previous:null});
 assert.deepEqual(j.read().failed,[b]);j.set('stopping','operator-stop');j.set('stopped','operator-stop',{candidate:null});
 assert.throws(()=>j.set('starting','starting',{candidate:b}));assert.throws(()=>j.set('starting','starting',{candidate:c,failed:[]}));
 j.set('starting','starting',{candidate:c});j.set('blocked','stop-unknown');assert.throws(()=>j.set('starting','starting',{candidate:a}));
});
test('exclusive supervisor lock and unsafe journal fail closed',async t=>{
 const {root,dir}=fixture(t);
 await withSupervisorLock(dir,root,async()=>assert.rejects(withSupervisorLock(dir,root,async()=>{})));
 const j=openSupervisorJournal(dir,root,config);j.set('starting','starting',{candidate:a});
 const p=join(dir,'di-release-supervisor.json');assert.equal(JSON.parse(readFileSync(p)).phase,'starting');
 chmodSync(p,0o644);assert.throws(()=>openSupervisorJournal(dir,root,config));
 chmodSync(p,0o600);writeFileSync(p,'{}');assert.throws(()=>openSupervisorJournal(dir,root,config));
});

test('malformed and incomplete opt-in flags give distinct fixed codes without echoing input',()=>{
 const script=new URL('./di-release-supervisor.mjs',import.meta.url).pathname;
 const args=['--config','/private/config','--state-dir','/private/state','--diagnostic-dir','/private/diag','--pnpm','/private/bin','--allow-network-install','--allow-start'];
 const call=a=>spawnSync(process.execPath,[script,...a],{encoding:'utf8'});
 const invalid=call([...args,'--execute~']);assert.equal(invalid.status,1);
 assert.deepEqual(JSON.parse(invalid.stderr),{schemaVersion:1,mode:'local-release-supervisor',state:'blocked',reason:'invalid-arguments',activationAuthorized:false});
 assert.doesNotMatch(invalid.stderr,/private|execute~/);
 const missing=call(args);assert.equal(missing.status,1);assert.equal(JSON.parse(missing.stderr).reason,'missing-opt-in-or-argument');
 const metricMissing=call([...args,'--execute','--task-metrics-dir']);assert.equal(metricMissing.status,1);assert.equal(JSON.parse(metricMissing.stderr).reason,'missing-opt-in-or-argument');
 const metricDuplicate=call([...args,'--execute','--task-metrics-dir','/private/one','--task-metrics-dir','/private/two']);assert.equal(metricDuplicate.status,1);assert.equal(JSON.parse(metricDuplicate.stderr).reason,'invalid-arguments');assert.doesNotMatch(metricDuplicate.stderr,/private/);
 const help=call(['--help']);assert.equal(help.status,0);assert.match(JSON.parse(help.stdout).usage,/\[--task-metrics-dir PATH\]/);assert.equal(JSON.parse(help.stdout).executionAuthorized,false);
 assert.deepEqual(supervisorFailureReport(new Error('private failure')),{schemaVersion:1,mode:'local-release-supervisor',state:'blocked',reason:'state-or-configuration-unverified',activationAuthorized:false});
});

test('optional private observation directories are distinct and only exposed to owned API',t=>{
 const {root,dir}=fixture(t),base=join(dir,'..'),diagnosticDir=join(base,'diagnostics'),historyDir=join(base,'history'),agentRegistryDir=join(base,'agents'),configPath=join(base,'config.json');
 for(const path of [diagnosticDir,historyDir,agentRegistryDir])mkdirSync(path,{mode:0o700});
 const opts={stateDir:dir,diagnosticDir,configPath,historyDir,agentRegistryDir};
 validateObservationDirs(opts,root);
 const flags=['--config',configPath,'--state-dir',dir,'--diagnostic-dir',diagnosticDir,'--pnpm','/bin/pnpm','--history-dir',historyDir,'--agent-registry-dir',agentRegistryDir,'--allow-network-install','--allow-start','--execute'];
 assert.deepEqual(parseSupervisorArgs(flags),{...opts,pnpmPath:'/bin/pnpm'});
 assert.throws(()=>validateObservationDirs({...opts,historyDir:dir},root));
 assert.throws(()=>validateObservationDirs({...opts,agentRegistryDir:historyDir},root));
 assert.throws(()=>validateObservationDirs({...opts,historyDir:root},root));
 const alias=join(base,'alias');symlinkSync(historyDir,alias);assert.throws(()=>validateObservationDirs({...opts,historyDir:alias},root));
 chmodSync(historyDir,0o755);assert.throws(()=>validateObservationDirs(opts,root));chmodSync(historyDir,0o700);
 const release={repo:'/release/repo',sha:a,stageVerified:true},api=ownedCommand(release,'api',diagnosticDir,opts).env,web=ownedCommand(release,'web',diagnosticDir,opts).env;
 assert.equal(api.DI_RELAY_HISTORY_DIR,historyDir);assert.equal(api.DI_AGENT_REGISTRY_DIR,agentRegistryDir);
 for(const env of [api,web]){assert.equal(env.OPENCODE_SERVER_PASSWORD,undefined);assert.equal(env.DI_OPENCODE_INTERRUPT_PORT,undefined);assert.equal(env.DI_AUTH_MODE,'local');}
 assert.equal(web.DI_AGENT_REGISTRY_DIR,undefined);assert.equal(web.DI_RELAY_HISTORY_DIR,undefined);
});

test('capacity reports explicitly; archival requires opt-in and denies retired SHA',()=>{
 const d='d'.repeat(40),e='e'.repeat(40),records=[a,b,c,d].map((sha,i)=>({sha,state:'ready',previous:i?[a,b,c][i-1]:null})),
  stage={records},current={phase:'running',active:d,previous:c,candidate:null,failed:[]};
 assert.equal(selectCandidate(e,stage,current),'capacity');
 assert.equal(selectCandidate(e,stage,current,true),'rotate');
 assert.equal(selectCandidate(e,stage,{...current,phase:'stopped'},true),'capacity');
 assert.equal(selectCandidate(e,{records:records.slice(1),archive:[records[0]]},current,true),'prepare');
 assert.equal(selectCandidate(a,{records:records.slice(1),archive:[records[0]]},current,true),'skip');
 assert.equal(selectCandidate(e,stage,{...current,failed:[a,b]},true),'capacity');
});

test('task metrics directory is explicit, private, disjoint and passed only to owned API',t=>{
 const {root,dir}=fixture(t),base=join(dir,'..'),diagnosticDir=join(base,'diagnostics'),historyDir=join(base,'history'),
  agentRegistryDir=join(base,'agents'),taskMetricsDir=join(base,'metrics'),configDir=join(base,'config');
 const configPath=join(configDir,'release.json');
 for(const path of [diagnosticDir,historyDir,agentRegistryDir,taskMetricsDir,configDir])mkdirSync(path,{mode:0o700});
 writeFileSync(configPath,'{}',{mode:0o600});
 const opts={stateDir:dir,diagnosticDir,configPath,historyDir,agentRegistryDir,taskMetricsDir};
 const flags=['--config',configPath,'--state-dir',dir,'--diagnostic-dir',diagnosticDir,'--pnpm','/bin/pnpm','--history-dir',historyDir,'--agent-registry-dir',agentRegistryDir,'--task-metrics-dir',taskMetricsDir,'--allow-network-install','--allow-start','--execute'];
 assert.deepEqual(parseSupervisorArgs(flags),{...opts,pnpmPath:'/bin/pnpm'});
 assert.doesNotThrow(()=>validateObservationDirs(opts,root));
 for(const reserved of [root,dir,diagnosticDir,historyDir,agentRegistryDir]){
  const nested=join(reserved,'nested');mkdirSync(nested,{mode:0o700});
  for(const path of [reserved,nested])assert.throws(()=>validateObservationDirs({...opts,taskMetricsDir:path},root));
 }
 // An ancestor of the config file, a regular file, a relative path, a
 // noncanonical path and a symlink all fail the same closed validation.
 const alias=join(base,'metrics-alias');symlinkSync(taskMetricsDir,alias);
 for(const path of [base,configDir,configPath,'relative',taskMetricsDir+'/../metrics',alias,join(base,'missing')])
  assert.throws(()=>validateObservationDirs({...opts,taskMetricsDir:path},root));
 // Check the reverse containment direction against other selected roots.
 const nestedHistory=join(taskMetricsDir,'history');mkdirSync(nestedHistory,{mode:0o700});
 assert.throws(()=>validateObservationDirs({...opts,historyDir:nestedHistory},root));
 chmodSync(taskMetricsDir,0o755);assert.throws(()=>validateObservationDirs(opts,root));chmodSync(taskMetricsDir,0o700);
 const uid=process.getuid(),mockUid=t.mock.method(process,'getuid',()=>uid+1);
 try{assert.throws(()=>validateObservationDirs({stateDir:dir,diagnosticDir,configPath,taskMetricsDir},root));}
 finally{mockUid.mock.restore();}
 const script=new URL('./di-release-supervisor.mjs',import.meta.url).pathname;
 const rejected=spawnSync(process.execPath,[script,...flags.map(v=>v===taskMetricsDir?alias:v)],{encoding:'utf8'});
 assert.equal(rejected.status,1);assert.equal(JSON.parse(rejected.stderr).reason,'state-or-configuration-unverified');
 assert(!rejected.stderr.includes(alias));assert(!rejected.stdout.includes(alias));
 const release={repo:'/release/repo',sha:a,stageVerified:true};
 const before=process.env.DI_TASK_METRICS_DIR;
 try{
  process.env.DI_TASK_METRICS_DIR='/ambient/fixture';
  const api=ownedCommand(release,'api',diagnosticDir,opts).env,web=ownedCommand(release,'web',diagnosticDir,opts).env;
  assert.equal(api.DI_TASK_METRICS_DIR,taskMetricsDir);assert.equal(api.DI_RELAY_HISTORY_DIR,historyDir);
  assert.equal(api.DI_AGENT_REGISTRY_DIR,agentRegistryDir);assert.equal(web.DI_TASK_METRICS_DIR,undefined);
  assert.equal(ownedCommand(release,'api',diagnosticDir).env.DI_TASK_METRICS_DIR,undefined);
  for(const env of [api,web]){
   assert.equal(env.DI_AUTH_MODE,'local');assert.equal(env.AI_PROVIDER,'none');assert.equal(env.DATABASE_URL,'');
   assert.equal(env.OPENCODE_SERVER_PASSWORD,undefined);assert.equal(env.DI_OPENCODE_INTERRUPT_PORT,undefined);
  }
 }finally{if(before===undefined)delete process.env.DI_TASK_METRICS_DIR;else process.env.DI_TASK_METRICS_DIR=before;}
});
