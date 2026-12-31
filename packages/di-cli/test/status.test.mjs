import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer,get } from 'node:http';
import { probeLocalStatus,projectLocalHealth,collectLocalStatus } from '../lib/status.mjs';
import { probeLocalQuota,projectLocalQuota,collectLocalQuota } from '../lib/quota.mjs';
import { probeLocalMetrics,projectLocalMetrics,collectLocalMetrics } from '../lib/metrics.mjs';
import { probeLocalAgents,projectLocalAgents,collectLocalAgents } from '../lib/agents.mjs';
import { runCli } from '../lib/cli.mjs';
const date=new Date().toISOString();
const states=['active','idle','waiting-for-human','paused','stop-requested','stopped','failed','unknown','stale'];
const counts=Object.fromEntries(states.map(s=>[s,0]));
const fixture=()=>({schemaVersion:1,readOnly:true,executionAuthorized:false,status:'local',registry:{status:'ok',checkedAt:date,sources:{total:1,observed:1,stale:0,unknown:0},external:{total:1,byState:{...counts,idle:1}},fixture:{total:0,byState:counts}},history:{status:'not-configured',checkedAt:date,source:null,observedAt:null,messageCount:null}});
async function serverFixture(handler,fn,path='/api/agents/health'){
 const server=createServer(handler);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 try{const address=server.address();assert.ok(address&&typeof address!=='string');const proxy=(opts,cb)=>{
   assert.equal(opts.hostname,'127.0.0.1');assert.equal(opts.port,4200);assert.equal(opts.path,path);assert.equal(opts.method,'GET');assert.equal(opts.agent,false);assert.equal(opts.headers.authorization,undefined);
   return get({...opts,port:address.port},cb);
 };await fn(proxy);}finally{await new Promise(resolve=>server.close(resolve));}
}
const send=(res,body,status=200)=>{res.writeHead(status,{'content-type':'application/json; charset=utf-8'});res.end(typeof body==='string'?body:JSON.stringify(body));};
test('real loopback HTTP fixture uses fixed path and no auth, validates sanitized v1 counts',async()=>{
 await serverFixture((_req,res)=>send(res,fixture()),async transport=>{
   const r=await probeLocalStatus('proxy',transport);assert.equal(r.status,'reported-local');
   assert.equal(r.registry.external.byState.idle,1);assert.equal(r.identityVerified,false);
   assert.equal(r.history.messageCount,null);
 });
});
test('auth, redirect, malformed/oversize/duplicate responses never become reported status',async()=>{
 for(const status of [401,403,302,500]){
  let requests=0;
  await serverFixture((_req,res)=>{requests++;res.setHeader('location','http://127.0.0.1:1/');send(res,{error:'private-raw'},status);},async transport=>{
    const r=await probeLocalStatus('proxy',transport);assert.equal(r.status,[401,403].includes(status)?'authentication-required':'unexpected-response');assert.doesNotMatch(JSON.stringify(r),/private-raw/);
  });
  assert.equal(requests,1);
 }
 for(const body of ['x'.repeat(8193),'{"schemaVersion":1,"schemaVersion":1}',JSON.stringify({...fixture(),extra:'private-raw'})])
   await serverFixture((_req,res)=>send(res,body),async transport=>assert.equal((await probeLocalStatus('proxy',transport)).status,'unexpected-response'));
});
test('hard deadline for a hanging body, invalid target does not invoke transport',async()=>{
 await serverFixture((_req,res)=>{res.writeHead(200,{'content-type':'application/json'});res.write('{');},async transport=>assert.equal((await probeLocalStatus('proxy',transport)).status,'timeout'));
 assert.equal((await probeLocalStatus('other',()=>{throw Error('must not call');})).status,'unexpected-response');
});
test('schema mismatch, stale time, inconsistent counts and remote disabled fail closed',()=>{
 const bad=fixture();bad.registry.external.total=0;assert.equal(projectLocalHealth(bad).status,'unexpected-response');
 const old=fixture();old.registry.checkedAt=new Date(Date.now()-120001).toISOString();assert.equal(projectLocalHealth(old).status,'unexpected-response');
 const remote={schemaVersion:1,readOnly:true,executionAuthorized:false,status:'remote-disabled',registry:null,history:null};
 assert.equal(projectLocalHealth(remote).status,'remote-disabled');assert.equal(projectLocalHealth({...remote,registry:fixture().registry}).status,'unexpected-response');
});
test('CLI reports distinct observations, partial or unavailable without authority',async()=>{
 const report=await collectLocalStatus(async target=>target==='api'?projectLocalHealth(fixture()):{status:'unreachable',registry:null,history:null,identityVerified:false});
 assert.equal(report.status,'partial');assert.equal(report.externalNetworkUsed,false);assert.equal(report.identityVerified,false);
 const r=await runCli(['status','--json'],'0.1.0',{statusProbe:async()=>report});
 assert.equal(r.code,0);assert.equal(JSON.parse(r.stdout).result.proxy.status,'unreachable');
 const missing=await collectLocalStatus(async()=>({status:'unreachable',registry:null,history:null,identityVerified:false}));
 const q=await runCli(['status','--json'],'0.1.0',{statusProbe:async()=>missing});
 assert.equal(q.code,1);assert.equal(JSON.parse(q.stdout).result.status,'unavailable');
 assert.equal((await runCli(['status','--execute'],'0.1.0')).code,2);
});

