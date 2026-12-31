import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer,get } from 'node:http';
import { probeLocalStatus,projectLocalHealth,collectLocalStatus } from '../lib/status.mjs';
import { runCli } from '../lib/cli.mjs';
const date=new Date().toISOString();
const states=['active','idle','waiting-for-human','paused','stop-requested','stopped','failed','unknown','stale'];
const counts=Object.fromEntries(states.map(s=>[s,0]));
const fixture=()=>({schemaVersion:1,readOnly:true,executionAuthorized:false,status:'local',registry:{status:'ok',checkedAt:date,sources:{total:1,observed:1,stale:0,unknown:0},external:{total:1,byState:{...counts,idle:1}},fixture:{total:0,byState:counts}},history:{status:'not-configured',checkedAt:date,source:null,observedAt:null,messageCount:null}});
async function serverFixture(handler,fn){
 const server=createServer(handler);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 try{const address=server.address();assert.ok(address&&typeof address!=='string');const proxy=(opts,cb)=>{
   assert.equal(opts.hostname,'127.0.0.1');assert.equal(opts.port,4200);assert.equal(opts.path,'/api/agents/health');assert.equal(opts.method,'GET');assert.equal(opts.agent,false);assert.equal(opts.headers.authorization,undefined);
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
