import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createLocalRelayMcp } from './delivery/relay-mcp-server';
import { relayEnvelopeConfirmation } from './delivery/relay-github';
import { withLocalRelaySendLock } from './delivery/relay-local-config';
const binding={schemaVersion:1,mailboxId:'MAILBOX-TEST',repositoryId:'101',pullRequestNumber:2,dotPrincipalId:'11',agentPrincipalId:'22',
  sessionId:'SESSION-TEST',taskId:'TASK-TEST',runId:'RUN-TEST',attempt:1};
const time='2026-01-01T10:00:00.000Z',expiresAt='2026-01-01T11:00:00.000Z';
const common={schemaVersion:1,mailboxId:binding.mailboxId,sessionId:binding.sessionId,taskId:binding.taskId,runId:binding.runId,attempt:1,createdAt:time,expiresAt};
const question={...common,kind:'question',sender:'dot',receiver:'agent',messageId:'MSG-ONE',text:'¿Lista la revisión?'};
const response={...common,kind:'response',sender:'agent',receiver:'dot',messageId:'MSG-TWO',replyTo:'MSG-ONE',text:'Lista.'};
function writeSpool(path:string,clock:string,st='observed',message=question){
  writeFileSync(path,JSON.stringify({schemaVersion:1,kind:'relay-local-spool',state:st,checkedAt:clock,deliveryOnly:true,executionAuthorized:false,
    snapshot:{mode:'synthetic-http-fixture',privateMailboxVerified:true,executionAuthorized:false,messages:[
      {messageId:message.messageId,commentId:'1',digest:relayEnvelopeConfirmation(JSON.stringify(message)),envelope:message},
    ]}}),{mode:0o600});
}
test('real stdio MCP has only read-only scoped inbox by default, does not read key or contact network', {timeout:20_000},async()=>{
  const dir=mkdtempSync(join(realpathSync(tmpdir()),'di-relay-mcp-')),spool=join(dir,'relay-inbox.json'),config=join(dir,'config.json');
  const current=new Date().toISOString();
  const live={...question,createdAt:current,expiresAt:new Date(Date.parse(current)+60_000).toISOString()};
  writeSpool(spool,current,'observed',live);
  writeFileSync(config,JSON.stringify({github:{schemaVersion:1,repository:'fixture/private',appId:'55',appSlug:'fixture-agent',installationId:'77',binding},privateKeyPath:join(dir,'ABSENT.pem')}),{mode:0o600});
  const transport=new StdioClientTransport({command:process.execPath,args:['--import','tsx',join(__dirname,'relay-mcp-cli.ts'),'--serve','--config',config,'--spool',spool],env:{PATH:process.env.PATH??''},stderr:'pipe'});
  const client=new Client({name:'relay-synthetic-client',version:'1.0.0'});
  try{
    await client.connect(transport,{timeout:10_000});
    const tools=(await client.listTools()).tools;assert.deepEqual(tools.map(t=>t.name),['relay_inbox']);
    assert.equal(tools[0].annotations?.readOnlyHint,true);
    const r=await client.callTool({name:'relay_inbox',arguments:{}});assert.equal(r.isError,undefined);
    assert.match(JSON.stringify(r.structuredContent),/MSG-ONE/);
    const rejected=await client.callTool({name:'relay_inbox',arguments:{path:'/etc/passwd'}}).catch(()=>({isError:true}));
    assert.equal(rejected.isError,true);
    writeSpool(spool,current,'unknown',live);const stale=await client.callTool({name:'relay_inbox',arguments:{}});
    assert.deepEqual((stale.structuredContent as Record<string,unknown>).messages,[]);
    const locked=await client.callTool({name:'relay_send',arguments:{body:'x'}}).catch(()=>({isError:true}));assert.equal(locked.isError,true);
  }finally{await client.close();rmSync(dir,{recursive:true,force:true});}
});

test('explicit send tool only forwards a correlated confirmed envelope; fixture callback never launches a model',async()=>{
  const dir=mkdtempSync(join(realpathSync(tmpdir()),'di-relay-mcp-')),spool=join(dir,'relay-inbox.json');
  writeSpool(spool,time);
  let calls=0;
  const server=createLocalRelayMcp({spool,binding,clock:()=>new Date(time),send:async()=>{calls++;return{outcome:'synthetic-only',executionAuthorized:false};}});
  const [a,b]=InMemoryTransport.createLinkedPair();const client=new Client({name:'fixture-agent',version:'1.0.0'});
  try{
    await server.connect(a);await client.connect(b);
    const tools=(await client.listTools()).tools;assert.deepEqual(tools.map(x=>x.name).sort(),['relay_inbox','relay_preview','relay_send']);
    const body=JSON.stringify(response),preview=await client.callTool({name:'relay_preview',arguments:{body}});
    assert.equal(preview.isError,undefined);assert.equal(calls,0);
    const confirmation=relayEnvelopeConfirmation(body);
    const wrong=await client.callTool({name:'relay_send',arguments:{body,confirmation:'a'.repeat(64)}});assert.equal(wrong.isError,true);
    const other=JSON.stringify({...response,runId:'RUN-OTHER'});
    const wrongRun=await client.callTool({name:'relay_send',arguments:{body:other,confirmation:relayEnvelopeConfirmation(other)}});assert.equal(wrongRun.isError,true);
    assert.equal(calls,0);
    const sent=await client.callTool({name:'relay_send',arguments:{body,confirmation}});assert.equal(sent.isError,undefined);assert.equal(calls,1);
    writeSpool(spool,time,'observed',{...question,sessionId:'SESSION-OTHER'});
    const invalid=await client.callTool({name:'relay_inbox',arguments:{}});assert.equal(invalid.isError,true);
  }finally{await client.close();await server.close();rmSync(dir,{recursive:true,force:true});}
});

test('local sender lock rejects concurrent sends rather than replaying a message',async()=>{
  const dir=mkdtempSync(join(realpathSync(tmpdir()),'di-relay-send-lock-')),config=join(dir,'config.json');
  try{
    let release!:()=>void;
    const pending=withLocalRelaySendLock(config,()=>new Promise<void>(resolve=>{release=resolve;}));
    await assert.rejects(withLocalRelaySendLock(config,async()=>{}));
    release();await pending;
    await withLocalRelaySendLock(config,async()=>{});
  }finally{rmSync(dir,{recursive:true,force:true});}
});
