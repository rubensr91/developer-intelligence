import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync,lstatSync,mkdtempSync,mkdirSync,rmSync,readFileSync,writeFileSync,chmodSync,symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { failedActivationOutcome, failedStopDisposition, guardedReleaseSpawn, markRecoverableStop, operatorStopExitCode, parseSupervisorArgs, ownedCommand, recordMatches,releasePollAction,selectCandidate,signalOwnedChildren,supervisorFailureReport,supervisorRotationGuard,switchGatePreflight,validateObservationDirs,validateSupervisorDirectories,waitReadyWithLease } from './di-release-supervisor.mjs';
import { openSupervisorJournal,withSupervisorLock } from './di-release-state.mjs';
import { beginRotationStartupGuard, probeRotationStartupGuard, revalidateRotationStartupAfter } from './di-rotation-startup-guard.mjs';
import { provisionRotationAnchor, spawnRotationBootstrapped } from './di-rotation-startup-bootstrap.mjs';
import { createHandoffFixture } from './di-epoch-pointer-fixture.mjs';
import './di-rotation-startup-guard.test.mjs';
const a='a'.repeat(40),b='b'.repeat(40),c='c'.repeat(40);
const config={schemaVersion:1,repository:'example/di',repositoryId:'1234',origin:'https://github.com/example/di.git',branch:'develop',workflowId:'5678'};
function fixture(t){const base=mkdtempSync(join(tmpdir(),'di-supervisor-')),root=join(base,'root'),dir=join(base,'state');mkdirSync(root,{mode:0o700});mkdirSync(dir,{mode:0o700});t.after(()=>rmSync(base,{recursive:true,force:true}));return {root,dir};}
test('explicit flags and fixed local no-provider environment',()=>{
 const values=['--config','/a','--state-dir','/b','--diagnostic-dir','/c','--pnpm','/d','--relay-config','/e','--control-dir','/f','--rotation-anchor','/g','--allow-network-install','--allow-start','--execute'];
 assert.equal(parseSupervisorArgs([]),null);assert.throws(()=>parseSupervisorArgs(values.slice(0,-1)));assert.throws(()=>parseSupervisorArgs([...values,'--command','bad']));assert.throws(()=>parseSupervisorArgs([...values,'--execute']));
 assert.deepEqual(parseSupervisorArgs(values),{configPath:'/a',stateDir:'/b',diagnosticDir:'/c',pnpmPath:'/d',relayConfig:'/e',controlDir:'/f',rotationAnchor:'/g'});
 assert.equal(parseSupervisorArgs([...values,'--allow-journal-rotation']).allowJournalRotation,true);assert.throws(()=>parseSupervisorArgs([...values,'--allow-journal-rotation','--allow-journal-rotation']));
 assert.equal(parseSupervisorArgs([...values,'--journal-dir','/h']).journalDir,'/h');assert.throws(()=>parseSupervisorArgs([...values,'--journal-dir']));assert.throws(()=>parseSupervisorArgs([...values,'--journal-dir','/h','--journal-dir','/i']));
 assert.throws(()=>parseSupervisorArgs([...values,'--relay-config','/e']));
 assert.throws(()=>parseSupervisorArgs([...values,'--control-dir','/f']));
 assert.throws(()=>parseSupervisorArgs([...values,'--rotation-anchor','/g']));
 assert.throws(()=>parseSupervisorArgs([...values,'--relay-config','--allow-start']));
 const plan=ownedCommand({repo:'/a/repo',sha:a,stageVerified:true},'api','/diag');
 assert.deepEqual(plan.args,['/a/repo/.github/scripts/di-doctor.mjs','run','--service','api','--state-dir','/diag','--execute']);
 assert.equal(plan.env.TMPDIR,'/a/home');assert.equal(ownedCommand({repo:'/a/repo',sha:a,stageVerified:true},'web','/diag').env.TMPDIR,'/a/home');assert.equal(plan.env.AI_PROVIDER,'none');assert.equal(plan.env.DATABASE_URL,'');assert.equal(plan.env.OPENAI_API_KEY,undefined);assert.equal(plan.env.DI_CONFIG_PATH,undefined);assert.equal(plan.env.DI_TASK_METRICS_DIR,undefined);
 assert.throws(()=>ownedCommand({stageVerified:true},'arbitrary','/diag'));assert.throws(()=>ownedCommand({stageVerified:false},'api','/diag'));
});

