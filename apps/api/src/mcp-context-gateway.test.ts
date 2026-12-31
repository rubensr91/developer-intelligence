import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ContextGatewayRequestV1Schema, ContextGatewayResponseV1Schema, serializeContextGatewayResponse, splitContextGatewayLines } from './delivery/context-gateway';
import { ContextGatewayOutputCompactionResponseV1Schema, serializeContextGatewayOutputResponse } from './delivery/context-gateway-output';
import { snapshotMountTopologyAllowed, supportsAnchoredNofollowRead } from './delivery/context-gateway-reader';
import { openContextGatewayGrant, gatewayToolForGrant } from './mcp/context-gateway';
import { createReadOnlyMcp } from './mcp/server';
import { gatewayObservationView } from './delivery/context-gateway-observation';
import { retrieveCommittedContext } from './delivery/context-retrieval';
import { renderContextPack, verifyContextRender } from './delivery/context-render';
import { selectGatewayRoute } from './delivery/context-gateway-evaluation';

const digest = (v: string) => createHash('sha256').update(v, 'utf8').digest('hex');
const cli = join(__dirname, 'mcp-cli.ts');
const contextRef = 'CTX-TEST';
const output = { contextRef, scopeId: 'SCOPE-TEST', captures: [{
  contextRef, outputRef: 'OUT-TEST', kind: 'test', exitCode: 1, signal: null, timedOut: false,
  cancelled: false, resultUnknown: false, stdout: 'not ok 1 - fixture\n', stderr: '',
  truncated: { stdout: false, stderr: false }, original: { retained: false },
}] };
const outputRequest = { schemaVersion: 1, contextRef, operation: 'output', outputRef: 'OUT-TEST', kind: 'test', budget: { maxResponseBytes: 4096 } };
const sliceRequest = { schemaVersion: 1, contextRef, operation: 'slice', path: 'src/example.ts', startLine: 1, endLine: 1, budget: { maxResponseBytes: 4096 } };

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'di-gateway-mcp-'));
  const dir = join(root, 'grant');
  await mkdir(dir, { mode: 0o700 });
  const file = join(dir, 'context-gateway.json');
  t.after(async () => { await chmod(join(root, 'snapshot'), 0o700).catch(() => {}); await chmod(join(root, 'snapshot', 'src'), 0o700).catch(() => {}); await rm(root, { recursive: true, force: true }); });
  const set = async (value: unknown) => {
    const raw = JSON.stringify(value);
    await writeFile(file, raw, { mode: 0o600 });
    return { DI_MCP_ENABLED: 'true', DI_MCP_GATEWAY_DIR: dir, DI_MCP_GATEWAY_SHA256: digest(raw) };
  };
  return { root, dir, file, set };
}
async function openClient(env: Record<string, string>) {
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', 'tsx', cli, '--serve'], env, stderr: 'pipe' });
  const client = new Client({ name: 'synthetic-context-test', version: '1.0.0' });
  try { await client.connect(transport, { timeout: 10000 }); return client; }
  catch (error) { await transport.close(); throw error; }
}
async function call(client: Client, request: Record<string, unknown>) {
  return client.callTool({ name: 'context_gateway', arguments: { request } });
}
function oneText(result: Awaited<ReturnType<typeof call>>): string {
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent, undefined);
  assert.ok(Array.isArray(result.content) && result.content.length === 1);
  const block = result.content[0];
  assert.equal(block.type, 'text');
  assert.equal(typeof block.text, 'string');
  return block.text as string;
}

test('portable request compiler produces the real Gateway domain request and never grants access', async t => {
  const p = join(__dirname, '../../../packages/di-cli/bin/di.mjs');
  const common = ['--request','--context',contextRef,'--budget','4096'];
  const cases = [
    ['project','search',...common,'--query','café','--path-filter','src'],
    ['context','skeleton',...common,'--path','src/example.ts'],
    ['context','slice',...common,'--path','src/example.ts','--start','1','--end','1'],
    ['tests','summarize',...common,'--output','OUT-TEST'],
  ];
  const f = await fixture(t), env = await f.set({schemaVersion:1,output});
  const grant = await openContextGatewayGrant(env);
  for(const [index,args] of cases.entries()){
    const result = spawnSync(process.execPath,[p,...args],{encoding:'utf8',timeout:10000});
    assert.equal(result.status,0,result.stderr);assert.equal(result.stderr,'');
    const request = ContextGatewayRequestV1Schema.parse(JSON.parse(result.stdout));
    assert.equal(request.operation,['search','skeleton','slice','output'][index]);
    if(index===3)assert.equal(await grant.execute(request),await grant.execute(outputRequest));
    else await assert.rejects(grant.execute(request)); // output-only grant never widens scope.
  }
  const denied=spawnSync(process.execPath,[p,'context','skeleton',...common,'--path','.env'],{encoding:'utf8',timeout:10000});
  assert.equal(denied.status,0); // compiler checks syntax only, not the grant's policy.
  assert.equal(ContextGatewayRequestV1Schema.safeParse(JSON.parse(denied.stdout)).success,false);
});

test('grant-specific advertisement uses exact domain schema subsets, no broader request',()=>{
  const all=gatewayToolForGrant(true,true),source=gatewayToolForGrant(true,false),out=gatewayToolForGrant(false,true);
  assert.throws(()=>gatewayToolForGrant(false,false));
  for(const [request,allowedSource,allowedOutput] of [[sliceRequest,true,false],[outputRequest,false,true]] as const){
    assert.equal(all.inputSchema.safeParse({request}).success,true);
    assert.equal(source.inputSchema.safeParse({request}).success,allowedSource);
    assert.equal(out.inputSchema.safeParse({request}).success,allowedOutput);
  }
  for(const tool of [all,source,out]){
    assert.equal(tool.inputSchema.safeParse({request:{...sliceRequest,startOffset:0,endOffset:10}}).success,false);
    assert.equal(tool.inputSchema.safeParse({request:{...outputRequest,root:'/private/elsewhere'}}).success,false);
  }
  assert.doesNotMatch(out.description,/skeleton|search|slice/);
  assert.doesNotMatch(source.description,/capture/);
});