const quotaFixture=()=>({schemaVersion:1,readOnly:true,executionAuthorized:false,capacityVerified:false,networkUsed:false,trust:'local-reported-unverified',status:'ok',checkedAt:date,total:1,omitted:0,items:[{provider:'opencode-go',poolRef:'a'.repeat(16),observedAt:date,state:'fresh-complete',level:'checkpoint',advice:'checkpoint-before-new-work',operatorRequired:false,providerBlocked:null,nextPollAt:null,retryAt:null,pollState:null,windowCount:1,omittedWindows:0,windows:[{bucketRef:'b'.repeat(12),kind:'rolling',usedPercent:92,resetsAt:new Date(Date.parse(date)+3600000).toISOString(),serverLimited:false}]}]});
test('quota read shares sanitized UI projection over fixed local endpoint, never provider access',async()=>{
 await serverFixture((_req,res)=>send(res,quotaFixture()),async transport=>{
  const r=await probeLocalQuota('proxy',transport);assert.equal(r.status,'reported-local');assert.equal(r.quota.items[0].windows[0].usedPercent,92);assert.equal(r.quota.capacityVerified,false);assert.equal(r.identityVerified,false);
 },'/api/agents/quota');
 const stale=quotaFixture();stale.items[0]={...stale.items[0],state:'stale',level:'unknown',windows:[],omittedWindows:1,observedAt:new Date(Date.parse(date)-121000).toISOString()};
 assert.equal(projectLocalQuota(stale).quota.items[0].state,'stale');assert.deepEqual(projectLocalQuota(stale).quota.items[0].windows,[]);
 for(const status of ['not-configured','remote-disabled','unavailable']){const empty={...quotaFixture(),status,total:0,items:[]};assert.equal(projectLocalQuota(empty).quota.status,status);}
 const report=await collectLocalQuota(async target=>target==='api'?projectLocalQuota(quotaFixture()):{status:'unreachable',quota:null,identityVerified:false});
 const cli=await runCli(['quota','--json'],'0.1.0',{quotaProbe:async()=>report});assert.equal(cli.code,0);const parsed=JSON.parse(cli.stdout);assert.equal(parsed.result.status,'partial');assert.equal(parsed.result.capacityVerified,false);assert.equal(parsed.result.modelCalls,0);assert.equal((await runCli(['quota','--execute'],'0.1.0')).code,2);
 const missing=await collectLocalQuota(async()=>({status:'unreachable',quota:null,identityVerified:false}));assert.equal((await runCli(['quota','--json'],'0.1.0',{quotaProbe:async()=>missing})).code,1);
});
test('quota rejects stale fresh data, untrusted fields, inconsistent totals, duplicate and excessive payloads',async()=>{
 const bads=[q=>q.extra='PRIVATE-MARKER',q=>q.items[0].accountId='PRIVATE-MARKER',q=>q.items[0].windows[0].usedPercent=101,q=>q.items[0].observedAt=new Date(Date.parse(date)-121000).toISOString(),q=>q.items[0].provider='unknown',q=>q.items[0].level='invented',q=>q.items[0].level='normal',q=>q.items[0].windows[0].kind='primary',q=>q.items[0].windows[0].resetsAt=new Date(Date.now()-1000).toISOString(),q=>q.omitted=1,q=>q.total=2,q=>q.items[0].omittedWindows=1];
 for(const modify of bads){const q=quotaFixture();modify(q);const r=projectLocalQuota(q);assert.equal(r.status,'unexpected-response');assert.doesNotMatch(JSON.stringify(r),/PRIVATE-MARKER/);}
 for(const body of ['x'.repeat(32769),'{"schemaVersion":1,"schemaVersion":1}',JSON.stringify({...quotaFixture(),checkedAt:new Date(Date.now()-120001).toISOString()})])
  await serverFixture((_req,res)=>send(res,body),async t=>assert.equal((await probeLocalQuota('proxy',t)).status,'unexpected-response'),'/api/agents/quota');
 for(const status of [401,403,302])await serverFixture((_req,res)=>{res.setHeader('location','http://127.0.0.1:1/');send(res,{},status)},async t=>assert.equal((await probeLocalQuota('proxy',t)).status,[401,403].includes(status)?'authentication-required':'unexpected-response'),'/api/agents/quota');
});

