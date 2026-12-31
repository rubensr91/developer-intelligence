import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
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
import { rotationLaunchAllowed, rotationStartupGuard } from './di-rotation-startup-guard.mjs';
import { bootstrapEntryFromEnv, bootstrapRequestFromEnv, verifiedLeaseView } from './di-rotation-startup-bootstrap.mjs';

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
  const values=new Map(),val=['--config','--state-dir','--diagnostic-dir','--pnpm','--relay-config','--control-dir','--rotation-anchor'],optional=['--history-dir','--agent-registry-dir','--task-metrics-dir','--quota-cache-dir','--gateway-observation-dir','--native-tap-observation-dir','--journal-dir','--local-head-repo','--epoch-pointer'],flags=['--allow-network-install','--allow-start','--execute'],optionalFlags=['--allow-journal-rotation','--recover-after-boot','--coordinate-diagnostics'];
  for(let i=0;i<args.length;i++){const k=args[i];cliNeed(!values.has(k));if(flags.includes(k)||optionalFlags.includes(k)){values.set(k,true);continue;}cliNeed(val.includes(k)||optional.includes(k));cliNeed(args[i+1]&&!args[i+1].startsWith('--'),'missing-opt-in-or-argument');values.set(k,args[++i]);}
  cliNeed(values.has('--config')!==values.has('--local-head-repo'),'missing-opt-in-or-argument');
  cliNeed([...val.filter(k=>k!=='--config'),...flags].every(k=>values.has(k)),'missing-opt-in-or-argument');
  return {...(values.has('--local-head-repo')?{localHeadRepo:values.get('--local-head-repo')}:{configPath:values.get('--config')}),stateDir:values.get('--state-dir'),diagnosticDir:values.get('--diagnostic-dir'),pnpmPath:values.get('--pnpm'),rotationAnchor:values.get('--rotation-anchor'),relayConfig:values.get('--relay-config'),controlDir:values.get('--control-dir'),...(values.has('--journal-dir')?{journalDir:values.get('--journal-dir')}:{}),...(values.has('--allow-journal-rotation')?{allowJournalRotation:true}:{}),...(values.has('--recover-after-boot')?{recoverAfterBoot:true}:{}),...(values.has('--history-dir')?{historyDir:values.get('--history-dir')}:{}),...(values.has('--agent-registry-dir')?{agentRegistryDir:values.get('--agent-registry-dir')}:{}),...(values.has('--task-metrics-dir')?{taskMetricsDir:values.get('--task-metrics-dir')}:{}),...(values.has('--quota-cache-dir')?{quotaCacheDir:values.get('--quota-cache-dir')}:{}),...(values.has('--gateway-observation-dir')?{gatewayObservationDir:values.get('--gateway-observation-dir')}:{}),...(values.has('--native-tap-observation-dir')?{nativeTapObservationDir:values.get('--native-tap-observation-dir')}:{}),...(values.has('--epoch-pointer')?{epochPointer:values.get('--epoch-pointer')}:{}),...(values.has('--coordinate-diagnostics')?{coordinateDiagnostics:true}:{})};
}
export function supervisorRotationGuard(opts){
  return rotationStartupGuard({stateDir:opts.stateDir,diagnosticDir:opts.journalDir??opts.diagnosticDir,controlDir:opts.controlDir,relayConfig:opts.relayConfig,rotationAnchor:opts.rotationAnchor,root:ROOT,...(opts.epochPointer?{epochPointer:opts.epochPointer}:{})});
}
function blockedUnverifiedDecision(){
  return {schemaVersion:1,mode:'di-rotation-startup-guard',state:'blocked',reason:'rotation-state-unverified',
    rotationObserved:true,legacyCompatible:false,blockLaunch:true,executionAuthorized:false,providerVerified:false,
    automaticActivation:false,automaticReplay:false,externalNetworkUsed:false};
}
function leaseDecision(lease){
  if(!lease||typeof lease.assertCurrent!=='function'||typeof lease.recheck!=='function')return blockedUnverifiedDecision();
  try{lease.assertCurrent();return lease.recheck();}catch{return blockedUnverifiedDecision();}
}
async function revalidateLeaseAfter(lease,awaited){
  const value=await awaited;
  return {value,decision:leaseDecision(lease)};
}
export function operatorStopExitCode({aborted,pair,journalPhase}){
  return aborted===true&&pair===null&&journalPhase==='stopped'?0:1;
}
export function switchGatePreflight(opts,rotationLease){
  const observed=leaseDecision(rotationLease);
  return rotationLaunchAllowed(observed)?{allowed:true,decision:observed}:{allowed:false,decision:observed};
}
export function failedStopDisposition(stopConfirmed,noChildren){
  return stopConfirmed===true&&noChildren===true?'recoverable-stopped':'blocked';
}
export function failedActivationOutcome({leaseState,stopConfirmed,noChildren,denied=null}){
  if(stopConfirmed!==true)return 'blocked';
  if(leaseState!=='clear'&&leaseState!=='handoff')return noChildren===true?'recoverable-stopped':'blocked';
  if(denied)return 'blocked';
  return 'rollback';
}
export function markRecoverableStop(journal,active){
  try{
    if(journal.read().phase==='rollback')journal.set('stopping','candidate-failed');
    if(journal.read().phase!=='stopping')return false;
    journal.set('stopped','candidate-failed',{active,candidate:null,previous:null});
    return true;
  }catch{return false;}
}
export async function guardedReleaseSpawn(opts,signal,portsFreeFn,spawnFn,lease){
  const children=[];
  const observed=await revalidateLeaseAfter(lease,portsFreeFn());
  if(!rotationLaunchAllowed(observed.decision)){
    return {started:false,denied:observed.decision.reason,children:[],observation:observed.decision,exclusion:'blocked',decision:observed.decision};
  }
  if(signal?.aborted||!observed.value){
    return {started:false,denied:null,children:[],observation:observed.decision,exclusion:'not-attempted',decision:observed.decision};
  }
  const current=leaseDecision(lease);
  if(!rotationLaunchAllowed(current)){
    return {started:false,denied:current.reason,children:[],observation:observed.decision,
      exclusion:current.reason==='rotation-state-busy'?'busy':'blocked',decision:current};
  }
  let actionError=null;
  try{spawnFn(child=>children.push(child));}catch(error){actionError=error;}
  if(actionError){
    return {started:false,denied:null,children:[...children],observation:observed.decision,exclusion:'held',decision:current};
  }
  return {started:true,denied:null,children:[...children],observation:observed.decision,exclusion:'held',decision:current};
}
// The first pilot deliberately uses no user application data, providers or credentials.
// This isn't an OS sandbox, and the chosen release's own code still runs as the operator.
export function validateObservationDirs(opts,root){
  const selected=[opts.historyDir,opts.agentRegistryDir,opts.taskMetricsDir,opts.quotaCacheDir].filter(p=>p!==undefined);
  const reserved=[opts.stateDir,opts.diagnosticDir,opts.journalDir,opts.configPath,opts.localHeadRepo].filter(Boolean);
  for(const path of selected){
    verifyReleaseDirectory(path,root);
    need(!reserved.some(other=>within(other,path)||within(path,other)));
    if(path===opts.quotaCacheDir){const controls=[opts.controlDir,opts.relayConfig,opts.rotationAnchor,opts.epochPointer].filter(Boolean);need(!controls.some(other=>within(other,path)||within(path,other)));}
    reserved.push(path);
  }
  for (const gateway of [opts.gatewayObservationDir, opts.nativeTapObservationDir]) {
    if (gateway === undefined) continue;
    verifyReleaseDirectory(gateway, root);
    need((lstatSync(gateway).mode & 0o7777) === 0o700);
    const privateState = [opts.controlDir, opts.rotationAnchor, opts.epochPointer,
      ...[opts.configPath, opts.relayConfig].filter(Boolean).map(path => dirname(path))].filter(Boolean);
    need(![...reserved, ...privateState].some(other => within(other, gateway) || within(gateway, other)));
    for (let dir = gateway; ; dir = dirname(dir)) {
      try { lstatSync(join(dir, '.git')); throw bad(); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (dirname(dir) === dir) break;
    }
    reserved.push(gateway);
  }
}
export function ownedCommand(release,service,dir,observations={}){
  need(SERVICES.includes(service)&&release.stageVerified===true);
  const home=join(dirname(release.repo),'home');
  return {args:[join(release.repo,'.github/scripts/di-doctor.mjs'),'run','--service',service,'--state-dir',dir,'--execute'],cwd:release.repo,env:{PATH:dirname(process.execPath)+':/usr/bin:/bin',HOME:home,TMPDIR:home,XDG_CONFIG_HOME:join(home,'config'),XDG_CACHE_HOME:join(home,'cache'),LC_ALL:'C',NG_CLI_ANALYTICS:'false',NG_BUILD_MAX_WORKERS:'2',DI_AUTH_MODE:'local',AI_PROVIDER:'none',RADAR_SOURCES:'none',JOBS_LEVER_SOURCES:'none',JOBS_PUBLIC_SOURCES:'none',REPORT_SCHEDULER_ENABLED:'false',DATABASE_URL:'',...(service==='api'&&observations.historyDir?{DI_RELAY_HISTORY_DIR:observations.historyDir}:{}),...(service==='api'&&observations.agentRegistryDir?{DI_AGENT_REGISTRY_DIR:observations.agentRegistryDir}:{}),...(service==='api'&&observations.taskMetricsDir?{DI_TASK_METRICS_DIR:observations.taskMetricsDir}:{}),...(service==='api'&&observations.quotaCacheDir?{DI_QUOTA_CACHE_DIR:observations.quotaCacheDir}:{}),
    ...(service === 'api' && observations.gatewayObservationDir ? {DI_MCP_GATEWAY_OBSERVATION_DIR: observations.gatewayObservationDir} : {}),
    ...(service === 'api' && observations.nativeTapObservationDir ? {DI_NATIVE_TAP_OBSERVATION_DIR: observations.nativeTapObservationDir} : {})}};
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
export async function waitReadyWithLease({ healthy, lease, signal, timeoutMs = START, sleepFn = sleep, now = Date.now }) {
  let consecutive = 0;
  const until = now() + timeoutMs;
  while (now() < until && !signal?.aborted) {
    if (!rotationLaunchAllowed(leaseDecision(lease))) return false;
    consecutive = await healthy() ? consecutive + 1 : 0;
    if (!rotationLaunchAllowed(leaseDecision(lease))) return false;
    if (consecutive >= 3) return true;
    try { await sleepFn(1000, undefined, signal ? { signal } : undefined); }
    catch (error) { if (signal?.aborted) return false; throw error; }
  }
  return false;
}
async function waitReady(pair,signal,lease){
  return await waitReadyWithLease({
    healthy: async () => {
      if (pair.children.some(c => c.closed || c.errored)) return false;
      return await healthy(pair);
    },
    lease, signal
  });
}
export function signalOwnedChildren(children,kill=(child,signal)=>child.kill(signal)){
  let signalled=true;
  for(const c of children){
    if(c.closed||c.errored||c.child.exitCode!==null||c.child.signalCode!==null)continue;
    try{if(!kill(c.child,'SIGINT'))signalled=false;}catch{signalled=false;}
  }
  return signalled;
}
async function stopOwned(pair){
  // Never recover/kill by stored PID, names or ports. Do not retry unknown shutdown.
  const signalled=signalOwnedChildren(pair.children);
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

export function validateSupervisorDirectories(opts,root=ROOT){
  const {stateDir,diagnosticDir}=opts,journalDir=opts.journalDir??diagnosticDir;
  verifyReleaseDirectory(stateDir,root);verifyReleaseDirectory(diagnosticDir,root);verifyReleaseDirectory(journalDir,root);
  need(!within(stateDir,diagnosticDir)&&!within(diagnosticDir,stateDir));
  if(opts.journalDir!==undefined)need(!within(stateDir,journalDir)&&!within(journalDir,stateDir)&&!within(diagnosticDir,journalDir)&&!within(journalDir,diagnosticDir));
  return {stateDir,diagnosticDir,journalDir};
}
export function requestDiagnosticsDrain(){
  if(!process.connected)return Promise.resolve(false);
  const id=randomUUID();
  return new Promise(resolve=>{
    const finish=confirmed=>{
      clearTimeout(timer);
      process.off('message',onMessage);
      process.off('disconnect',onDisconnect);
      resolve(confirmed);
    };
    const onMessage=message=>{
      if(message?.type==='DI_DIAGNOSTICS_DRAINED'&&message.id===id)finish(message.confirmed===true);
    };
    const onDisconnect=()=>finish(false);
    const timer=setTimeout(onDisconnect,32000);
    process.on('message',onMessage);
    process.once('disconnect',onDisconnect);
    try{process.send({type:'DI_DIAGNOSTICS_DRAIN',id},error=>{if(error)finish(false);});}
    catch{finish(false);}
  });
}
async function supervise(opts,signal,requested,rotationLease){
  const {stateDir,diagnosticDir,pnpmPath}=opts;
  const {journalDir}=validateSupervisorDirectories(opts,ROOT);
  const localMode=typeof opts.localHeadRepo==='string',provenance=localMode?LOCAL_HEAD_MODE:null;
  validateObservationDirs(opts,ROOT);
  const emit=(state,sha=null,error=null,reason=null)=>status(state,sha,error,provenance,reason);
  if(!rotationLaunchAllowed(leaseDecision(rotationLease))){emit('blocked',null,null,'rotation-startup-guard');return 1;}
  const config=localMode?parseLocalReleaseConfig({schemaVersion:1,mode:LOCAL_HEAD_MODE,repo:opts.localHeadRepo}):readReleaseConfig(opts.configPath);
  if(localMode)verifyLocalHeadRepo(config.repo,[stateDir,diagnosticDir,journalDir]);
  if(!await portsFree()){emit('foreign-or-unknown-port');return 1;}
  const bootTime=opts.recoverAfterBoot?linuxBootTime():null;
  return withSupervisorLock(stateDir,ROOT,async (lease,recovered)=>{
    if(!rotationLaunchAllowed(leaseDecision(rotationLease))){emit('blocked',null,null,'rotation-startup-guard');return 1;}
    const journal=openSupervisorJournal(stateDir,ROOT,config);
    if(recovered&&journal.read().phase==='running')journal.resumeAfterBoot(lease);
    need(journal.read().phase==='stopped');
    if(bootTime){
      await reconcileInterruptedStage(stateDir,ROOT,config,lease,bootTime);
      for(const service of SERVICES)archivePreviousBootLock(join(diagnosticDir,`di-${service}-diagnostics.json.lock`),bootTime);
    }
    let pair=null,rotationDenied=null;
    let diagnosticDrainFailed=false;
    async function drainBeforeReplacement(sha){
      if(!opts.coordinateDiagnostics)return true;
      if(diagnosticDrainFailed)return false;
      if(await requestDiagnosticsDrain())return true;
      diagnosticDrainFailed=true;
      emit('blocked',sha,null,'diagnostic-stop-unconfirmed');
      return false;
    }
    const verify=(sha,repairWith=null)=>verifyPreparedRelease(localMode?{localRepo:config.repo,stateDir,sha,signal,repairWith}:{configPath:opts.configPath,stateDir,sha,signal,repairWith});
    const attest=async()=>{
      if(localMode){const head=verifyLocalHeadRepo(config.repo,[stateDir,diagnosticDir,journalDir]);return Object.freeze({sha:head.sha,provenance:LOCAL_HEAD_MODE});}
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
      rotationDenied=null;
      const spawned=await guardedReleaseSpawn(opts,signal,portsFree,register=>{
        validateObservationDirs(opts,ROOT);
        for(const service of SERVICES)register(ownDoctor(release,service,diagnosticDir,opts));
      },rotationLease);
      if(spawned.denied)rotationDenied=spawned.denied;
      if(spawned.children.length>0){
        pair={release,dir:diagnosticDir,children:spawned.children};
        if(!spawned.started){
          const stopped=await stop();
          if(!stopped)block('stop-unknown');
          return false;
        }
      }
      if(!spawned.started)return false;
      let ready;
      try{ready=await waitReady(pair,signal,rotationLease);}
      catch{return false;}
      if(!ready){
        const finalDecision=leaseDecision(rotationLease);
        if(!rotationLaunchAllowed(finalDecision))rotationDenied=finalDecision.reason;
        return false;
      }
      return true;
    }
    async function stop(){
      if(pair===null)return await portsFree();
      const ok=await stopOwned(pair);if(ok)pair=null;return ok;
    }
    function markOperatorStopped(activeSha){
      const phase=journal.read().phase;
      if(phase==='rollback')journal.set('stopping','operator-stop');
      if(journal.read().phase==='stopping')journal.set('stopped','operator-stop',{active:activeSha??null,previous:null,candidate:null});
      emit('stopped',activeSha??null);
    }
    async function rollback(previousSha,failedSha){
      if(!rotationLaunchAllowed(leaseDecision(rotationLease)))return blockRotation(failedSha);
      const j=journal.read(),failed=[...new Set([...j.failed,failedSha])];
      if(signal.aborted){markOperatorStopped(previousSha);return false;}
      if(!previousSha||j.failed.includes(previousSha)){journal.set('blocked','candidate-failed',{failed});emit('blocked',failedSha);return false;}
      journal.set('rollback','rollback',{candidate:previousSha,active:null,previous:null,failed});
      try{
        const verified=await revalidateLeaseAfter(rotationLease,verify(previousSha));
        if(!rotationLaunchAllowed(verified.decision))return blockRotation(failedSha);
        if(await launch(verified.value)){journal.set('running','verified',{active:previousSha,candidate:null,previous:null});emit('rolled-back',previousSha);return true;}
      }catch{/* no authority to retry */}
      const stopped=await revalidateLeaseAfter(rotationLease,stop());
      if(!stopped.value){block('stop-unknown');return false;}
      if(signal.aborted){markOperatorStopped(previousSha);return false;}
      const outcome=failedActivationOutcome({leaseState:stopped.decision.state,stopConfirmed:stopped.value,
        noChildren:pair===null,denied:rotationDenied});
      if(outcome==='recoverable-stopped'&&markRecoverableStop(journal,previousSha)){
        emit('stopped',previousSha);return false;
      }
      if(outcome==='blocked')return blockRotation(previousSha);
      block('candidate-failed');return false;
    }
    async function activate(release,previousSha){
      const prior=journal.read().previous;
      journal.set('starting','starting',{candidate:release.sha,previous:null,active:previousSha});
      if(await launch(release)){journal.set('running','verified',{active:release.sha,previous:previousSha===release.sha?prior:previousSha,candidate:null});emit('running',release.sha);return true;}
      journal.set('stopping','candidate-failed');
      const stopped=await revalidateLeaseAfter(rotationLease,stop());
      if(!stopped.value){block('stop-unknown');return false;}
      const fallbackActive=previousSha===release.sha?null:previousSha;
      const outcome=failedActivationOutcome({leaseState:stopped.decision.state,stopConfirmed:stopped.value,
        noChildren:pair===null,denied:rotationDenied});
      if(outcome==='recoverable-stopped'&&markRecoverableStop(journal,previousSha)){
        emit('stopped',previousSha);return false;
      }
      if(outcome==='blocked')return blockRotation(fallbackActive);
      if(signal.aborted){journal.set('stopped','operator-stop',{active:previousSha,previous:null,candidate:null});emit('stopped',previousSha);return false;}
      return rollback(previousSha===release.sha?null:previousSha,release.sha);
    }
    async function newRelease(){
      const curr=journal.read();
      if(!rotationLaunchAllowed(leaseDecision(rotationLease))){emit('blocked',curr.active,null,'rotation-startup-guard');return null;}
      const attested=await revalidateLeaseAfter(rotationLease,attest());
      if(!rotationLaunchAllowed(attested.decision)){emit('blocked',curr.active,null,'rotation-startup-guard');return null;}
      const evidence=attested.value;
      if(signal.aborted)return null;
      let decision=selectCandidate(evidence.sha,stage(),curr,opts.allowJournalRotation===true);
      if(decision==='capacity'){emit('journal-capacity',curr.active);return null;}
      if(decision==='skip'){emit(evidence.sha===curr.active?'up-to-date':'candidate-blocked',curr.active);return null;}
      if(decision==='rotate'){
        if(!rotationLaunchAllowed(leaseDecision(rotationLease))){emit('blocked',curr.active,null,'rotation-startup-guard');return null;}
        const rotated=await revalidateLeaseAfter(rotationLease,rotateStageJournal(stateDir,ROOT,config,curr,evidence.sha,lease));
        if(!rotationLaunchAllowed(rotated.decision)){emit('blocked',curr.active,null,'rotation-startup-guard');return null;}
        emit('journal-rotated',curr.active);
        decision='prepare';
      }
      if(decision==='prepare'){
        if(!rotationLaunchAllowed(leaseDecision(rotationLease))){emit('blocked',curr.active,null,'rotation-startup-guard');return null;}
        const prepared=await revalidateLeaseAfter(rotationLease,localMode
          ?prepareLocalRelease({localRepo:config.repo,stateDir,pnpmPath,execute:true,allowNetworkInstall:true,previousSha:curr.active,signal})
          :prepareRelease({configPath:opts.configPath,stateDir,pnpmPath,execute:true,allowNetworkInstall:true,previousSha:curr.active,signal}));
        if(!rotationLaunchAllowed(prepared.decision)){emit('blocked',curr.active,null,'rotation-startup-guard');return null;}
        if(prepared.value.sha!==evidence.sha){emit('candidate-blocked',curr.active);return null;}
      }
      const verified=await revalidateLeaseAfter(rotationLease,verify(evidence.sha));
      if(!rotationLaunchAllowed(verified.decision)){emit('blocked',curr.active,null,'rotation-startup-guard');return null;}
      const release=verified.value;
      const refreshed=await revalidateLeaseAfter(rotationLease,attest());
      if(!rotationLaunchAllowed(refreshed.decision)){emit('blocked',curr.active,null,'rotation-startup-guard');return null;}
      const fresh=refreshed.value;
      if(signal.aborted)return null;
      if(fresh.sha!==release.sha||selectCandidate(release.sha,stage(),curr)!=='ready'){
        emit('candidate-blocked',curr.active);
        return null;
      }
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
      const cleanOperatorStop=()=>operatorStopExitCode({aborted:signal.aborted,pair,journalPhase:journal.read().phase})===0;
      if(initial.active){
        let previous;try{previous=await verify(initial.active,opts.recoverAfterBoot?pnpmPath:null);}
        catch(e){if(cleanOperatorStop()){emit('stopped',initial.active);return 0;}emit('release-unverified',initial.active,e);return 1;}
        if(!await activate(previous,initial.active))return cleanOperatorStop()?0:1;
      }else{
        let first;try{first=await newRelease();if(first&&!localMode)requireFreshPublicRelease(first.proof,config);}
        catch(e){if(cleanOperatorStop()){emit('stopped',journal.read().active);return 0;}emit('update-unverified',null,e);return 1;}
        if(!first){
          if(signal.aborted&&pair===null){emit('stopped',journal.read().active);return 0;}
          return 1;
        }
        if(!await activate(first.release,null))return cleanOperatorStop()?0:1;
      }
      const poll=localMode?LOCAL_POLL:POLL;
      let next=Date.now()+(opts.allowJournalRotation?0:poll),failures=0,deferred=null;
      while(!signal.aborted){
        try{await sleep(HEALTH,undefined,{signal});}
        catch(error){if(!signal.aborted)throw error;break;}
        if(signal.aborted)break;
        const j=journal.read();
        if(!await healthy(pair)){
          if(++failures<3)continue;
          if(!await drainBeforeReplacement(j.active))continue;
          if(signal.aborted)break;
          const preStop=leaseDecision(rotationLease);
          journal.set('stopping','health-failed');
          const stopped=await revalidateLeaseAfter(rotationLease,stop());
          if(!stopped.value){block('stop-unknown');return 1;}
          if(!rotationLaunchAllowed(preStop)||!rotationLaunchAllowed(stopped.decision)){
            if(failedStopDisposition(true,pair===null)==='recoverable-stopped'&&markRecoverableStop(journal,j.active)){emit('stopped',j.active);return cleanOperatorStop()?0:1;}
            blockRotation(j.active);return 1;
          }
          if(!await rollback(j.previous,j.active))return cleanOperatorStop()?0:1;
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
        let checked;
        try{
          checked=await revalidateLeaseAfter(rotationLease,(async()=>{
            await verify(j.active);
            if(!await healthy(pair))return false;
            await freshRelease(release.proof);
            return true;
          })());
        }catch(error){emit('update-unverified',j.active,error);continue;}
        if(!checked.value){emit('update-unverified',j.active);continue;}
        if(!rotationLaunchAllowed(checked.decision)){emit('blocked',j.active,null,'rotation-startup-guard');continue;}
        const preflight=switchGatePreflight(opts,rotationLease);
        if(!preflight.allowed){
          if(preflight.decision.reason==='rotation-state-busy'){next=Date.now()+HEALTH;continue;}
          emit('blocked',j.active,null,'rotation-startup-guard');continue;
        }
        if(!await drainBeforeReplacement(j.active))continue;
        journal.set('stopping','switch',{candidate:release.release.sha});
        const stopped=await revalidateLeaseAfter(rotationLease,stop());
        if(!stopped.value){block('stop-unknown');return 1;}
        if(signal.aborted){journal.set('stopped','operator-stop',{candidate:null});return 0;}
        if(!rotationLaunchAllowed(stopped.decision)){
          if(failedStopDisposition(true,pair===null)==='recoverable-stopped'&&markRecoverableStop(journal,j.active)){emit('stopped',j.active);return cleanOperatorStop()?0:1;}
          blockRotation(j.active);return 1;
        }
        let refreshed;
        try{
          refreshed=await revalidateLeaseAfter(rotationLease,freshRelease(release.proof));
        }catch{
          if(!rotationLaunchAllowed(leaseDecision(rotationLease))){
            if(failedStopDisposition(true,pair===null)==='recoverable-stopped'&&markRecoverableStop(journal,j.active)){emit('stopped',j.active);return cleanOperatorStop()?0:1;}
            blockRotation(j.active);return 1;
          }
          if(!await rollback(j.active,release.release.sha))return cleanOperatorStop()?0:1;
          continue;
        }
        if(!rotationLaunchAllowed(refreshed.decision)){
          if(failedStopDisposition(true,pair===null)==='recoverable-stopped'&&markRecoverableStop(journal,j.active)){emit('stopped',j.active);return cleanOperatorStop()?0:1;}
          blockRotation(j.active);return 1;
        }
        if(!await activate(release.release,j.active))return cleanOperatorStop()?0:1;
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
    if(!opts)console.log(JSON.stringify({mode:'preview',usage:'(--config PATH | --local-head-repo PATH) --state-dir PATH --diagnostic-dir PATH [--journal-dir PATH] --pnpm PATH --relay-config PATH --control-dir PATH --rotation-anchor PATH [--epoch-pointer PATH] [--history-dir PATH] [--agent-registry-dir PATH] [--task-metrics-dir PATH] [--quota-cache-dir PATH] [--gateway-observation-dir PATH] [--native-tap-observation-dir PATH] [--allow-journal-rotation] [--recover-after-boot] --allow-network-install --allow-start --execute',executionAuthorized:false}));
    else{
      let boot;
      try{
        const request=bootstrapRequestFromEnv();
        const expectedInput={stateDir:opts.stateDir,diagnosticDir:opts.journalDir??opts.diagnosticDir,controlDir:opts.controlDir,relayConfig:opts.relayConfig,rotationAnchor:opts.rotationAnchor,root:ROOT,...(opts.epochPointer?{epochPointer:opts.epochPointer}:{})};
        if(Object.keys(request.input).some(key=>request.input[key]!==expectedInput[key]))throw new Error('bootstrap-mismatch');
        boot=await bootstrapEntryFromEnv();
      }catch{boot=null;}
      if(!boot?.ok){
        console.log(JSON.stringify({schemaVersion:1,mode:'local-release-supervisor',state:'blocked',sha:null,reason:'rotation-startup-guard'}));
        process.exitCode=1;
      }else{
        const lease=verifiedLeaseView(boot.lease);
        const stop=new AbortController(),cancel=()=>stop.abort();
        let pending=false;
        const update=()=>{pending=true;};
        const requested=()=>{const value=pending;pending=false;return value;};
        if(opts.coordinateDiagnostics&&!process.connected)throw bad();
        process.on('SIGINT',cancel);process.on('SIGTERM',cancel);process.on('SIGHUP',update);
        if(opts.coordinateDiagnostics)process.once('disconnect',cancel);
        try{process.exitCode=await supervise(opts,stop.signal,requested,lease);}
        finally{
          process.off('SIGINT',cancel);process.off('SIGTERM',cancel);process.off('SIGHUP',update);
          if(opts.coordinateDiagnostics){
            process.off('disconnect',cancel);
            if(process.connected)process.disconnect();
          }
        }
      }
    }
  }catch(e){console.error(JSON.stringify(supervisorFailureReport(e)));process.exitCode=1;}
}