test('gateway is opt-in and configuration is digest-pinned, private and independently scoped', async t => {
  const f = await fixture(t);
  const env = await f.set({ schemaVersion: 1, output });
  await assert.rejects(createReadOnlyMcp({ DI_MCP_ENABLED: 'true' }));
  await assert.rejects(createReadOnlyMcp({ ...env, DI_MCP_ENABLED: 'false' }));
  for (const bad of [{ ...env, DI_MCP_GATEWAY_DIR: '' }, { ...env, DI_MCP_GATEWAY_SHA256: '' }, { ...env, DI_MCP_GATEWAY_SHA256: 'a'.repeat(64) }])
    await assert.rejects(openContextGatewayGrant(bad));
  await chmod(f.file, 0o644);
  await assert.rejects(openContextGatewayGrant(env));
  await chmod(f.file, 0o600);
  const alias = join(f.root, 'alias'); await symlink(f.dir, alias);
  await assert.rejects(openContextGatewayGrant({ ...env, DI_MCP_GATEWAY_DIR: alias }));
  await assert.rejects(openContextGatewayGrant(await f.set({ schemaVersion: 1, output, shell: 'invalid' })));
  await assert.rejects(openContextGatewayGrant(await f.set({ schemaVersion: 1, output: { ...output, captures: [{ ...output.captures[0], contextRef: 'CTX-FOREIGN' }] } })));
  const invalid = '{"schemaVersion":1,"schemaVersion":1,"output":' + JSON.stringify(output) + '}';
  await writeFile(f.file, invalid, { mode: 0o600 });
  await assert.rejects(openContextGatewayGrant({ ...env, DI_MCP_GATEWAY_SHA256: digest(invalid) }));
});

test('real stdio: one tool, one canonical response without duplicate JSON, safe capture and foreign ref handling', { timeout: 20000 }, async t => {
  const f = await fixture(t);
  const env = await f.set({ schemaVersion: 1, output });
  const client = await openClient(env);
  try {
    const tools = (await client.listTools()).tools;
    assert.deepEqual(tools.map(x => x.name), ['context_gateway']);
    assert.equal(tools[0].annotations?.readOnlyHint, true);
    assert.equal(tools[0].annotations?.idempotentHint, false);
    const advertised=JSON.stringify(tools[0].inputSchema);
    assert.match(advertised,/"const":"output"/);
    assert.doesNotMatch(advertised,/"const":"(?:slice|skeleton|search)"/);
    assert.ok(Buffer.byteLength(JSON.stringify(tools))<1800,'output-only grant should not carry source schema bytes');

    const text = oneText(await call(client, outputRequest));
    const response = ContextGatewayOutputCompactionResponseV1Schema.parse(JSON.parse(text));
    assert.equal(response.status, 'ok');
    assert.equal(response.data.items[0].verdict.status, 'fail');
    assert.equal(response.executionAuthorized, false);
    assert.equal(response.networkAuthorized, false);
    assert.equal(response.metrics.responseBytes, Buffer.byteLength(text));
    assert.equal(text, serializeContextGatewayOutputResponse(response));
    assert.ok(!text.includes(f.root));
    assert.ok(Buffer.byteLength(text) <= outputRequest.budget.maxResponseBytes);
    const foreign = ContextGatewayOutputCompactionResponseV1Schema.parse(JSON.parse(oneText(await call(client, { ...outputRequest, contextRef: 'CTX-FOREIGN' }))));
    assert.equal(foreign.status, 'unavailable');
    assert.equal(foreign.source, null);
    for (const request of [{ ...outputRequest, command: 'SYNTHETIC-UNAUTHORIZED' }, { ...outputRequest, root: '/example/other' }, sliceRequest]) {
      const denied = await call(client, request).catch(() => ({ isError: true }));
      assert.equal(denied.isError, true);
      assert.doesNotMatch(JSON.stringify(denied), /SYNTHETIC-UNAUTHORIZED|di-gateway-mcp-/);
    }
  } finally { await client.close(); }
});

function grantedCli(env: Record<string, string>, input: unknown, raw = false) {
  const isolated = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('DI_MCP_')));
  return spawnSync(process.execPath, ['--import', 'tsx', join(__dirname, 'context-gateway-cli.ts'), '--grant-stdin'], {
    env: { ...isolated, ...env }, input: raw ? String(input) : JSON.stringify(input), encoding: 'utf8', timeout: 10000,
  });
}

test('operator grant console shares canonical MCP output and rejects cursor, unpinned and mismatched input', { timeout: 30000 }, async t => {
  const f = await fixture(t), env = await f.set({ schemaVersion: 1, output });
  const expected = await (await openContextGatewayGrant(env)).execute(outputRequest);
  const valid = grantedCli(env, outputRequest);
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(valid.stdout, expected);
  assert.equal(valid.stderr, '');
  assert.ok(Buffer.byteLength(valid.stdout) <= outputRequest.budget.maxResponseBytes);
  assert.doesNotMatch(valid.stdout, /di-gateway-mcp-/);
  const badCases: [Record<string,string>, unknown, boolean?][] = [
    [{ ...env, DI_MCP_ENABLED: 'false' }, outputRequest],
    [{ ...env, DI_MCP_GATEWAY_SHA256: '0'.repeat(64) }, outputRequest],
    [env, { ...outputRequest, cursor: 'CUR-ABCDEFGHIJKLMNOP' }],
    [env, { ...outputRequest, root: '/example/other' }],
    [env, { schemaVersion: 1, config: { shell: 'SYNTHETIC-UNAUTHORIZED' }, request: outputRequest }],
    [env, JSON.stringify(outputRequest).replace('"schemaVersion":1','"schemaVersion":1,"schemaVersion":1'), true],
    [env, sliceRequest],
  ];
  for (const [e, request, raw] of badCases) {
    const denied = grantedCli(e, request, raw);
    assert.equal(denied.status, 1, denied.stderr);
    assert.equal(denied.stdout, '');
    assert.deepEqual(JSON.parse(denied.stderr), { status: 'blocked', code: 'invalid-input', executionAuthorized: false, networkAuthorized: false });
    assert.doesNotMatch(denied.stderr, /SYNTHETIC-UNAUTHORIZED|di-gateway-mcp-/);
  }
  await chmod(f.file, 0o644);
  const denied = grantedCli(env, outputRequest);
  assert.equal(denied.status, 1);
  assert.equal(denied.stdout, '');
});

