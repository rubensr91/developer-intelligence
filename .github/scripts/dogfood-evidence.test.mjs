import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dogfoodEvidence } from './dogfood-evidence.mjs';

const base='1'.repeat(40),head='2'.repeat(40),candidate='3'.repeat(40);
const env={DI_BASE_SHA:base,DI_HEAD_SHA:head,DI_CANDIDATE_SHA:candidate};
for(const g of ['SECRETS','SCOPE','LINT','TEST','BUILD','POSTGRES','SMOKE','BROWSER'])env['DI_CHECK_'+g]='success';
const manifest={schemaVersion:1,status:'checked',source:'materialized-git',executionAuthorized:false,independentQA:false,scopeAuthority:'candidate-declared-not-approved',
  head:{hash:head},manifest:{taskId:'TASK-DI-126',base:{hash:base},candidate:{hash:candidate},manifestDigest:'a'.repeat(64),specDigest:'b'.repeat(64),planDigest:'c'.repeat(64)}};
test('real runner outcomes are revision-bound, not independent authority or AI cost',()=>{
  const result=dogfoodEvidence(env,manifest);
  assert.equal(result.specDigest,'b'.repeat(64));assert.equal(result.planDigest,'c'.repeat(64));assert.equal(result.overall,'pass');assert.equal(result.taskId,'TASK-DI-126');assert.equal(result.independentQA,false);assert.equal(result.usage.tokens,null);assert.equal(result.usage.costUsd,null);
});
test('failed/skipped/unknown gates and unavailable or foreign manifest remain incomplete',()=>{
  const bad=dogfoodEvidence({...env,DI_CHECK_TEST:'failure',DI_CHECK_BUILD:'skipped',DI_CHECK_BROWSER:'cancelled'},null);
  assert.equal(bad.overall,'fail');assert.equal(bad.checks.scope,'unknown');assert.equal(bad.checks.build,'not-run');assert.equal(bad.checks.browser,'unknown');
  assert.equal(dogfoodEvidence(env,{...manifest,head:{hash:'4'.repeat(40)}}).overall,'incomplete');
  assert.throws(()=>dogfoodEvidence({...env,DI_BASE_SHA:'HEAD'},manifest),/identity/);
});
