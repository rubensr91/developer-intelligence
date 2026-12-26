import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath,pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { attestPublicRelease, requireFreshPublicRelease } from './di-release-attestation.mjs';
import { readDiagnosticRecord,loopbackProbe } from './di-doctor.mjs';
import { openStageJournal,openSupervisorJournal,releaseSha } from './di-release-state.mjs';
import { verifyPreparedRelease } from './di-release-stage.mjs';

const ROOT=realpathSync(fileURLToPath(new URL('../..',import.meta.url)));
const CONFIG=Object.freeze({schemaVersion:1,repository:'rubensr91/developer-intelligence',repositoryId:'1509984224',origin:'https://github.com/rubensr91/developer-intelligence.git',branch:'develop',workflowId:'466724470'});
const SERVICES=['api','web'], ENDPOINTS=['api','web','proxy'], PORTS=[3000,4200];
const bad=reason=>new Error(reason);
const need=(v,reason)=>{if(!v)throw bad(reason);};
const REASONS=new Set(['wrong-release','foreign-port','foreign-port-not-rejected','foreign-port-touched','unexpected-journal','pilot-timeout','supervisor-exited','stage-not-ready','running-record','health','stop-not-confirmed','terminal-record','ports-not-free','journal-not-stopped','cancelled','invalid-input','transport-or-policy']);
export function parsePilotArgs(args){
  if(args.length===0||(args.length===1&&args[0]==='--help'))return null;
  need(args.length===5&&args[0]==='--expected-sha'&&releaseSha(args[1])&&args[2]==='--pnpm'&&typeof args[3]==='string'&&args[3].startsWith('/')&&args[4]==='--execute','invalid-input');
  return {expectedSha:args[1],pnpmPath:args[3]};
}
export function readyEvidence(log,sha){
  const r=log?.record;
  return log?.status==='observed'&&r?.checkoutSha===sha&&r.stage==='running'&&typeof r.attempt==='string'&&r.logs?.counts?.['ready-marker']>0;
}
export function stoppedEvidence(log,sha,attempt){
  const r=log?.record;
  return log?.status==='observed'&&r?.checkoutSha===sha&&r.attempt===attempt&&['stopped','exited'].includes(r.stage);
}
async function bind(port){
  const server=createServer(socket=>socket.destroy());
  try{await new Promise((ok,fail)=>{server.once('error',fail);server.listen({port,host:'127.0.0.1',exclusive:true},ok);});return server;}
  catch{if(server.listening)await close(server);throw bad('foreign-port');}
}
function close(server){return new Promise(ok=>server.close(ok));}
async function freePorts(){
  const servers=[];try{for(const port of PORTS)servers.push(await bind(port));return true;}catch{return false;}finally{await Promise.all(servers.map(close));}
}
function launch({configPath,stateDir,diagnosticDir,pnpmPath,home}){
  const args=[join(ROOT,'.github/scripts/di-release-supervisor.mjs'),'--config',configPath,'--state-dir',stateDir,'--diagnostic-dir',diagnosticDir,'--pnpm',pnpmPath,'--allow-network-install','--allow-start','--execute'];
  const child=spawn(process.execPath,args,{cwd:ROOT,env:{PATH:dirname(process.execPath)+':/usr/bin:/bin',HOME:home,LC_ALL:'C',CI:'true'},stdio:['ignore','pipe','pipe']});
  // Child output is not evidence and is not published. Only fixed journal/health
  // projections below are reported, even on failure.
  child.stdout.resume();child.stderr.resume();
  const owned={child,finished:false,code:null,signal:null,errored:false,stopRequested:false};
  child.once('error',()=>{owned.errored=true;});
  child.once('close',(code,signal)=>{owned.finished=true;owned.code=code;owned.signal=signal;});
  return owned;
}
async function waitExit(owned,ms){
  const until=Date.now()+ms;while(!owned.finished&&Date.now()<until)await sleep(100);
  return owned.finished&&!owned.errored;
}
async function stop(owned){
  if(!owned.finished&&!owned.stopRequested){owned.stopRequested=true;try{if(!owned.child.kill('SIGINT'))return false;}catch{return false;}}
  return await waitExit(owned,40000)&&owned.code===0&&owned.signal===null;
}
function safeState(dir){
  try{const j=openStageJournal(dir,ROOT,CONFIG).read().records.at(-1),s=openSupervisorJournal(dir,ROOT,CONFIG).read();
    return {stage:j?{sha:j.sha,state:j.state,reason:j.reason}:null,supervisor:{phase:s.phase,reason:s.reason}};
  }catch{return {stage:null,supervisor:null};}
}
async function runPilot(opts,signal){
  need(process.env.GITHUB_ACTIONS==='true'&&process.env.GITHUB_REPOSITORY===CONFIG.repository&&process.env.GITHUB_EVENT_NAME==='pull_request','invalid-input');
  const pnpmPath=realpathSync(opts.pnpmPath);need(pnpmPath===opts.pnpmPath,'invalid-input');
  const expected=opts.expectedSha,base=mkdtempSync(join(realpathSync(tmpdir()),'di-ci-release-'));
  const configDir=join(base,'config'),stateDir=join(base,'state'),diagnosticDir=join(base,'diagnostics'),home=join(base,'home');
  for(const p of [configDir,stateDir,diagnosticDir,home])mkdirSync(p,{mode:0o700});
  const configPath=join(configDir,'release.json');writeFileSync(configPath,JSON.stringify(CONFIG),{mode:0o600,flag:'wx'});
  const args={configPath,stateDir,diagnosticDir,pnpmPath,home};let owned=null,clean=false,phase='attestation';
  try{
    const proof=requireFreshPublicRelease(await attestPublicRelease(CONFIG),CONFIG);need(proof.sha===expected,'wrong-release');
    need(!signal.aborted,'cancelled');phase='occupied-port';
    need(await freePorts(),'foreign-port');
    const foreign=await bind(3000);
    try{
      owned=launch(args);
      need(await waitExit(owned,15000)&&owned.code===1,'foreign-port-not-rejected');
      need(foreign.listening,'foreign-port-touched');
      need(!existsSync(join(stateDir,'di-release-stage.json'))&&!existsSync(join(stateDir,'di-release-supervisor.json')),'unexpected-journal');
      owned=null;
    }finally{await close(foreign);}
    need(await freePorts(),'foreign-port');need(!signal.aborted,'cancelled');
    phase='stage-and-start';owned=launch(args);const until=Date.now()+8*60_000;
    while(Date.now()<until&&!signal.aborted){
      need(!owned.finished&&!owned.errored,'supervisor-exited');
      const j=openSupervisorJournal(stateDir,ROOT,CONFIG).read();
      if(j.phase==='running'){need(j.active===expected,'wrong-release');break;}
      await sleep(1000);
    }
    need(!signal.aborted,'cancelled');
    const running=openSupervisorJournal(stateDir,ROOT,CONFIG).read();need(running.phase==='running'&&running.active===expected,'pilot-timeout');
    const stage=openStageJournal(stateDir,ROOT,CONFIG).read().records.find(r=>r.sha===expected);
    need(stage?.state==='ready'&&stage.previous===null&&stage.runId===proof.ci.runId,'stage-not-ready');
    const release=await verifyPreparedRelease({configPath,stateDir,sha:expected,signal});need(release.stageVerified,'stage-not-ready');
    phase='readiness';const attempts={};
    for(const s of SERVICES){const log=readDiagnosticRecord(diagnosticDir,release.repo,s);need(readyEvidence(log,expected),'running-record');attempts[s]=log.record.attempt;}
    need(attempts.api!==attempts.web,'running-record');
    const health=Object.fromEntries(await Promise.all(ENDPOINTS.map(async k=>[k,await loopbackProbe(k)])));
    need(Object.values(health).every(s=>s==='healthy')&&!owned.finished&&!owned.errored,'health');
    phase='stop';need(await stop(owned),'stop-not-confirmed');owned=null;
    for(const s of SERVICES)need(stoppedEvidence(readDiagnosticRecord(diagnosticDir,release.repo,s),expected,attempts[s]),'terminal-record');
    const final=openSupervisorJournal(stateDir,ROOT,CONFIG).read();need(final.phase==='stopped'&&final.active===expected&&final.candidate===null,'journal-not-stopped');
    need(await freePorts(),'ports-not-free');clean=true;
    return {schemaVersion:1,mode:'real-ci-disposable-release-pilot',verified:true,sha:expected,ciRunId:proof.ci.runId,ciAttempt:proof.ci.attempt,foreignPortRejected:true,stageVerified:true,health,ownedStopVerified:true,portsFree:true,rollbackVerified:false,userPcUsed:false};
  }catch(e){
    // No forced shutdown. If abort/stop is uncertain, leave evidence to runner
    // disposal; never target another process or claim successful cancellation.
    if(owned&&!owned.finished&&!owned.stopRequested)await stop(owned);
    console.error(JSON.stringify({schemaVersion:1,mode:'real-ci-disposable-release-pilot',verified:false,phase,reason:REASONS.has(e?.message)?e.message:'transport-or-policy',...safeState(stateDir),rollbackVerified:false,userPcUsed:false}));
    throw bad('pilot-failed');
  }finally{if(clean)rmSync(base,{recursive:true,force:true});}
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  try{
    const opts=parsePilotArgs(process.argv.slice(2));
    if(!opts)console.log(JSON.stringify({mode:'preview',usage:'--expected-sha SHA --pnpm PATH --execute (same-repo CI pull request only)',executionAuthorized:false}));
    else{const stop=new AbortController(),cancel=()=>stop.abort();process.on('SIGINT',cancel);process.on('SIGTERM',cancel);try{console.log(JSON.stringify(await runPilot(opts,stop.signal)));}finally{process.off('SIGINT',cancel);process.off('SIGTERM',cancel);}}
  }catch{process.exitCode=1;console.error('DI CI release pilot blocked or unverified.');}
}
