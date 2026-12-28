import {test} from 'node:test';
import assert from 'node:assert/strict';
import {preparePilotInference,pilotInferenceOnce,verifyArithmeticCandidate,createOpenCodeGoPilotWire,FIXED_PILOT_PROMPT,type PilotInferencePlan,type PilotInferenceReservation} from './delivery/pilot-inference';
const verifyClaim=async()=>{};
const now=new Date('2026-01-01T10:00:00.000Z'),clock=()=>now,hash='a'.repeat(64);
const price={schemaVersion:1,provider:'opencode-go',model:'fixture-model',sourceDigest:hash,observedAt:'2026-01-01T09:00:00.000Z',expiresAt:'2026-01-01T11:00:00.000Z',contextTokenLimit:10000,maxOutputTokens:1000,inputUpperMicroUsdPerMillion:200000,outputUpperMicroUsdPerMillion:800000,priceKind:'bounded-text-upper-rate',reasoningDisabled:true,toolsDisabled:true,outputCapVerified:true};
const policy={schemaVersion:1,taskId:'TASK-DI-250',runId:'RUN-TEST',sessionRef:'PILOT-'+'a'.repeat(32),attempt:1,approvalDigest:hash,deliveryPlanDigest:hash,expiresAt:'2026-01-01T10:10:00.000Z',maxRequests:1,maxTokens:10256,maxCostMicroUsd:3000,maxWallMs:30000,maxOutputTokens:128,modelPrice:price};
const reserve=(p:PilotInferencePlan):PilotInferenceReservation=>({claimDigest:hash,planDigest:p.digest,deliveryPlanDigest:p.policy.deliveryPlanDigest,ledgerGeneration:1,approvalDigest:p.policy.approvalDigest,taskId:'TASK-DI-250',runId:p.policy.runId,sessionRef:p.policy.sessionRef,attempt:1,reservationRef:'REF-TEST',maximum:{...p.maximum},ledgerDispatched:true,providerEvidenceVerified:true,isolatedEngineVerified:true,expiresAt:p.policy.expiresAt});
const response={model:'fixture-model',choices:[{index:0,finish_reason:'stop',message:{role:'assistant',content:'export function sum(a,b) { return a + b; }'}}],usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120,cost:0,opencode:{list_cost:0.000036}}};