function guardFixture(t){
 const base=mkdtempSync(join(tmpdir(),'di-supervisor-guard-')),stateDir=join(base,'state'),diagnosticDir=join(base,'diagnostic'),
  controlDir=join(base,'control'),relayDir=join(base,'relay'),relayConfig=join(relayDir,'relay.json'),
  rotationAnchor=join(base,'rotation-anchor');
 for(const dir of [stateDir,diagnosticDir,controlDir,relayDir])mkdirSync(dir,{mode:0o700});
 writeFileSync(relayConfig,'{}',{mode:0o600});
 writeFileSync(rotationAnchor,'',{mode:0o600});
 t.after(()=>rmSync(base,{recursive:true,force:true}));
 return {base,stateDir,diagnosticDir,controlDir,relayConfig,rotationAnchor,opts:{stateDir,diagnosticDir,controlDir,relayConfig,rotationAnchor}};
}

test('supervisor guard covers controlDir when passed; direct CLI omission is explicit', t => {
 const f=guardFixture(t);
 writeFileSync(join(f.controlDir,'diagnostic-epoch-selection.json'),'{}',{mode:0o600});
 const blocked=supervisorRotationGuard(f.opts);
 assert.equal(blocked.state,'blocked');
 assert.equal(blocked.reason,'rotation-selection-marker');
 const omittedControl=supervisorRotationGuard({stateDir:f.stateDir,diagnosticDir:f.diagnosticDir,relayConfig:f.relayConfig,rotationAnchor:f.rotationAnchor});
 assert.equal(omittedControl.state,'blocked');
 assert.equal(omittedControl.reason,'rotation-state-unverified');
 const omittedRelay=supervisorRotationGuard({stateDir:f.stateDir,diagnosticDir:f.diagnosticDir,controlDir:f.controlDir,rotationAnchor:f.rotationAnchor});
 assert.equal(omittedRelay.state,'blocked');
 assert.equal(omittedRelay.reason,'rotation-state-unverified');
});

test('supervisor rotation guard scans journal dir while doctor records use diagnostic dir', t => {
 const f=guardFixture(t),doctorDir=join(f.base,'doctor'),historyDir=join(f.base,'history');
 mkdirSync(doctorDir,{mode:0o700});mkdirSync(historyDir,{mode:0o700});
 const opts={...f.opts,diagnosticDir:doctorDir,journalDir:f.diagnosticDir};
 assert.equal(supervisorRotationGuard(opts).state,'clear');
 writeFileSync(join(doctorDir,'di-relay-diagnostic-retired.json'),'{}',{mode:0o600});
 assert.equal(supervisorRotationGuard(opts).state,'clear');
 validateObservationDirs({...opts,historyDir},process.cwd());
 assert.throws(()=>validateObservationDirs({...opts,historyDir:doctorDir},process.cwd()));
 assert.throws(()=>validateObservationDirs({...opts,historyDir:f.diagnosticDir},process.cwd()));
 writeFileSync(join(f.diagnosticDir,'di-relay-diagnostic-retired.json'),'{}',{mode:0o600});
 assert.equal(supervisorRotationGuard(opts).reason,'rotation-retired');
});

test('supervisor runtime rejects journal-dir overlap and legacy diagnostic/state overlap before journals', async t => {
 const f=guardFixture(t),root=process.cwd(),doctor=join(f.base,'doctor'),nested=join(f.stateDir,'nested');
 mkdirSync(doctor,{mode:0o700});mkdirSync(nested,{mode:0o700});
 const split={...f.opts,diagnosticDir:doctor,journalDir:f.diagnosticDir};
 assert.deepEqual(validateSupervisorDirectories(split,root),{stateDir:f.stateDir,diagnosticDir:doctor,journalDir:f.diagnosticDir});
 for(const bad of [f.stateDir,nested,doctor,f.base])assert.throws(()=>validateSupervisorDirectories({...split,journalDir:bad},root));
 assert.doesNotThrow(()=>validateSupervisorDirectories({stateDir:f.stateDir,diagnosticDir:f.diagnosticDir},root));
 for(const bad of [f.stateDir,nested])assert.throws(()=>validateSupervisorDirectories({stateDir:f.stateDir,diagnosticDir:bad},root));
 rmSync(nested,{recursive:true,force:true});
 const configPath=join(f.base,'config.json');writeFileSync(configPath,'{}',{mode:0o600});
 const input={stateDir:f.stateDir,diagnosticDir:f.stateDir,controlDir:f.controlDir,relayConfig:f.relayConfig,rotationAnchor:f.rotationAnchor};
 const script=new URL('./di-release-supervisor.mjs',import.meta.url).pathname;
 const spawned=await spawnRotationBootstrapped({
  input,
  args:[script,'--config',configPath,'--state-dir',f.stateDir,'--diagnostic-dir',doctor,
   '--journal-dir',f.stateDir,'--relay-config',f.relayConfig,'--control-dir',f.controlDir,
   '--rotation-anchor',f.rotationAnchor,'--pnpm','/bin/true','--allow-network-install','--allow-start','--execute'],
  timeoutMs:3000
 });
 assert.equal(spawned.started,true,spawned.decision?.reason);
 spawned.child.stdout.resume();
 let error='';spawned.child.stderr.setEncoding('utf8');spawned.child.stderr.on('data',chunk=>{error+=chunk;});
 const closed=await new Promise(resolve=>{
  if(spawned.child.exitCode!==null||spawned.child.signalCode!==null)return resolve({code:spawned.child.exitCode,signal:spawned.child.signalCode});
  spawned.child.once('close',(code,signal)=>resolve({code,signal}));
  setTimeout(()=>resolve({code:'timeout',signal:null}),5000);
 });
 assert.equal(closed.code,1);
 assert.equal(JSON.parse(error.trim().split('\n').at(-1)).reason,'state-or-configuration-unverified');
 assert.equal(existsSync(join(f.stateDir,'di-release-supervisor.json')),false);
 assert.equal(existsSync(join(f.stateDir,'di-release-stage.json')),false);
 try{spawned.gate.release();}catch{/* gate already released */}
});

