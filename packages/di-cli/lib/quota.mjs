import { probeLocalProjection } from './status.mjs';

const providers=['opencode-go','openai-codex'];
const states=['fresh-complete','fresh-partial','unavailable','stale','conflict'];
const levels=['normal','warning','checkpoint','exhausted','unknown'];
const advice=['observe','watch','checkpoint-before-new-work','wait-for-confirmed-reset','refresh-required','authentication-required','access-unavailable','wait-before-recheck','provider-blocked','insufficient-evidence'];
const kinds=['rolling','weekly','monthly','primary','secondary'];
const ranks={unknown:-1,normal:0,warning:1,checkpoint:2,exhausted:3};
const pollStates=['unknown','operator-required','in-flight','cooldown','ready'];
const object=v=>!!v&&typeof v==='object'&&!Array.isArray(v);
const keys=(v,k)=>object(v)&&Object.keys(v).sort().join('|')===k.split(' ').sort().join('|');
const count=(v,max)=>Number.isInteger(v)&&v>=0&&v<=max;
const iso=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(Date.parse(v)).toISOString()===v;
const dateOrNull=v=>v===null||iso(v);
const boolOrNull=v=>v===null||typeof v==='boolean';
const unavailable=status=>({status,quota:null,identityVerified:false});
const ref=(v,n)=>typeof v==='string'&&v.length===n&&/^[0-9a-f]+$/.test(v);
/** Validate only the bounded projection already exposed by the UI. Never
 * infer budget, provider identity, aggregate usage or remaining tokens. */
export function projectLocalQuota(body,now=Date.now()){
  if(!keys(body,'schemaVersion readOnly executionAuthorized capacityVerified networkUsed trust status checkedAt total omitted items')||
    body.schemaVersion!==1||body.readOnly!==true||body.executionAuthorized!==false||body.capacityVerified!==false||body.networkUsed!==false||body.trust!=='local-reported-unverified'||
    !['ok','not-configured','remote-disabled','unavailable'].includes(body.status)||!iso(body.checkedAt)||Date.parse(body.checkedAt)>now||now-Date.parse(body.checkedAt)>120000||
    !count(body.total,32)||!count(body.omitted,32)||!Array.isArray(body.items)||body.items.length>8||body.items.length+body.omitted!==body.total||body.items.length!==Math.min(body.total,8))return unavailable('unexpected-response');
  if(body.status!=='ok'&&(body.total!==0||body.items.length!==0))return unavailable('unexpected-response');
  const checked=Date.parse(body.checkedAt),seen=new Set();
  for(const p of body.items){
    if(!keys(p,'provider poolRef observedAt state level advice operatorRequired providerBlocked nextPollAt retryAt pollState windowCount omittedWindows windows')||
      !providers.includes(p.provider)||!ref(p.poolRef,16)||seen.has(p.poolRef)||!iso(p.observedAt)||Date.parse(p.observedAt)>checked||!states.includes(p.state)||!levels.includes(p.level)||!advice.includes(p.advice)||
      typeof p.operatorRequired!=='boolean'||!boolOrNull(p.providerBlocked)||!dateOrNull(p.nextPollAt)||!dateOrNull(p.retryAt)||!(p.pollState===null||pollStates.includes(p.pollState))||
      !count(p.windowCount,32)||!count(p.omittedWindows,32)||!Array.isArray(p.windows)||p.windows.length>6||p.windows.length+p.omittedWindows!==p.windowCount)return unavailable('unexpected-response');
    seen.add(p.poolRef);
    const fresh=p.state==='fresh-complete'||p.state==='fresh-partial';
    if(fresh&&(now-Date.parse(p.observedAt)>120000||p.windows.length!==Math.min(p.windowCount,6)||p.state==='fresh-complete'&&p.windows.length===0)||
      !fresh&&(p.windows.length!==0||p.level!=='unknown'||p.providerBlocked!==null))return unavailable('unexpected-response');
    const refs=new Set();
    for(const w of p.windows){
      if(!keys(w,'bucketRef kind usedPercent resetsAt serverLimited')||!ref(w.bucketRef,12)||!kinds.includes(w.kind)||refs.has(w.bucketRef+':'+w.kind)||!count(w.usedPercent,100)||!dateOrNull(w.resetsAt)||!boolOrNull(w.serverLimited))return unavailable('unexpected-response');
      const expected=w.serverLimited===true||w.usedPercent===100?'exhausted':w.usedPercent>=90?'checkpoint':w.usedPercent>=70?'warning':'normal';
      if(ranks[p.level]<ranks[expected]||w.resetsAt!==null&&Date.parse(w.resetsAt)<=now||
        (p.provider==='opencode-go'? !['rolling','weekly','monthly'].includes(w.kind): !['primary','secondary'].includes(w.kind)))return unavailable('unexpected-response');
      refs.add(w.bucketRef+':'+w.kind);
    }
  }
  // Reuse fields only after exact validation; no raw response or claim of
  // authentication. Keep direct/proxy observations separate.
  return {status:'reported-local',quota:body,identityVerified:false};
}
export function probeLocalQuota(target,transport){return probeLocalProjection(target,'quota',projectLocalQuota,unavailable,transport);}
export async function collectLocalQuota(probe=probeLocalQuota){
  const [api,proxy]=await Promise.all([probe('api'),probe('proxy')]);
  const n=[api,proxy].filter(x=>x.status==='reported-local').length;
  return {mode:'read-only-local-quota',status:n===2?'reported-local':n===1?'partial':'unavailable',api,proxy,identityVerified:false,capacityVerified:false,executionAuthorized:false,externalNetworkUsed:false,modelCalls:0};
}
