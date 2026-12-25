import { test } from 'node:test';
import assert from 'node:assert/strict';
import { benchmarkFixture,evaluateSyntheticBenchmark } from './delivery/report';
test('paired synthetic benchmark preserves failed/cancelled cost and refuses missing, changed or reordered observations',()=>{
  const f=benchmarkFixture();
  assert.equal(f.summary.complete,true);assert.equal(f.summary.completeCoverage,false);
  assert.equal(f.summary.arms[0].failed,1);assert.equal(f.summary.arms[1].cancelled,1);
  assert.equal(f.summary.realCostClaim,false);
  const missing=evaluateSyntheticBenchmark(f.declaration,f.results.slice(0,3));
  assert.equal(missing.complete,false);assert.ok(missing.arms.every(x=>x.costPerFixtureAccepted===null));
  const unknown=structuredClone(f.results);unknown[2].costMicroUsd=null;
  assert.equal(evaluateSyntheticBenchmark(f.declaration,unknown).arms[1].costPerFixtureAccepted,null);
  const different=structuredClone(f.results);different[0].oracle='a'.repeat(64);
  assert.equal(evaluateSyntheticBenchmark(f.declaration,different).complete,false);
  const reordered=[f.results[1],f.results[0],...f.results.slice(2)];
  assert.throws(()=>evaluateSyntheticBenchmark(f.declaration,reordered),/Invalid/);
  const forged=structuredClone(f.results);forged[2].acceptance='fixture-accepted';
  assert.throws(()=>evaluateSyntheticBenchmark(f.declaration,forged));
});