const metric=(knownSubtotal,observedValue=knownSubtotal,knownObservations=1,missingObservations=0)=>({knownSubtotal,observedValue,knownObservations,missingObservations});
const metricsFixture=()=>({schemaVersion:1,readOnly:true,executionAuthorized:false,attribution:'source-task-only',crossStreamTotal:null,sourceFreshness:'not-observed',coverage:'partial',checkedAt:date,readAt:date,cached:false,status:'ok',snapshot:{totalTasks:1,omittedTasks:0,omittedEvents:2,tasks:[{taskId:'a'.repeat(64),startedAt:null,finishedAt:null,durationMs:null,outcome:'unknown',usageCoverage:'partial',omittedStreams:0,streams:[{id:'native',observations:1,tokens:metric(13),money:{currency:'USD',estimatedCost:metric(null,null,0,1),listPrice:metric(null,null,0,1),balanceCharge:metric(null,null,0,1),allowanceConsumption:metric(null,null,0,1)}},{id:'go',observations:1,tokens:metric(null,null,0,1),money:{currency:'USD',estimatedCost:metric(null,null,0,1),listPrice:metric(.03),balanceCharge:metric(.01),allowanceConsumption:metric(.02)}}]}]}});
test('metrics endpoint keeps missing values and charges separated, transport fixed and no identity claim',async()=>{
 await serverFixture((_req,res)=>send(res,metricsFixture()),async transport=>{const r=await probeLocalMetrics('proxy',transport);assert.equal(r.status,'reported-local');const v=r.metrics.snapshot.tasks[0];assert.equal(v.streams[0].tokens.knownSubtotal,13);assert.equal(v.streams[1].tokens.knownSubtotal,null);assert.equal(v.streams[1].money.balanceCharge.knownSubtotal,.01);assert.equal(r.metrics.crossStreamTotal,null);assert.equal(r.identityVerified,false);},'/api/agents/task-usage-summary');
 const result=await collectLocalMetrics(async target=>target==='api'?projectLocalMetrics(metricsFixture()):{status:'unreachable',metrics:null,identityVerified:false});
 const r=await runCli(['metrics','--json'],'0.1.0',{metricsProbe:async()=>result});assert.equal(r.code,0);assert.equal(JSON.parse(r.stdout).result.status,'partial');assert.equal(JSON.parse(r.stdout).result.modelCalls,0);assert.equal((await runCli(['metrics','--execute'],'0.1.0')).code,2);
 const missing=await collectLocalMetrics(async()=>({status:'unreachable',metrics:null,identityVerified:false}));assert.equal((await runCli(['metrics','--json'],'0.1.0',{metricsProbe:async()=>missing})).code,1);
 for(const status of ['not-configured','remote-disabled','unavailable']){const empty={...metricsFixture(),status,readAt:status==='unavailable'?date:null,snapshot:null};assert.equal(projectLocalMetrics(empty).metrics.status,status);}
});
test('metrics fail closed on unknown fields, invented values, stale/future cache or duplicated streams',async()=>{
 for(const change of [m=>m.crossStreamTotal=13,m=>m.extra='PRIVATE-MARKER',m=>m.snapshot.tasks[0].model='PRIVATE-MARKER',m=>m.snapshot.tasks[0].streams[1].tokens.observedValue=0,m=>m.snapshot.tasks[0].streams[1].tokens.knownSubtotal=0,m=>m.snapshot.tasks[0].streams[1].id='native',m=>m.readAt=new Date(Date.parse(date)-60000).toISOString(),m=>m.readAt=new Date(Date.parse(date)+1).toISOString(),m=>m.snapshot.omittedTasks=1]){const m=metricsFixture();change(m);const r=projectLocalMetrics(m);assert.equal(r.status,'unexpected-response');assert.doesNotMatch(JSON.stringify(r),/PRIVATE-MARKER/);}
 for(const body of ['x'.repeat(32769),'{"schemaVersion":1,"schemaVersion":1}'])await serverFixture((_req,res)=>send(res,body),async transport=>assert.equal((await probeLocalMetrics('proxy',transport)).status,'unexpected-response'),'/api/agents/task-usage-summary');
 for(const status of [401,403,302])await serverFixture((_req,res)=>{res.setHeader('location','http://127.0.0.1:1/');send(res,{},status)},async t=>assert.equal((await probeLocalMetrics('proxy',t)).status,[401,403].includes(status)?'authentication-required':'unexpected-response'),'/api/agents/task-usage-summary');
});

