import { z } from 'zod';
import { createHash } from 'node:crypto';
import { canonicalDeliveryJson, deliveryDigest } from './snapshots';
import type { ResourceAmountsV1, ObservedAmountsV1 } from './ledger';

// A deliberately fixed pilot. A local supervisor must still establish a real
// isolated engine, authenticate its broker, and hold the durable #74 ledger.
// This module never reads credentials or starts a process, and no production
// entry point is enabled by it. The injected wire is used only after the
// caller proves a durable exact reservation (in CI it is a fixture).
export const FIXED_PILOT_PROMPT = 'Return only JavaScript source, with no markdown: export a function sum(a,b) that returns a+b. It must handle signed integers and zero. No tools, imports, other statements or commentary.';
const id=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/);
const hash=z.string().regex(/^[a-f0-9]{64}$/);
const amount=z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const utc=z.string().refine(s=>Number.isFinite(Date.parse(s))&&new Date(Date.parse(s)).toISOString()===s);
const priceSchema=z.strictObject({
 schemaVersion:z.literal(1),provider:z.literal('opencode-go'),model:id,sourceDigest:hash,
 observedAt:utc,expiresAt:utc,contextTokenLimit:amount.min(1).max(10_000_000),maxOutputTokens:amount.min(1).max(100_000),
 // The operator must independently verify these upper rates across all cache
 // and context tiers, and a provider-side hard output cap. Unknown price or
 // extra charge dimensions do not qualify. Go allowance is not a cost cap.
 inputUpperMicroUsdPerMillion:amount,outputUpperMicroUsdPerMillion:amount,
 priceKind:z.literal('bounded-text-upper-rate'),reasoningDisabled:z.literal(true),toolsDisabled:z.literal(true),outputCapVerified:z.literal(true)
});
const budgetSchema=z.strictObject({
 schemaVersion:z.literal(1),taskId:z.literal('TASK-DI-250'),runId:z.string().regex(/^RUN-[A-Z0-9_-]{1,63}$/),
 sessionRef:z.string().regex(/^PILOT-[a-f0-9]{32}$/),attempt:z.literal(1),approvalDigest:hash,deliveryPlanDigest:hash,
 expiresAt:utc,maxRequests:z.literal(1),maxTokens:amount.min(1),maxCostMicroUsd:amount,maxWallMs:amount.min(1000).max(60_000),
 maxOutputTokens:amount.min(16).max(256),modelPrice:priceSchema
});
export type PilotInferencePolicy=z.infer<typeof budgetSchema>;
const denied=():never=>{throw new Error('Pilot inference admission denied');};
function microCost(input:number,output:number,price:z.infer<typeof priceSchema>){
 const cost=(BigInt(input)*BigInt(price.inputUpperMicroUsdPerMillion)+BigInt(output)*BigInt(price.outputUpperMicroUsdPerMillion)+999_999n)/1_000_000n;
 if(cost>BigInt(Number.MAX_SAFE_INTEGER))return denied();return Number(cost);
}
const plans=new WeakSet<object>();
export interface PilotInferencePlan {
 readonly policy:Readonly<PilotInferencePolicy>;readonly digest:string;
 readonly maximum:Readonly<ResourceAmountsV1>;readonly modelRequest:Readonly<{model:string;messages:readonly {role:'user';content:string}[];max_tokens:number;stream:false}>;
 readonly authority:'operator-evidence-unverified';readonly executionAuthorized:false;
}
function freeze<T>(x:T):T{if(x&&typeof x==='object'){for(const v of Object.values(x))freeze(v);Object.freeze(x);}return x;}
/** Worst-case input uses the entire approved provider context ceiling, not a
 * guessed tokenizer ratio. Price/cap claims require independent evidence;
 * neither a successful preview nor this estimate authorizes spending. */
