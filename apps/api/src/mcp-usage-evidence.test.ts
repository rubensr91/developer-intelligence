import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { NestFactory } from '@nestjs/core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { AppModule } from './app';
import { MCP_USAGE_EVIDENCE_TTL_MS } from './delivery/mcp-usage-evidence';
import { autoOpenCodeSessionKey } from './delivery/opencode-session-key';
import { prepareLearningPlan } from './mcp/learning';

const cli = join(__dirname, 'mcp-cli.ts');
const instanceId = 'INSTANCE-OPENCODE';
const sessionA = 'ses_fixtureA';
const sessionB = 'ses_fixtureB';
const sessionC = 'ses_fixtureC';
const keyA = autoOpenCodeSessionKey(instanceId, sessionA);
const keyB = autoOpenCodeSessionKey(instanceId, sessionB);
const keyC = autoOpenCodeSessionKey(instanceId, sessionC);

function sessionRow(sessionId: string, agentId: string, at: string) {
  return {
    sessionId, agentId, binding: null, model: null,
    startedAt: at, heartbeatAt: at, lastActivityAt: at,
    state: 'idle' as const, revision: 1,
    declaredCapabilities: ['observe' as const], probedCapabilities: ['observe' as const],
    usage: null,
    events: [{ revision: 1, at, state: 'idle' as const, kind: 'registered' as const, referenceId: null }],
  };
}

function fixture() {
  const base = mkdtempSync(join(realpathSync(tmpdir()), 'di-mcp-usage-http-'));
  chmodSync(base, 0o700);
  const overlay = join(base, 'overlay');
  const registry = join(base, 'registry');
  const plan = join(base, 'plan');
  for (const directory of [overlay, registry, plan]) {
    mkdirSync(directory, { mode: 0o700 });
    chmodSync(directory, 0o700);
  }
  writeFileSync(join(overlay, 'usage-config.json'), JSON.stringify({
    schemaVersion: 1, client: 'opencode', instanceId,
  }), { mode: 0o600 });
  writeFileSync(join(registry, 'registry.json'), JSON.stringify({ schemaVersion: 1, sources: [
    { instanceId, adapter: 'opencode', version: '2.6.6', mode: 'external', retention: 'live' },
  ] }), { mode: 0o600 });
  writeFileSync(join(registry, 'opencode-observer.json'), JSON.stringify({
    schemaVersion: 2, instanceId, discovery: 'active',
  }), { mode: 0o600 });
  const at = new Date().toISOString();
  writeFileSync(join(registry, `${instanceId}.json`), JSON.stringify({
    schemaVersion: 1, instanceId, adapter: 'opencode', version: '2.6.6',
    sequence: 1, observedAt: at, kind: 'snapshot', discovery: 'active',
    sessions: [
      sessionRow(keyA, 'AGENT-USAGE-A', at),
      sessionRow(keyB, 'AGENT-USAGE-B', at),
      sessionRow(keyC, 'AGENT-USAGE-C', at),
    ],
  }), { mode: 0o600 });
  writeFileSync(join(plan, 'learning-plan.json'), JSON.stringify(prepareLearningPlan({
    status: 'not-configured', items: [],
  })), { mode: 0o600 });
  return { base, overlay, registry, plan, clean: () => rmSync(base, { recursive: true, force: true }) };
}

async function openClient(env: Record<string, string>, clientInfo = { name: 'synthetic-opencode-usage-fixture', version: '1.0.0' }) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', cli, '--serve'],
    env: { PATH: process.env.PATH ?? '', ...env },
    stderr: 'pipe',
  });
  const client = new Client(clientInfo);
  try { await client.connect(transport, { timeout: 10000 }); return client; }
  catch (error) { await transport.close(); throw error; }
}

async function callPlan(client: Client, meta?: Record<string, unknown> | null) {
  const params = { name: 'learning_plan', arguments: { limit: 1 }, ...(meta ? { _meta: meta } : {}) };
  return client.callTool(params as Parameters<Client['callTool']>[0]);
}

async function startApi(env: NodeJS.ProcessEnv) {
  const app = await NestFactory.create(AppModule.register({
    pool: null, env: { RADAR_SOURCES: 'none', ...env },
  }), { logger: false, bodyParser: false });
  await app.listen(0, '127.0.0.1');
  return { app, origin: await app.getUrl() };
}

async function feed(origin: string, headers?: Record<string, string>) {
  const response = await fetch(`${origin}/api/agents`, headers ? { headers } : undefined);
  assert.equal(response.status, 200);
  return response.json() as Promise<{ sessions: Array<Record<string, unknown>> }>;
}

