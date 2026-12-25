import { readFileSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const sha=/^[a-f0-9]{40}$/;
const digest=/^[a-f0-9]{64}$/;
const tasks=/^TASK-DI-[1-9][0-9]{0,8}$/;
const gates=['secrets','scope','lint','test','build','postgres','smoke','browser'];
const outcome=(status)=>status==='success'?'pass':status==='failure'?'fail':status==='skipped'?'not-run':'unknown';
export function dogfoodEvidence(env,report){
  const revision={base:env.DI_BASE_SHA,head:env.DI_HEAD_SHA,candidate:env.DI_CANDIDATE_SHA};
  if(!Object.values(revision).every(v=>typeof v==='string'&&sha.test(v)))throw new Error('Invalid candidate identity');
  const matched=report?.schemaVersion===1&&report.status==='checked'&&report.source==='materialized-git'&&
    report.executionAuthorized===false&&report.independentQA===false&&report.scopeAuthority==='candidate-declared-not-approved'&&
    report.manifest?.base?.hash===revision.base&&report.head?.hash===revision.head&&report.manifest?.candidate?.hash===revision.candidate&&
    typeof report.manifest?.manifestDigest==='string'&&digest.test(report.manifest.manifestDigest)&&
    typeof report.manifest?.taskId==='string'&&tasks.test(report.manifest.taskId);
  const checks=Object.fromEntries(gates.map(g=>[g,outcome(env['DI_CHECK_'+g.toUpperCase()])]));
  // Runner outcome is not corroboration. A green step with missing or
  // mismatched manifest is explicitly unknown, not a scope pass.
  if(checks.scope==='pass'&&!matched)checks.scope='unknown';
  const overall=Object.values(checks).every(v=>v==='pass')?'pass':Object.values(checks).includes('fail')?'fail':'incomplete';
  return {schemaVersion:1,source:'github-actions-step-outcomes',revision,taskId:matched?report.manifest.taskId:null,manifestDigest:matched?report.manifest.manifestDigest:null,
    specDigest:matched&&typeof report.manifest.specDigest==='string'&&digest.test(report.manifest.specDigest)?report.manifest.specDigest:null,
    planDigest:matched&&typeof report.manifest.planDigest==='string'&&digest.test(report.manifest.planDigest)?report.manifest.planDigest:null,
    scopeAuthority:'candidate-declared-not-approved',checks,overall,runtime:process.versions.node,
    usage:{tokens:null,costUsd:null,coverage:'none'},independentQA:false,executionAuthorized:false,acceptance:'not-recorded'};
}
function main(){
  const path=join(process.env.RUNNER_TEMP??'','di-dogfood-observed','manifest.json');
  let report=null;
  try{const info=statSync(path);if(info.isFile()&&info.size>0&&info.size<=256*1024)report=JSON.parse(readFileSync(path,'utf8'));}catch{/* Evidence missing. */}
  process.stdout.write(JSON.stringify(dogfoodEvidence(process.env,report),null,2)+'\n');
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url)main();
