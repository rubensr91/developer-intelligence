import { get } from 'node:https';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Read-only release verification, not an installer or authority to execute the candidate.
const SHA=/^[a-f0-9]{40}$/;
const ID=/^[1-9][0-9]{0,15}$/;
const REPO=/^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/;
const WORKFLOW='.github/workflows/ci.yml';
const MAX=2_000_000, TIMEOUT=10000;
const runtimes=Object.freeze(['22.22.3','24.24.0','26.15.1']);
const gates=Object.freeze({scope:'DI self-check on exact materialized revision',secrets:'Secret scan tree and commit range',lint:'Lint',test:'Test',build:'Build',postgres:'Validate Compose PostgreSQL and run database tests',smoke:'Smoke API and web',browser:'Web E2E tests'});
// The v2 names are reserved for a future, explicitly versioned CI workflow.
// A legacy workflow never emits them. Partial/mixed evidence cannot downgrade
// into legacy acceptance. Deploy this reader under full CI before changing CI.
const primaryRuntime='26.15.1';
const policyV2=Object.freeze({full:'DI release policy v2 full',compatibility:'DI release policy v2 compatibility',test:'DI release policy v2 runtime compatibility tests'});
// #369 temporarily used a generic PR-only step name that collided with the
// reserved v2 gate. It was skipped on every full push. Never interpret it
// as successful release compatibility; preserve legacy full evidence only.
const historicalApplicationGate='Runtime compatibility tests';
const applicationGate='Application compatibility tests';
const v2Common=Object.freeze(['Select CI validation profile','CI profile contract tests','Record DI dogfood observations','Save DI dogfood observations']);
const verified=new WeakSet();
export const releaseFailureCodes=Object.freeze([
  'release-evidence-unverified','github-unavailable','github-rate-limited','ci-not-found','ci-pending','ci-not-successful'
]);
class ReleaseEvidenceError extends Error {
  constructor(reason,retryAt=null){
    super('DI release evidence unavailable or unverified');
    this.reason=reason;
    this.retryAt=retryAt;
  }
}
const bad=(reason='release-evidence-unverified',retryAt=null)=>new ReleaseEvidenceError(reason,retryAt);
const requireFact=ok=>{if(!ok)throw bad();};
export function releaseFailureDetails(error){
  if(!(error instanceof ReleaseEvidenceError)||!releaseFailureCodes.includes(error.reason))return null;
  return {reason:error.reason,...(error.retryAt?{retryAt:error.retryAt}:{})};
}
const obj=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const id=v=>typeof v==='string'&&ID.test(v)&&Number.isSafeInteger(Number(v));
const numberId=v=>Number.isSafeInteger(v)&&v>0;
const sha=v=>typeof v==='string'&&SHA.test(v)&&v!=='0'.repeat(40);
function freeze(v){if(v&&typeof v==='object'){for(const value of Object.values(v))freeze(value);Object.freeze(v);}return v;}
export function parseReleaseConfig(raw){
  requireFact(obj(raw)&&Object.keys(raw).sort().join(',')==='branch,origin,repository,repositoryId,schemaVersion,workflowId');
  requireFact(raw.schemaVersion===1&&typeof raw.repository==='string'&&REPO.test(raw.repository)&&raw.repository.split('/').every(p=>p!=='.'&&p!=='..')&&id(raw.repositoryId)&&id(raw.workflowId)&&raw.branch==='develop'&&raw.origin===`https://github.com/${raw.repository}.git`);
  return Object.freeze({...raw});
}
export function readReleaseConfig(path){
  requireFact(typeof path==='string'&&isAbsolute(path)&&resolve(path)===path&&realpathSync(path)===path&&process.getuid!==undefined);
  const parent=lstatSync(dirname(path));requireFact(parent.isDirectory()&&parent.uid===process.getuid()&&(parent.mode&0o077)===0);
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{const s=fstatSync(fd);requireFact(s.isFile()&&s.uid===process.getuid()&&(s.mode&0o077)===0&&s.nlink===1&&s.size>0&&s.size<=8192);const b=Buffer.alloc(s.size);requireFact(readSync(fd,b,0,b.length,null)===b.length&&fstatSync(fd).size===b.length);return parseReleaseConfig(JSON.parse(b.toString('utf8')));}
  finally{closeSync(fd);}
}
function retryAfter(header,now){
  if(typeof header!=='string')return NaN;
  if(/^\d{1,5}$/.test(header))return now+Number(header)*1000;
  const date=new Date(header);
  return date.toUTCString()===header?+date:NaN;
}