test('markers during ports/verify/stop await deny spawn and rollback without mock children launched', async t => {
 const f=guardFixture(t),signal=new AbortController().signal;
 const lease=beginRotationStartupGuard(f.opts);
 assert.equal(lease.decision.state,'clear');
 let spawnCalls=0;
 const denied=await guardedReleaseSpawn(f.opts,signal,()=>Promise.resolve().then(()=>{
  writeFileSync(join(f.diagnosticDir,'di-relay-diagnostic-retired.json'),'{}',{mode:0o600});
  return true;
 }),()=>{spawnCalls++;return [{mock:'child'}];},lease);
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
 const rollbackDenied=await guardedReleaseSpawn(f.opts,signal,()=>Promise.resolve(true),()=>{spawnCalls++;return [{mock:'previous'}];},lease);
 assert.equal(rollbackDenied.started,false);
 assert.equal(spawnCalls,0);
 lease.release();

 const g=guardFixture(t);
 const gLease=beginRotationStartupGuard(g.opts);
 assert.equal(gLease.decision.state,'clear');
 const spawned=await guardedReleaseSpawn(g.opts,signal,()=>Promise.resolve(true),register=>{
  assert.equal(probeRotationStartupGuard(g.opts).reason,'rotation-state-busy');
  register({mock:'child'});
 },gLease);
 assert.equal(spawned.started,true);
 assert.deepEqual(spawned.children,[{mock:'child'}]);
 assert.equal(spawned.exclusion,'held');
 gLease.release();
 assert.equal(probeRotationStartupGuard(g.opts).state,'clear');
});

test('occupied anchor denies supervisor lease and spawn/rollback without touching lock', async t => {
 const f=guardFixture(t),signal=new AbortController().signal;
 writeFileSync(join(f.diagnosticDir,'di-relay-diagnostic-journal.json'),JSON.stringify({
  schemaVersion:1,bindingDigest:'a'.repeat(64),lastFingerprint:null,lastPostAt:null,posts:0,requests:[]
 }),{mode:0o600});
 const holder=beginRotationStartupGuard(f.opts);
 assert.equal(holder.decision.state,'clear');
 try{
  assert.equal(supervisorRotationGuard(f.opts).state,'clear');
  assert.equal((await revalidateRotationStartupAfter(f.opts,Promise.resolve(true))).decision.state,'clear');
  const busy=beginRotationStartupGuard(f.opts);
  assert.equal(busy.decision.state,'blocked');
  assert.equal(busy.decision.reason,'rotation-state-busy');
  let spawnCalls=0;
  const result=await guardedReleaseSpawn(f.opts,signal,()=>Promise.resolve(true),register=>{
   spawnCalls++;register({mock:'must-not-spawn'});
  },null);
  assert.equal(result.started,false);
  assert.equal(spawnCalls,0);
  assert.equal(result.denied,'rotation-state-unverified');
  assert.equal(result.exclusion,'blocked');
  assert.deepEqual(result.children,[]);
  const rollback=await guardedReleaseSpawn(f.opts,signal,()=>Promise.resolve(true),()=>{spawnCalls++;return [{mock:'previous'}];},null);
  assert.equal(rollback.started,false);
  assert.equal(rollback.denied,'rotation-state-unverified');
  assert.equal(spawnCalls,0);
  assert.equal(probeRotationStartupGuard(f.opts).reason,'rotation-state-busy');
  holder.assertCurrent();
 }finally{holder.release();}
 assert.equal(probeRotationStartupGuard(f.opts).state,'clear');
});