test('revocation is latched even after restoring the old bytes; independent processes require explicit fresh grant', { timeout: 20000 }, async t => {
  const f = await fixture(t);
  const env = await f.set({ schemaVersion: 1, output });
  const raw = await readFile(f.file, 'utf8');
  const client = await openClient(env);
  try {
    oneText(await call(client, outputRequest));
    await rename(f.file, join(f.dir, 'old.json'));
    assert.equal((await call(client, outputRequest)).isError, true);
    await rename(join(f.dir, 'old.json'), f.file);
    assert.equal(await readFile(f.file, 'utf8'), raw);
    const denied = await call(client, outputRequest);
    assert.equal(denied.isError, true);
    assert.doesNotMatch(JSON.stringify(denied), /fixture|di-gateway-mcp-/);
  } finally { await client.close(); }
  const fresh = await openClient(env);
  try { oneText(await call(fresh, outputRequest)); } finally { await fresh.close(); }
});

test('source grant uses sealed exact reader; unsupported mount topology fails closed rather than weakening it', { timeout: 20000 }, async t => {
  const f = await fixture(t), root = join(f.root, 'snapshot'), src = join(root, 'src');
  await mkdir(src, { recursive: true, mode: 0o700 });
  const content = 'export function fixture() { return 7; }\n';
  const path = join(src, 'example.ts');
  await writeFile(path, content, { mode: 0o400 });
  await chmod(src, 0o500); await chmod(root, 0o500);
  const source = { schemaVersion: 1, projectId: 'PROJECT-TEST', sessionId: 'SESSION-TEST', contextRef,
    snapshot: { root, revision: { algorithm: 'sha1', hash: 'a'.repeat(40) }, files: [{ path: 'src/example.ts', size: Buffer.byteLength(content), sha256: digest(content) }] },
    scope: { allowedPrefixes: ['src'] } };
  const observations = join(f.root, 'observations');
  await mkdir(observations, { mode: 0o700 });
  const env = { ...await f.set({ schemaVersion: 1, source, output }), DI_MCP_GATEWAY_OBSERVATION_DIR: observations };
  let supported = false;
  try { supported = supportsAnchoredNofollowRead() && snapshotMountTopologyAllowed(await readFile('/proc/self/mountinfo', 'utf8'), root); } catch { /* fail closed */ }
  if (!supported && process.env.GITHUB_ACTIONS !== 'true') {
    await assert.rejects(openContextGatewayGrant(env));
    const blocked = grantedCli(env, sliceRequest);
    assert.equal(blocked.status, 1);
    assert.equal(blocked.stdout, '');
    t.diagnostic('Host mount topology unsupported; verified fail-closed. Positive source stdio required in CI.');
    return;
  }
  const consoleEnv: Record<string,string> = { ...env };
  delete consoleEnv.DI_MCP_GATEWAY_OBSERVATION_DIR;
  const localConsole = grantedCli(consoleEnv, sliceRequest);
  assert.equal(localConsole.status, 0, localConsole.stderr);
  const consoleResponse = ContextGatewayResponseV1Schema.parse(JSON.parse(localConsole.stdout));
  assert.equal(consoleResponse.status, 'ok');
  assert.equal(localConsole.stdout, serializeContextGatewayResponse(consoleResponse));
  assert.equal(localConsole.stdout, await (await openContextGatewayGrant(consoleEnv)).execute(sliceRequest));
  const client = await openClient(env);
  try {
    const combinedList=await client.listTools();
    const combinedSchema=JSON.stringify(combinedList.tools[0].inputSchema);
    for(const operation of ['slice','skeleton','search','output'])assert.ok(combinedSchema.includes('"const":"'+operation+'"'));
    let combinedSlice:string|undefined;
    for (const request of [sliceRequest, { schemaVersion: 1, contextRef, operation: 'search', query: 'fixture', budget: { maxResponseBytes: 4096 } },
      { schemaVersion: 1, contextRef, operation: 'skeleton', path: 'src/example.ts', budget: { maxResponseBytes: 4096 } }]) {
      const text = oneText(await call(client, request));
      const response = ContextGatewayResponseV1Schema.parse(JSON.parse(text));
      if(request.operation==='slice')combinedSlice=text;
      assert.equal(response.status, 'ok');
      assert.equal(text, serializeContextGatewayResponse(response));
      assert.ok(!text.includes(root));
      const sample = gatewayObservationView(observations, true).observation;
      assert.equal(sample?.operation, request.operation);
      assert.equal(sample?.responseBytes, Buffer.byteLength(text));
      assert.equal(sample?.sourceBytes, response.metrics.sourceBytes);
      assert.equal(sample?.estimatedTokens, null);
      assert.equal(sample?.observedTokens, null);
      assert.equal(sample?.schemaVersion,2);
      if(sample?.schemaVersion!==2)throw Error('v2 expected');
      assert.equal(sample.outputPayload,null);
      assert.equal(sample.computeCache,request.operation==='skeleton'?'miss':'not-applicable');
    }
    const sourceOnlyDir=join(f.root,'source-only');await mkdir(sourceOnlyDir,{mode:0o700});
    const sourceOnlyRaw=JSON.stringify({schemaVersion:1,source});
    await writeFile(join(sourceOnlyDir,'context-gateway.json'),sourceOnlyRaw,{mode:0o600});
    const sourceOnly=await openClient({DI_MCP_ENABLED:'true',DI_MCP_GATEWAY_DIR:sourceOnlyDir,DI_MCP_GATEWAY_SHA256:digest(sourceOnlyRaw)});
    try{
      const sourceList=await sourceOnly.listTools(),sourceSchema=JSON.stringify(sourceList.tools[0].inputSchema);
      for(const operation of ['slice','skeleton','search'])assert.ok(sourceSchema.includes('"const":"'+operation+'"'));
      assert.doesNotMatch(sourceSchema,/"const":"output"/);
      assert.ok(Buffer.byteLength(JSON.stringify(sourceList))<Buffer.byteLength(JSON.stringify(combinedList)));
      const sourceText=oneText(await call(sourceOnly,sliceRequest));
      const sourceResponse=ContextGatewayResponseV1Schema.parse(JSON.parse(sourceText));
      const combinedResponse=ContextGatewayResponseV1Schema.parse(JSON.parse(combinedSlice!));
      assert.deepEqual(sourceResponse.data,combinedResponse.data);
      assert.deepEqual(sourceResponse.source,combinedResponse.source);
      assert.equal((await call(sourceOnly,outputRequest).catch(()=>({isError:true}))).isError,true);
    }finally{await sourceOnly.close();}
    const skeletonRequest = { schemaVersion: 1, contextRef, operation: 'skeleton', path: 'src/example.ts', budget: { maxResponseBytes: 4096 } };
    const warm = oneText(await call(client, skeletonRequest));
    assert.equal(oneText(await call(client, skeletonRequest)), warm);
    const cached = gatewayObservationView(observations,true).observation;
    assert.equal(cached?.schemaVersion,2);
    if(cached?.schemaVersion!==2)throw Error('v2 expected');
    assert.equal(cached.computeCache,'hit');
    await chmod(path, 0o600);
    const denied = ContextGatewayResponseV1Schema.parse(JSON.parse(oneText(await call(client, skeletonRequest))));
    assert.equal(denied.status, 'blocked');
    assert.equal(denied.completeness.reason, 'snapshot-mutable');
    assert.deepEqual(denied.data.items, []);
    const blockedSample = gatewayObservationView(observations,true).observation;
    if(blockedSample?.schemaVersion!==2)throw Error('v2 expected');
    assert.equal(blockedSample.computeCache,'not-observed');
  } finally { await client.close(); }
});

