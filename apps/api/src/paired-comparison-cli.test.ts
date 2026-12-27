import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { DELIVERY_MAX_BYTES } from './delivery/contracts';
import { pairedComparison, type PairedComparisonInputV1 } from './delivery/paired-comparison';
import { canonicalDeliveryJson } from './delivery/snapshots';

const hash=(n:number)=>n.toString(16).padStart(64,'0');
const time=(n:number)=>new Date(Date.UTC(2026,0,1,0,0,n)).toISOString();
type Pair=PairedComparisonInputV1['pairs'][number];
type Arm=Pair['baseline'];
const binding=()=>({taskId:'TASK-UNIQUE-FIXTURE',base:{algorithm:'sha1' as const,hash:'a'.repeat(40)},
  specDigest:hash(1),policyDigest:hash(2),criteriaDigest:hash(3),windowDigest:hash(4),environmentDigest:hash(5)});
function attempt(n:number,start:number,tokens:string,cost:string,outcome:Arm['attempts'][number]['outcome']='completed'):Arm['attempts'][number]{
  return {attemptId:'ATTEMPT-'+n,observationId:'OBS-'+n,startedAt:time(start),finishedAt:time(start+1),
    outcome,rework:'not-observed',compaction:'not-observed',evidence:{reference:'REF-UNIQUE-FIXTURE-'+n,digest:hash(n+100)},
    measurements:[{id:'total-tokens',unit:'tokens',observedLower:tokens,coverage:'complete'},
      {id:'list-price',unit:'microUSD',observedLower:cost,coverage:'complete'}]};
}
function arm(n:number,strategy:Arm['strategy'],attempts:Arm['attempts'],accepted=true):Arm{
  return {runId:'RUN-'+n,binding:binding(),strategy,streamId:'native',attemptCoverage:'complete',attempts,
    acceptance:{outcome:accepted?'accepted':'not-accepted',criteriaDigest:hash(3),evidence:{reference:'REF-GATE-'+n,digest:hash(200+n)}}};
}
function fixture():PairedComparisonInputV1{
  return {schemaVersion:1,selection:{streamId:'native',candidateStrategy:'context-selective',
    dimensions:[{id:'total-tokens',unit:'tokens'},{id:'list-price',unit:'microUSD'}]},pairs:[{
      pairId:'PAIR-1',baseline:arm(1,'baseline',[attempt(1,1,'300','30'),attempt(2,2,'100','10','failed')]),
      candidate:arm(2,'context-selective',[{...attempt(3,3,'200','20'),rework:'observed',compaction:'observed'}]),
    }]};
}
const cli=join(__dirname,'paired-comparison-cli.ts');
function run(args:string[],input:string|Buffer=''){
  return spawnSync(process.execPath,['--import','tsx',cli,...args],{input,encoding:'utf8',timeout:10000,maxBuffer:1024*1024});
}
function compare(input:PairedComparisonInputV1){
  const r=run(['--stdin'],JSON.stringify(input)+'\n');
  assert.equal(r.status,0,r.stderr);assert.equal(r.stderr,'');
  const expected=pairedComparison(input);
  assert.equal(r.stdout,canonicalDeliveryJson(expected)+'\n');
  assert.ok(!r.stdout.includes('TASK-UNIQUE-FIXTURE')&&!r.stdout.includes('REF-UNIQUE-FIXTURE'));
  assert.ok(!r.stdout.includes('winner')&&!r.stdout.includes('headlineSavings'));
  assert.equal(expected.executionAuthorized,false);assert.equal(expected.causalInference,false);
  return expected;
}
function blocked(args:string[],input:string|Buffer){
  const r=run(args,input);
  assert.equal(r.status,1,r.error?.message);assert.equal(r.stdout,'');
  assert.deepEqual(JSON.parse(r.stderr),{status:'blocked',code:'invalid-input',executionAuthorized:false,causalInference:false});
}
test('CLI is preview by default; help does not read or echo manifest; exact comparator report with failed attempts/rework',()=>{
  for(const args of [[],['--help']]){
    const p=run(args,'PRIVATE-FIXTURE-NOT-JSON');
    assert.equal(p.status,0);assert.equal(p.stderr,'');assert.equal(JSON.parse(p.stdout).mode,'preview');
    assert.ok(!p.stdout.includes('PRIVATE-FIXTURE'));
  }
  const r=compare(fixture());
  assert.equal(r.status,'compared');assert.equal(r.baseline?.failed,1);
  assert.equal(r.candidate?.reworkObserved,1);assert.equal(r.candidate?.compactionObserved,1);
  assert.deepEqual(r.dimensions[0].baselinePerAcceptedTask,{numerator:'400',denominator:'1'});
  assert.equal(r.dimensions[0].delta,'-200');assert.equal(r.dimensions[1].delta,'-20');
  assert.equal(r.dimensions[1].unit,'microUSD');
});
test('CLI preserves exact BigInt/rational report, no division by zero or winner when acceptance regresses',()=>{
  const f=fixture(),huge='999999999999999999999999';
  f.pairs[0].baseline.attempts[0].measurements[0].observedLower=huge;
  f.pairs.push({pairId:'PAIR-2',baseline:arm(3,'baseline',[attempt(4,4,huge,'10')]),
    candidate:arm(4,'context-selective',[attempt(5,5,'1','1')],false)});
  const d=compare(f).dimensions[0];
  assert.deepEqual(d.baselinePerAcceptedTask,{numerator:(BigInt(huge)*2n+100n).toString(),denominator:'2'});
  assert.deepEqual(d.candidatePerAcceptedTask,{numerator:'201',denominator:'1'});
  f.pairs[0].candidate.acceptance.outcome='not-accepted';
  assert.equal(compare(f).dimensions[0].candidatePerAcceptedTask,null);
});
test('valid unknown and incompatible manifests emit diagnostic status, never a comparison of stale or mismatched streams',()=>{
  const f=fixture();f.pairs[0].candidate.attempts[0].measurements[0]={id:'total-tokens',unit:'tokens',observedLower:null,coverage:'unknown'};
  const partial=compare(f);assert.equal(partial.status,'observed-only');assert.equal(partial.dimensions[0].delta,null);
  assert.equal(partial.dimensions[0].candidate?.knownLowerTotal,null);
  f.pairs[0].candidate.streamId='go';
  const mismatch=compare(f);assert.equal(mismatch.status,'not-comparable');assert.ok(mismatch.reasons.includes('stream-mismatch'));
  assert.ok(mismatch.dimensions.every(d=>d.delta===null));
  const different=fixture();different.pairs[0].candidate.binding.windowDigest=hash(80);
  assert.ok(compare(different).reasons.includes('binding-mismatch'));
  assert.equal(compare({...fixture(),pairs:[]}).status,'not-comparable');
});
test('malformed, extra fields, duplicate keys, bad UTF-8, oversize and arbitrary flags fail with fixed sanitized error',()=>{
  const input=JSON.stringify(fixture());
  blocked(['--stdin'],'');
  blocked(['--stdin'],'{"prompt":"PRIVATE-FIXTURE-ONLY"}');
  blocked(['--stdin'],input.replace('"schemaVersion":1','"schemaVersion":1,"schemaVersion":1'));
  blocked(['--stdin'],input.replace('"observedLower":"300"','"observedLower":300'));
  blocked(['--stdin'],Buffer.from([0xc3,0x28]));
  // Valid JSON padded to exactly the byte boundary is accepted; one extra
  // byte must not silently parse the valid prefix.
  const boundary=input+' '.repeat(DELIVERY_MAX_BYTES-Buffer.byteLength(input));
  const atMax=run(['--stdin'],boundary);assert.equal(atMax.status,0,atMax.stderr);
  blocked(['--stdin'],boundary+' ');
  blocked(['--file','PRIVATE-FIXTURE-PATH'],input);
  blocked(['--stdin','--execute'],input);
});
