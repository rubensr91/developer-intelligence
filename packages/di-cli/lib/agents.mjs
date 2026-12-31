import { probeLocalProjection } from './status.mjs';
const states=['active','idle','waiting-for-human','paused','stop-requested','stopped','failed','unknown','stale'];
const object=v=>!!v&&typeof v==='object'&&!Array.isArray(v);
const keys=(v,k)=>object(v)&&Object.keys(v).sort().join('|')===k.split(' ').sort().join('|');
const count=(v,max=1024)=>Number.isInteger(v)&&v>=0&&v<=max;
const iso=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(Date.parse(v)).toISOString()===v;
const label=v=>v===null||typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(v);
const model=v=>v===null||typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}(?:\/[A-Za-z0-9][A-Za-z0-9._:-]{0,63})?$/.test(v);
const title=v=>v===null||typeof v==='string'&&Array.from(v).length>=1&&Array.from(v).length<=160&&v.normalize('NFC').replace(/\s+/g,' ').trim()===v&&!/[\x00-\x1f\x7f-\x9f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\uD800-\uDFFF]/u.test(v);
const workspace=v=>v===null||keys(v,'folder name version')&&(v.folder===null||typeof v.folder==='string'&&/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,95}$/u.test(v.folder))&&
  (v.name===null||typeof v.name==='string'&&v.name.length<=128&&/^(?:@[a-z\d][a-z\d._-]*\/)?[a-z\d][a-z\d._-]*$/i.test(v.name))&&
  (v.version===null||typeof v.version==='string'&&v.version.length<=80&&/^\d+\.\d+\.\d+(?:-[a-z\d.-]+)?(?:\+[a-z\d.-]+)?$/i.test(v.version));
const unavailable=status=>({status,agents:null,identityVerified:false});
export function projectLocalAgents(b,now=Date.now()){
  if(!keys(b,'schemaVersion readOnly executionAuthorized identityVerified capacityVerified status checkedAt registry')||b.schemaVersion!==1||b.readOnly!==true||b.executionAuthorized!==false||b.identityVerified!==false||b.capacityVerified!==false)return unavailable('unexpected-response');
  if(b.status==='remote-disabled')return b.checkedAt===null&&b.registry===null?{status:'reported-local',agents:b,identityVerified:false}:unavailable('unexpected-response');
  if(b.status!=='local'||!iso(b.checkedAt)||Date.parse(b.checkedAt)>now||now-Date.parse(b.checkedAt)>120000)return unavailable('unexpected-response');
  const r=b.registry;
  if(!keys(r,'status external fixture items')||!['ok','partial','unavailable','not-configured'].includes(r.status)||!Array.isArray(r.items)||r.items.length>16)return unavailable('unexpected-response');
  for(const mode of ['external','fixture']){const c=r[mode];if(!keys(c,'total omitted')||!count(c.total)||!count(c.omitted)||c.omitted+r.items.filter(x=>x?.mode===mode).length!==c.total)return unavailable('unexpected-response');}
  if(r.items.length!==Math.min(r.external.total+r.fixture.total,16)||r.status==='not-configured'&&(r.external.total!==0||r.fixture.total!==0))return unavailable('unexpected-response');
  const refs=new Set();for(const x of r.items){
    if(!keys(x,'ref mode adapter state heartbeatAt role model title workspace')||typeof x.ref!=='string'||!/^[a-f0-9]{20}$/.test(x.ref)||refs.has(x.ref)||!['external','fixture'].includes(x.mode)||!label(x.adapter)||!states.includes(x.state)||!iso(x.heartbeatAt)||Date.parse(x.heartbeatAt)>Date.parse(b.checkedAt)||
      !['unknown','stale','stopped','failed'].includes(x.state)&&now-Date.parse(x.heartbeatAt)>120000||!label(x.role)||!model(x.model)||!title(x.title)||!workspace(x.workspace))return unavailable('unexpected-response');
    refs.add(x.ref);
  }
  return {status:'reported-local',agents:b,identityVerified:false};
}
export function probeLocalAgents(target,transport){return probeLocalProjection(target,'agents',projectLocalAgents,unavailable,transport);}
export async function collectLocalAgents(probe=probeLocalAgents){
  const [api,proxy]=await Promise.all([probe('api'),probe('proxy')]);
  const n=[api,proxy].filter(x=>x.status==='reported-local').length;
  return {mode:'read-only-local-agents',status:n===2?'reported-local':n===1?'partial':'unavailable',api,proxy,identityVerified:false,capacityVerified:false,executionAuthorized:false,externalNetworkUsed:false,modelCalls:0};
}
