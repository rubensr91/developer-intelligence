import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pairedComparison, type PairedComparisonInputV1 } from './delivery/paired-comparison';

const hash=(n:number)=>n.toString(16).padStart(64,'0');
const time=(n:number)=>new Date(Date.UTC(2026,0,1,0,0,n)).toISOString();
const binding=()=>({taskId:'TASK-A',base:{algorithm:'sha1' as const,hash:'a'.repeat(40)},
  specDigest:hash(1),policyDigest:hash(2),criteriaDigest:hash(3),windowDigest:hash(4),environmentDigest:hash(5)});
type Pair=PairedComparisonInputV1['pairs'][number];
type Arm=Pair['baseline'];
function attempt(n:number,start:number,tokens:string,cost:string,outcome:Arm['attempts'][number]['outcome']='completed'):Arm['attempts'][number]{
  return {attemptId:'ATTEMPT-'+n,observationId:'OBS-'+n,startedAt:time(start),finishedAt:time(start+1),
    outcome,rework:'not-observed',compaction:'not-observed',evidence:{reference:'REF-ATTEMPT-'+n,digest:hash(n+100)},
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
test('exact observed deltas, all attempted costs including failures, separate dimensions and acceptance rates',()=>{
  const result=pairedComparison(fixture());
  assert.equal(result.status,'compared');assert.equal(result.comparablePairs,1);
  assert.equal(result.baseline?.attempts,2);assert.equal(result.baseline?.failed,1);
  assert.equal(result.candidate?.reworkObserved,1);assert.equal(result.candidate?.compactionObserved,1);
  assert.equal(result.baseline?.acceptedTaskObservations,1);
  const tokens=result.dimensions[0],money=result.dimensions[1];
  assert.equal(tokens.baseline?.knownLowerTotal,'400');assert.equal(tokens.candidate?.knownLowerTotal,'200');
  assert.equal(tokens.delta,'-200');assert.equal(money.delta,'-20');assert.equal(money.unit,'microUSD');
  assert.deepEqual(tokens.baselinePerAcceptedTask,{numerator:'400',denominator:'1'});
  assert.deepEqual(tokens.perAcceptedTaskDelta,{numerator:'-200',denominator:'1'});
  assert.equal(result.executionAuthorized,false);assert.equal(result.causalInference,false);
});
test('quality regression and zero accepted denominator do not produce a winner or divide by zero',()=>{
  const f=fixture();f.pairs[0].candidate.acceptance.outcome='not-accepted';
  const r=pairedComparison(f);
  assert.equal(r.candidate?.acceptedTaskObservations,0);assert.equal(r.dimensions[0].delta,'-200');
  assert.equal(r.dimensions[0].candidatePerAcceptedTask,null);assert.equal(r.dimensions[0].perAcceptedTaskDelta,null);
  assert.ok(!Object.hasOwn(r,'winner'));
});
test('partial and missing observations preserve known lower totals and never calculate incomplete deltas',()=>{
  const f=fixture();
  f.pairs[0].baseline.attempts[1].measurements[0]={id:'total-tokens',unit:'tokens',observedLower:null,coverage:'unknown'};
  f.pairs[0].candidate.attempts[0].measurements[0].coverage='partial';
  const r=pairedComparison(f);
  assert.equal(r.status,'observed-only');assert.equal(r.comparablePairs,0);assert.deepEqual(r.reasons,['incomplete-observations']);assert.equal(r.dimensions[0].baseline?.knownLowerTotal,'300');
  assert.equal(r.dimensions[0].baseline?.observationsMissingValue,1);assert.equal(r.dimensions[0].delta,null);
  assert.equal(r.dimensions[0].baselinePerAcceptedTask,null);assert.equal(r.dimensions[1].delta,'-20');
  f.pairs[0].candidate.attemptCoverage='partial';
  assert.equal(pairedComparison(f).dimensions[1].delta,null);
  for(const a of f.pairs[0].baseline.attempts)a.measurements[0]={id:'total-tokens',unit:'tokens',observedLower:null,coverage:'unknown'};
  assert.equal(pairedComparison(f).dimensions[0].baseline?.knownLowerTotal,null);
});
test('unknown acceptance, rework, compaction or attempt outcome never become complete evidence',()=>{
  const f=fixture();
  f.pairs[0].candidate.acceptance={...f.pairs[0].candidate.acceptance,outcome:'unknown',evidence:null};
  f.pairs[0].baseline.attempts[1].rework='unknown';
  f.pairs[0].baseline.attempts[1].compaction='unknown';
  f.pairs[0].baseline.attempts[1].outcome='unknown';
  const r=pairedComparison(f);
  assert.equal(r.status,'observed-only');assert.equal(r.comparablePairs,0);
  assert.equal(r.candidate?.acceptedTaskObservations,null);assert.equal(r.candidate?.unknownAcceptance,1);
  assert.equal(r.baseline?.reworkUnknown,1);assert.equal(r.baseline?.compactionUnknown,1);assert.equal(r.baseline?.unknownOutcome,1);
  assert.ok(r.dimensions.every(d=>d.delta===null&&d.perAcceptedTaskDelta===null));
});
test('any mismatched pair blocks report, including different binding hashes, strategy, stream or dimension',()=>{
  for(const mutate of [(f:PairedComparisonInputV1)=>{f.pairs[0].candidate.binding.policyDigest=hash(80);},
    (f:PairedComparisonInputV1)=>{f.pairs[0].candidate.streamId='go';},
    (f:PairedComparisonInputV1)=>{f.pairs[0].candidate.strategy='cache-aware';},
    (f:PairedComparisonInputV1)=>{f.pairs[0].candidate.acceptance.criteriaDigest=hash(80);},
    (f:PairedComparisonInputV1)=>{f.pairs[0].candidate.attempts[0].measurements.pop();}]){
    const fixtureInput=fixture();mutate(fixtureInput);
    const r=pairedComparison(fixtureInput);assert.equal(r.status,'not-comparable');
    assert.equal(r.baseline,null);assert.equal(r.comparablePairs,0);assert.ok(r.dimensions.every(d=>d.delta===null));
  }
  const invalid=fixture();invalid.selection.dimensions[0].unit='microUSD';
  assert.throws(()=>pairedComparison(invalid));
  assert.equal(pairedComparison({...fixture(),pairs:[]}).status,'not-comparable');
});
test('duplicate pair/run/attempt/observation/evidence and overlapping attribution blocked without dropping pairs',()=>{
  const cases=[
    (f:PairedComparisonInputV1)=>f.pairs.push(structuredClone(f.pairs[0])),
    (f:PairedComparisonInputV1)=>{f.pairs[0].candidate.attempts[0].observationId=f.pairs[0].baseline.attempts[0].observationId;},
    (f:PairedComparisonInputV1)=>{f.pairs[0].candidate.attempts[0].evidence.digest=f.pairs[0].baseline.attempts[0].evidence.digest;},
    (f:PairedComparisonInputV1)=>{f.pairs[0].candidate.attempts[0].startedAt=time(1);},
  ];
  for(const mutate of cases){const f=fixture();mutate(f);const r=pairedComparison(f);
    assert.equal(r.status,'not-comparable');assert.ok(r.reasons.length>0);assert.ok(r.dimensions.every(d=>d.baseline===null));}
});
test('arbitrary precision integer aggregation and exact rational rates across matched pairs',()=>{
  const f=fixture(),huge='999999999999999999999999';
  f.pairs[0].baseline.attempts[0].measurements[0].observedLower=huge;
  f.pairs[0].baseline.attempts[1].measurements[0].observedLower=huge;
  f.pairs.push({pairId:'PAIR-2',baseline:arm(3,'baseline',[attempt(4,4,huge,'10')]),
    candidate:arm(4,'context-selective',[attempt(5,5,'1','1')],false)});
  const r=pairedComparison(f),d=r.dimensions[0];
  assert.equal(d.baseline?.knownLowerTotal,(BigInt(huge)*3n).toString());assert.equal(d.candidate?.knownLowerTotal,'201');
  assert.deepEqual(d.baselinePerAcceptedTask,{numerator:(BigInt(huge)*3n).toString(),denominator:'2'});
  assert.deepEqual(d.candidatePerAcceptedTask,{numerator:'201',denominator:'1'});
  assert.deepEqual(d.perAcceptedTaskDelta,{numerator:(402n-BigInt(huge)*3n).toString(),denominator:'2'});
  assert.throws(()=>pairedComparison({...f,headlineSavings:99}));
});
test('complete token components, included reasoning and observed wall duration must be internally consistent',()=>{
  const f=fixture();
  const extra=[
    {id:'uncached-input' as const,unit:'tokens' as const},
    {id:'cache-read' as const,unit:'tokens' as const},
    {id:'cache-write' as const,unit:'tokens' as const},
    {id:'output-including-reasoning' as const,unit:'tokens' as const},
    {id:'reasoning-included-in-output' as const,unit:'tokens' as const},
    {id:'attempt-wall' as const,unit:'ms' as const},
  ];
  f.selection.dimensions.push(...extra.map(d=>({...d})));
  for(const a of [f.pairs[0].baseline,f.pairs[0].candidate].flatMap(a=>a.attempts)){
    const vals=[(BigInt(a.measurements[0].observedLower!)-20n).toString(),'10','0','10','5','1000'];
    a.measurements.push(...extra.map((d,i)=>({...d,coverage:'complete' as const,observedLower:vals[i]})));
  }
  assert.equal(pairedComparison(f).status,'compared');
  const changed=structuredClone(f);changed.pairs[0].candidate.attempts[0].measurements[0].observedLower='201';
  assert.ok(pairedComparison(changed).reasons.includes('token-total-mismatch'));
  const reasoning=structuredClone(f);reasoning.pairs[0].candidate.attempts[0].measurements.find(m=>m.id==='reasoning-included-in-output')!.observedLower='11';
  assert.ok(pairedComparison(reasoning).reasons.includes('token-total-mismatch'));
  const duration=structuredClone(f);duration.pairs[0].candidate.attempts[0].measurements.find(m=>m.id==='attempt-wall')!.observedLower='999';
  assert.ok(pairedComparison(duration).reasons.includes('duration-mismatch'));
});