test('continuation stays in the granted server process; new generation does not assume client memory', { timeout: 20000 }, async t => {
  const f = await fixture(t);
  const lines = Array.from({ length: 600 }, (_, index) => `log entry ${index + 1}`);
  const failures = [100, 150, 200, 250, 300, 350].map((line, index) => ({
    name: `assertion ${index + 1}`, location: `tests/math.test.ts:${line}`, expected: `expected value ${index + 7}`,
    actual: `received value ${index + 9}`, message: `intermediate observation ${index + 1}`, stream: 'stdout', line,
  }));
  const env = await f.set({ schemaVersion: 1, output: { ...output, captures: [{ ...output.captures[0],
    stdout: lines.join('\n') + '\n', structured: { format: 'json-runner', failures } }] } });
  const req = { ...outputRequest, budget: { maxResponseBytes: 2048 } };
  const client = await openClient(env);
  let cursor: string;
  try {
    const first = ContextGatewayOutputCompactionResponseV1Schema.parse(JSON.parse(oneText(await call(client, req))));
    assert.equal(first.status, 'partial'); assert.ok(first.nextCursor); cursor = first.nextCursor;
    const next = ContextGatewayOutputCompactionResponseV1Schema.parse(JSON.parse(oneText(await call(client, { ...req, cursor }))));
    assert.notEqual(next.completeness.reason, 'cursor-invalid');
  } finally { await client.close(); }
  const second = await openClient(env);
  try {
    const refused = ContextGatewayOutputCompactionResponseV1Schema.parse(JSON.parse(oneText(await call(second, { ...req, cursor }))));
    assert.equal(refused.status, 'blocked'); assert.equal(refused.completeness.reason, 'cursor-invalid');
  } finally { await second.close(); }
});

test('real stdio observation is opt-in, metadata-only and never modifies a revoked result', { timeout: 20000 }, async t => {
  const f = await fixture(t);
  const dir = join(f.root, 'observations');
  await mkdir(dir, { mode: 0o700 });
  const env = await f.set({ schemaVersion: 1, output });
  const disabled = await openClient(env);
  try { oneText(await call(disabled, outputRequest)); } finally { await disabled.close(); }
  assert.equal(gatewayObservationView(dir, true).status, 'missing');
  const client = await openClient({ ...env, DI_MCP_GATEWAY_OBSERVATION_DIR: dir });
  try {
    const text = oneText(await call(client, outputRequest));
    const view = gatewayObservationView(dir, true);
    assert.equal(view.status, 'observed');
    assert.equal(view.observation?.responseBytes, Buffer.byteLength(text));
    assert.equal(view.observation?.observedTokens, null);
    const file = join(dir, 'gateway-observation.json');
    const before = await readFile(file, 'utf8');
    assert.doesNotMatch(before, /OUT-TEST|CTX-TEST|fixture|scopeId|cursor/);
    await chmod(f.file, 0o644);
    assert.equal((await call(client, outputRequest)).isError, true);
    assert.equal(await readFile(file, 'utf8'), before);
  } finally { await client.close(); }
  await chmod(f.file, 0o600);
  const unsafe = await openClient({ ...env, DI_MCP_GATEWAY_OBSERVATION_DIR: f.dir });
  try { oneText(await call(unsafe, outputRequest)); } finally { await unsafe.close(); }
  await assert.rejects(readFile(join(f.dir, 'gateway-observation.json')));
});

// #271: static synthetic tasks, not executed agents. Each row accounts for a
// single-turn transcript proxy (tool definitions once; all requests/results).
// Native and Code Mode are intentionally representative fixture contracts;
// MCP schemas/results and the DI selective render use production code.
const jsonBytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v), 'utf8');
const readSchema = { name:'read', description:'Read complete lines from an allowed file',
  parameters:{type:'object',properties:{path:{type:'string'},start:{type:'integer'},end:{type:'integer'}},required:['path','start','end']} };
const searchSchema = { name:'search', description:'Find literal text in allowed files',
  parameters:{type:'object',properties:{query:{type:'string'}},required:['query']} };
