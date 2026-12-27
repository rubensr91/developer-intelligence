import { createHash } from 'node:crypto';
import { z } from 'zod';
import { agentBindingSchema, agentManifestSchema, openAgentRegistryRoot, readAgentRegistryFile, type AgentRegistry } from './agent-registry';
import { canonicalDeliveryJson } from './snapshots';
import { openAgentRegistryGrant } from '../mcp/agent-registry';
import { agentRegistryView } from '../mcp/agent-registry';

// Read-only metadata exclusively from the preselected external registry. This
// is not a request to an IDE, nor evidence of human/task identity or control.
const ttl=120_000;
const utc=z.string().refine(v=>Number.isFinite(Date.parse(v))&&new Date(Date.parse(v)).toISOString()===v);
const sourceStatus=z.enum(['observed','stale','unknown']);
const count=z.number().int().min(0).max(16);
const rowsCount=z.number().int().min(0).max(16*64);
const state=z.enum(['active','idle','waiting-for-human','paused','stop-requested','stopped','failed','unknown','stale']);
const terminal=(v:string)=>v==='stopped'||v==='failed';
const row=z.strictObject({
  observationRef:z.string().regex(/^OBS-[a-f0-9]{32}$/),state,sourceStatus,sourceObservedAt:utc,
  binding:agentBindingSchema.pick({taskId:true,attempt:true}).nullable(),heartbeatAt:utc,lastActivityAt:utc,
}).refine(v=>v.lastActivityAt<=v.heartbeatAt&&v.heartbeatAt<=v.sourceObservedAt&&
  (terminal(v.state)||(v.sourceStatus==='unknown'?v.state==='unknown':v.sourceStatus!=='stale'||v.state==='stale')));
export const relayAgentObservationReportSchema=z.strictObject({
  schemaVersion:z.literal(1),mode:z.literal('di-agent-observations'),observedAt:utc,
  status:z.enum(['ok','partial','unavailable']),
  sources:z.strictObject({observed:count,stale:count,unknown:count,incomplete:count}),
  items:z.array(row).max(4),knownTotal:rowsCount.nullable(),omittedKnown:rowsCount.nullable(),
  readOnly:z.literal(true),executionAuthorized:z.literal(false),rawDataIncluded:z.literal(false),
}).refine(r=>{
  const s=r.sources,n=s.observed+s.stale+s.unknown;
  if(n>16||s.incomplete>n||new Set(r.items.map(v=>v.observationRef)).size!==r.items.length)return false;
  const expectedStatus=!s.observed||r.knownTotal===null?'unavailable':s.incomplete||s.unknown||s.stale?'partial':'ok';
  if(r.status!==expectedStatus)return false;
  if(r.knownTotal===null?r.omittedKnown!==null||r.items.length!==0:
    r.knownTotal<1||r.knownTotal>n*64||r.items.length!==Math.min(r.knownTotal,4)||r.omittedKnown!==r.knownTotal-r.items.length)return false;
  return r.items.every(v=>{
    const sourceAge=Date.parse(r.observedAt)-Date.parse(v.sourceObservedAt),heartbeatAge=Date.parse(r.observedAt)-Date.parse(v.heartbeatAt);
    if(sourceAge<0||heartbeatAge<0||s[v.sourceStatus]===0)return false;
    if(v.sourceStatus==='observed'&&sourceAge>ttl||v.sourceStatus==='stale'&&sourceAge<=ttl)return false;
    return terminal(v.state)||v.state==='unknown'||v.state==='stale'||v.sourceStatus==='observed'&&heartbeatAge<=ttl;
  });
});
export type RelayAgentObservationReport=z.infer<typeof relayAgentObservationReportSchema>;
const ref=(source:string,session:string)=>'OBS-'+createHash('sha256').update('di-relay-agent-observation-v1\0'+source+'\0'+session).digest('hex').slice(0,32);
export function collectRelayAgentObservations(registry:Pick<AgentRegistry,'snapshot'>):RelayAgentObservationReport{
  const snapshot=registry.snapshot();
  // Read once, retain the same checkedAt and existing #242 sort/freshness
  // projection, then strip local IDs, model, provider metadata, and fixtures.
  const projection=agentRegistryView({snapshot:()=>snapshot},20);
  const external=projection.sources.filter(v=>v.mode==='external');
  const sources={observed:external.filter(v=>v.status==='observed').length,stale:external.filter(v=>v.status==='stale').length,
    unknown:external.filter(v=>v.status==='unknown').length,incomplete:external.filter(v=>v.coverage!==null).length};
  const knownTotal=snapshot.sessions.filter(v=>v.mode==='external').length||null;
  const items=projection.items.filter(v=>v.mode==='external').slice(0,4).map(v=>{
    const source=external.find(s=>s.instanceId===v.instanceId)!;
    return {observationRef:ref(v.instanceId,v.sessionId),state:v.state,sourceStatus:source.status,sourceObservedAt:source.observedAt,
      binding:v.binding?{taskId:v.binding.taskId,attempt:v.binding.attempt}:null,heartbeatAt:v.heartbeatAt,lastActivityAt:v.lastActivityAt};
  });
  const status=!sources.observed||knownTotal===null?'unavailable':sources.stale||sources.unknown||sources.incomplete?'partial':'ok';
  return relayAgentObservationReportSchema.parse({schemaVersion:1,mode:'di-agent-observations',observedAt:snapshot.checkedAt,
    status,sources,items,knownTotal,omittedKnown:knownTotal===null?null:knownTotal-items.length,
    readOnly:true,executionAuthorized:false,rawDataIncluded:false});
}

function unavailable(now:Date):RelayAgentObservationReport {
  return relayAgentObservationReportSchema.parse({schemaVersion:1,mode:'di-agent-observations',observedAt:now.toISOString(),
    status:'unavailable',sources:{observed:0,unknown:0,stale:0,incomplete:0},items:[],knownTotal:null,omittedKnown:null,
    readOnly:true,executionAuthorized:false,rawDataIncluded:false});
}
// Grant pins the exact registry identity and source manifest, separately from
// the diagnostic grant. Changed/removed/aliased manifests disable this grant
// for the life of the worker; no silent expansion by a subsequent request.
export function openRelayAgentObservationGrant(directory:string,clock=()=>new Date()){
  const root=openAgentRegistryRoot(directory);
  const selected=canonicalDeliveryJson(agentManifestSchema.parse(readAgentRegistryFile(root,'registry.json')));
  const registry=openAgentRegistryGrant(directory);
  let revoked=false;
  const check=()=>{
    if(!revoked)try{revoked=canonicalDeliveryJson(agentManifestSchema.parse(readAgentRegistryFile(root,'registry.json')))!==selected;}catch{revoked=true;}
    return !revoked;
  };
  return ()=>{
    if(!check())return unavailable(clock());
    const report=collectRelayAgentObservations(registry);
    return check()?report:unavailable(clock());
  };
}
