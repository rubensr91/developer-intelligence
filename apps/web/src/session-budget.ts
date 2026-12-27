import { classifyBudget, type BudgetDimension } from '../../api/src/delivery/budget-thresholds';
import { isDimension } from './task-usage';
import type { AgentFeed, AgentRow } from './agent-console.component';

type Stream=NonNullable<AgentRow['usage']>[number];
type State='current'|'stale'|'unknown'|'fixture'|'no-usage';
export function sessionUsageState(row:AgentRow,feed:AgentFeed|null):State{
  if(row.mode==='fixture')return 'fixture';
  const src=feed?.sources.find(s=>s.instanceId===row.instanceId);
  if(!feed||!src||src.mode!==row.mode||src.adapter!==row.adapter||src.version!==row.adapterVersion||src.status==='unknown'||
    row.effectiveState==='unknown'||!src.observedAt)return 'unknown';
  const now=Date.parse(feed.checkedAt),sourceAt=Date.parse(src.observedAt),heartbeat=Date.parse(row.heartbeatAt);
  if(![now,sourceAt,heartbeat].every(Number.isFinite)||heartbeat>sourceAt||sourceAt>now)return 'unknown';
  // The registry deliberately keeps terminal states for history, even when a
  // selected session was omitted. Partial source coverage cannot distinguish
  // those terminal rows from observed terminal rows; never issue a current alert.
  if(src.coverage?.unavailable&&(row.effectiveState==='stopped'||row.effectiveState==='failed'))return 'stale';
  if(src.status==='stale'||row.effectiveState==='stale'||now-sourceAt>120000||now-heartbeat>120000)return 'stale';
  return row.usage?.length?'current':'no-usage';
}
export const sessionUsageLabels:Readonly<Record<State,string>>={
  current:'Consumo de la sesión observado; cobertura no certificada.',
  stale:'Última observación caducada; presupuesto actual no evaluado.',
  unknown:'Conexión u observación desconocida; presupuesto actual no evaluado.',
  fixture:'Simulación: los valores no son consumo real; no se guardan presupuestos.',
  'no-usage':'Consumo de sesión no observado; presupuesto actual no evaluado.'
};
// The direct v2.6.6 observer publishes input + non-reasoning output only.
// It is not a normalized total, and its unknown legacy semantics must never
// drive a token or monetary budget (including previously stored preferences).
export function isLegacyOpenCodeSubtotal(stream:Stream){return stream.id==='opencode-input-output'&&!stream.cacheBreakdown;}
export function sessionMetric(stream:Stream,dimension:BudgetDimension){
  return dimension==='totalTokens'?stream.tokens:({estimatedCost:stream.estimatedCostUsd,listPrice:stream.listPriceUsd,
    balanceCharge:stream.balanceChargeUsd,allowanceConsumption:stream.allowanceConsumptionUsd})[dimension];
}
export function sessionThreshold(stream:Stream,dimension:BudgetDimension,limit:number){
  if(isLegacyOpenCodeSubtotal(stream))return {status:'unknown',reason:'unverified-total'} as const;
  const metric=sessionMetric(stream,dimension);
  return classifyBudget({knownSubtotal:metric.knownSubtotal,observedValue:metric.missingObservations===0?metric.knownSubtotal:null},{dimension,limit});
}
export type SessionBudgetKey={mode:'external';instanceId:string;sessionId:string;adapter:string;adapterVersion:string;streamId:string;dimension:BudgetDimension};
export type SessionBudget=SessionBudgetKey&{limit:number};
export const sessionStorageKey='di.session-budgets.v1';
export const sessionBudgetKey=(k:SessionBudgetKey)=>JSON.stringify([k.mode,k.instanceId,k.sessionId,k.adapter,k.adapterVersion,k.streamId,k.dimension]);
const obj=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const id=(v:unknown,prefix:string)=>typeof v==='string'&&new RegExp('^'+prefix+'-[A-Z0-9][A-Z0-9_-]{0,62}$').test(v);
const label=(v:unknown)=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(v);
function validBudget(v:unknown):v is SessionBudget{
  return obj(v)&&Object.keys(v).length===8&&v.mode==='external'&&id(v.instanceId,'INSTANCE')&&id(v.sessionId,'SESSION')&&
    label(v.adapter)&&label(v.adapterVersion)&&label(v.streamId)&&isDimension(v.dimension)&&typeof v.limit==='number'&&Number.isSafeInteger(v.limit)&&v.limit>0;
}
export function parseSessionBudgets(raw:string|null):SessionBudget[]{
  if(raw===null)return [];
  if(raw.length>24_000)throw Error('Invalid local session budgets');
  const v:unknown=JSON.parse(raw);
  if(!obj(v)||Object.keys(v).length!==2||v.schemaVersion!==1||!Array.isArray(v.entries)||v.entries.length>32||
    !v.entries.every(validBudget)||new Set(v.entries.map(sessionBudgetKey)).size!==v.entries.length)throw Error('Invalid local session budgets');
  return v.entries;
}
export function updateSessionBudget(entries:SessionBudget[],key:SessionBudgetKey,limit:number|null):SessionBudget[]{
  const next=entries.filter(b=>sessionBudgetKey(b)!==sessionBudgetKey(key));
  if(limit!==null){const entry={...key,limit};if(!validBudget(entry)||next.length>=32)throw Error('Invalid session budget');next.push(entry);}
  return next;
}
export function sessionSelection(row:AgentRow,stream:Stream,dimension:BudgetDimension):SessionBudgetKey|null{
  if(isLegacyOpenCodeSubtotal(stream))return null;
  const {mode,instanceId,sessionId,adapter,adapterVersion}=row;
  const entry={mode,instanceId,sessionId,adapter,adapterVersion,streamId:stream.id,dimension,limit:1};
  if(!validBudget(entry))return null;
  return {mode:entry.mode,instanceId,sessionId,adapter,adapterVersion,streamId:stream.id,dimension};
}
