// A report view, not a local supervisor or capability check. No subprocess,
// filesystem reads, network, credential access, or repairs.
const invalid=()=>new Error('Invalid supervisor report');
const maxReportBytes=64*1024;
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const components=['release','ui','opencode','observer','history','inbox','diagnostics','agentObservation','relay','metrics','logs'];
const states=['healthy','degraded','blocked','not-configured'];
const knownReasons=new Set([
  'up-to-date','github-rate-limited','candidate-blocked','journal-capacity','disk-limit',
  'ci-pending','ci-not-found','ci-not-successful','release-evidence-unverified','github-unavailable',
  'rotation-startup-guard','foreign-or-unknown-port','stop-unconfirmed','diagnostic-stop-unconfirmed',
  'observer-stop-unconfirmed','control-state-unavailable','relay-configuration-invalid',
  'diagnostic-mailbox-capacity','diagnostic-mailbox-near-capacity','diagnostic-mailbox-unverified','mailbox-capacity',
  'set-up-private-relay','set-up-history-refs','set-up-release-config','set-up-opencode-password',
  'select-opencode-sessions','optional-task-metrics','optional-agent-observation','api-registry-not-configured',
  'observer-source-unavailable','registry-observation-unverified','registry-observation-stale','api-registry-unverified',
  'watcher-exited','not-running','history-stale-or-unavailable','history-unverified','inbox-unverified',
  'no-current-round-trip','diagnostic-bootstrap-pending','diagnostic-worker-blocked','diagnostic-worker-exited',
  'agent-observation-worker-blocked','agent-observation-awaiting-proof','agent-observation-settings-invalid',
  'task-metrics-unverified','opencode-health-unverified','server-auth-or-version-unverified','server-not-running',
  'di-not-running','di-stopped','di-stopped-opencode-retained','di-stopped-shared-opencode-untouched',
  'not-started','starting','stopped','reconciling','unsupported-node','control-socket-unverified',
  'configuration-or-state-invalid','supervisor-exited','release-worker-unavailable','local-head-source-invalid',
]);
const healthyReasons=new Set(['up-to-date','api-ui-proxy-agents-health','authenticated-loopback','authenticated-shared-loopback',
  'registry-observed','history-fresh','private-inbox-observed','diagnostic-mailbox-checked','agent-observation-grant-authenticated',
  'correlated-round-trip','local-task-snapshot-readable','redacted-event-log']);
