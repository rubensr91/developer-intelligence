import { get } from 'node:http';

const targets=Object.freeze({api:3000,proxy:4200});
const endpoints=Object.freeze({health:{path:'/api/agents/health',maxBytes:8192},quota:{path:'/api/agents/quota',maxBytes:32768},metrics:{path:'/api/agents/task-usage-summary',maxBytes:32768},agents:{path:'/api/agents/overview',maxBytes:32768}});
const DEADLINE=2000;
const states=['active','idle','waiting-for-human','paused','stop-requested','stopped','failed','unknown','stale'];
const registryStates=['ok','partial','unavailable','not-configured'];
const historyStates=['not-configured','not-recorded','unavailable','stopped','fresh','stale'];
const object=v=>!!v&&typeof v==='object'&&!Array.isArray(v);
const keys=(v,k)=>object(v)&&Object.keys(v).sort().join('|')===k.split(' ').sort().join('|');
const count=(v,max)=>Number.isInteger(v)&&v>=0&&v<=max;
const iso=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(Date.parse(v)).toISOString()===v;
const recent=(v,now)=>iso(v)&&Date.parse(v)<=now&&now-Date.parse(v)<=120000;
function sessionCounts(v){
  return keys(v,'total byState')&&count(v.total,1024)&&keys(v.byState,states.join(' '))&&states.every(k=>count(v.byState[k],1024))&&states.reduce((n,k)=>n+v.byState[k],0)===v.total;
}
const outcome=(status)=>({status,registry:null,history:null,identityVerified:false});
/** Validate the existing agent-console-health v1 projection, not a server
 * identity or permission proof. No unknown fields or raw body retained. */
export function projectLocalHealth(body,now=Date.now()){
  if(!keys(body,'schemaVersion readOnly executionAuthorized status registry history')||body.schemaVersion!==1||body.readOnly!==true||body.executionAuthorized!==false)return outcome('unexpected-response');
  if(body.status==='remote-disabled')return body.registry===null&&body.history===null?outcome('remote-disabled'):outcome('unexpected-response');
  if(body.status!=='local')return outcome('unexpected-response');
  const r=body.registry,h=body.history;
  if(!keys(r,'status checkedAt sources external fixture')||!registryStates.includes(r.status)||!recent(r.checkedAt,now)||
    !keys(r.sources,'total observed stale unknown')||!Object.values(r.sources).every(v=>count(v,16))||r.sources.total!==r.sources.observed+r.sources.stale+r.sources.unknown||
    !sessionCounts(r.external)||!sessionCounts(r.fixture)||r.external.total+r.fixture.total>r.sources.total*64||
    (r.status==='not-configured'&&(r.sources.total!==0||r.external.total!==0||r.fixture.total!==0)))return outcome('unexpected-response');
  if(!keys(h,'status checkedAt source observedAt messageCount')||!historyStates.includes(h.status)||!recent(h.checkedAt,now)||
    !(h.source===null||['github-provider-observation','synthetic-http-fixture'].includes(h.source))||
    !(h.observedAt===null||iso(h.observedAt)&&Date.parse(h.observedAt)<=Date.parse(h.checkedAt))||
    !(h.messageCount===null||count(h.messageCount,1024))||
    ((h.source===null)!==(h.observedAt===null))||((h.source===null)!==(h.messageCount===null))||
    (['not-configured','not-recorded','unavailable'].includes(h.status)&&h.source!==null)||
    (['fresh','stale'].includes(h.status)&&h.source===null)||
    (h.status==='fresh'&&Date.parse(h.checkedAt)-Date.parse(h.observedAt)>180000))return outcome('unexpected-response');
  // Counts remain separate for fixture and external. No new backend reader,
  // no aggregate across direct/proxy observations.
  return {status:'reported-local',registry:{status:r.status,checkedAt:r.checkedAt,sources:r.sources,external:r.external,fixture:r.fixture},history:{status:h.status,checkedAt:h.checkedAt,source:h.source,observedAt:h.observedAt,messageCount:h.messageCount},identityVerified:false};
}
/** Fixed loopback, bounded total deadline/body, no auth, redirect, DNS or
 * proxy configuration. Test injection is a transport function; the CLI has
 * no host/port/URL options. */
export function probeLocalProjection(target,kind,project,unavailable,transport=get){
  if(!Object.hasOwn(targets,target)||!Object.hasOwn(endpoints,kind))return Promise.resolve(unavailable('unexpected-response'));
  const endpoint=endpoints[kind];
  return new Promise(resolve=>{
    let done=false,request,response;
    const finish=status=>{
      if(done)return;done=true;clearTimeout(timer);resolve(typeof status==='string'?unavailable(status):status);
      if(response&&!response.readableEnded)response.destroy();
      if(request&&!request.destroyed)request.destroy();
    };
    const timer=setTimeout(()=>finish('timeout'),DEADLINE);
    try{
      request=transport({hostname:'127.0.0.1',port:targets[target],path:endpoint.path,method:'GET',agent:false,headers:{accept:'application/json','accept-encoding':'identity'}},res=>{
        response=res;
        if(res.statusCode===401||res.statusCode===403){finish('authentication-required');return;}
        if(res.statusCode!==200||!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(String(res.headers['content-type']??''))||
          (res.headers['content-encoding']&&res.headers['content-encoding']!=='identity')){finish('unexpected-response');return;}
        let size=0;const chunks=[];
        res.on('data',chunk=>{
          if(done)return;
          if(!Buffer.isBuffer(chunk)||chunk.length>endpoint.maxBytes-size){finish('unexpected-response');return;}
          size+=chunk.length;chunks.push(chunk);
        });
        res.on('end',()=>{
          if(done)return;
          try{
            const raw=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,size)).trim();
            const decoded=JSON.parse(raw);
            // Nest's v1 response is compact JSON. This also rejects duplicate
            // keys instead of silently believing the last one.
            if(JSON.stringify(decoded)!==raw){finish('unexpected-response');return;}
            finish(project(decoded));
          }catch{finish('unexpected-response');}
        });
        res.on('error',()=>finish('unreachable'));res.on('aborted',()=>finish('unreachable'));
      });
      request.on('error',()=>finish('unreachable'));
    }catch{finish('unreachable');}
  });
}
export function probeLocalStatus(target,transport=get){
  return probeLocalProjection(target,'health',projectLocalHealth,outcome,transport);
}
export async function collectLocalStatus(probe=probeLocalStatus){
  const [api,proxy]=await Promise.all([probe('api'),probe('proxy')]);
  const observed=[api,proxy].filter(x=>x.status==='reported-local').length;
  return {mode:'read-only-local-status',status:observed===2?'reported-local':observed===1?'partial':'unavailable',api,proxy,
    identityVerified:false,executionAuthorized:false,externalNetworkUsed:false,modelCalls:0};
}
