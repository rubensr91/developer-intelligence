import { z } from 'zod';
import { EngineCapabilitiesV1Schema, RunReceiptV1Schema } from './contracts';
import { decodeDeliveryJson,deliveryDigest,verifyPlanBundle,type VerifiedPlanBundleV1 } from './snapshots';

const id=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/);
const version=z.string().regex(/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]{1,20})?$/);
const utc=z.string().refine(x=>Number.isFinite(Date.parse(x))&&new Date(Date.parse(x)).toISOString()===x);
const identities=z.strictObject({adapterId:z.string().regex(/^ADAPTER-[A-Z0-9_-]{1,62}$/),adapterVersion:version,
  declaredName:id,declaredVersion:version,launchArtifactDigest:z.string().regex(/^[a-f0-9]{64}$/)});
const capabilities=z.strictObject({loadSession:z.boolean().optional(),promptCapabilities:z.strictObject({
  image:z.boolean().optional(),audio:z.boolean().optional(),embeddedContext:z.boolean().optional()}).optional(),
  mcpCapabilities:z.strictObject({http:z.boolean().optional(),sse:z.boolean().optional()}).optional()});
const initializeResult=z.strictObject({jsonrpc:z.literal('2.0'),id:z.literal(1),result:z.strictObject({
  protocolVersion:z.number().int().min(1),agentInfo:z.strictObject({name:id,version,title:z.string().max(80).optional()}),
  agentCapabilities:capabilities.optional(),authMethods:z.array(z.unknown()).max(32)})});
const newSessionResult=z.strictObject({jsonrpc:z.literal('2.0'),id:z.literal(2),result:z.strictObject({sessionId:id})});
const invalid=():never=>{throw new Error('Invalid offline ACP fixture');};
const encode=(value:unknown)=>Buffer.from(JSON.stringify(value),'utf8');
// This is deliberately a closed ACP v1 fixture subset, not a general client.
// Nothing here opens a pipe, process, file, socket or HOME. No session/prompt,
// transport fallback, authentication, terminal, permission or filesystem tool.
export const mockInitializeRequest=()=>({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:1,
  clientInfo:{name:'di-offline-fixture',version:'1.0.0'},clientCapabilities:{fs:{readTextFile:false,writeTextFile:false},terminal:false}}});
export const mockNewSessionRequest=()=>({jsonrpc:'2.0',id:2,method:'session/new',params:{cwd:'/fixture-only',mcpServers:[]}});
export function assessMockHandshake(selectionInput:unknown,responseBytes:Uint8Array,sessionBytes?:Uint8Array){
  const selection=identities.parse(selectionInput);
  const deny=(reason:string)=>({go:false,fixtureGo:false,reason,realIntegration:'pending-authorization',manualAvailable:true,
    trustedProcessIdentity:false,realClientLaunched:false,modelCalls:0,credentialsAccessed:false,declaredCapabilities:null,selection});
  let response:unknown;
  try{response=decodeDeliveryJson(responseBytes);}catch{return deny('invalid-json');}
  const parsed=initializeResult.safeParse(response);
  if(!parsed.success)return deny('unsupported-response-shape');
  const r=parsed.data.result;
  if(r.protocolVersion!==1)return deny('unsupported-version-no-fallback');
  if(r.agentInfo.name!==selection.declaredName||r.agentInfo.version!==selection.declaredVersion)return deny('declared-identity-mismatch');
  if(r.authMethods.length)return deny('authentication-not-authorized');
  // ACP advertises features; no claim proves OS isolation, identity, quota
  // enforcement or capability to execute within the DI plan.
  const declared={loadSession:r.agentCapabilities?.loadSession??false,promptImage:r.agentCapabilities?.promptCapabilities?.image??false,
    promptAudio:r.agentCapabilities?.promptCapabilities?.audio??false,mcpHttp:r.agentCapabilities?.mcpCapabilities?.http??false};
  let session:unknown;
  try{session=sessionBytes?decodeDeliveryJson(sessionBytes):null;}catch{return deny('invalid-session-response');}
  if(!newSessionResult.safeParse(session).success)return deny('session-not-correlated');
  return {...deny('client-identity-and-isolation-not-proven'),fixtureGo:true,declaredCapabilities:declared};
}
export function mockAcpFixture(bundleInput:VerifiedPlanBundleV1,runId:string,attempt:number,atInput:string){
  const b=verifyPlanBundle(bundleInput.specification,bundleInput.policy,bundleInput.plan),p=b.plan,at=utc.parse(atInput);
  const selection={adapterId:'ADAPTER-ACP-FIXTURE',adapterVersion:'1.0.0',declaredName:'fixture-agent',declaredVersion:'1.0.0',
    launchArtifactDigest:deliveryDigest('evidence',{fixture:'in-memory-acp-v1'})};
  const init=mockInitializeRequest(),sessionRequest=mockNewSessionRequest();
  const response={jsonrpc:'2.0',id:init.id,result:{protocolVersion:1,agentInfo:{name:selection.declaredName,version:selection.declaredVersion},
    agentCapabilities:{loadSession:false,promptCapabilities:{image:false}},authMethods:[]}};
  const session={jsonrpc:'2.0',id:sessionRequest.id,result:{sessionId:'fixture-session'}};
  const result=assessMockHandshake(selection,encode(response),encode(session));
  if(!result.fixtureGo)return invalid();
  const cancel={jsonrpc:'2.0',method:'session/cancel',params:{sessionId:session.result.sessionId}};
  const engine=EngineCapabilitiesV1Schema.parse({schemaVersion:1,adapterId:selection.adapterId,adapterVersion:selection.adapterVersion,
    engineVersion:selection.declaredVersion,configState:'unconfigured',capabilities:
      ['manual-plan','execution','isolation','evidence','telemetry','cancellation','concurrency','budget-enforcement'].map(id=>({
        id,declared:'unknown',probed:'not-run',enforced:'not-verified',observedAt:null,proofRef:null})),
    limitations:['Fixture protocol only; no real client or enforcement.']});
  const receipt=RunReceiptV1Schema.parse({schemaVersion:1,taskId:p.taskId,projectId:p.projectId,specDigest:p.specDigest,planDigest:p.planDigest,
    policyDigest:p.policy.digest,base:p.base,runId,attempt,adapterId:selection.adapterId,adapterVersion:selection.adapterVersion,profileId:p.profileId,
    candidate:null,startedAt:at,finishedAt:null,status:'unknown',evidenceIds:[],metricsRefs:[]});
  return {fixtureOnly:true,selection,trace:[init,response,sessionRequest,session,cancel],result,engine,
    receipt:{source:'reported-synthetic',receipt},cancelState:'unknown',terminationVerified:false,
    fallback:null,realEngineApproved:false};
}