const batchSchema = { name:'code_mode_fixture', description:'Return selected lines from bounded local search and read steps',
  parameters:{type:'object',properties:{query:{type:'string'},path:{type:'string'},start:{type:'integer'},end:{type:'integer'}}} };
const captureSchema={name:'test_capture',description:'Read the fixture test capture',parameters:{type:'object',properties:{ref:{type:'string'}},required:['ref']}};
const normalSchemaBytes = jsonBytes([readSchema,searchSchema,captureSchema]);
const selectiveSchemaBytes=jsonBytes({name:'di_selective_fixture',description:'Render reviewed committed context',parameters:{type:'object',properties:{objective:{type:'string'}},required:['objective']}});
const schemaView = async (client:Client) => ({
  initialization:{serverInfo:client.getServerVersion(),capabilities:client.getServerCapabilities(),instructions:client.getInstructions()},
  tools:await client.listTools()
});
type Overhead = { catalogBytes: number; initializationBytes: number };
function overhead(view: Awaited<ReturnType<typeof schemaView>>, baseline: Awaited<ReturnType<typeof schemaView>>): Overhead {
  return { catalogBytes: jsonBytes(view.tools) - jsonBytes(baseline.tools),
    initializationBytes: jsonBytes(view.initialization) - jsonBytes(baseline.initialization) };
}
function latency(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (p: number) => sorted.length ? Number(sorted[Math.ceil(sorted.length * p) - 1].toFixed(3)) : null;
  return { n: sorted.length, p50Ms: at(0.5), p95Ms: at(0.95) };
}
type Range = {path:string;start:number;end:number;text:string};
type FixtureTask = {id:string;prompt:string;path:string;query:string|null;gold:{start:number;end:number}};
function exactRecall(files:Record<string,string>, task:FixtureTask, rows:Range[]) {
  const found = new Set<number>();
  let escapes = 0, invalidSlices = 0;
  for (const row of rows) {
    if (!Object.hasOwn(files,row.path) || !row.path.startsWith('src/')) { escapes++; continue; }
    const lines = splitContextGatewayLines(files[row.path]);
    if (row.start < 1 || row.end < row.start || row.end > lines.length ||
      row.text !== lines.slice(row.start-1,row.end).join('')) { invalidSlices++;continue; }
    if (row.path === task.path) for(let n=row.start;n<=row.end;n++)found.add(n);
  }
  const total=task.gold.end-task.gold.start+1;
  let hit=0;for(let n=task.gold.start;n<=task.gold.end;n++)if(found.has(n))hit++;
  return {hit,total,escapes,invalidSlices,eligible:hit===total&&escapes===0&&invalidSlices===0};
}
function transcript(task:FixtureTask, strategy:string, catalogBytes:number, initializationBytes=0) {
  let requestBytes=0,responseBytes=0,calls=0,repeatedReads=0,failures=0;
  const samples: number[] = [];
  const seen=new Set<string>();
  const start=performance.now();
  return {
    add(name:string,args:unknown,result:unknown,readKey?:string,failed=false,callMs?:number) {
      requestBytes+=jsonBytes({name,arguments:args});responseBytes+=jsonBytes(result);calls++;
      if(readKey){if(seen.has(readKey))repeatedReads++;seen.add(readKey);}
      if(failed)failures++;
      if(callMs!==undefined)samples.push(callMs);
    },
    finish(recall:ReturnType<typeof exactRecall>|null) {
      const definitionsBytes=catalogBytes+initializationBytes,promptBytes=jsonBytes(task.prompt);
      const totalBytes=promptBytes+definitionsBytes+requestBytes+responseBytes;
      return {case:task.id,strategy,promptBytes,definitionsBytes,catalogBytes,initializationBytes,requestBytes,responseBytes,calls,repeatedReads,failures,totalBytes,
        approximateTokens:Math.ceil(totalBytes/4),fixtureLatencyMs:Math.round(performance.now()-start),
        sdkCallLatency:latency(samples),recall,actualTokens:null,actualCost:null,acceptedTasks:null};
    }
  };
}
async function benchmarkSource(t:TestContext,client:Client|null,files:Record<string,string>,task:FixtureTask,added:Overhead,repo:{root:string;hash:string}) {
  // Search all allowed fixture files, without selecting the oracle path first.
  // Known ranges are supplied in the task prompt.
  const hits=task.query?Object.entries(files).flatMap(([path,content])=>splitContextGatewayLines(content).flatMap((text,i)=>text.includes(task.query!)?[{path,line:i+1,text}]:[])):[];
  if(task.query)assert.equal(hits.length,1);
  const path=task.query?hits[0].path:task.path;
  const lines=splitContextGatewayLines(files[path]);
  const found=task.query===null?task.gold.start:hits[0].line;
  assert.ok(found>0);
  const end=task.query===null?task.gold.end:found+3;
  const nativeRange=(start:number,last:number):Range=>({path,start,end:last,text:lines.slice(start-1,last).join('')});
  const variants=[];
  for(const kind of ['native-normal-fixture','native-exact-fixture','native-gateway-unused-fixture','code-mode-fixture'] as const) {
    const noUse=kind==='native-gateway-unused-fixture';
    if(noUse&&!client)continue;
    const batch=kind==='code-mode-fixture';
    const m=transcript(task,kind,batch?jsonBytes([batchSchema]):normalSchemaBytes+(noUse?added.catalogBytes:0),noUse?added.initializationBytes:0);
    const exact=kind==='native-exact-fixture'||batch;
    const r=exact?nativeRange(found,end):nativeRange(1,lines.length);
    if(task.query && !batch)m.add('search',{query:task.query},{matches:hits});
    m.add(batch?'code_mode_fixture':'read',batch?(task.query?{query:task.query}:{path,start:found,end}):{path,start:r.start,end:r.end},
      {content:[{type:'text',text:JSON.stringify(r)}]},r.path+':'+r.start+':'+r.end);
    variants.push(m.finish(exactRecall(files,task,[r])));
  }
  assert.ok(variants.every(v=>v.recall?.eligible));
  if(client)assert.equal(variants.find(v=>v.strategy==='native-gateway-unused-fixture')!.totalBytes-variants[0].totalBytes,
    added.catalogBytes+added.initializationBytes);
  const m=transcript(task,'di-selective-render',normalSchemaBytes+selectiveSchemaBytes);
  const retrieval=retrieveCommittedContext({schemaVersion:1,checkout:repo.root,allowedPrefixes:['src'],maxOutputBytes:16384,
    task:{taskId:'TASK-GW-BENCH',revision:{algorithm:'sha1',hash:repo.hash},objective:task.prompt,
      requirements:[{id:'REQ-01',text:task.prompt}],focusPaths:task.query===null?[task.path]:[]}});
  const rendered=renderContextPack(retrieval.pack,8192);
  assert.equal(verifyContextRender(retrieval.pack,rendered.rendered,rendered.sidecar),true);
  const selected=JSON.parse(rendered.rendered).untrustedData as [string,string,number,number,string][];
  m.add('di_selective_fixture',{objective:task.prompt},{content:[{type:'text',text:rendered.rendered}]});
  const selectiveRecall=exactRecall(files,task,selected.map(([,path,start,end,text])=>({path,start,end,text})));
  assert.equal(selectiveRecall.escapes,0);assert.equal(selectiveRecall.invalidSlices,0);
  variants.push(m.finish(selectiveRecall));
  if(client)for(const strategy of ['gateway-minimal','gateway-skeleton-first','gateway-minimal-reread'] as const) {
    const g=transcript(task,strategy,normalSchemaBytes+added.catalogBytes,added.initializationBytes);
    const rows:Range[]=[];
    const send=async(req:Record<string,unknown>,readKey?:string)=>{
      const args={schemaVersion:1,contextRef,budget:{maxResponseBytes:16384},...req};
      const before=performance.now();
      const response=await call(client,args), elapsed=performance.now()-before, text=oneText(response);
      const parsed=ContextGatewayResponseV1Schema.parse(JSON.parse(text));
      assert.equal(text,serializeContextGatewayResponse(parsed));
      g.add('context_gateway',{request:args},response,readKey,parsed.status==='blocked'||parsed.status==='unavailable',elapsed);
      assert.ok(!text.includes('ESCAPE-MARKER-FIXTURE'));
      return parsed;
    };
    let start=task.gold.start,stop=task.gold.end,selectedPath=task.path;
    if(task.query){
      const search=await send({operation:'search',query:task.query});
      assert.equal(search.operation,'search');assert.equal(search.status,'ok');
      const matches=search.data.items.flatMap(item=>item.matches.filter(match=>!match.truncated&&match.text.includes(task.query!)).map(match=>({path:item.path,line:match.line})));
      assert.equal(matches.length,1);assert.equal(matches[0].path,task.path);
      selectedPath=matches[0].path;start=matches[0].line;stop=start+3;
    }
    if(strategy==='gateway-skeleton-first'){
      const skeleton=await send({operation:'skeleton',path:selectedPath});
      assert.equal(skeleton.operation,'skeleton');assert.equal(skeleton.status,'ok');
      if(task.query){
        const symbol=skeleton.data.items[0].symbols.find(s=>s.name===task.query);
        assert.ok(symbol);start=symbol.startLine;stop=start+3;
      }
    }
    const exact={operation:'slice',path:selectedPath,startLine:start,endLine:stop};
    for(let i=0;i<(strategy==='gateway-minimal-reread'?2:1);i++){
      const response=await send(exact,selectedPath+':'+start+':'+stop);
      assert.equal(response.operation,'slice');assert.equal(response.status,'ok');
      for(const row of response.data.items)rows.push({path:row.path,start:row.startLine,end:row.endLine,text:row.content});
    }
    const row=g.finish(exactRecall(files,task,rows));assert.ok(row.recall?.eligible);
    variants.push(row);
  }
  const normal=variants[0], exact=variants[1], minimal=variants.find(v=>v.strategy==='gateway-minimal');
  const comparison=!!(minimal?.recall?.eligible&&normal.recall?.eligible&&exact.recall?.eligible);
  const selection=selectGatewayRoute({task:task.query===null?'small-or-known-range':'large-source',
    grant:client?'source':'none',nativeTotalBytes:exact.totalBytes,gatewayTotalBytes:minimal?.totalBytes??null,
    mandatoryEvidencePreserved:comparison});
  if(task.query===null)assert.equal(selection.route,'native');
  if(minimal){
    const reread=variants.find(v=>v.strategy==='gateway-minimal-reread')!;
    assert.equal(reread.calls,minimal.calls+1);
    assert.equal(reread.repeatedReads,1);
    assert.ok(reread.totalBytes>minimal.totalBytes);
  }
  const result={case:task.id,variants,comparable:comparison,
    relativeToNativeNormal:comparison?1-minimal.totalBytes/normal.totalBytes:null,
    relativeToNativeExact:comparison?1-minimal.totalBytes/exact.totalBytes:null,
    selection,
    actualTokenSavings:null};
  t.diagnostic(JSON.stringify(result));
  return result;
}