const agentsFixture=()=>({schemaVersion:1,readOnly:true,executionAuthorized:false,identityVerified:false,capacityVerified:false,status:'local',checkedAt:date,registry:{status:'partial',external:{total:1,omitted:0},fixture:{total:1,omitted:0},items:[{ref:'a'.repeat(20),mode:'external',adapter:'opencode',state:'active',heartbeatAt:date,role:'coder',model:'gpt/sample',title:'Siguiente issue 😀',workspace:{folder:'proyecto',name:'proyecto',version:'0.1.0'}},{ref:'b'.repeat(20),mode:'fixture',adapter:'fixture',state:'stale',heartbeatAt:new Date(Date.parse(date)-240000).toISOString(),role:null,model:null,title:null,workspace:null}]}});
test('agent list reports actual projection metadata without capacity or identity, separates fixture stale',async()=>{
 await serverFixture((_req,res)=>send(res,agentsFixture()),async transport=>{const r=await probeLocalAgents('proxy',transport);assert.equal(r.status,'reported-local');assert.equal(r.agents.registry.items[0].title,'Siguiente issue 😀');assert.equal(r.agents.registry.items[0].workspace.version,'0.1.0');assert.equal(r.agents.registry.items[1].state,'stale');assert.equal(r.agents.capacityVerified,false);},'/api/agents/overview');
 const result=await collectLocalAgents(async target=>target==='api'?projectLocalAgents(agentsFixture()):{status:'unreachable',agents:null,identityVerified:false});
 const r=await runCli(['agents','list','--json'],'0.1.0',{agentsProbe:async()=>result});assert.equal(r.code,0);assert.equal(JSON.parse(r.stdout).result.status,'partial');assert.equal(JSON.parse(r.stdout).result.capacityVerified,false);assert.equal((await runCli(['agents','list','--execute'],'0.1.0')).code,2);
 const missing=await collectLocalAgents(async()=>({status:'unreachable',agents:null,identityVerified:false}));assert.equal((await runCli(['agents','list','--json'],'0.1.0',{agentsProbe:async()=>missing})).code,1);
 const remote={...agentsFixture(),status:'remote-disabled',checkedAt:null,registry:null};assert.equal(projectLocalAgents(remote).agents.status,'remote-disabled');
});
test('agents reject stale asserted-active, control characters, raw identifiers, invalid workspace and totals',async()=>{
 for(const change of [m=>m.capacityVerified=true,m=>m.extra='PRIVATE-MARKER',m=>m.registry.items[0].sessionId='PRIVATE-MARKER',m=>m.registry.items[0].title='bad\u001b[0m',m=>m.registry.items[0].workspace.folder='../../private',m=>m.registry.items[0].workspace.version='/private/file',m=>m.registry.items[1].state='active',m=>m.registry.items[0].heartbeatAt=new Date(Date.parse(date)+1).toISOString(),m=>m.registry.items[1].ref='a'.repeat(20),m=>m.registry.external.omitted=1]){const m=agentsFixture();change(m);const r=projectLocalAgents(m);assert.equal(r.status,'unexpected-response');assert.doesNotMatch(JSON.stringify(r),/PRIVATE-MARKER/);}
 for(const body of ['x'.repeat(32769),'{"schemaVersion":1,"schemaVersion":1}'])await serverFixture((_req,res)=>send(res,body),async transport=>assert.equal((await probeLocalAgents('proxy',transport)).status,'unexpected-response'),'/api/agents/overview');
 for(const status of [401,403,302])await serverFixture((_req,res)=>{res.setHeader('location','http://127.0.0.1:1/');send(res,{},status)},async t=>assert.equal((await probeLocalAgents('proxy',t)).status,[401,403].includes(status)?'authentication-required':'unexpected-response'),'/api/agents/overview');
});
