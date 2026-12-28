import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { AgentRegistry } from './delivery/agent-registry';
import { agentRegistryView } from './mcp/agent-registry';
import { createReadOnlyMcp } from './mcp/server';

const source={instanceId:'INSTANCE-DEMO',adapter:'opencode',version:'2.6.6',mode:'external'};
const fixture={instanceId:'INSTANCE-FIXTURE',adapter:'fixture',version:'1',mode:'fixture'};
const binding={projectId:'PROJECT-DEMO',taskId:'TASK-DEMO',runId:'RUN-DEMO',attempt:1,roleId:'ROLE-DEV'};
const time=new Date('2026-01-01T10:00:00.000Z');
const stamp=time.toISOString();
const session=(n:number)=>({
  sessionId:`SESSION-${n}`,agentId:`AGENT-${n}`,binding,model:'fixture-private-model',observedTitle:'Título ficticio MCP',
  startedAt:stamp,heartbeatAt:stamp,lastActivityAt:stamp,state:n===0?'active':'idle',revision:1,
  declaredCapabilities:['observe'],probedCapabilities:['observe'],usage:null,
  events:[{revision:1,at:stamp,state:n===0?'active':'idle',kind:'registered',referenceId:null}]
});
async function setup(dir:string) {
  await writeFile(join(dir,'registry.json'),JSON.stringify({schemaVersion:1,sources:[source,fixture]}),{mode:0o600});
  for(const entry of [source,fixture])await writeFile(join(dir,entry.instanceId+'.json'),JSON.stringify({
    schemaVersion:1,instanceId:entry.instanceId,adapter:entry.adapter,version:entry.version,
    sequence:1,observedAt:stamp,kind:'snapshot',sessions:Array.from({length:25},(_,n)=>session(n))
  }),{mode:0o600});
}
async function directory(fn:(dir:string)=>Promise<void>) {
  const dir=await mkdtemp(join(await realpath(tmpdir()),'di-mcp-agents-'));
  try { await fn(dir); } finally { await rm(dir,{recursive:true,force:true}); }
}

test('projection contains only explicitly observed bounded metadata, labels fixture and never claims live control',async()=>{
  await directory(async dir=>{
    await setup(dir);
    const registry=new AgentRegistry(dir,()=>time);
    const result=agentRegistryView(registry,20);
    assert.equal(result.status,'ok');assert.equal(result.total,50);assert.equal(result.items.length,20);
    assert.equal(result.omitted,30);assert.equal(result.executionAuthorized,false);
    assert.equal(result.items[0].state,'active');assert.deepEqual(result.items[0].binding,binding);
    assert.equal(result.items[0].mode,'external');
    const output=JSON.stringify(result);
    for(const secret of [dir,'fixture-private-model','Título ficticio MCP','events','usage','questions','executionRef'])assert(!output.includes(secret));
    const one=agentRegistryView(registry,1);assert.equal(one.omitted,49);
    const stale=agentRegistryView(new AgentRegistry(dir,()=>new Date(+time+121000)),20);
    assert.equal(stale.status,'unavailable');assert(stale.items.every(row=>row.state==='stale'));
    await unlink(join(dir,source.instanceId+'.json'));
    const missing=agentRegistryView(registry,20);
    assert.equal(missing.status,'partial');assert(missing.items.some(row=>row.state==='unknown'));
  });
});

test('real active sessions take priority and absent binding is not inferred; partial coverage is explicit',async()=>{
  await directory(async dir=>{
    const external={...source,instanceId:'INSTANCE-Z'};
    await writeFile(join(dir,'registry.json'),JSON.stringify({schemaVersion:1,sources:[fixture,external]}),{mode:0o600});
    const make=(entry:typeof source,rows:ReturnType<typeof session>[])=>({schemaVersion:1,
      instanceId:entry.instanceId,adapter:entry.adapter,version:entry.version,sequence:1,observedAt:stamp,
      kind:'snapshot',sessions:rows});
    await writeFile(join(dir,fixture.instanceId+'.json'),JSON.stringify(make(fixture,[session(0)])),{mode:0o600});
    const unknownBinding={...session(0),sessionId:'SESSION-Z',binding:null};
    await writeFile(join(dir,external.instanceId+'.json'),JSON.stringify({...make(external,[session(1)]),
      sessions:[session(1),unknownBinding],coverage:{selected:3,unavailable:2,omittedSessionIds:['SESSION-1']}}),{mode:0o600});
    const result=agentRegistryView(new AgentRegistry(dir,()=>time),1);
    assert.equal(result.status,'partial');assert.equal(result.total,3);assert.equal(result.omitted,2);
    assert.deepEqual(result.sources.find(row=>row.instanceId===external.instanceId)?.coverage,{selected:3,unavailable:2});
    assert.equal(result.items[0].sessionId,'SESSION-Z');assert.equal(result.items[0].mode,'external');
    assert.equal(result.items[0].state,'active');assert.equal(result.items[0].binding,null);
    const historical=agentRegistryView(new AgentRegistry(dir,()=>time),20);
    assert.equal(historical.items.find(row=>row.sessionId==='SESSION-1')?.state,'stale');
  });
});

