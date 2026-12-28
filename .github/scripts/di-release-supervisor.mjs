import { spawn } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath,pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { attestPublicRelease, readReleaseConfig, releaseFailureDetails, requireFreshPublicRelease } from './di-release-attestation.mjs';
import { archivePreviousBootLock, openStageJournal, openSupervisorJournal, reconcileInterruptedStage, rotationCandidate, rotateStageJournal, verifyReleaseDirectory, withSupervisorLock, within } from './di-release-state.mjs';
import { prepareLocalRelease, prepareRelease, stageFailureReport, verifyPreparedRelease } from './di-release-stage.mjs';
import { LOCAL_HEAD_MODE, parseLocalReleaseConfig, verifyLocalHeadRepo } from './di-release-local.mjs';
import { loopbackProbe, readDiagnosticRecord } from './di-doctor.mjs';
import { rotationStartupGuard } from './di-rotation-startup-guard.mjs';

const ROOT=realpathSync(fileURLToPath(new URL('../..',import.meta.url)));
const SERVICES=['api','web'], PORTS=[3000,4200], POLL=15*60*1000, LOCAL_POLL=60*1000, HEALTH=10000, START=120000, STOP=12000;
const bad=()=>new Error('DI release supervisor blocked');
const need=v=>{if(!v)throw bad();};
const cliReasons=Object.freeze(['invalid-arguments','missing-opt-in-or-argument']);
class SupervisorArgumentFailure extends Error{constructor(reason){super('DI supervisor arguments rejected');this.reason=reason;}}
const cliNeed=(ok,reason='invalid-arguments')=>{if(!ok)throw new SupervisorArgumentFailure(reason);};
export function supervisorFailureReport(error){
  return {schemaVersion:1,mode:'local-release-supervisor',state:'blocked',reason:error instanceof SupervisorArgumentFailure&&cliReasons.includes(error.reason)?error.reason:'state-or-configuration-unverified',activationAuthorized:false};
}
const status=(state,sha=null,error=null,provenance=null,reason=null)=>{
  const d=error?stageFailureReport(error):null;
  console.log(JSON.stringify({schemaVersion:1,mode:'local-release-supervisor',state,sha,
    ...(provenance?{provenance}:{}),
    ...(reason?{reason}:{}),
    ...(d?{reason:d.reason,...(d.detail?{detail:d.detail}:{}),...(d.retryAt?{retryAt:d.retryAt}:{})}:{})}));
};
export function parseSupervisorArgs(args){
  if(!args.length||(args.length===1&&args[0]==='--help'))return null;
  const values=new Map(),val=['--config','--state-dir','--diagnostic-dir','--pnpm'],optional=['--history-dir','--agent-registry-dir','--task-metrics-dir','--local-head-repo','--relay-config'],flags=['--allow-network-install','--allow-start','--execute'],optionalFlags=['--allow-journal-rotation','--recover-after-boot'];
  for(let i=0;i<args.length;i++){const k=args[i];cliNeed(!values.has(k));if(flags.includes(k)||optionalFlags.includes(k)){values.set(k,true);continue;}cliNeed(val.includes(k)||optional.includes(k));cliNeed(args[i+1]&&!args[i+1].startsWith('--'),'missing-opt-in-or-argument');values.set(k,args[++i]);}
  cliNeed(values.has('--config')!==values.has('--local-head-repo'),'missing-opt-in-or-argument');
  cliNeed([...val.filter(k=>k!=='--config'),...flags].every(k=>values.has(k)),'missing-opt-in-or-argument');
  return {...(values.has('--local-head-repo')?{localHeadRepo:values.get('--local-head-repo')}:{configPath:values.get('--config')}),stateDir:values.get('--state-dir'),diagnosticDir:values.get('--diagnostic-dir'),pnpmPath:values.get('--pnpm'),...(values.has('--allow-journal-rotation')?{allowJournalRotation:true}:{}),...(values.has('--recover-after-boot')?{recoverAfterBoot:true}:{}),...(values.has('--history-dir')?{historyDir:values.get('--history-dir')}:{}),...(values.has('--agent-registry-dir')?{agentRegistryDir:values.get('--agent-registry-dir')}:{}),...(values.has('--task-metrics-dir')?{taskMetricsDir:values.get('--task-metrics-dir')}:{}),...(values.has('--relay-config')?{relayConfig:values.get('--relay-config')}:{})};
}
export function supervisorRotationGuard(opts){
  return rotationStartupGuard({stateDir:opts.stateDir,diagnosticDir:opts.diagnosticDir,relayConfig:opts.relayConfig});
}
// The first pilot deliberately uses no user application data, providers or credentials.
// This isn't an OS sandbox, and the chosen release's own code still runs as the operator.
export function validateObservationDirs(opts,root){
  const selected=[opts.historyDir,opts.agentRegistryDir,opts.taskMetricsDir].filter(p=>p!==undefined);
  const reserved=[opts.stateDir,opts.diagnosticDir,opts.configPath,opts.localHeadRepo].filter(Boolean);
  for(const path of selected){
    verifyReleaseDirectory(path,root);
    need(!reserved.some(other=>within(other,path)||within(path,other)));
    reserved.push(path);
  }
}
export function ownedCommand(release,service,dir,observations={}){
  need(SERVICES.includes(service)&&release.stageVerified===true);
  const home=join(dirname(release.repo),'home');
  return {args:[join(release.repo,'.github/scripts/di-doctor.mjs'),'run','--service',service,'--state-dir',dir,'--execute'],cwd:release.repo,env:{PATH:dirname(process.execPath)+':/usr/bin:/bin',HOME:home,XDG_CONFIG_HOME:join(home,'config'),XDG_CACHE_HOME:join(home,'cache'),LC_ALL:'C',NG_CLI_ANALYTICS:'false',NG_BUILD_MAX_WORKERS:'2',DI_AUTH_MODE:'local',AI_PROVIDER:'none',RADAR_SOURCES:'none',JOBS_LEVER_SOURCES:'none',JOBS_PUBLIC_SOURCES:'none',REPORT_SCHEDULER_ENABLED:'false',DATABASE_URL:'',...(service==='api'&&observations.historyDir?{DI_RELAY_HISTORY_DIR:observations.historyDir}:{}),...(service==='api'&&observations.agentRegistryDir?{DI_AGENT_REGISTRY_DIR:observations.agentRegistryDir}:{}),...(service==='api'&&observations.taskMetricsDir?{DI_TASK_METRICS_DIR:observations.taskMetricsDir}:{})}};
}
export function recordMatches(value,sha,startedAt,priorAttempt,attempt=null,phase='running'){
  const r=value?.record;
  return value?.status==='observed'&&r?.checkoutSha===sha&&r.startedAt>=startedAt&&r.attempt!==priorAttempt&&(!attempt||r.attempt===attempt)&&(phase==='running'?r.stage==='running'&&r.logs?.counts?.['ready-marker']>0:['stopped','exited'].includes(r.stage));
}
// Binding both ports simultaneously is stronger than an HTTP failure, but isn't a
// reservation across launch. Ready records and probes must also match both children.
export async function portsFree(ports=PORTS){
  const servers=[];
  try{for(const port of ports){const server=createServer(socket=>socket.destroy());servers.push(server);await new Promise((ok,fail)=>{server.once('error',fail);server.listen({port,host:'127.0.0.1',exclusive:true},ok);});}return true;}
  catch{return false;}finally{await Promise.all(servers.map(s=>s.listening?new Promise(r=>s.close(r)):Promise.resolve()));}
}
function ownDoctor(release,service,dir,observations){
  const old=readDiagnosticRecord(dir,release.repo,service);need(old.status!=='unavailable');
  const plan=ownedCommand(release,service,dir,observations),script=plan.args[0];
  need(realpathSync(script)===script&&lstatSync(script).isFile());
  const startedAt=new Date().toISOString(),child=spawn(process.execPath,plan.args,{cwd:plan.cwd,env:plan.env,stdio:'ignore'});
  const owned={service,child,startedAt,prior:old.record?.attempt??null,attempt:null,closed:false,errored:false};
  child.once('error',()=>{owned.errored=true;});
  child.once('close',()=>{owned.closed=true;});
  return owned;
}
function exactRecord(pair,owned,phase){
  const value=readDiagnosticRecord(pair.dir,pair.release.repo,owned.service);
  const matches=recordMatches(value,pair.release.sha,owned.startedAt,owned.prior,owned.attempt,phase);
  if(matches)owned.attempt=value.record.attempt;
  return matches;
}
async function healthy(pair){
  if(pair.children.length!==2||pair.children.some(c=>c.closed||c.errored||c.child.exitCode!==null||c.child.signalCode!==null||!exactRecord(pair,c,'running')))return false;
  return (await Promise.all(['api','web','proxy'].map(loopbackProbe))).every(s=>s==='healthy')&&pair.children.every(c=>!c.closed&&!c.errored&&c.child.exitCode===null&&c.child.signalCode===null);
}
async function waitReady(pair,signal){
  let consecutive=0;const until=Date.now()+START;
  while(Date.now()<until&&!signal.aborted){
    if(pair.children.some(c=>c.closed||c.errored))return false;
    consecutive=await healthy(pair)?consecutive+1:0;if(consecutive>=3)return true;
    await sleep(1000);
  }return false;
}
async function stopOwned(pair){
  // Never recover/kill by stored PID, names or ports. Do not retry unknown shutdown.
  let signalled=true;
  for(const c of pair.children)if(!c.closed&&!c.errored&&c.child.exitCode===null&&c.child.signalCode===null){try{if(!c.child.kill('SIGINT'))signalled=false;}catch{signalled=false;}}
  const until=Date.now()+STOP;
  while(Date.now()<until&&pair.children.some(c=>!c.closed))await sleep(100);
  if(!signalled||pair.children.some(c=>!c.closed||c.errored||!exactRecord(pair,c,'stopped')))return false;
  return await portsFree();
}
export function selectCandidate(head,stage,current,allowRotation=false){
  if(head===current.active||current.failed.includes(head)||(stage.archive??[]).some(r=>r.sha===head)||stage.records.some(r=>r.state==='preparing'||r.state==='unknown'))return 'skip';
  const record=stage.records.find(r=>r.sha===head);
  if(!record)return stage.records.length<4?'prepare':allowRotation&&rotationCandidate(stage,current,head)!==null?'rotate':'capacity';
  return record.state==='ready'&&(current.active===null||record.previous===current.active)?'ready':'skip';
}
export function linuxBootTime(){
  const value=Number(/^btime (\d+)$/m.exec(readFileSync('/proc/stat','utf8'))?.[1])*1000;
  return Number.isSafeInteger(value)&&value>0&&value<=Date.now()?value:null;
}