export function preparePilotInference(value:unknown,now:Date):PilotInferencePlan{
 const p=budgetSchema.parse(value),price=p.modelPrice,t=now.getTime();
 if(!Number.isFinite(t)||Date.parse(price.observedAt)>t||t-Date.parse(price.observedAt)>24*60*60_000||
  Date.parse(price.expiresAt)<=t||Date.parse(p.expiresAt)<=t||Date.parse(p.expiresAt)>Date.parse(price.expiresAt)||
  Date.parse(p.expiresAt)>t+15*60_000||Date.parse(p.expiresAt)-t<p.maxWallMs||p.maxOutputTokens>price.maxOutputTokens)return denied();
 const maximum={requests:1,tokens:price.contextTokenLimit+p.maxOutputTokens,costMicroUsd:microCost(price.contextTokenLimit,p.maxOutputTokens,price),wallMs:p.maxWallMs};
 if(maximum.tokens>p.maxTokens||maximum.costMicroUsd>p.maxCostMicroUsd)return denied();
 const modelRequest={model:price.model,messages:[{role:'user' as const,content:FIXED_PILOT_PROMPT}],max_tokens:p.maxOutputTokens,stream:false as const};
 const digest=deliveryDigest('evidence',{mode:'bounded-fixed-development-pilot',policy:p,maximum,modelRequest});
 const plan: PilotInferencePlan=freeze({policy:p,digest,maximum,modelRequest,authority:'operator-evidence-unverified',executionAuthorized:false});
 plans.add(plan);return plan;
}
const reservationSchema=z.strictObject({
 claimDigest:hash,planDigest:hash,deliveryPlanDigest:hash,approvalDigest:hash,ledgerGeneration:amount.min(1),taskId:z.literal('TASK-DI-250'),runId:z.string(),sessionRef:z.string(),attempt:z.literal(1),
 reservationRef:z.string().regex(/^REF-[A-Z0-9_-]{1,63}$/),maximum:z.strictObject({requests:amount,tokens:amount,costMicroUsd:amount,wallMs:amount}),
 // Local caller establishes these prerequisites; flags are assertions, not
 // evidence from a remote envelope. The runtime adapter is not yet enabled.
 ledgerDispatched:z.literal(true),providerEvidenceVerified:z.literal(true),isolatedEngineVerified:z.literal(true),expiresAt:utc
});
export type PilotInferenceReservation=z.infer<typeof reservationSchema>;
const responseSchema=z.object({model:id,choices:z.array(z.object({index:z.literal(0),finish_reason:z.enum(['stop','length']),message:z.object({role:z.literal('assistant'),content:z.string().max(512),tool_calls:z.array(z.unknown()).max(0).optional(),function_call:z.never().optional()})})).length(1),
 usage:z.object({prompt_tokens:amount,completion_tokens:amount,total_tokens:amount,cost:z.number().finite().nonnegative().optional(),opencode:z.object({list_cost:z.number().finite().nonnegative().optional()}).optional()})});
export type PilotInferenceWire=(request:PilotInferencePlan['modelRequest'],signal:AbortSignal)=>Promise<unknown>;
export interface PilotInferenceOutcome {
 readonly planDigest:string;readonly reservationRef:string;readonly status:'candidate-verified'|'candidate-rejected'|'unknown'|'budget-overrun';
 /** This is the exact grammar-checked proposal, not an accepted PR or a
  * claim that an IDE executed tests. Nothing else from the provider escapes. */
 readonly candidate:string|null;readonly observed:Readonly<ObservedAmountsV1>;readonly computedListUpperMicroUsd:number|null;
 readonly providerChargedMicroUsd:number|null;readonly providerReportedListMicroUsd:number|null;
 readonly automaticRetry:false;readonly independentTestRun:false;readonly humanAccepted:false;
}
function dollarsToMicro(value:number|undefined){if(value===undefined)return null;const micro=Math.ceil(value*1_000_000);return Number.isSafeInteger(micro)?micro:null;}
/** Exact tiny grammar, not eval or execution of model-generated text. Its
 * semantics are a+b or b+a; tests still need independent execution in the
 * isolated workspace. Any other syntax (including comments) abstains. */
export function verifyArithmeticCandidate(source:string):string|null{
 if(source.length>512||!/^\s*export\s+function\s+sum\s*\(\s*a\s*,\s*b\s*\)\s*\{\s*return[ \t]+(?:a\s*\+\s*b|b\s*\+\s*a)\s*;?\s*\}\s*$/u.test(source))return null;
 // ASCII only: no bidi/zero-width, escapes or unexpected Unicode whitespace.
 return [...source].every(c=>{const code=c.charCodeAt(0);return code===9||code===10||code===13||code>=32&&code<=126;})?source:null;
}
const usedPlans=new WeakSet<object>();
const wirePermits=new WeakSet<object>();
const sentPlans=new WeakSet<object>();
/** Adapter boundary. reserve must be the authoritative local supervisor's
 * atomic journal/ledger dispatch, not caller text. A reservation is retained
 * on unknown; callers must not settle or re-arm based on this report alone.
 * One in-memory claim also prevents concurrent calls for the same draft. */
