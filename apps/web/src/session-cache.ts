import type { CacheUsage,CacheTokens } from '../../api/src/delivery/cache-efficiency-math';
import type { AgentFeed,AgentRow } from './agent-console.component';
import { sessionUsageState } from './session-budget';

export type SessionCacheBreakdown={kind:'actor-bound-usage-v1';asOf:string;aggregate:CacheUsage;models:{model:string;usage:CacheUsage}[];omittedModels:number};
export const cacheFields:Readonly<Record<keyof CacheTokens,string>>={
  uncachedInput:'Entrada no cacheada',cacheRead:'Lectura de caché',cacheWrite:'Escritura de caché',
  outputIncludingReasoning:'Salida (incluye razonamiento)',reasoningIncludedInOutput:'Razonamiento (incluido en salida)'
};
const obj=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const count=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0;
const date=(v:unknown):v is string=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const modelLabel=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}(?:\/[A-Za-z0-9][A-Za-z0-9._:-]{0,63})?$/.test(v);
function metric(v:unknown,observations:number){
  return obj(v)&&Object.keys(v).length===4&&count(v.knownObservations)&&count(v.missingObservations)&&
    v.knownObservations+v.missingObservations===observations&&
    (v.knownSubtotal===null||count(v.knownSubtotal)&&v.knownObservations>0)&&
    (v.missingObservations!==0?v.observedValue===null:v.observedValue===v.knownSubtotal);
}
function usage(v:unknown):v is CacheUsage{
  if(!obj(v)||Object.keys(v).length!==2||!count(v.observations)||v.observations>1_000_000||!obj(v.tokens)||Object.keys(v.tokens).length!==5)return false;
  const tokens=v.tokens,observations=v.observations;
  return Object.keys(cacheFields).every(k=>metric(tokens[k],observations));
}
function model(v:unknown):v is SessionCacheBreakdown['models'][number]{
  return obj(v)&&Object.keys(v).length===2&&modelLabel(v.model)&&usage(v.usage);
}
export function validSessionCache(v:unknown):v is SessionCacheBreakdown{
  return obj(v)&&Object.keys(v).length===5&&v.kind==='actor-bound-usage-v1'&&date(v.asOf)&&usage(v.aggregate)&&
    Array.isArray(v.models)&&v.models.length<=4&&v.models.every(model)&&new Set(v.models.map(m=>m.model)).size===v.models.length&&
    count(v.omittedModels)&&v.models.length+v.omittedModels<=256&&v.models.reduce((n,m)=>n+m.usage.observations,0)<=v.aggregate.observations;
}
export function sessionCacheState(row:AgentRow,feed:AgentFeed|null,cache:SessionCacheBreakdown|undefined){
  const session=sessionUsageState(row,feed);
  if(session!=='current')return session;
  if(!cache||!row.binding)return 'no-breakdown' as const;
  const now=Date.parse(feed!.checkedAt),at=Date.parse(cache.asOf);
  if(!Number.isFinite(at)||at>now||at>Date.parse(row.heartbeatAt))return 'unknown' as const;
  if(now-at>120_000)return 'stale' as const;
  return 'current' as const;
}