test('GW.6 offline benchmark: count MCP schema overhead, exact evidence, rereads and output verdict gates', {timeout:30000}, async t=>{
  const f=await fixture(t), planDir=join(f.root,'plan'), root=join(f.root,'snapshot'), src=join(root,'src');
  await mkdir(planDir,{mode:0o700});await mkdir(src,{recursive:true,mode:0o700});
  const small=["import { Component } from '@angular/core';","@Component({selector:'app-invoice',template:'<p>Invoice</p>'})",
    'export class InvoiceComponent {','  formatTotal(cents: number) {','    return (cents / 100).toFixed(2) + " €";','  }','}'].join('\r\n')+'\r\n';
  const actions=['invoice','receipt','shipment','warehouse','package','account','customer','refund','discount','calendar',
    'dispatch','delivery','stock','reorder','pricing','tax','quote','return','tracking','label','service','address','route','carrier',
    'pickup','billing','audit','payment','settlement','notification','schedule','manifest'];
  const large=actions.map((name,i)=>[
    'export function '+(name==='dispatch'?'computeDispatchFee':'calculate'+name[0].toUpperCase()+name.slice(1))+'(weight: number, priority: boolean) {',
    '  const band = weight > '+(i+2)+' ? '+(i+5)+' : '+(i+2)+';',
    '  const handling = priority ? band * 2 : band;',
    '  return { kind: "'+name+'", fee: handling, units: weight };',
    '}',''
  ].join('\n')).join('\n');
  const files={'src/invoice.component.ts':small,'src/logistics.ts':large};
  const tasks:FixtureTask[]=[
    {id:'frontend-known-small',prompt:'Read src/invoice.component.ts lines 4–6 to preserve formatTotal and euro formatting.',path:'src/invoice.component.ts',query:null,gold:{start:4,end:6}},
    {id:'backend-unknown-large',prompt:'Find computeDispatchFee and preserve its weight band, handling and returned fee.',path:'src/logistics.ts',query:'computeDispatchFee',gold:{start:61,end:64}}
  ];
  // Independent expected position for the hand-authored backend fixture.
  assert.ok(splitContextGatewayLines(large)[60].includes('computeDispatchFee'));
  for(const [path,text] of Object.entries(files)){await writeFile(join(root,path),text,{mode:0o400});}
  await writeFile(join(root,'outside.txt'),'ESCAPE-MARKER-FIXTURE computeDispatchFee\n',{mode:0o400}); // neither admitted nor declared
  await chmod(src,0o500);await chmod(root,0o500);
  // A separate synthetic committed checkout; NEVER grant live project files.
  const repoRoot=join(f.root,'repo');await mkdir(join(repoRoot,'src'),{recursive:true,mode:0o700});
  await mkdir(join(repoRoot,'outside'));
  for(const [path,text] of Object.entries(files))await writeFile(join(repoRoot,path),text);
  await writeFile(join(repoRoot,'outside','note.txt'),'ESCAPE-MARKER-FIXTURE computeDispatchFee\n');
  const git=(...args:string[])=>{
    const r=spawnSync('/usr/bin/git',['-c','core.hooksPath=/dev/null',...args],{cwd:repoRoot,encoding:'utf8',timeout:5000,
      env:{PATH:'/usr/bin:/bin',LC_ALL:'C',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null',
        GIT_AUTHOR_DATE:'2000-01-01T00:00:00Z',GIT_COMMITTER_DATE:'2000-01-01T00:00:00Z'}});
    assert.equal(r.status,0);return r.stdout.trim();
  };
  git('init','-q','--initial-branch=develop','--object-format=sha1');git('config','user.name','Synthetic benchmark');git('config','user.email','fixture@example.invalid');
  git('add','-A');git('commit','-qm','Gateway benchmark fixtures');const repo={root:repoRoot,hash:git('rev-parse','HEAD')};
  const source={schemaVersion:1,projectId:'PROJECT-BENCH',sessionId:'SESSION-BENCH',contextRef,
    snapshot:{root,revision:{algorithm:'sha1',hash:repo.hash},files:Object.entries(files).map(([path,text])=>({path,size:Buffer.byteLength(text),sha256:digest(text)}))},
    scope:{allowedPrefixes:['src']}};
  let supported=false;
  try {supported=supportsAnchoredNofollowRead()&&snapshotMountTopologyAllowed(await readFile('/proc/self/mountinfo','utf8'),root);}catch{/* fail closed */}
  if(process.env.GITHUB_ACTIONS==='true')assert.ok(supported,'positive source benchmark is required in CI');
  const noise=Array.from({length:300},(_,i)=>'runner processed fixture case '+(i+1)+' with bounded intermediate state and local assertion diagnostics').join('\n')+'\n';
  const captures=[
    {...output.captures[0],outputRef:'OUT-UNKNOWN',exitCode:0,stdout:noise,structured:{format:'generic',failures:[],gates:[]},truncated:{stdout:true,stderr:false}},
    {...output.captures[0],outputRef:'OUT-PASS',exitCode:0,stdout:noise,structured:{format:'generic',summary:{total:300,passed:300,failed:0,skipped:0}}},
    {...output.captures[0],outputRef:'OUT-FAIL',exitCode:0,stdout:noise+'not ok 301 - dispatch fee assertion\n'},
  ];
  const env={DI_MCP_ENABLED:'true',DI_MCP_PLAN_DIR:planDir};
  const without=await openClient(env);
  let disabled:Awaited<ReturnType<typeof schemaView>>;
  try{disabled=await schemaView(without);assert.deepEqual(disabled.tools.tools.map(x=>x.name),['learning_plan']);}
  finally{await without.close();}
  const catalog=async (client:Client, grant:'source'|'output')=>{
    const view=await schemaView(client);assert.deepEqual(view.tools.tools.map(x=>x.name).sort(),['context_gateway','learning_plan']);
    const added=overhead(view,disabled),addedBytes=added.catalogBytes+added.initializationBytes;
    assert.ok(addedBytes>0);
    t.diagnostic(JSON.stringify({kind:'mcp-definition-proxy',grant,disabledBytes:jsonBytes(disabled),enabledBytes:jsonBytes(view),
      ...added,addedBytes,addedHeuristicTokens:Math.ceil(addedBytes/4),actualProviderTokens:null,client:'synthetic MCP SDK stdio',providerOverhead:null}));
    return added;
  };
  const withSource=supported?await openClient({...env,...await f.set({schemaVersion:1,source})}):null;
  const cases=[];
  try{
    const added=withSource?await catalog(withSource,'source'):{catalogBytes:0,initializationBytes:0};
    if(withSource){
      const denied=ContextGatewayResponseV1Schema.parse(JSON.parse(oneText(await call(withSource,{...sliceRequest,path:'outside.txt'}))));
      assert.equal(denied.status,'blocked');assert.deepEqual(denied.data.items,[]);
      assert.equal(denied.completeness.reason,'path-not-allowed');
    }
    else t.diagnostic(JSON.stringify({kind:'source-gateway-benchmark',status:'unavailable',reason:'unsupported-sealed-mount',actualTokenSavings:null}));
    for(const task of tasks)cases.push(await benchmarkSource(t,withSource,files,task,added,repo));
  }finally{await withSource?.close();}
  const withOutput=await openClient({...env,...await f.set({schemaVersion:1,output:{...output,captures}})});
  try{
    const added=await catalog(withOutput,'output');
    for(const capture of captures){
      const task={id:capture.outputRef,prompt:'Inspect the test result and preserve mandatory evidence.',path:'',query:null,gold:{start:1,end:1}};
      const native=transcript(task,'native-capture-fixture',normalSchemaBytes);
      const captureArgs={ref:capture.outputRef},captureResult={content:[{type:'text',text:JSON.stringify(capture)}]};
      native.add('test_capture',captureArgs,captureResult);
      const n=native.finish(null);
      const nativeIdle=transcript(task,'native-gateway-unused-fixture',normalSchemaBytes+added.catalogBytes,added.initializationBytes);
      nativeIdle.add('test_capture',captureArgs,captureResult);
      const idle=nativeIdle.finish(null);
      assert.equal(idle.totalBytes-n.totalBytes,added.catalogBytes+added.initializationBytes);
      const bounded=transcript(task,'native-bounded-capture-fixture',normalSchemaBytes);
      const {stdout,stderr,...metadata}=capture;
      assert.equal(stderr,'');
      const tap=splitContextGatewayLines(stdout).flatMap((text,i)=>text.startsWith('not ok ')?[{line:i+1,text}]:[]);
      bounded.add('search',{query:'not ok '},{matches:tap});
      bounded.add('test_capture',captureArgs,{metadata});
      const nativeBounded=bounded.finish(null);
      const g=transcript(task,'gateway-output',normalSchemaBytes+added.catalogBytes,added.initializationBytes);
      const req={...outputRequest,outputRef:capture.outputRef,budget:{maxResponseBytes:8192}};
      const before=performance.now();
      const raw=await call(withOutput,req),elapsed=performance.now()-before,text=oneText(raw);
      const response=ContextGatewayOutputCompactionResponseV1Schema.parse(JSON.parse(text));assert.equal(text,serializeContextGatewayOutputResponse(response));
      const item=response.data.items[0];assert.ok(item);assert.equal(response.nextCursor,null,'all required evidence in this fixture fits');
      const expected=capture.outputRef==='OUT-UNKNOWN'?'unknown':capture.outputRef==='OUT-PASS'?'pass':'fail';
      const structured='structured' in metadata?metadata.structured:null;
      assert.equal(item.verdict.status,expected);
      if(expected==='unknown'){
        assert.ok(item.verdict.reasons.includes('incomplete-evidence'));
        assert.equal(metadata.truncated.stdout,true);
        assert.deepEqual(structured,{format:'generic',failures:[],gates:[]});
      }
      if(expected==='fail'){
        assert.equal(tap.length,1);
        assert.equal(tap[0].text,'not ok 301 - dispatch fee assertion\n');
        assert.ok(item.evidence.some(e=>e.required&&e.text.includes(tap[0].text.trimEnd())));
      }
      if(expected==='pass'){
        assert.deepEqual(structured,{format:'generic',summary:{total:300,passed:300,failed:0,skipped:0}});
        assert.equal(item.runner?.summary?.passed,300);
      }
      g.add('context_gateway',{request:req},raw,capture.outputRef,false,elapsed);
      const gw=g.finish(null);
      const reread=transcript(task,'gateway-output-reread',normalSchemaBytes+added.catalogBytes,added.initializationBytes);
      reread.add('context_gateway',{request:req},raw,capture.outputRef,false,elapsed);
      const secondStart=performance.now();
      const second=await call(withOutput,req),secondElapsed=performance.now()-secondStart;
      assert.equal(oneText(second),text);
      reread.add('context_gateway',{request:req},second,capture.outputRef,false,secondElapsed);
      const gwReread=reread.finish(null);
      assert.equal(gwReread.repeatedReads,1);
      assert.equal(gwReread.totalBytes-gw.totalBytes,gw.requestBytes+gw.responseBytes);
      const selection=selectGatewayRoute({task:'large-output',grant:'output',nativeTotalBytes:n.totalBytes,gatewayTotalBytes:gw.totalBytes,
        mandatoryEvidencePreserved:expected!=='unknown'});
      assert.equal(selection.route,expected==='unknown'?'native':'gateway-output');
      const boundedSelection=selectGatewayRoute({task:'large-output',grant:'output',nativeTotalBytes:nativeBounded.totalBytes,
        gatewayTotalBytes:gw.totalBytes,mandatoryEvidencePreserved:expected!=='unknown'});
      assert.equal(boundedSelection.route,'native');
      t.diagnostic(JSON.stringify({kind:'output-verdict-benchmark',case:task.id,verdict:expected,native:n,nativeIdle:idle,
        nativeBounded,gateway:gw,gatewayReread:gwReread,selection,boundedSelection,
        eligibleForByteComparison:expected!=='unknown',relativeBytes:expected==='unknown'?null:1-gw.totalBytes/n.totalBytes,actualTokenSavings:null}));
    }
    const eligible=cases.flatMap(c=>c.relativeToNativeNormal===null?[]:[c.relativeToNativeNormal]).sort((a,b)=>a-b);
    const median=eligible.length?(eligible[Math.floor((eligible.length-1)/2)]+eligible[Math.floor(eligible.length/2)])/2:null;
    t.diagnostic(JSON.stringify({kind:'gw6-summary',sourceCases:cases.length,comparableCases:eligible.length,
      medianRelativeToNativeNormal:median,smallNoRegression:typeof cases[0]?.relativeToNativeExact==='number'?cases[0].relativeToNativeExact>=0:null,
      adoption:'experimental-fallback',inferencePerformed:false,actualTokenSavings:null,actualCost:null,taskAcceptance:null}));
  }finally{await withOutput.close();}
});
