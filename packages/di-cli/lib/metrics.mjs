import { probeLocalProjection } from './status.mjs';
const object=v=>!!v&&typeof v==='object'&&!Array.isArray(v);
const keys=(v,k)=>object(v)&&Object.keys(v).sort().join('|')===k.split(' ').sort().join('|');
const count=(v,max=Number.MAX_SAFE_INTEGER)=>Number.isSafeInteger(v)&&v>=0&&v<=max;
const iso=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(Date.parse(v)).toISOString()===v;
const dateOrNull=v=>v===null||iso(v);
const finiteMoney=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0&&v<=Number.MAX_SAFE_INTEGER;
const unavailable=status=>({status,metrics:null,identityVerified:false});
function metric(m,observations,valid){
  return keys(m,'knownSubtotal observedValue knownObservations missingObservations')&&
    count(m.knownObservations,observations)&&count(m.missingObservations,observations)&&m.knownObservations+m.missingObservations===observations&&
    (m.knownSubtotal===null||valid(m.knownSubtotal))&&(m.knownObservations!==0||m.knownSubtotal===null)&&
    (m.missingObservations!==0?m.observedValue===null:m.observedValue===m.knownSubtotal);
}
export function projectLocalMetrics(b,now=Date.now()){
  if(!keys(b,'schemaVersion readOnly executionAuthorized attribution crossStreamTotal sourceFreshness coverage checkedAt readAt cached status snapshot')||
    b.schemaVersion!==1||b.readOnly!==true||b.executionAuthorized!==false||b.attribution!=='source-task-only'||b.crossStreamTotal!==null||b.sourceFreshness!=='not-observed'||b.coverage!=='partial'||
    !['ok','not-configured','remote-disabled','unavailable'].includes(b.status)||typeof b.cached!=='boolean'||!iso(b.checkedAt)||Date.parse(b.checkedAt)>now||now-Date.parse(b.checkedAt)>120000||
    !dateOrNull(b.readAt)||b.readAt!==null&&(Date.parse(b.readAt)>Date.parse(b.checkedAt)||Date.parse(b.checkedAt)-Date.parse(b.readAt)>=60000))return unavailable('unexpected-response');
  if(b.status!=='ok')return b.snapshot===null&&(b.status==='unavailable'? b.readAt!==null:b.readAt===null&&!b.cached)?{status:'reported-local',metrics:b,identityVerified:false}:unavailable('unexpected-response');
  const s=b.snapshot;
  if(b.readAt===null||!keys(s,'totalTasks omittedTasks omittedEvents tasks')||!count(s.totalTasks)||!count(s.omittedTasks)||!count(s.omittedEvents)||!Array.isArray(s.tasks)||s.tasks.length!==Math.min(s.totalTasks,8)||s.tasks.length+s.omittedTasks!==s.totalTasks)return unavailable('unexpected-response');
  const ids=new Set();
  for(const t of s.tasks){
    if(!keys(t,'taskId startedAt finishedAt durationMs outcome usageCoverage omittedStreams streams')||typeof t.taskId!=='string'||!/^[a-f0-9]{64}$/.test(t.taskId)||ids.has(t.taskId)||
      !dateOrNull(t.startedAt)||!dateOrNull(t.finishedAt)||t.durationMs!==null&&!count(t.durationMs)||!['completed','failed','blocked','cancelled','unknown'].includes(t.outcome)||!['partial','none'].includes(t.usageCoverage)||
      !count(t.omittedStreams,16)||!Array.isArray(t.streams)||t.streams.length>2)return unavailable('unexpected-response');
    ids.add(t.taskId);const seen=new Set();
    for(const v of t.streams){
      if(!keys(v,'id observations tokens money')||!['native','go'].includes(v.id)||seen.has(v.id)||!count(v.observations)||!metric(v.tokens,v.observations,count)||
        !keys(v.money,'currency estimatedCost listPrice balanceCharge allowanceConsumption')||v.money.currency!=='USD'||
        !['estimatedCost','listPrice','balanceCharge','allowanceConsumption'].every(k=>metric(v.money[k],v.observations,finiteMoney)))return unavailable('unexpected-response');
      seen.add(v.id);
    }
  }
  return {status:'reported-local',metrics:b,identityVerified:false};
}
export function probeLocalMetrics(target,transport){return probeLocalProjection(target,'metrics',projectLocalMetrics,unavailable,transport);}
export async function collectLocalMetrics(probe=probeLocalMetrics){
  const [api,proxy]=await Promise.all([probe('api'),probe('proxy')]);
  const n=[api,proxy].filter(x=>x.status==='reported-local').length;
  return {mode:'read-only-local-metrics',status:n===2?'reported-local':n===1?'partial':'unavailable',api,proxy,identityVerified:false,executionAuthorized:false,externalNetworkUsed:false,modelCalls:0};
}