test('MCP grant is opt-in, private and disjoint; malformed grants fail before server starts',async()=>{
  await directory(async dir=>{
    await setup(dir);
    await assert.rejects(createReadOnlyMcp({DI_MCP_AGENT_REGISTRY_DIR:dir}));
    await assert.rejects(createReadOnlyMcp({DI_MCP_ENABLED:'true',DI_MCP_AGENT_REGISTRY_DIR:'.'}));
    await chmod(dir,0o755);
    await assert.rejects(createReadOnlyMcp({DI_MCP_ENABLED:'true',DI_MCP_AGENT_REGISTRY_DIR:dir}));
    await chmod(dir,0o700);
    const alias=dir+'-alias';await symlink(dir,alias);
    try { await assert.rejects(createReadOnlyMcp({DI_MCP_ENABLED:'true',DI_MCP_AGENT_REGISTRY_DIR:alias})); }
    finally { await unlink(alias); }
    await chmod(join(dir,'registry.json'),0o644);
    await assert.rejects(createReadOnlyMcp({DI_MCP_ENABLED:'true',DI_MCP_AGENT_REGISTRY_DIR:dir}));
  });
});

test('actual MCP stdio exposes only agent metadata, rejects selectors and treats unavailable registry as unavailable',{timeout:20000},async()=>{
  await directory(async dir=>{
    const now=new Date().toISOString();
    await writeFile(join(dir,'registry.json'),JSON.stringify({schemaVersion:1,sources:[source]}),{mode:0o600});
    const row={...session(0),startedAt:now,heartbeatAt:now,lastActivityAt:now,
      events:[{revision:1,at:now,state:'active',kind:'registered',referenceId:null}]};
    await writeFile(join(dir,source.instanceId+'.json'),JSON.stringify({
      schemaVersion:1,instanceId:source.instanceId,adapter:source.adapter,version:source.version,
      sequence:1,observedAt:now,kind:'snapshot',sessions:[row]
    }),{mode:0o600});
    const transport=new StdioClientTransport({command:process.execPath,args:['--import','tsx',join(__dirname,'mcp-cli.ts'),'--serve'],
      env:{PATH:process.env.PATH!,DI_MCP_ENABLED:'true',DI_MCP_AGENT_REGISTRY_DIR:dir},stderr:'pipe'});
    const client=new Client({name:'synthetic-agent-test',version:'1.0.0'});
    try {
      await client.connect(transport,{timeout:10000});
      const tools=(await client.listTools()).tools;
      assert.deepEqual(tools.map(item=>item.name),['agent_observations']);
      assert.equal(tools[0].annotations?.readOnlyHint,true);
      const result=await client.callTool({name:'agent_observations',arguments:{limit:1}});
      assert.equal(result.isError,undefined);
      assert.equal((result.structuredContent as {items:unknown[]}).items.length,1);
      assert(!JSON.stringify(result).includes('fixture-private-model'));
      assert(!JSON.stringify(result).includes('Título ficticio MCP'));
      const invalid=await client.callTool({name:'agent_observations',arguments:{path:'/etc/passwd'}}).catch(()=>({isError:true}));
      assert.equal(invalid.isError,true);
      await unlink(join(dir,source.instanceId+'.json'));
      const unavailable=await client.callTool({name:'agent_observations',arguments:{}});
      assert.equal((unavailable.structuredContent as {status:string}).status,'unavailable');
      assert(!JSON.stringify(unavailable).includes(dir));
    assert.equal((unavailable.structuredContent as {items:{state:string}[]}).items[0].state,'unknown');
    } finally { await client.close(); }
  });
});