export function githubResponseFailure(code,headers,now=Date.now()){
  if(code===200)return null;
  const retryTime=retryAfter(headers['retry-after'],now);
  const quotaEmpty=headers['x-ratelimit-remaining']==='0';
  if(code===429||code===403&&(quotaEmpty||Number.isFinite(retryTime))){
    const reset=headers['x-ratelimit-reset'];
    const primary=quotaEmpty&&typeof reset==='string'&&/^\d{1,12}$/.test(reset)?Number(reset)*1000:NaN;
    const acceptable=[retryTime,primary].filter(t=>t>now&&t-now<=86400000);
    const retryAt=new Date(acceptable.length?Math.max(...acceptable):now+900000).toISOString();
    return bad('github-rate-limited',retryAt);
  }
  return bad(code>=500?'github-unavailable':'release-evidence-unverified');
}

// All URLs are constructed in this module using strict config values. No auth, redirects, proxy or raw output.
function githubGet(path){
  return new Promise((resolveResponse,reject)=>{
    let completed=false,timer;
    const finish=(error,value)=>{if(completed)return;completed=true;clearTimeout(timer);if(error)reject(error);else resolveResponse(value);};
    const unavailable=()=>finish(bad('github-unavailable'));
    const req=get({hostname:'api.github.com',port:443,path,agent:false,headers:{accept:'application/vnd.github+json','user-agent':'Developer-Intelligence-Release','x-github-api-version':'2022-11-28'}},res=>{
      const error=githubResponseFailure(res.statusCode,res.headers);
      if(error||/rel="next"/.test(String(res.headers.link??''))){finish(error??bad());res.destroy();return;}
      let size=0;const chunks=[];
      res.on('data',chunk=>{size+=chunk.length;if(size>MAX){finish(bad());res.destroy();}else chunks.push(chunk);});
      res.on('end',()=>{try{finish(null,JSON.parse(Buffer.concat(chunks).toString('utf8')));}catch{finish(bad());}});
      res.on('error',unavailable);res.on('aborted',unavailable);
    });
    timer=setTimeout(()=>{unavailable();req.destroy();},TIMEOUT);req.on('error',unavailable);
  });
}
const time=v=>{requireFact(typeof v==='string'&&Number.isFinite(Date.parse(v)));return new Date(v).toISOString();};
function validateRepo(r,c){requireFact(obj(r)&&numberId(r.id)&&String(r.id)===c.repositoryId&&r.full_name===c.repository&&r.clone_url===c.origin&&r.private===false&&r.visibility==='public'&&r.archived===false&&r.disabled===false&&Number.isSafeInteger(r.size)&&r.size>=0&&r.size<=100000);return r.size;}
function validateRef(r,c){requireFact(obj(r)&&r.ref===`refs/heads/${c.branch}`&&obj(r.object)&&r.object.type==='commit'&&sha(r.object.sha));return r.object.sha;}
function validateWorkflow(w,c){requireFact(obj(w)&&numberId(w.id)&&String(w.id)===c.workflowId&&w.path===WORKFLOW&&w.name==='CI'&&w.state==='active');}
function validateRun(r,c,head){
  requireFact(obj(r)&&numberId(r.id)&&numberId(r.workflow_id)&&String(r.workflow_id)===c.workflowId&&r.path===WORKFLOW&&r.head_branch===c.branch&&r.head_sha===head&&r.event==='push'&&numberId(r.run_attempt)&&r.run_attempt<=100&&obj(r.repository)&&numberId(r.repository.id)&&String(r.repository.id)===c.repositoryId&&r.repository.full_name===c.repository&&obj(r.head_repository)&&numberId(r.head_repository.id)&&String(r.head_repository.id)===c.repositoryId&&r.head_repository.full_name===c.repository);
  if(['queued','in_progress','requested','waiting','pending'].includes(r.status)&&r.conclusion===null)throw bad('ci-pending');
  requireFact(r.status==='completed');
  if(['failure','cancelled','timed_out','action_required','neutral','skipped','stale','startup_failure'].includes(r.conclusion)){
    throw bad('ci-not-successful');
  }
  requireFact(r.conclusion==='success');
  return {runId:String(r.id),attempt:r.run_attempt,completedAt:time(r.updated_at)};
}
function requireStep(j,name,conclusion){
  const rows=j.steps.filter(s=>obj(s)&&s.name===name);
  requireFact(rows.length===1&&rows[0].status==='completed'&&rows[0].conclusion===conclusion);
}
function validateJobs(v,head,run,c){
  requireFact(obj(v)&&v.total_count===3&&Array.isArray(v.jobs)&&v.jobs.length===3);
  const seen=new Set(),ids=new Set();
  for(const j of v.jobs){
    requireFact(obj(j)&&numberId(j.id)&&!ids.has(j.id)&&numberId(j.run_id)&&String(j.run_id)===run.runId&&j.head_sha===head&&j.status==='completed'&&j.conclusion==='success'&&(j.run_attempt===undefined||j.run_attempt===run.attempt)&&(j.head_branch===undefined||j.head_branch===c.branch)&&(j.workflow_name===undefined||j.workflow_name==='CI')&&typeof j.name==='string');
    ids.add(j.id);
    const runtime=runtimes.find(x=>j.name===`verify (${x})`);requireFact(runtime&&!seen.has(runtime)&&Array.isArray(j.steps)&&j.steps.length<=100);seen.add(runtime);
  }
  // Detect ANY reserved v2 gate, including skipped or malformed markers.
  // Absence permits only the original full evidence. Never infer v2 by a
  // successful job or by the presence of a subset of old steps.
  const isV2=v.jobs.some(j=>j.steps.some(s=>obj(s)&&Object.values(policyV2).includes(s.name)));
  const present=name=>v.jobs.some(j=>j.steps.some(s=>obj(s)&&s.name===name));
  const historical=present(historicalApplicationGate),application=present(applicationGate);
  // A push must never execute a PR-only application step. The historical
  // name is admitted exclusively as an all-skipped v1 marker; full gates
  // below remain mandatory. No partial/mixed v2 can downgrade via the alias.
  if(historical)requireFact(!isV2&&!application);
  for(const name of [historicalApplicationGate,applicationGate])if(present(name)){
    for(const j of v.jobs)requireStep(j,name,'skipped');
  }
  const result=[];
  for(const j of v.jobs){
    const runtime=runtimes.find(x=>j.name===`verify (${x})`);
    for(const name of ['Verify runtime versions','Install dependencies'])requireStep(j,name,'success');
    if(!isV2){
      for(const name of Object.values(gates))requireStep(j,name,'success');
      result.push({runtime,outcome:'pass',checks:Object.fromEntries(Object.keys(gates).map(k=>[k,'pass']))});
      continue;
    }
    for(const name of v2Common)requireStep(j,name,'success');
    // Both branches must be present in the exact provider step inventory; one
    // and only one may pass, the other explicitly skipped. Full is mandatory
    // on the primary runtime regardless of the changed files.
    const full=j.steps.some(s=>obj(s)&&s.name===policyV2.full&&s.conclusion==='success');
    requireStep(j,policyV2.full,full?'success':'skipped');
    requireStep(j,policyV2.compatibility,full?'skipped':'success');
    requireFact(full||runtime!==primaryRuntime);
    requireStep(j,policyV2.test,full?'skipped':'success');
    const checks={};
    for(const [key,name] of Object.entries(gates)){
      const required=full||key==='build'||key==='smoke';
      requireStep(j,name,required?'success':'skipped');
      checks[key]=required?'pass':'not-run';
    }
    requireStep(j,'Build DI criterion trace report',full?'success':'skipped');
    result.push({runtime,outcome:'pass',profile:full?'full':'compatibility',compatibilityTests:full?'not-run':'pass',checks});
  }
  if(isV2){
    const compatibility=result.filter(j=>j.profile==='compatibility');
    // One coherent decision for the candidate, not an unexplained mixed matrix.
    requireFact(compatibility.length===0||compatibility.length===runtimes.length-1);
  }
  return {version:isV2?2:1,jobs:result.sort((a,b)=>runtimes.indexOf(a.runtime)-runtimes.indexOf(b.runtime))};
}
async function inspect(input,reader,clock,mode){
  const c=parseReleaseConfig(input),base=`/repos/${c.repository}`;const start=clock();requireFact(start instanceof Date&&Number.isFinite(+start));
  const size=validateRepo(await reader(base),c);const refPath=`${base}/git/ref/heads/${c.branch}`,head=validateRef(await reader(refPath),c);
  validateWorkflow(await reader(`${base}/actions/workflows/${c.workflowId}`),c);
  const runs=await reader(`${base}/actions/workflows/${c.workflowId}/runs?branch=develop&event=push&head_sha=${head}&per_page=20&page=1`);
  requireFact(obj(runs)&&Array.isArray(runs.workflow_runs));
  if(runs.total_count===0&&runs.workflow_runs.length===0)throw bad('ci-not-found');
  requireFact(runs.total_count===1&&runs.workflow_runs.length===1);
  const run=validateRun(runs.workflow_runs[0],c,head);
  const evidence=validateJobs(await reader(`${base}/actions/runs/${run.runId}/attempts/${run.attempt}/jobs?per_page=100&page=1`),head,run,c);
  // Ref and run attempt can advance while inspecting. Recheck both; future staging must still pin SHA.
  const freshRun=validateRun(await reader(`${base}/actions/runs/${run.runId}`),c,head);requireFact(freshRun.attempt===run.attempt&&freshRun.completedAt===run.completedAt);
  requireFact(validateRef(await reader(refPath),c)===head);
  const now=clock();requireFact(now instanceof Date&&Number.isFinite(+now)&&+now>=+start&&+now-+start<=120000&&Date.parse(run.completedAt)<=+now);
  const result=freeze({schemaVersion:evidence.version,mode,repository:c.repository,repositoryId:c.repositoryId,origin:c.origin,branch:c.branch,sha:head,observedAt:now.toISOString(),repositorySizeKiB:size,ci:{repository:c.repository,repositoryId:c.repositoryId,head,branch:c.branch,event:'push',workflowPath:WORKFLOW,workflowId:c.workflowId,runId:run.runId,attempt:run.attempt,completedAt:run.completedAt,outcome:'pass',jobs:evidence.jobs,...(evidence.version===2?{validationPolicy:'profiled-v2'}:{})},providerIdentityVerified:mode==='public-github-read',executionAuthorized:false,automaticMutation:false});
  if(mode==='public-github-read')verified.add(result);return result;
}
export const inspectReleaseFixture=(input,reader,clock)=>inspect(input,reader,clock,'synthetic-only');
export const attestPublicRelease=input=>inspect(input,githubGet,()=>new Date(),'public-github-read');
// For future staging use only a fresh result from the actual transport in the same process, never saved JSON or fixtures.
export function requireFreshPublicRelease(result,config,now=new Date()){
  const c=parseReleaseConfig(config);requireFact(verified.has(result)&&result.repository===c.repository&&result.repositoryId===c.repositoryId&&result.origin===c.origin&&result.branch===c.branch&&result.ci.workflowId===c.workflowId&&Number.isFinite(+now)&&+now>=Date.parse(result.observedAt)&&+now-Date.parse(result.observedAt)<=120000);return result;
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const args=process.argv.slice(2);if(!args.length||(args.length===1&&args[0]==='--help'))console.log(JSON.stringify({mode:'preview',usage:'node .github/scripts/di-release-attestation.mjs --config /absolute/private/release.json --execute',executionAuthorized:false,network:false}));
  else if(args.length===3&&args[0]==='--config'&&args[2]==='--execute')Promise.resolve().then(()=>attestPublicRelease(readReleaseConfig(args[1]))).then(v=>console.log(JSON.stringify(v,null,2))).catch(error=>{console.error(JSON.stringify({state:'unverified',...(releaseFailureDetails(error)??{reason:'release-evidence-unverified'}),executionAuthorized:false}));process.exitCode=1;});
  else {console.error('DI release check requires explicit read-only configuration.');process.exitCode=1;}
}
