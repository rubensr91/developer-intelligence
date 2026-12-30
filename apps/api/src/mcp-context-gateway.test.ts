import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ContextGatewayResponseV1Schema, serializeContextGatewayResponse } from './delivery/context-gateway';
import { ContextGatewayOutputCompactionResponseV1Schema, serializeContextGatewayOutputResponse } from './delivery/context-gateway-output';
import { snapshotMountTopologyAllowed, supportsAnchoredNofollowRead } from './delivery/context-gateway-reader';
import { openContextGatewayGrant } from './mcp/context-gateway';
import { createReadOnlyMcp } from './mcp/server';
import { gatewayObservationView } from './delivery/context-gateway-observation';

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
    t.diagnostic('Host mount topology unsupported; verified fail-closed. Positive source stdio required in CI.');
    return;
  }
  const client = await openClient(env);
  try {
    for (const request of [sliceRequest, { schemaVersion: 1, contextRef, operation: 'search', query: 'fixture', budget: { maxResponseBytes: 4096 } },
      { schemaVersion: 1, contextRef, operation: 'skeleton', path: 'src/example.ts', budget: { maxResponseBytes: 4096 } }]) {
      const text = oneText(await call(client, request));
      const response = ContextGatewayResponseV1Schema.parse(JSON.parse(text));
      assert.equal(response.status, 'ok');
      assert.equal(text, serializeContextGatewayResponse(response));
      assert.ok(!text.includes(root));
      const sample = gatewayObservationView(observations, true).observation;
      assert.equal(sample?.operation, request.operation);
      assert.equal(sample?.responseBytes, Buffer.byteLength(text));
      assert.equal(sample?.sourceBytes, response.metrics.sourceBytes);
      assert.equal(sample?.estimatedTokens, null);
      assert.equal(sample?.observedTokens, null);
    }
    const skeletonRequest = { schemaVersion: 1, contextRef, operation: 'skeleton', path: 'src/example.ts', budget: { maxResponseBytes: 4096 } };
    const warm = oneText(await call(client, skeletonRequest));
    assert.equal(oneText(await call(client, skeletonRequest)), warm);
    await chmod(path, 0o600);
    const denied = ContextGatewayResponseV1Schema.parse(JSON.parse(oneText(await call(client, skeletonRequest))));
    assert.equal(denied.status, 'blocked');
    assert.equal(denied.completeness.reason, 'snapshot-mutable');
    assert.deepEqual(denied.data.items, []);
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
