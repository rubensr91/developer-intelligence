import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,realpathSync,rmSync,chmodSync,renameSync,mkdirSync,existsSync,symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { recordQuotaCache,readQuotaCache } from './delivery/quota-cache';
import { previewQuotaObservation } from './delivery/quota-observation';
import { quotaMcpView } from './mcp/quota-cache';
import { createReadOnlyMcp } from './mcp/server';
const skip=!process.getuid;
const dir=()=>mkdtempSync(join(realpathSync(tmpdir()),'di-mcp-quota-cache-'));
function save(path:string,n:number,p:number,time:number,provider:'opencode-go'|'openai-codex'='opencode-go'){
 const binding={provider,accountId:'ACCOUNT-PRIVATE-ALIAS',poolId:`POOL-PRIVATE-${n}`},reset=new Date(time+3600000).toISOString();
 const meter={status:'ok',percent:p,resetsAt:reset};const bucket={limitId:'codex',primary:{usedPercent:p,windowDurationMins:300,resetsAt:Math.floor((time+3600000)/1000)},secondary:null,spendControlReached:false,rateLimitReachedType:null};
 const payload=provider==='opencode-go'?{usage:{rolling:meter,weekly:meter,monthly:meter}}:{rateLimits:bucket,rateLimitsByLimitId:{codex:bucket},ordinaryUsageAllowed:true};
 const quota=previewQuotaObservation({schemaVersion:1,observations:[{...binding,observedAt:new Date(time).toISOString(),status:'ok',retryAfterSeconds:null,payload:JSON.parse(JSON.stringify(payload))}]},time);
 assert.equal(recordQuotaCache(path,binding,{mode:provider==='opencode-go'?'local-go-quota-observer':'local-codex-quota-read',modelCalls:0,poolIdentityVerified:false,executionAuthorized:false,automaticSwitch:false,operatorRequired:false,nextPollAt:null,quota},time).state,'recorded');
}
test('compact quota view prioritizes warnings, stays bounded, stale and provider filter honest', {skip},()=>{
 const path=dir(),time=Date.parse('2026-12-30T12:00:00.000Z');try{
  for(let n=0;n<12;n++)save(path,n,n===11?100:n===10?92:10,time);
  save(path,0,85,time,'openai-codex');const cache=readQuotaCache(path,time),view=quotaMcpView(cache,{limit:4});
  assert.equal(view.matchingPools,13);assert.equal(view.omittedPools,9);assert.equal(view.items[0].level,'exhausted');assert.equal(view.items[1].level,'checkpoint');assert.equal(view.capacityVerified,false);assert.equal(view.executionAuthorized,false);assert.equal(view.networkUsed,false);assert.equal(view.modelCalls,0);assert.ok(JSON.stringify(view).length<3000);assert.doesNotMatch(JSON.stringify(view),/PRIVATE-ALIAS|POOL-PRIVATE|bucketDigest/);
  const filtered=quotaMcpView(cache,{provider:'openai-codex',limit:8});assert.equal(filtered.items.length,1);assert.equal(filtered.items[0].worstWindow?.usedPercent,85);
  const stale=quotaMcpView(readQuotaCache(path,time+121000),{limit:8});assert.ok(stale.items.every(p=>p.state==='stale'&&p.level==='unknown'&&p.worstWindow===null));
 }finally{rmSync(path,{recursive:true,force:true});}
});
test('quota grant is opt-in and canonical private directory only',{skip},async()=>{
 const path=dir();try{await assert.rejects(createReadOnlyMcp({DI_MCP_QUOTA_CACHE_DIR:path}));await assert.rejects(createReadOnlyMcp({DI_MCP_ENABLED:'true',DI_MCP_QUOTA_CACHE_DIR:'.'}));chmodSync(path,0o755);await assert.rejects(createReadOnlyMcp({DI_MCP_ENABLED:'true',DI_MCP_QUOTA_CACHE_DIR:path}));chmodSync(path,0o700);const alias=path+'-alias';symlinkSync(path,alias);try{await assert.rejects(createReadOnlyMcp({DI_MCP_ENABLED:'true',DI_MCP_QUOTA_CACHE_DIR:alias}));}finally{rmSync(alias);}}
 finally{rmSync(path,{recursive:true,force:true});}
});
test('actual MCP stdio reads local cache only, no duplicate response, no arbitrary path and grant replacement rejected',{skip,timeout:20000},async()=>{
 const path=dir(),backup=path+'-old';const transport=new StdioClientTransport({command:process.execPath,args:['--import','tsx',join(__dirname,'mcp-cli.ts'),'--serve'],env:{PATH:process.env.PATH!,DI_MCP_ENABLED:'true',DI_MCP_QUOTA_CACHE_DIR:path},stderr:'pipe'});
 const client=new Client({name:'synthetic-quota-test',version:'1.0.0'});
 try{
  await client.connect(transport,{timeout:10000});const tools=(await client.listTools()).tools;assert.deepEqual(tools.map(t=>t.name),['quota_overview']);assert.equal(tools[0].annotations?.readOnlyHint,true);
  const absent=await client.callTool({name:'quota_overview',arguments:{}});assert.equal(absent.isError,undefined);const read=(result:typeof absent)=>{assert.equal(result.structuredContent,undefined);const content=result.content as {type:string;text:string}[];assert.equal(content.length,1);assert.equal(content[0].type,'text');return JSON.parse(content[0].text);};
  assert.equal(read(absent).cacheState,'not-configured');assert.equal(existsSync(join(path,'quota-cache.sqlite3')),false);
  const now=Math.floor(Date.now()/1000)*1000;save(path,1,92,now);save(path,2,12,now,'openai-codex');const r=await client.callTool({name:'quota_overview',arguments:{provider:'opencode-go'}});const value=read(r);assert.equal(value.items.length,1);assert.equal(value.items[0].level,'checkpoint');assert.equal(value.executionAuthorized,false);assert.doesNotMatch(JSON.stringify(r),/PRIVATE-ALIAS|POOL-PRIVATE/);
  for(const args of [{path:'/etc/passwd'},{limit:99},{provider:'unknown'}]){const bad=await client.callTool({name:'quota_overview',arguments:args}).catch(()=>({isError:true}));assert.equal(bad.isError,true);}
  renameSync(path,backup);mkdirSync(path,{mode:0o700});save(path,3,100,now);const replaced=await client.callTool({name:'quota_overview',arguments:{}});assert.equal(replaced.isError,true);assert.doesNotMatch(JSON.stringify(replaced),/POOL-PRIVATE|ACCOUNT-PRIVATE/);
 }finally{await client.close();rmSync(path,{recursive:true,force:true});rmSync(backup,{recursive:true,force:true});}
});