const nextCheck=reason=>{
  if(['rotation-startup-guard','stop-unconfirmed','diagnostic-stop-unconfirmed','observer-stop-unconfirmed','foreign-or-unknown-port','control-socket-unverified'].includes(reason))return 'verify-owned-process-and-guard';
  if(['journal-capacity','diagnostic-mailbox-capacity','diagnostic-mailbox-near-capacity','mailbox-capacity','diagnostic-mailbox-unverified','disk-limit'].includes(reason))return 'verify-capacity-and-preserve-history';
  if(['set-up-private-relay','set-up-history-refs','relay-configuration-invalid','set-up-release-config','set-up-opencode-password','select-opencode-sessions','optional-task-metrics','optional-agent-observation','api-registry-not-configured'].includes(reason))return 'verify-optional-local-configuration';
  if(reason==='github-rate-limited')return 'respect-provider-backoff';
  if(reason==='no-current-round-trip')return 'verify-authorized-round-trip';
  if(['candidate-blocked','ci-pending','ci-not-found','ci-not-successful','release-evidence-unverified','github-unavailable'].includes(reason))return 'verify-release-attestation';
  return 'inspect-managed-diagnostics';
};
function readObservation(o,component){
  if(!object(o)||typeof o.state!=='string'||typeof o.reason!=='string')throw invalid();
  const state=states.includes(o.state)?o.state:'unknown';
  const knownHealthy=healthyReasons.has(o.reason)||(component==='release'&&o.reason==='running');
  const reason=knownReasons.has(o.reason)||knownHealthy?o.reason:'unrecognized';
  // A new/unknown reason, even paired with "healthy", is not green.
  const reportedHealthy=state==='healthy'&&knownHealthy;
  return {state:state==='healthy'&&!reportedHealthy?'unknown':state,reason,reportedHealthy};
}
export async function readDiagnosisStdin(){
  if(process.stdin.isTTY)throw invalid();
  const chunks=[];
  let bytes=0;
  for await(const chunk of process.stdin){
    bytes+=chunk.length;
    if(bytes>maxReportBytes)throw invalid();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks,bytes);
}
export function projectDiagnosis(input){
  if(!Buffer.isBuffer(input)||input.length>maxReportBytes)throw invalid();
  const raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(input).replace(/\r?\n$/,'');
  const r=JSON.parse(raw);
  if(!object(r)||JSON.stringify(r)!==raw)throw invalid();
  const attention=[],reportedHealthy=[];
  const base={mode:'read-only-supervisor-diagnosis',trust:'caller-declared-unverified',freshness:'not-observed',
    gateway:'not-observed',quota:'not-observed',identityVerified:false,executionAuthorized:false,networkUsed:false,modelCalls:0};
  const add=(component,value)=>{
    const x=readObservation(value,component);
    if(component==='diagnostics'&&x.reportedHealthy&&
      [value.running,value.ready,value.supervisorLinked].some(v=>v!==true)){
      attention.push({component,state:'unknown',reason:'unverified-diagnostic-lifecycle',nextCheck:'inspect-managed-diagnostics'});return;
    }
    if(component==='release'&&x.reportedHealthy&&!(typeof value.sha==='string'&&/^[a-f0-9]{40}$/.test(value.sha))){
      attention.push({component,state:'unknown',reason:'unverified-release-revision',nextCheck:'verify-release-attestation'});return;
    }
    if(x.reportedHealthy)reportedHealthy.push(component);
    else attention.push({component,state:x.state,reason:x.reason,nextCheck:nextCheck(x.reason)});
  };
  if(Object.hasOwn(r,'state')){
    if(Object.keys(r).some(k=>!['state','reason','diagnosticsEpoch'].includes(k)))throw invalid();
    // Stopped/no supervisor response is never an operational healthy result.
    const x=readObservation(r);
    return {...base,status:'supervisor-not-observed',enabled:null,updatePending:null,releaseRevision:null,
      reportedHealthy,attention:[{component:'supervisor',state:x.state,reason:x.reason,nextCheck:nextCheck(x.reason)}],relayRemaining:null};
  }
  if(typeof r.enabled!=='boolean'||typeof r.updatePending!=='boolean'||
    Object.keys(r).some(k=>!['enabled','updatePending','diagnosticsEpoch',...components].includes(k))||
    components.some(k=>!Object.hasOwn(r,k)))throw invalid();
  for(const name of components)add(name,r[name]);
  const releaseRevision=typeof r.release.sha==='string'&&/^[a-f0-9]{40}$/.test(r.release.sha)?r.release.sha.slice(0,12):null;
  const relayRemaining=Number.isSafeInteger(r.relay.remaining)&&r.relay.remaining>=0&&r.relay.remaining<=1_000_000?r.relay.remaining:null;
  // No proof of freshness or actual authority: never call this "ready".
  return {...base,status:!r.enabled||r.updatePending||attention.length?'reported-attention':'reported-components-healthy',
    enabled:r.enabled,updatePending:r.updatePending,releaseRevision,reportedHealthy,attention,relayRemaining};
}
const guidance={
 'verify-owned-process-and-guard':'Verificar propietario del proceso y guardia; no eliminar locks ni desactivar protección.',
 'verify-capacity-and-preserve-history':'Verificar capacidad efectiva y conservar histórico.',
 'verify-optional-local-configuration':'Verificar configuración local opcional y permisos.',
 'respect-provider-backoff':'Respetar la espera indicada por el proveedor.',
 'verify-authorized-round-trip':'Verificar ida/vuelta autorizada, sin asumir ejecución remota.',
 'verify-release-attestation':'Verificar revisión y atestación de release.',
 'inspect-managed-diagnostics':'Consultar diagnóstico gestionado y comprobar la causa.'
};
export function renderDiagnosis(r){
  return [`DI: ${r.status}; revisión ${r.releaseRevision??'no observada'}`,
    ...(r.enabled===false?['Supervisor deshabilitado.']:[]),...(r.updatePending?['Actualización pendiente.']:[]),
    `Componentes reportados sanos: ${r.reportedHealthy.join(', ')||'ninguno'}`,
    ...r.attention.map(x=>`${x.component}: ${x.state} (${x.reason}). ${guidance[x.nextCheck]}`),
    `Capacidad relay reportada: ${r.relayRemaining??'no observada'}`,
    'Gateway y cuotas: no observados en esta fuente. Informe declarado, sin prueba de frescura, capacidad ni permiso de ejecución.'].join('\n');
}