export async function pilotInferenceOnce(plan:PilotInferencePlan,dependencies:{clock:()=>Date;reserve:(p:PilotInferencePlan)=>Promise<PilotInferenceReservation>;verifyClaim:(p:PilotInferencePlan,reservation:PilotInferenceReservation)=>Promise<void>;wire:PilotInferenceWire;signal?:AbortSignal}):Promise<PilotInferenceOutcome>{
 if(!plans.has(plan)||usedPlans.has(plan)||dependencies.signal?.aborted)return denied();
 const now=dependencies.clock(),start=now.getTime();if(!Number.isFinite(start)||start+plan.maximum.wallMs>Date.parse(plan.policy.expiresAt)||start+plan.maximum.wallMs>Date.parse(plan.policy.modelPrice.expiresAt))return denied();
 usedPlans.add(plan); // Even a failed or uncertain reservation is never silently repeated.
 const r=reservationSchema.parse(await dependencies.reserve(plan)),p=plan.policy;
 const matches=r.planDigest===plan.digest&&r.deliveryPlanDigest===p.deliveryPlanDigest&&r.approvalDigest===p.approvalDigest&&r.taskId===p.taskId&&r.runId===p.runId&&r.sessionRef===p.sessionRef&&
  canonicalDeliveryJson(r.maximum)===canonicalDeliveryJson(plan.maximum)&&Date.parse(r.expiresAt)<=Date.parse(p.expiresAt)&&Date.parse(r.expiresAt)-dependencies.clock().getTime()>=1000;
 if(!matches||dependencies.signal?.aborted)return denied();
 // Recheck the protected claim/current plan immediately before provider I/O.
 // A revocation after POST cannot prove that the provider stopped.
 await dependencies.verifyClaim(plan,r);
 const elapsed=()=>Math.max(0,dependencies.clock().getTime()-start);
 const outcome=(status:PilotInferenceOutcome['status'],candidate:string|null,observed:ObservedAmountsV1,upper:number|null,charge:number|null,list:number|null):PilotInferenceOutcome=>
  freeze({planDigest:plan.digest,reservationRef:r.reservationRef,status,candidate,observed,computedListUpperMicroUsd:upper,providerChargedMicroUsd:charge,providerReportedListMicroUsd:list,automaticRetry:false,independentTestRun:false,humanAccepted:false});
 try{
  const remaining=Math.floor(Math.min(plan.maximum.wallMs-elapsed(),Date.parse(r.expiresAt)-dependencies.clock().getTime()));
  if(remaining<=0||dependencies.signal?.aborted)return outcome('unknown',null,{requests:0,tokens:null,costMicroUsd:null,wallMs:null},null,null,null);
  const deadline=AbortSignal.timeout(remaining),signal=dependencies.signal?AbortSignal.any([deadline,dependencies.signal]):deadline;
  // Exactly one call. No retry. Cancellation of local I/O is not remote stop proof.
  wirePermits.add(plan);
  let response:unknown;let onAbort=()=>{};
  try{
   const cancelled=new Promise<never>((_resolve,reject)=>{onAbort=()=>reject(new Error('Pilot request stopped or uncertain'));signal.addEventListener('abort',onAbort,{once:true});if(signal.aborted)onAbort();});
   response=await Promise.race([dependencies.wire(plan.modelRequest,signal),cancelled]);
  }finally{signal.removeEventListener('abort',onAbort);wirePermits.delete(plan);}
  if(signal.aborted)return outcome('unknown',null,{requests:null,tokens:null,costMicroUsd:null,wallMs:null},null,null,null);
  const result=responseSchema.parse(response),u=result.usage;
  if(result.model!==p.modelPrice.model||u.total_tokens!==u.prompt_tokens+u.completion_tokens||!Number.isSafeInteger(u.total_tokens))return denied();
  const upper=microCost(u.prompt_tokens,u.completion_tokens,p.modelPrice),charge=dollarsToMicro(u.cost),list=dollarsToMicro(u.opencode?.list_cost),wall=elapsed();
  if(!Number.isSafeInteger(wall))return denied();
  const observed={requests:1,tokens:u.total_tokens,costMicroUsd:charge,wallMs:wall};
  const over=u.prompt_tokens>p.modelPrice.contextTokenLimit||u.completion_tokens>p.maxOutputTokens||u.total_tokens>plan.maximum.tokens||upper>plan.maximum.costMicroUsd||
   (charge!==null&&charge>plan.maximum.costMicroUsd)||(list!==null&&list>plan.maximum.costMicroUsd)||wall>plan.maximum.wallMs;
  if(over)return outcome('budget-overrun',null,observed,upper,charge,list);
  const source=result.choices[0].finish_reason==='stop'?verifyArithmeticCandidate(result.choices[0].message.content):null;
  return outcome(source!==null?'candidate-verified':'candidate-rejected',source,observed,upper,charge,list);
 }catch{return outcome('unknown',null,{requests:null,tokens:null,costMicroUsd:null,wallMs:null},null,null,null);}
}