async function waitFor<T>(check: () => T | Promise<T | false | undefined | null>, timeout = 5000): Promise<T> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('Synthetic fixture wait timeout');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('real stdio MCP usage evidence is opt-in, session-isolated, local-only on the API and never blocks tools', { timeout: 30000 }, async () => {
  const f = fixture();
  let client: Client | undefined;
  let local: Awaited<ReturnType<typeof startApi>> | undefined;
  let remote: Awaited<ReturnType<typeof startApi>> | undefined;
  let unconfigured: Awaited<ReturnType<typeof startApi>> | undefined;
  let noOverlayClient: Client | undefined;
  try {
    const mcpEnv = {
      DI_MCP_ENABLED: 'true',
      DI_MCP_PLAN_DIR: f.plan,
      DI_MCP_AGENT_REGISTRY_DIR: f.registry,
      DI_MCP_USAGE_EVIDENCE_DIR: f.overlay,
    };
    client = await openClient(mcpEnv, { name: 'INSTANCE-SPOOF', version: '9.9.9' });
    const tools = await client.listTools();
    assert.deepEqual(tools.tools.map(tool => tool.name).sort(), ['agent_observations', 'learning_plan']);
    assert.ok(tools.tools.every(tool => tool.annotations?.readOnlyHint && tool.annotations?.destructiveHint === false));

    const first = await callPlan(client, { 'ai.opencode/sessionID': sessionA });
    assert.equal(first.isError, undefined);
    assert.equal(JSON.stringify(first).includes('mcpUsage'), false);
    assert.equal(JSON.stringify(first).includes(sessionA), false);
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name).sort(), ['agent_observations', 'learning_plan']);
    const markerA = join(f.overlay, `${keyA}.json`);
    await waitFor(() => existsSync(markerA));
    const filesAfterA = readdirSync(f.overlay).sort();
    assert.deepEqual(filesAfterA, ['usage-config.json', `${keyA}.json`].sort());
    const markerAText = readFileSync(markerA, 'utf8');
    assert.equal(markerAText.includes(sessionA), false);
    assert.equal(readdirSync(f.overlay).some(name => name.includes('ses_')), false);

    local = await startApi({ DI_AGENT_REGISTRY_DIR: f.registry, DI_MCP_USAGE_EVIDENCE_DIR: f.overlay });
    const localOrigin = local.origin;
    let body = await waitFor(async () => {
      const next = await feed(localOrigin);
      return next.sessions.find(item => item.sessionId === keyA)?.mcpUsageObserved === true ? next : false;
    });
    const row = (sessionId: string) => body.sessions.find(item => item.sessionId === sessionId);
    assert.equal(row(keyA)?.mcpUsageObserved, true);
    assert.equal(row(keyB)?.mcpUsageObserved, false);
    assert.equal(row(keyC)?.mcpUsageObserved, false);
    assert.equal(JSON.stringify(body).includes(sessionA), false);
    assert.deepEqual(await (await fetch(`${local.origin}/api/health`)).json(), { status: 'ok' });
    const health = await (await fetch(`${local.origin}/api/agents/health`)).json();
    assert.equal(JSON.stringify(health).includes('mcpUsage'), false);
    const relay = await (await fetch(`${local.origin}/api/agents/relay-history`)).json();
    assert.equal(JSON.stringify(relay).includes('mcpUsage'), false);

    const second = await callPlan(client, { 'ai.opencode/sessionID': sessionB });
    assert.equal(second.isError, undefined);
    const markerB = join(f.overlay, `${keyB}.json`);
    await waitFor(() => existsSync(markerB));
    assert.equal(readFileSync(markerA, 'utf8'), markerAText);
    assert.deepEqual(readdirSync(f.overlay).sort(), ['usage-config.json', `${keyA}.json`, `${keyB}.json`].sort());
    body = await waitFor(async () => {
      const next = await feed(localOrigin);
      return next.sessions.find(item => item.sessionId === keyB)?.mcpUsageObserved === true ? next : false;
    });
    assert.equal(row(keyA)?.mcpUsageObserved, true);
    assert.equal(row(keyB)?.mcpUsageObserved, true);
    assert.equal(row(keyC)?.mcpUsageObserved, false);

    for (const invalidMeta of [null, { 'ai.opencode/sessionID': 'ses_bad-id' }, { 'ai.opencode/sessionID': 42 }]) {
      assert.equal((await callPlan(client, invalidMeta)).isError, undefined);
    }
    const filesAfterInvalid = readdirSync(f.overlay).sort();
    assert.deepEqual(filesAfterInvalid, ['usage-config.json', `${keyA}.json`, `${keyB}.json`].sort());
    body = await feed(local.origin);
    assert.equal(row(keyC)?.mcpUsageObserved, false);

    const spoofed = await callPlan(client, { 'ai.opencode/sessionID': sessionC, instanceId: 'INSTANCE-SPOOF' });
    assert.equal(spoofed.isError, undefined);
    const markerC = join(f.overlay, `${keyC}.json`);
    await waitFor(() => existsSync(markerC));
    assert.equal(readFileSync(markerC, 'utf8').includes('INSTANCE-SPOOF'), false);
    assert.deepEqual(readdirSync(f.overlay).sort(), ['usage-config.json', `${keyA}.json`, `${keyB}.json`, `${keyC}.json`].sort());
    body = await waitFor(async () => {
      const next = await feed(localOrigin);
      return next.sessions.find(item => item.sessionId === keyC)?.mcpUsageObserved === true ? next : false;
    });
    assert.equal(row(keyC)?.mcpUsageObserved, true);

    writeFileSync(markerA, JSON.stringify({
      schemaVersion: 1, observedAt: new Date(Date.now() - MCP_USAGE_EVIDENCE_TTL_MS - 1000).toISOString(),
    }), { mode: 0o600 });
    body = await feed(local.origin);
    assert.equal(row(keyA)?.mcpUsageObserved, false);
    assert.equal(row(keyB)?.mcpUsageObserved, true);

    const beforeFailure = readFileSync(markerB, 'utf8');
    chmodSync(f.overlay, 0o500);
    const duringFailure = await callPlan(client, { 'ai.opencode/sessionID': sessionB });
    assert.equal(duringFailure.isError, undefined);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(readFileSync(markerB, 'utf8'), beforeFailure);
    const unavailableBody = await feed(local.origin);
    assert.equal(unavailableBody.sessions.some(item => item.mcpUsageObserved === true), false);
    chmodSync(f.overlay, 0o700);

    writeFileSync(join(f.overlay, 'usage-config.json'), JSON.stringify({
      schemaVersion: 1, client: 'other', instanceId,
    }), { mode: 0o600 });
    const configRevoked = await feed(local.origin);
    assert.equal(configRevoked.sessions.every(item => !Object.hasOwn(item, 'mcpUsageObserved')), true);
    writeFileSync(join(f.overlay, 'usage-config.json'), JSON.stringify({
      schemaVersion: 1, client: 'opencode', instanceId,
    }), { mode: 0o600 });
    writeFileSync(join(f.registry, 'opencode-observer.json'), JSON.stringify({
      instanceId, sessions: [{ openCodeSessionId: sessionB, agentId: 'AGENT-USAGE-B', binding: null }],
    }), { mode: 0o600 });
    const selectionRevoked = await feed(local.origin);
    assert.equal(selectionRevoked.sessions.every(item => !Object.hasOwn(item, 'mcpUsageObserved')), true);
    writeFileSync(join(f.registry, 'opencode-observer.json'), JSON.stringify({
      schemaVersion: 2, instanceId, discovery: 'active',
    }), { mode: 0o600 });

    unconfigured = await startApi({ DI_AGENT_REGISTRY_DIR: f.registry });
    const unconfiguredBody = await feed(unconfigured.origin);
    assert.equal(unconfiguredBody.sessions.every(item => !Object.hasOwn(item, 'mcpUsageObserved')), true);

    const exampleCredential = createHash('sha256').update('synthetic mcp usage remote').digest('hex');
    const authorization = `Basic ${Buffer.from(`operator:${exampleCredential}`).toString('base64')}`;
    const localAuth = await startApi({
      DI_AUTH_MODE: 'single-user', DI_AUTH_PASSWORD: exampleCredential,
      DI_AGENT_REGISTRY_DIR: f.registry, DI_MCP_USAGE_EVIDENCE_DIR: f.overlay,
    });
    try {
      assert.equal((await fetch(`${localAuth.origin}/api/agents`)).status, 401);
      const authResponse = await fetch(`${localAuth.origin}/api/agents`, { headers: { Authorization: authorization } });
      assert.equal(authResponse.status, 200);
      const authBody = await authResponse.json() as { sessions: Array<Record<string, unknown>> };
      assert.equal(authBody.sessions.find(item => item.sessionId === keyB)?.mcpUsageObserved, true);
    } finally { await localAuth.app.close(); }
    remote = await startApi({
      DI_AUTH_MODE: 'single-user', DI_AUTH_PASSWORD: exampleCredential,
      DI_HTTPS_ORIGIN: 'https://di.example.invalid',
      DI_AGENT_REGISTRY_DIR: f.registry, DI_MCP_USAGE_EVIDENCE_DIR: f.overlay,
    });
    assert.equal((await fetch(`${remote.origin}/api/agents`)).status, 401);
    const remoteResponse = await fetch(`${remote.origin}/api/agents`, { headers: { Authorization: authorization } });
    assert.equal(remoteResponse.status, 200);
    const remoteBody = await remoteResponse.json() as { sessions: Array<Record<string, unknown>> };
    assert.equal(remoteBody.sessions.every(item => !Object.hasOwn(item, 'mcpUsageObserved')), true);
    assert.equal(JSON.stringify(remoteBody).includes('mcpUsageObserved'), false);
    assert.deepEqual(await (await fetch(`${remote.origin}/api/health`, { headers: { Authorization: authorization } })).json(), { status: 'ok' });

    noOverlayClient = await openClient({
      DI_MCP_ENABLED: 'true', DI_MCP_PLAN_DIR: f.plan, DI_MCP_AGENT_REGISTRY_DIR: f.registry,
    });
    const noOverlay = await callPlan(noOverlayClient, { 'ai.opencode/sessionID': sessionA });
    assert.equal(noOverlay.isError, undefined);
  } finally {
    await noOverlayClient?.close();
    await client?.close();
    await local?.app.close();
    await unconfigured?.app.close();
    await remote?.app.close();
    chmodSync(f.overlay, 0o700);
    f.clean();
  }
});