test('budget uses entire context cap, integer ceiling and exact fixed prompt, no authority on preview',()=>{
 const p=preparePilotInference(policy,now);assert.equal(p.maximum.requests,1);assert.equal(p.maximum.tokens,10128);assert.equal(p.maximum.costMicroUsd,2103);assert.equal(p.executionAuthorized,false);assert.equal(p.authority,'operator-evidence-unverified');assert.deepEqual(p.modelRequest,{model:'fixture-model',messages:[{role:'user',content:FIXED_PILOT_PROMPT}],max_tokens:128,stream:false});
 for(const v of [{...policy,maxTokens:10127},{...policy,maxCostMicroUsd:2102},{...policy,maxRequests:2},{...policy,maxOutputTokens:257},{...policy,modelPrice:{...price,reasoningDisabled:false}},{...policy,modelPrice:{...price,outputCapVerified:false}},{...policy,modelPrice:{...price,inputUpperMicroUsdPerMillion:null}},{...policy,modelPrice:{...price,observedAt:'2025-12-30T00:00:00.000Z'}},{...policy,expiresAt:'2026-01-01T10:00:01.000Z'}])assert.throws(()=>preparePilotInference(v,now));
});
test('reserve exact budget before one request; verified candidate is not an independent test or human acceptance',async()=>{
 const p=preparePilotInference(policy,now);let reserved=false,calls=0;
 const result=await pilotInferenceOnce(p,{clock,verifyClaim,reserve:async plan=>{assert.equal(plan,p);reserved=true;return reserve(plan);},wire:async(request)=>{assert(reserved);calls++;assert.equal(request.max_tokens,128);return response;}});
 assert.equal(result.status,'candidate-verified');assert.equal(result.candidate,response.choices[0].message.content);assert.equal(result.observed.tokens,120);assert.equal(result.providerChargedMicroUsd,0);assert.equal(result.computedListUpperMicroUsd,36);assert.equal(result.providerReportedListMicroUsd,36);assert.equal(result.independentTestRun,false);assert.equal(result.humanAccepted,false);
 await assert.rejects(pilotInferenceOnce(p,{clock,verifyClaim,reserve:async()=>reserve(p),wire:async()=>{calls++;return response;}}));assert.equal(calls,1);
});
test('reservation mismatch or failed authority permits no wire, including concurrent same plan',async()=>{
 const p=preparePilotInference(policy,now);let calls=0;
 await assert.rejects(pilotInferenceOnce(p,{clock,verifyClaim,reserve:async()=>({...reserve(p),planDigest:'b'.repeat(64)}),wire:async()=>{calls++;return response;}}));assert.equal(calls,0);
 const q=preparePilotInference(policy,now);let release:()=>void=()=>{};const wait=new Promise<void>(r=>{release=r;});const deps={clock,verifyClaim,reserve:async()=>{await wait;return reserve(q);},wire:async()=>{calls++;return response;}};const first=pilotInferenceOnce(q,deps);await assert.rejects(pilotInferenceOnce(q,deps));release();await first;assert.equal(calls,1);
});
test('unknown usage, wrong model, cancellation, provider failure, overrun and unsafe output do not retry or publish',async()=>{
 for(const [fixture,status] of [
  [{...response,usage:{prompt_tokens:100,completion_tokens:129,total_tokens:229,cost:0}},'budget-overrun'],
  [{...response,usage:{...response.usage,total_tokens:121}},'unknown'],
  [{...response,usage:{...response.usage,cost:0.1}},'budget-overrun'],
  [{...response,model:'other'},'unknown'],
  [{...response,choices:[{...response.choices[0],message:{role:'assistant',content:'export function sum(a,b){ return process.exit(); }'}}]},'candidate-rejected'],
  [{...response,choices:[{...response.choices[0],message:{...response.choices[0].message,tool_calls:[{id:'unexpected'}]}}]},'unknown'],
 ] as const){const p=preparePilotInference(policy,now);let count=0;const r=await pilotInferenceOnce(p,{clock,verifyClaim,reserve:async()=>reserve(p),wire:async()=>{count++;return fixture;}});assert.equal(r.status,status);assert.equal(r.candidate,null);assert.equal(count,1);assert.equal(r.automaticRetry,false);}
 const p=preparePilotInference(policy,now);let count=0;const r=await pilotInferenceOnce(p,{clock,verifyClaim,reserve:async()=>reserve(p),wire:async()=>{count++;throw Error('uncertain');}});assert.equal(r.status,'unknown');assert.equal(r.observed.requests,null);assert.equal(count,1);
});
test('candidate grammar denies executable side effects and hidden code without evaluating source',()=>{
 assert.equal(verifyArithmeticCandidate('export function sum(a,b){return b+a;}'),'export function sum(a,b){return b+a;}');
 for(const text of ['export function sum(a,b){return a+b;};','export function sum(a,b){return a+b;} console.log(1)','export function sum(a,b){return a+b/*comment*/;}','export function sum(a,b){return a+b;}\u202e','export function sum(a,b){return a + fetch("x");}','export function sum(a,b){return a+a;}', 'export function sum(a,b){return\n a+b;}', '```js\nexport function sum(a,b){return a+b;}\n```'])assert.equal(verifyArithmeticCandidate(text),null);
});
test('Go wire posts only exact fixed body to pinned endpoint, with stable session and no retry; rejects duplicate JSON',async()=>{
 const p=preparePilotInference(policy,now);let requests=0;
 const simulated:typeof fetch=async(url,init)=>{requests++;assert.equal(url,'https://opencode.ai/inference/go/openai/v1/chat/completions');assert.equal(init?.redirect,'error');const h=new Headers(init?.headers);assert.match(h.get('x-opencode-session')??'',/^ses_[a-f0-9]{64}$/);assert.equal(h.get('authorization'),'Bearer fixture-only');assert.deepEqual(JSON.parse(String(init?.body)),p.modelRequest);return new Response(JSON.stringify(response),{headers:{'content-type':'application/json'}});};
 const wire=createOpenCodeGoPilotWire(p,Buffer.from('fixture-only'),simulated),signal=new AbortController().signal;
 await assert.rejects(wire({...p.modelRequest,max_tokens:999},signal));assert.equal(requests,0);
 await assert.rejects(wire(p.modelRequest,signal));assert.equal(requests,0);
 const result=await pilotInferenceOnce(p,{clock,verifyClaim,reserve:async()=>reserve(p),wire});assert.equal(result.status,'candidate-verified');await assert.rejects(wire(p.modelRequest,signal));assert.equal(requests,1);
 const q=preparePilotInference(policy,now);const d=createOpenCodeGoPilotWire(q,Buffer.from('fixture-only'),async()=>new Response('{"model":"first","model":"second"}',{headers:{'content-type':'application/json'}}));const unknown=await pilotInferenceOnce(q,{clock,verifyClaim,reserve:async()=>reserve(q),wire:d});assert.equal(unknown.status,'unknown');
});

test('lost or cancelled provider reply remains unknown even if a transport ignores cancellation',async()=>{
 const p=preparePilotInference(policy,now),cancel=new AbortController();let called=0;
 const result=await pilotInferenceOnce(p,{clock,verifyClaim,reserve:async()=>reserve(p),signal:cancel.signal,wire:async()=>{called++;setTimeout(()=>cancel.abort(),5);return new Promise(()=>{});}});
 assert.equal(called,1);assert.equal(result.status,'unknown');assert.equal(result.observed.requests,null);
});

test('current durable claim must be reverified before a wire call',async()=>{const p=preparePilotInference(policy,now);let called=0;await assert.rejects(pilotInferenceOnce(p,{clock,reserve:async()=>reserve(p),verifyClaim:async()=>{throw Error('revoked');},wire:async()=>{called++;return response;}}));assert.equal(called,0);});