// Official OpenCode Go Chat Completions gateway; never forward a URL, key,
// arbitrary request options, raw IDE context, or tools from the agent. This
// wire is an inert constructor until called by a locally authorized broker.
const GO_ENDPOINT='https://opencode.ai/inference/go/openai/v1/chat/completions';
const MAX_RESPONSE_BYTES=16*1024;
function strictProviderJson(raw:Uint8Array):unknown{
 if(raw.length===0||raw.length>MAX_RESPONSE_BYTES)return denied();
 const text=new TextDecoder('utf-8',{fatal:true}).decode(raw),value=JSON.parse(text) as unknown;
 // JSON.parse permits duplicate keys. Reject ambiguity using a token scan
 // after parsing the grammar; decimals are allowed for provider USD fields.
 const tokens=text.match(/"(?:[^"\\]|\\.)*"|[{}[\]:,]|true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)??[];
 const stack:Array<Set<string>|null>=[];
 for(let i=0;i<tokens.length;i++){
  const t=tokens[i];if(t==='{')stack.push(new Set());else if(t==='[')stack.push(null);else if(t==='}'||t===']')stack.pop();
  else if(t.startsWith('"')&&tokens[i+1]===':'){const keys=stack.at(-1),key=JSON.parse(t) as string;if(!keys||keys.has(key)||['__proto__','constructor','prototype'].includes(key))return denied();keys.add(key);}
  if(stack.length>32)return denied();
 }
 return value;
}
export function createOpenCodeGoPilotWire(plan:PilotInferencePlan,localKey:Uint8Array,fetcher:typeof fetch):PilotInferenceWire{
 if(!plans.has(plan)||localKey.length<1||localKey.length>4096)return denied();
 // Caller reads only an explicitly scoped inference credential from a local
 // private store. No credential discovery, propagation to engine or logging.
 const credential=new TextDecoder('utf-8',{fatal:true}).decode(localKey);
 if(!/^[A-Za-z0-9._-]{1,4096}$/.test(credential))return denied();
 const session='ses_'+createHash('sha256').update('di-pilot-session-v1\0'+plan.policy.sessionRef).digest('hex');
 let sent=false;
 return async(request,signal)=>{
  if(sent||sentPlans.has(plan)||!wirePermits.has(plan)||signal.aborted||canonicalDeliveryJson(request)!==canonicalDeliveryJson(plan.modelRequest))return denied();
  sent=true;sentPlans.add(plan); // uncertain POST is terminal, no retry or fallback model
  const response=await fetcher(GO_ENDPOINT,{method:'POST',redirect:'error',signal,headers:{authorization:'Bearer '+credential,'content-type':'application/json',accept:'application/json','x-opencode-session':session},body:JSON.stringify(plan.modelRequest)});
  if(!response.ok||!response.body||!response.headers.get('content-type')?.startsWith('application/json')){await response.body?.cancel();return denied();}
  const reader=response.body.getReader(),chunks:Uint8Array[]=[];let total=0;
  try{while(true){const item=await reader.read();if(item.done)break;total+=item.value.length;if(total>MAX_RESPONSE_BYTES){await reader.cancel();return denied();}chunks.push(item.value);}}
  finally{reader.releaseLock();}
  return strictProviderJson(Buffer.concat(chunks));
 };
}