test('missing required parent blocks supervisor spawn and rollback before children', async t => {
 const f=guardFixture(t),signal=new AbortController().signal;
 rmSync(f.diagnosticDir,{recursive:true,force:true});
 let spawnCalls=0;
 const result=await guardedReleaseSpawn(f.opts,signal,()=>Promise.resolve(true),()=>{spawnCalls++;return [{mock:'must-not-spawn'}];},null);
 assert.equal(result.started,false);
 assert.equal(result.denied,'rotation-state-unverified');
 assert.equal(result.exclusion,'blocked');
 assert.deepEqual(result.children,[]);
 assert.equal(spawnCalls,0);
 const rollback=await guardedReleaseSpawn(f.opts,signal,()=>Promise.resolve(true),()=>{spawnCalls++;return [{mock:'previous'}];},null);
 assert.equal(rollback.started,false);
 assert.equal(rollback.denied,'rotation-state-unverified');
 assert.equal(spawnCalls,0);
});

test('switch uses existing lease without reacquisition and recoverable stop allows retry after release', async t => {
 const {root,dir}=fixture(t);
 const base=join(dir,'..');
 const diagnosticDir=join(base,'diagnostic'),controlDir=join(base,'control'),relayConfig=join(base,'relay','relay.json'),
  rotationAnchor=join(base,'rotation-anchor');
 for(const path of [diagnosticDir,controlDir,join(base,'relay')])mkdirSync(path,{mode:0o700});
 writeFileSync(relayConfig,'{}',{mode:0o600});writeFileSync(rotationAnchor,'',{mode:0o600});
 const opts={stateDir:dir,diagnosticDir,controlDir,relayConfig,rotationAnchor},signal=new AbortController().signal;
 const holder=beginRotationStartupGuard(opts);
 assert.equal(holder.decision.state,'clear');
 const journalBefore=openSupervisorJournal(dir,root,config).read();
 const busy=beginRotationStartupGuard(opts);
 assert.equal(busy.decision.state,'blocked');
 assert.equal(busy.decision.reason,'rotation-state-busy');
 const journalAfter=openSupervisorJournal(dir,root,config).read();
 assert.equal(journalAfter.phase,journalBefore.phase);
 assert.equal(journalAfter.reason,journalBefore.reason);
 assert.equal(journalAfter.active,journalBefore.active);
 holder.release();
 const lease=beginRotationStartupGuard(opts);
 assert.equal(lease.decision.state,'clear');
 try{
  const allowed=switchGatePreflight(opts,lease);
  assert.equal(allowed.allowed,true);
  assert.equal(allowed.decision.state,'clear');
  let spawned=0;
  const launched=await guardedReleaseSpawn(opts,signal,()=>Promise.resolve(true),register=>{
   spawned++;
   assert.equal(probeRotationStartupGuard(opts).reason,'rotation-state-busy');
   register({mock:'child'});
  },lease);
  assert.equal(launched.started,true);
  assert.equal(spawned,1);
 }finally{lease.release();}
 const j=openSupervisorJournal(dir,root,config);
 j.set('starting','starting',{candidate:a});j.set('running','verified',{active:a,candidate:null});
 j.set('stopping','switch',{candidate:b});j.set('starting','starting',{candidate:b,active:a});
 j.set('stopping','candidate-failed');
 assert.equal(markRecoverableStop(j,a),true);
 assert.equal(j.read().phase,'stopped');
 assert.equal(j.read().active,a);
 assert.equal(j.read().candidate,null);
 const reopened=openSupervisorJournal(dir,root,config);
 reopened.set('starting','starting',{candidate:b,active:a});
 assert.equal(reopened.read().phase,'starting');
});

