import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { summarizeCiTiming } from './metrics/ci-timing';
const t=(n:number)=>new Date(Date.parse('2026-12-31T12:00:00.000Z')+n*1000).toISOString();
const job=(id:string,a:number,b:number,conclusion='success')=>({jobId:id,status:'completed',conclusion,firstAt:t(a),lastAt:t(b)});
const inventory=(jobs:unknown[],expected=jobs.length,complete=true)=>({schemaVersion:1,source:'runner-log-bounds',repositoryId:'123',runId:'456',attempt:1,
  headSha:'a'.repeat(40),event:'pull_request',asOf:t(100),inventoryComplete:complete,expectedJobs:expected,jobs});
test('parallel and separated bounds distinguish sum, union, span and failed work',()=>{
  const r=summarizeCiTiming(inventory([job('1',0,10),job('2',5,15,'failure'),job('3',20,25,'cancelled')]));
  assert.equal(r.coverage,'complete-observed-bounds');
  assert.equal(r.runnerLogSumMs,25000);assert.equal(r.runnerLogUnionMs,20000);assert.equal(r.runnerLogSpanMs,25000);
  assert.deepEqual(r.jobs,{expected:3,observed:3,withBounds:3,withoutBounds:0,terminal:3,succeeded:1,failed:1,cancelled:1,otherTerminal:0});
  assert.equal(r.ciWaitMs,null);assert.equal(r.billedCostUsd,null);assert.equal(r.acceptedTasks,null);
});
test('partial inventory and queued/missing bounds retain known subtotals only',()=>{
  const q={jobId:'2',status:'queued',conclusion:null,firstAt:null,lastAt:null};
  const r=summarizeCiTiming(inventory([job('1',1,5),q],3,false));
  assert.equal(r.knownRunnerLogSumMs,4000);assert.equal(r.runnerLogSumMs,null);assert.equal(r.coverage,'partial');
  assert.equal(summarizeCiTiming(inventory([])).knownRunnerLogSumMs,null);
  assert.equal(summarizeCiTiming(inventory([job('1',1,1)])).runnerLogSumMs,0);
  assert.equal(summarizeCiTiming(inventory([{...job('1',0,10),status:'in_progress',conclusion:null}])).runnerLogSpanMs,null);
});
test('rejects duplicate, invalid chronology, unknown fields and incomplete contradictory inventory',()=>{
  for(const x of [inventory([job('1',1,2),job('1',2,3)]),
    inventory([job('1',2,1)]),inventory([job('1',1,101)]),inventory([job('1',1,2)],2),
    inventory([{...job('1',1,2),lastAt:null}]),inventory([{...job('1',1,2),status:'queued',conclusion:null}]),
    {...inventory([job('1',1,2)]),extra:'private-canary'}])assert.throws(()=>summarizeCiTiming(x));
});
test('CLI imports bounded stdin and never prints malformed input or raw jobs',()=>{
  const run=(input:string|Buffer)=>spawnSync(process.execPath,['--import','tsx','src/metrics-ci-timing-cli.ts','--stdin'],{input,encoding:'utf8'});
  const ok=run(JSON.stringify(inventory([job('1',0,5)])));
  assert.equal(ok.status,0);const r=JSON.parse(ok.stdout);assert.equal(r.runnerLogSumMs,5000);assert.equal(r.jobs.observed,1);
  assert.equal(r.providerAuthenticated,false);assert.equal(r.modelCalls,0);assert.ok(!ok.stdout.includes('jobId'));
  for(const input of ['{"private":"SENSITIVE-CANARY"}',Buffer.from([0xff]),'x'.repeat(65537)]){
    const bad=run(input);assert.equal(bad.status,1);assert.equal(bad.stdout,'');assert.equal(bad.stderr.trim(),'CI timing observation invalid or unavailable.');
  }
});