export function releasePollAction(now,next,notBefore,requested){
  if(now<notBefore)return requested?'report-deferred':'wait';
  return requested||now>=next?'poll':'wait';
}

async function supervise(opts,signal,requested){
  const {stateDir,diagnosticDir,pnpmPath}=opts;
  const localMode=typeof opts.localHeadRepo==='string',provenance=localMode?LOCAL_HEAD_MODE:null;
  verifyReleaseDirectory(stateDir,ROOT);verifyReleaseDirectory(diagnosticDir,ROOT);
  need(!within(stateDir,diagnosticDir)&&!within(diagnosticDir,stateDir));
  validateObservationDirs(opts,ROOT);
  const emit=(state,sha=null,error=null,reason=null)=>status(state,sha,error,provenance,reason);
  if(supervisorRotationGuard(opts).state!=='clear'){emit('blocked',null,null,'rotation-startup-guard');return 1;}
  const config=localMode?parseLocalReleaseConfig({schemaVersion:1,mode:LOCAL_HEAD_MODE,repo:opts.localHeadRepo}):readReleaseConfig(opts.configPath);
  if(localMode)verifyLocalHeadRepo(config.repo,[stateDir,diagnosticDir]);
  if(!await portsFree()){emit('foreign-or-unknown-port');return 1;}
  const bootTime=opts.recoverAfterBoot?linuxBootTime():null;
  return withSupervisorLock(stateDir,ROOT,async (lease,recovered)=>{
    if(supervisorRotationGuard(opts).state!=='clear'){emit('blocked',null,null,'rotation-startup-guard');return 1;}
    const journal=openSupervisorJournal(stateDir,ROOT,config);
    if(recovered&&journal.read().phase==='running')journal.resumeAfterBoot(lease);
    need(journal.read().phase==='stopped');
    if(bootTime){
      await reconcileInterruptedStage(stateDir,ROOT,config,lease,bootTime);
      for(const service of SERVICES)archivePreviousBootLock(join(diagnosticDir,`di-${service}-diagnostics.json.lock`),bootTime);
    }
    let pair=null,rotationDenied=null;
    const verify=(sha,repairWith=null)=>verifyPreparedRelease(localMode?{localRepo:config.repo,stateDir,sha,signal,repairWith}:{configPath:opts.configPath,stateDir,sha,signal,repairWith});
    const attest=async()=>{
      if(localMode){const head=verifyLocalHeadRepo(config.repo,[stateDir,diagnosticDir]);return Object.freeze({sha:head.sha,provenance:LOCAL_HEAD_MODE});}
      return requireFreshPublicRelease(await attestPublicRelease(config),config);
    };
    const freshRelease=async proof=>{
      if(localMode){const head=await attest();if(head.sha!==proof.sha)throw new Error('DI local head moved');return;}
      requireFreshPublicRelease(proof,config);
    };
    const stage=()=>openStageJournal(stateDir,ROOT,config).read();
    const block=reason=>{if(journal.read().phase!=='blocked')journal.set('blocked',reason);emit('blocked',journal.read().active);};
    const blockRotation=sha=>{
      const phase=journal.read().phase;
      if(phase!=='blocked'&&phase!=='stopped')journal.set('blocked','state-unknown');
      emit('blocked',sha??journal.read().active??null,null,'rotation-startup-guard');
      return false;
    };
    async function launch(release){
      const guard=supervisorRotationGuard(opts);
      if(guard.state!=='clear'){rotationDenied=guard.reason;return false;}
      rotationDenied=null;
      if(signal.aborted||!await portsFree())return false;
      pair={release,dir:diagnosticDir,children:[]};
      try{validateObservationDirs(opts,ROOT);for(const service of SERVICES)pair.children.push(ownDoctor(release,service,diagnosticDir,opts));return await waitReady(pair,signal);}
      catch{return false;}
    }
    async function stop(){
      if(pair===null)return await portsFree();
      const ok=await stopOwned(pair);if(ok)pair=null;return ok;
    }
    async function rollback(previousSha,failedSha){
      if(supervisorRotationGuard(opts).state!=='clear')return blockRotation(failedSha);
      const j=journal.read(),failed=[...new Set([...j.failed,failedSha])];
      if(!previousSha||j.failed.includes(previousSha)||signal.aborted){journal.set('blocked','candidate-failed',{failed});emit('blocked',failedSha);return false;}
      journal.set('rollback','rollback',{candidate:previousSha,active:null,previous:null,failed});
      try{
        const previous=await verify(previousSha);
        if(await launch(previous)){journal.set('running','verified',{active:previousSha,candidate:null,previous:null});emit('rolled-back',previousSha);return true;}
      }catch{/* no authority to retry */}
      const clean=await stop();
      if(rotationDenied)return blockRotation(previousSha);
      block(clean?'candidate-failed':'stop-unknown');return false;
    }
    async function activate(release,previousSha){
      const prior=journal.read().previous;
      journal.set('starting','starting',{candidate:release.sha,previous:null,active:previousSha});
      if(await launch(release)){journal.set('running','verified',{active:release.sha,previous:previousSha===release.sha?prior:previousSha,candidate:null});emit('running',release.sha);return true;}
      journal.set('stopping','candidate-failed');
      if(!await stop()){block('stop-unknown');return false;}
      if(rotationDenied)return blockRotation(previousSha===release.sha?null:previousSha);
      if(signal.aborted){journal.set('stopped','operator-stop',{active:previousSha,previous:null,candidate:null});emit('stopped',previousSha);return false;}
      return rollback(previousSha===release.sha?null:previousSha,release.sha);
    }
    async function newRelease(){
      const curr=journal.read();
      if(supervisorRotationGuard(opts).state!=='clear'){emit('blocked',curr.active,null,'rotation-startup-guard');return null;}
      const evidence=await attest();
      if(signal.aborted)return null;
      let decision=selectCandidate(evidence.sha,stage(),curr,opts.allowJournalRotation===true);
      if(decision==='capacity'){emit('journal-capacity',curr.active);return null;}
      if(decision==='skip'){emit(evidence.sha===curr.active?'up-to-date':'candidate-blocked',curr.active);return null;}
      if(decision==='rotate'){
        await rotateStageJournal(stateDir,ROOT,config,curr,evidence.sha,lease);
        emit('journal-rotated',curr.active);
        decision='prepare';
      }
      if(decision==='prepare'){
        const prepared=localMode
          ?await prepareLocalRelease({localRepo:config.repo,stateDir,pnpmPath,execute:true,allowNetworkInstall:true,previousSha:curr.active,signal})
          :await prepareRelease({configPath:opts.configPath,stateDir,pnpmPath,execute:true,allowNetworkInstall:true,previousSha:curr.active,signal});
        if(prepared.sha!==evidence.sha)return null;
      }
      const release=await verify(evidence.sha),fresh=await attest();
      if(fresh.sha!==release.sha||signal.aborted||selectCandidate(release.sha,stage(),curr)!=='ready')return null;
      return {release,proof:fresh};
    }
    async function stopForOperator(){
      const j=journal.read();
      if(j.phase==='running'){
        journal.set('stopping','operator-stop');
        if(await stop()){journal.set('stopped','operator-stop',{candidate:null});emit('stopped',j.active);}
        else block('stop-unknown');
      }
    }
    try{
      // Do not touch pre-existing services, even when they return expected HTTP.
      if(!await portsFree()){emit('foreign-or-unknown-port');return 1;}
      const initial=journal.read();
      if(initial.active){
        let previous;try{previous=await verify(initial.active,opts.recoverAfterBoot?pnpmPath:null);}catch(e){emit('release-unverified',initial.active,e);return 1;}
        if(!await activate(previous,initial.active))return 1;
      }else{
        let first;try{first=await newRelease();if(first&&!localMode)requireFreshPublicRelease(first.proof,config);}catch(e){emit('update-unverified',null,e);return 1;}
        if(!first||!await activate(first.release,null))return 1;
      }
      const poll=localMode?LOCAL_POLL:POLL;
      let next=Date.now()+(opts.allowJournalRotation?0:poll),failures=0,deferred=null;
      while(!signal.aborted){
        await sleep(HEALTH);if(signal.aborted)break;
        const j=journal.read();
        if(!await healthy(pair)){
          if(++failures<3)continue;
          journal.set('stopping','health-failed');
          if(!await stop()){block('stop-unknown');return 1;}
          if(!await rollback(j.previous,j.active))return 1;
          failures=0;next=Date.now()+poll;continue;
        }
        failures=0;
        const action=releasePollAction(Date.now(),next,deferred?.until??0,requested());
        if(action==='report-deferred')emit('update-unverified',j.active,deferred.error);
        if(action!=='poll')continue;
        deferred=null;
        next=Date.now()+poll;
        let release;
        try{release=await newRelease();}
        catch(error){
          const evidence=releaseFailureDetails(error);
          if(evidence?.reason==='github-rate-limited')deferred={until:Date.parse(evidence.retryAt),error};
          emit('update-unverified',j.active,error);
          continue;
        }
        if(!release||signal.aborted)continue;
        // Recheck the old release and health before switching. Unknown means keep old alive.
        if(supervisorRotationGuard(opts).state!=='clear'){emit('blocked',j.active,null,'rotation-startup-guard');continue;}
        try{await verify(j.active);}catch(e){emit('update-unverified',j.active,e);continue;}
        if(!await healthy(pair))continue;
        try{await freshRelease(release.proof);}catch(e){emit('update-unverified',j.active,e);continue;}
        journal.set('stopping','switch',{candidate:release.release.sha});
        if(!await stop()){block('stop-unknown');return 1;}
        if(signal.aborted){journal.set('stopped','operator-stop',{candidate:null});return 0;}
        try{await freshRelease(release.proof);}catch{if(!await rollback(j.active,release.release.sha))return 1;continue;}
        if(!await activate(release.release,j.active))return 1;
      }
      await stopForOperator();return journal.read().phase==='stopped'?0:1;
    }catch{
      // We may only stop handles started in this process. Persist conservative blocked state.
      try{if(pair)await stop();}finally{block('state-unknown');}return 1;
    }
  },{bootTime});
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  try{
    const opts=parseSupervisorArgs(process.argv.slice(2));
    if(!opts)console.log(JSON.stringify({mode:'preview',usage:'(--config PATH | --local-head-repo PATH) --state-dir PATH --diagnostic-dir PATH --pnpm PATH [--relay-config PATH] [--history-dir PATH] [--agent-registry-dir PATH] [--task-metrics-dir PATH] [--allow-journal-rotation] [--recover-after-boot] --allow-network-install --allow-start --execute',executionAuthorized:false}));
    else{
      const stop=new AbortController(),cancel=()=>stop.abort();
      let pending=false;
      const update=()=>{pending=true;};
      const requested=()=>{const value=pending;pending=false;return value;};
      process.on('SIGINT',cancel);process.on('SIGTERM',cancel);process.on('SIGHUP',update);
      try{process.exitCode=await supervise(opts,stop.signal,requested);}
      finally{process.off('SIGINT',cancel);process.off('SIGTERM',cancel);process.off('SIGHUP',update);}
    }
  }catch(e){console.error(JSON.stringify(supervisorFailureReport(e)));process.exitCode=1;}
}