test('partial supervisor spawn retains first handle and cleanup never signals foreign mock', async t => {
 const f=guardFixture(t),signal=new AbortController().signal;
 let attempts=0;
 const owned1={closed:false,errored:false,child:{exitCode:null,signalCode:null,kill(signal){this.killed=signal;return true;}}};
 const foreign={closed:false,errored:false,child:{exitCode:null,signalCode:null,kill(){throw new Error('foreign killed');}}};
 const lease=beginRotationStartupGuard(f.opts);
 assert.equal(lease.decision.state,'clear');
 const result=await guardedReleaseSpawn(f.opts,signal,()=>Promise.resolve(true),register=>{
  register(owned1);
  attempts++;
  throw new Error('second child failed');
 },lease);
 lease.assertCurrent();
 lease.release();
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
 const flags=['--config',configPath,'--state-dir',dir,'--diagnostic-dir',diagnosticDir,'--pnpm','/bin/pnpm','--relay-config',join(base,'relay.json'),'--control-dir',join(base,'control'),'--rotation-anchor',join(base,'anchor'),'--history-dir',historyDir,'--agent-registry-dir',agentRegistryDir,'--allow-network-install','--allow-start','--execute'];
 assert.deepEqual(parseSupervisorArgs(flags),{...opts,pnpmPath:'/bin/pnpm',relayConfig:join(base,'relay.json'),controlDir:join(base,'control'),rotationAnchor:join(base,'anchor')});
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
 const flags=['--config',configPath,'--state-dir',dir,'--diagnostic-dir',diagnosticDir,'--pnpm','/bin/pnpm','--relay-config',join(base,'relay.json'),'--control-dir',join(base,'control'),'--rotation-anchor',join(base,'anchor'),'--history-dir',historyDir,'--agent-registry-dir',agentRegistryDir,'--task-metrics-dir',taskMetricsDir,'--allow-network-install','--allow-start','--execute'];
 assert.deepEqual(parseSupervisorArgs(flags),{...opts,pnpmPath:'/bin/pnpm',relayConfig:join(base,'relay.json'),controlDir:join(base,'control'),rotationAnchor:join(base,'anchor')});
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
 assert.equal(rejected.status,1);assert.equal(JSON.parse(rejected.stdout.trim().split('\n').at(-1)).reason,'rotation-startup-guard');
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


test('stop uncertainty is blocked while proven stop without children is recoverable', () => {
  assert.equal(failedStopDisposition(false, true), 'blocked');
  assert.equal(failedStopDisposition(true, false), 'blocked');
  assert.equal(failedStopDisposition(false, false), 'blocked');
  assert.equal(failedStopDisposition(true, true), 'recoverable-stopped');
});


test('readiness failure with valid lease rolls back and records failed SHA; invalid lease stop is recoverable only without children', (t) => {
  assert.equal(failedActivationOutcome({ leaseState: 'clear', stopConfirmed: true, noChildren: true }), 'rollback');
  assert.equal(failedActivationOutcome({ leaseState: 'blocked', stopConfirmed: true, noChildren: true }), 'recoverable-stopped');
  assert.equal(failedActivationOutcome({ leaseState: 'blocked', stopConfirmed: true, noChildren: false }), 'blocked');
  assert.equal(failedActivationOutcome({ leaseState: 'clear', stopConfirmed: false, noChildren: true }), 'blocked');
  assert.equal(failedActivationOutcome({ leaseState: 'blocked', stopConfirmed: true, noChildren: true, denied: 'rotation-retired' }), 'recoverable-stopped');
  const { root, dir } = fixture(t);
  const j = openSupervisorJournal(dir, root, config);
  j.set('starting', 'starting', { candidate: a });
  j.set('running', 'verified', { active: a, candidate: null });
  j.set('stopping', 'switch', { candidate: b });
  j.set('starting', 'starting', { candidate: b, active: a });
  j.set('stopping', 'candidate-failed');
  j.set('rollback', 'rollback', { candidate: a, active: null, previous: null, failed: [b] });
  j.set('running', 'verified', { active: a, candidate: null, previous: null });
  assert.deepEqual(j.read().failed, [b]);
  assert.equal(j.read().active, a);
  assert.equal(j.read().phase, 'running');
});


test('readiness loop revalidates lease each round and marker introduced during readiness blocks running', async t => {
  const f = guardFixture(t);
  const lease = beginRotationStartupGuard(f.opts);
  assert.equal(lease.decision.state, 'clear');
  let calls = 0;
  let ticks = 0;
  try {
    const ready = await waitReadyWithLease({
      healthy: async () => {
        calls++;
        if (calls === 2) writeFileSync(join(f.diagnosticDir, 'di-relay-diagnostic-retired.json'), '{}', { mode: 0o600 });
        return true;
      },
      lease,
      signal: new AbortController().signal,
      timeoutMs: 5000,
      sleepFn: async () => { ticks++; },
      now: () => ticks * 1000
    });
    assert.equal(ready, false);
    assert.equal(calls, 2);
    assert.equal(lease.recheck().state, 'blocked');
    assert.equal(lease.recheck().reason, 'rotation-retired');
  } finally {
    lease.release();
  }
});


test('real supervisor exits cleanly on operator stop during initial staging without uncertain stop', async t => {
  const gitOwner = lstatSync('/usr/bin/git').uid;
  if (process.getuid() === 0 && gitOwner !== 0 && gitOwner !== process.getuid()) return t.skip('requires host-visible git ownership');
  const base = mkdtempSync(join(tmpdir(), 'di-supervisor-staging-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, 'repo'), stateDir = join(base, 'state'), diagnosticDir = join(base, 'diagnostic'),
    controlDir = join(base, 'control'), relayDir = join(base, 'relay'), relayConfig = join(relayDir, 'relay.json'),
    rotationAnchor = join(base, 'anchor'), bin = join(base, 'bin'), marker = join(base, 'pnpm-started');
  for (const dir of [repo, stateDir, diagnosticDir, controlDir, relayDir, bin,
    join(repo, 'apps', 'api'), join(repo, 'apps', 'web')]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(repo, 'package.json'), JSON.stringify({
    name: 'developer-intelligence', packageManager: 'pnpm@10.28.0', scripts: { build: 'pnpm -r build' }
  }));
  writeFileSync(join(repo, 'apps', 'api', 'package.json'), JSON.stringify({ name: '@di/api', scripts: { build: 'tsc' } }));
  writeFileSync(join(repo, 'apps', 'web', 'package.json'), JSON.stringify({ name: '@di/web', scripts: { build: 'ng build' } }));
  writeFileSync(join(repo, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n');
  writeFileSync(join(repo, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
  const git = args => spawnSync('/usr/bin/git', args, {
    cwd: repo, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' }
  });
  assert.equal(git(['init', '-q']).status, 0);
  assert.equal(git(['add', '.']).status, 0);
  assert.equal(git(['commit', '-q', '-m', 'fixture']).status, 0);
  const pnpm = join(bin, 'pnpm');
  writeFileSync(pnpm, `#!/bin/sh\nprintf started > ${JSON.stringify(marker)}\nsleep 30\n`, { mode: 0o700 });
  writeFileSync(relayConfig, '{}', { mode: 0o600 });
  provisionRotationAnchor(rotationAnchor);
  if (!await (async () => {
    const { portsFree } = await import('./di-release-supervisor.mjs');
    return await portsFree();
  })()) return t.skip('requires unused DI ports');
  const input = { stateDir, diagnosticDir, controlDir, relayConfig, rotationAnchor };
  const spawned = await spawnRotationBootstrapped({
    input,
    args: [new URL('./di-release-supervisor.mjs', import.meta.url).pathname,
      '--local-head-repo', repo, '--state-dir', stateDir, '--diagnostic-dir', diagnosticDir,
      '--relay-config', relayConfig, '--control-dir', controlDir, '--rotation-anchor', rotationAnchor,
      '--pnpm', pnpm, '--allow-network-install', '--allow-start', '--execute'],
    timeoutMs: 3000
  });
  assert.equal(spawned.started, true, spawned.decision?.reason);
  try {
    const until = Date.now() + 5000;
    while (!existsSync(marker) && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(existsSync(marker), true, 'staging reached pnpm before operator stop');
    spawned.child.kill('SIGTERM');
    const closed = await new Promise(resolve => {
      if (spawned.child.exitCode !== null || spawned.child.signalCode !== null) resolve({ code: spawned.child.exitCode, signal: spawned.child.signalCode });
      else spawned.child.once('close', (code, signal) => resolve({ code, signal }));
      setTimeout(() => resolve({ code: 'timeout', signal: null }), 5000);
    });
    assert.deepEqual(closed, { code: 0, signal: null });
    assert.equal(existsSync(join(stateDir, 'di-release-supervisor.json')), false);
  } finally {
    try { spawned.gate.release(); } catch { /* already invalidated */ }
  }
});


test('readiness wait sleep is abortable on operator stop instead of waiting full interval', async t => {
  const f = guardFixture(t);
  const lease = beginRotationStartupGuard(f.opts);
  assert.equal(lease.decision.state, 'clear');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 40);
  const started = Date.now();
  try {
    const ready = await waitReadyWithLease({
      healthy: async () => false, lease, signal: controller.signal, timeoutMs: 5000
    });
    assert.equal(ready, false);
    assert.equal(Date.now() - started < 600, true);
  } finally {
    clearTimeout(timer);
    lease.release();
  }
});


test('clean operator stop exit code covers activate and health-failure rollback results', t => {
  assert.equal(operatorStopExitCode({ aborted: true, pair: null, journalPhase: 'stopped' }), 0);
  assert.equal(operatorStopExitCode({ aborted: false, pair: null, journalPhase: 'stopped' }), 1);
  assert.equal(operatorStopExitCode({ aborted: true, pair: { mock: true }, journalPhase: 'stopped' }), 1);
  assert.equal(operatorStopExitCode({ aborted: true, pair: null, journalPhase: 'blocked' }), 1);
  const { root, dir } = fixture(t);
  const journal = openSupervisorJournal(dir, root, config);
  journal.set('starting', 'starting', { candidate: a });
  journal.set('running', 'verified', { active: a, candidate: null });
  journal.set('stopping', 'health-failed');
  journal.set('stopped', 'operator-stop', { active: a, previous: null, candidate: null });
  assert.equal(journal.read().phase, 'stopped');
  assert.equal(journal.read().reason, 'operator-stop');
  assert.equal(operatorStopExitCode({ aborted: true, pair: null, journalPhase: journal.read().phase }), 0);
});

test('handoff lease permits guarded launch, readiness, rollback and switch preflight', async t => {
 const f=createHandoffFixture(t);
 const opts={stateDir:f.release,diagnosticDir:f.state,controlDir:f.control,relayConfig:f.sourceConfig,rotationAnchor:f.rotationAnchor,epochPointer:f.pointerPath};
 assert.equal(supervisorRotationGuard(opts).state,'handoff');
 assert.equal(supervisorRotationGuard(opts).legacyCompatible,false);
 const lease=beginRotationStartupGuard(f.guardInput());
 assert.equal(lease.decision.state,'handoff');
 try{
  const preflight=switchGatePreflight(opts,lease);
  assert.equal(preflight.allowed,true);
  assert.equal(preflight.decision.state,'handoff');
  let spawned=0;
  const launched=await guardedReleaseSpawn(opts,new AbortController().signal,()=>Promise.resolve(true),register=>{
   spawned++;
   assert.equal(probeRotationStartupGuard(f.guardInput()).reason,'rotation-state-busy');
   register({mock:'child'});
  },lease);
  assert.equal(launched.started,true);
  assert.equal(spawned,1);
  assert.equal(launched.exclusion,'held');
  assert.equal(await waitReadyWithLease({healthy:async()=>true,lease,signal:new AbortController().signal,timeoutMs:1000,sleepFn:async()=>{},now:()=>0}),true);
  assert.equal(await waitReadyWithLease({healthy:async()=>false,lease,signal:new AbortController().signal,timeoutMs:0,sleepFn:async()=>{},now:()=>1}),false);
  assert.equal(failedActivationOutcome({leaseState:lease.recheck().state,stopConfirmed:true,noChildren:true}),'rollback');
  assert.equal(failedActivationOutcome({leaseState:lease.recheck().state,stopConfirmed:true,noChildren:false}),'rollback');
  assert.equal(failedActivationOutcome({leaseState:lease.recheck().state,stopConfirmed:false,noChildren:true}),'blocked');
  assert.equal(failedStopDisposition(true,true),'recoverable-stopped');
 }finally{lease.release();}
});

test('real supervisor entrypoint accepts handoff bootstrap and rejects only missing configuration', async t => {
 const f=createHandoffFixture(t);
 const script=new URL('./di-release-supervisor.mjs',import.meta.url).pathname;
 const configPath=join(f.control,'missing-release.json');
 const spawned=await spawnRotationBootstrapped({
  input:f.guardInput(),
  args:[script,'--config',configPath,'--state-dir',f.release,'--diagnostic-dir',f.state,
   '--journal-dir',f.state,'--relay-config',f.sourceConfig,'--control-dir',f.control,
   '--rotation-anchor',f.rotationAnchor,'--epoch-pointer',f.pointerPath,'--pnpm','/bin/true',
   '--allow-network-install','--allow-start','--execute'],
  timeoutMs:3000
 });
 assert.equal(spawned.started,true,spawned.decision?.reason);
 assert.equal(spawned.decision.state,'handoff');
 spawned.child.stdout.resume();
 let error='';spawned.child.stderr.setEncoding('utf8');spawned.child.stderr.on('data',chunk=>{error+=chunk;});
 const closed=await new Promise(resolve=>{
  if(spawned.child.exitCode!==null||spawned.child.signalCode!==null)return resolve({code:spawned.child.exitCode,signal:spawned.child.signalCode});
  spawned.child.once('close',(code,signal)=>resolve({code,signal}));
  setTimeout(()=>resolve({code:'timeout',signal:null}),5000);
 });
 assert.equal(closed.code,1);
 assert.equal(JSON.parse(error.trim().split('\n').at(-1)).reason,'state-or-configuration-unverified');
 try{spawned.gate.release();}catch{/* gate already released */}
});

test('quota cache directory is explicit, private, disjoint and passed only to owned API',t=>{
 const {root,dir}=fixture(t),base=join(dir,'..'),diagnosticDir=join(base,'quota-diagnostics'),historyDir=join(base,'quota-history'),quotaCacheDir=join(base,'quota-cache');
 for(const path of [diagnosticDir,historyDir,quotaCacheDir])mkdirSync(path,{mode:0o700});
 const configPath=join(base,'release.json');const flags=['--config',configPath,'--state-dir',dir,'--diagnostic-dir',diagnosticDir,'--pnpm','/bin/pnpm','--relay-config',join(base,'relay.json'),'--control-dir',join(base,'control'),'--rotation-anchor',join(base,'anchor'),'--history-dir',historyDir,'--quota-cache-dir',quotaCacheDir,'--allow-network-install','--allow-start','--execute'];
 const opts=parseSupervisorArgs(flags);assert.equal(opts.quotaCacheDir,quotaCacheDir);assert.doesNotThrow(()=>validateObservationDirs(opts,root));
 assert.throws(()=>validateObservationDirs({...opts,quotaCacheDir:historyDir},root));const alias=join(base,'quota-alias');symlinkSync(quotaCacheDir,alias);assert.throws(()=>validateObservationDirs({...opts,quotaCacheDir:alias},root));
 const release={repo:'/release/repo',sha:a,stageVerified:true};assert.equal(ownedCommand(release,'api',diagnosticDir,opts).env.DI_QUOTA_CACHE_DIR,quotaCacheDir);assert.equal(ownedCommand(release,'web',diagnosticDir,opts).env.DI_QUOTA_CACHE_DIR,undefined);assert.equal(ownedCommand(release,'api',diagnosticDir).env.DI_QUOTA_CACHE_DIR,undefined);
});

test('gateway observation requires a separate private directory and is scoped to the managed API', t => {
  const { root, dir } = fixture(t), base = join(dir, '..');
  const directory = name => {
    const path = join(base, name);
    mkdirSync(path, { mode: 0o700 });
    return path;
  };
  const diagnosticDir = directory('doctor'), journalDir = directory('journal'), quotaCacheDir = directory('quota');
  const taskMetricsDir = directory('metrics'), historyDir = directory('history'), agentRegistryDir = directory('registry');
  const controlDir = directory('control'), relay = directory('relay'), config = directory('config');
  const rotationAnchor = directory('anchor'), observation = directory('gateway');
  const containing = directory('nested-release'), nestedState = directory('nested-release/state');
  const otherCheckout = directory('other-checkout'), insideCheckout = directory('other-checkout/gateway');
  writeFileSync(join(otherCheckout, '.git'), 'gitdir: /example');
  const alias = join(base, 'alias');
  symlinkSync(observation, alias);
  const flags = ['--config', join(config, 'release.json'), '--state-dir', dir, '--diagnostic-dir', diagnosticDir,
    '--journal-dir', journalDir, '--pnpm', '/bin/pnpm', '--relay-config', join(relay, 'relay.json'),
    '--control-dir', controlDir, '--rotation-anchor', rotationAnchor, '--history-dir', historyDir,
    '--agent-registry-dir', agentRegistryDir, '--task-metrics-dir', taskMetricsDir, '--quota-cache-dir', quotaCacheDir,
    '--allow-network-install', '--allow-start', '--execute'];
  const flag = '--gateway-observation-dir', opts = parseSupervisorArgs([...flags, flag, observation]);
  assert.equal(opts.gatewayObservationDir, observation);
  assert.throws(() => parseSupervisorArgs([...flags, flag]));
  assert.throws(() => parseSupervisorArgs([...flags, flag, observation, flag, observation]));
  assert.doesNotThrow(() => validateObservationDirs(opts, root));
  for (const path of [alias, dir, diagnosticDir, journalDir, quotaCacheDir, taskMetricsDir, historyDir,
    agentRegistryDir, controlDir, relay, config, rotationAnchor, insideCheckout, root, observation + '/']) {
    assert.throws(() => validateObservationDirs({...opts, gatewayObservationDir: path}, root));
  }
  assert.throws(() => validateObservationDirs({...opts, stateDir: nestedState, gatewayObservationDir: containing}, root));
  const native = directory('native'), nativeFlag='--native-tap-observation-dir';
  const nativeOpts=parseSupervisorArgs([...flags,flag,observation,nativeFlag,native]);
  assert.equal(nativeOpts.nativeTapObservationDir,native);
  assert.doesNotThrow(()=>validateObservationDirs(nativeOpts,root));
  assert.throws(()=>parseSupervisorArgs([...flags,nativeFlag]));
  for(const path of [observation,alias,quotaCacheDir,dir,controlDir,insideCheckout]) {
    assert.throws(()=>validateObservationDirs({...nativeOpts,nativeTapObservationDir:path},root));
  }
  const nativeRelease={repo:'/release/repo',sha:a,stageVerified:true};
  assert.equal(ownedCommand(nativeRelease,'api',diagnosticDir,nativeOpts).env.DI_NATIVE_TAP_OBSERVATION_DIR,native);
  assert.equal(ownedCommand(nativeRelease,'web',diagnosticDir,nativeOpts).env.DI_NATIVE_TAP_OBSERVATION_DIR,undefined);
  assert.equal(ownedCommand(nativeRelease,'api',diagnosticDir,opts).env.DI_NATIVE_TAP_OBSERVATION_DIR,undefined);
  chmodSync(native,0o755); assert.throws(()=>validateObservationDirs(nativeOpts,root));
  chmodSync(observation, 0o750);
  assert.throws(() => validateObservationDirs(opts, root));
  const release = {repo: '/release/repo', sha: a, stageVerified: true};
  const variable = 'DI_MCP_GATEWAY_OBSERVATION_DIR';
  assert.equal(ownedCommand(release, 'api', diagnosticDir, opts).env[variable], observation);
  assert.equal(ownedCommand(release, 'web', diagnosticDir, opts).env[variable], undefined);
  assert.equal(ownedCommand(release, 'api', diagnosticDir, parseSupervisorArgs(flags)).env[variable], undefined);
});
