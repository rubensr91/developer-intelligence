import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer as createHttpServer, type RequestListener } from 'node:http';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createPinNodeHttpServer, PinNodeStore } from './delivery/pin-node';
import { prepareLearningPlan } from './mcp/learning';
import { createReadOnlyMcp } from './mcp/server';

const cli = join(__dirname, 'mcp-cli.ts');
const apiRoot = join(__dirname, '..');
const selectionA = 'a'.repeat(64);
const selectionB = 'b'.repeat(64);
const head = createHash('sha256').update('synthetic-pin-head').digest('hex');

function launcherEnv(env: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...env,
    PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}`,
  };
}

function runPinCli(args: string[], env: NodeJS.ProcessEnv) {
  const result = spawnSync('pnpm', ['--silent', 'run', 'pin:node', ...args], {
    cwd: apiRoot,
    env: launcherEnv(env),
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

function fixture(t: TestContext) {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'di-mcp-pin-node-')));
  const xdg = join(parent, 'xdg');
  const home = join(parent, 'home');
  const credentials = join(parent, 'credentials');
  const plan = join(parent, 'plan');
  for (const dir of [home, credentials, plan]) {
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700);
  }
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  return {
    parent, xdg, home, credentials, plan,
    stateDir: join(xdg, 'di-pin-node'),
    env: { XDG_STATE_HOME: xdg, HOME: home },
    credentialPath: (id: string) => join(credentials, `${id}.json`),
  };
}

function enroll(f: ReturnType<typeof fixture>, id: string, role: 'reader' | 'writer',
  selection = role === 'reader' ? selectionA : selectionB) {
  const credentialFile = f.credentialPath(id);
  const output = runPinCli([
    'enroll', '--id', id, '--role', role,
    '--selection-digest', selection,
    '--credential-file', credentialFile,
  ], f.env);
  assert.equal(output.status, 'enrolled');
  const credential = JSON.parse(readFileSync(credentialFile, 'utf8')) as {
    schemaVersion: number; installationId: string; role: string; credential: string;
  };
  return { credentialFile, credential, credentialBytes: readFileSync(credentialFile) };
}

function grantReaderCli(f: ReturnType<typeof fixture>, installationId: string, name: string) {
  const credentialFile = join(f.credentials, name);
  const output = runPinCli([
    'grant-reader', '--id', installationId, '--credential-file', credentialFile,
  ], f.env);
  const credentialBytes = readFileSync(credentialFile);
  const credential = JSON.parse(credentialBytes.toString('utf8')) as {
    schemaVersion: number; installationId: string; role: string; credential: string;
  };
  return { credentialFile, credential, credentialBytes, output };
}

async function httpPin(origin: string, installationId: string, method: 'GET' | 'POST',
  credential: string, body?: unknown) {
  const response = await fetch(`${origin}/v1/installations/${installationId}/pin${method === 'POST' ? '/cas' : ''}`, {
    method,
    headers: {
      authorization: `Bearer ${credential}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: Record<string, unknown> = {};
  try { json = JSON.parse(text) as Record<string, unknown>; } catch { /* asserted by callers */ }
  return { status: response.status, json, text };
}

async function startNode(t: TestContext, stateDir: string) {
  const store = new PinNodeStore(stateDir);
  const server = createPinNodeHttpServer(store);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    server.closeAllConnections();
    await new Promise<void>(resolveClose => server.close(() => resolveClose()));
    store.close();
  };
  t.after(close);
  return { origin: `http://127.0.0.1:${address.port}`, store, close };
}

async function startHttp(t: TestContext, handler: RequestListener) {
  const server = createHttpServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolveClose => server.close(() => resolveClose()));
  });
  return { server, origin: `http://127.0.0.1:${address.port}` };
}

async function openClient(env: Record<string, string>) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', cli, '--serve'],
    env: { PATH: process.env.PATH ?? '', ...env },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'synthetic-pin-node-test', version: '1.0.0' });
  try {
    await client.connect(transport, { timeout: 10_000 });
    return client;
  } catch (error) {
    await transport.close().catch(() => undefined);
    throw error;
  }
}

async function callPin(client: Client, args: Record<string, unknown> = {}) {
  return client.callTool({ name: 'pin_node_status', arguments: args });
}

const pinEnv = (origin: string, credentialFile: string) => ({
  DI_MCP_ENABLED: 'true',
  DI_MCP_PIN_NODE_ORIGIN: origin,
  DI_MCP_PIN_NODE_CREDENTIAL_FILE: credentialFile,
});

test('MCP pin tool disabled without config and rejects invalid private configuration before serving', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const reader = enroll(f, 'INST-READER', 'reader');
  const writer = enroll(f, 'INST-WRITER', 'writer');
  const origin = 'http://127.0.0.1:8787';

  await assert.rejects(openClient({ DI_MCP_ENABLED: 'true' }));
  await assert.rejects(openClient({
    DI_MCP_ENABLED: 'true',
    DI_MCP_PIN_NODE_ORIGIN: origin,
  }));
  await assert.rejects(openClient({
    DI_MCP_ENABLED: 'true',
    DI_MCP_PIN_NODE_CREDENTIAL_FILE: reader.credentialFile,
  }));

  await assert.rejects(openClient({
    ...pinEnv('http://192.0.2.1:8787', reader.credentialFile),
  }));
  await assert.rejects(openClient({
    ...pinEnv('http://localhost:8787', reader.credentialFile),
  }));

  const invalidOrigins = [
    'https://127.0.0.1:8787',
    'http://127.0.0.1',
    'http://127.0.0.1:0',
    'http://127.0.0.1:8787/',
    'http://127.0.0.1:8787/path',
    'http://127.0.0.1:8787?x=1',
    'http://user@127.0.0.1:8787',
    'http://127.1:8787',
    'http://0.0.0.0:8787',
  ];
  for (const invalid of invalidOrigins) {
    await assert.rejects(createReadOnlyMcp({
      DI_MCP_ENABLED: 'true',
      DI_MCP_PIN_NODE_ORIGIN: invalid,
      DI_MCP_PIN_NODE_CREDENTIAL_FILE: reader.credentialFile,
    }));
  }

  const ipv6 = await openClient({
    ...pinEnv('http://[::1]:8787', reader.credentialFile),
  });
  try {
    assert.deepEqual((await ipv6.listTools()).tools.map(tool => tool.name), ['pin_node_status']);
  } finally { await ipv6.close(); }

  await assert.rejects(openClient({
    ...pinEnv(origin, join(__dirname, 'mcp.test.ts')),
  }));
  await assert.rejects(openClient({
    ...pinEnv(origin, writer.credentialFile),
  }));

  const publicFile = join(f.credentials, 'public.json');
  copyFileSync(reader.credentialFile, publicFile);
  chmodSync(publicFile, 0o644);
  await assert.rejects(openClient({
    ...pinEnv(origin, publicFile),
  }));

  const linked = join(f.credentials, 'linked.json');
  symlinkSync(reader.credentialFile, linked);
  await assert.rejects(openClient({
    ...pinEnv(origin, linked),
  }));

  const invalidJson = join(f.credentials, 'invalid.json');
  writeFileSync(invalidJson, '{"schemaVersion":1,"role":"reader"}', { mode: 0o600 });
  await assert.rejects(openClient({
    ...pinEnv(origin, invalidJson),
  }));

  const publicDir = join(f.parent, 'public-credentials');
  mkdirSync(publicDir, { mode: 0o755 });
  chmodSync(publicDir, 0o755);
  const publicDirFile = join(publicDir, 'reader.json');
  copyFileSync(reader.credentialFile, publicDirFile);
  chmodSync(publicDirFile, 0o600);
  await assert.rejects(openClient({
    ...pinEnv(origin, publicDirFile),
  }));

  const looseModeDir = join(f.parent, 'mode-0750');
  mkdirSync(looseModeDir, { mode: 0o700 });
  chmodSync(looseModeDir, 0o750);
  const looseModeFile = join(looseModeDir, 'reader.json');
  copyFileSync(reader.credentialFile, looseModeFile);
  chmodSync(looseModeFile, 0o600);
  await assert.rejects(openClient({
    ...pinEnv(origin, looseModeFile),
  }));

  const stickyModeDir = join(f.parent, 'mode-1700');
  mkdirSync(stickyModeDir, { mode: 0o700 });
  chmodSync(stickyModeDir, 0o1700);
  const stickyModeFile = join(stickyModeDir, 'reader.json');
  copyFileSync(reader.credentialFile, stickyModeFile);
  chmodSync(stickyModeFile, 0o600);
  await assert.rejects(openClient({
    ...pinEnv(origin, stickyModeFile),
  }));

  const groupAncestor = join(f.parent, 'group-ancestor');
  mkdirSync(groupAncestor, { mode: 0o700 });
  chmodSync(groupAncestor, 0o770);
  const nestedCreds = join(groupAncestor, 'credentials');
  mkdirSync(nestedCreds, { mode: 0o700 });
  chmodSync(nestedCreds, 0o700);
  const nestedCredFile = join(nestedCreds, 'reader.json');
  copyFileSync(reader.credentialFile, nestedCredFile);
  chmodSync(nestedCredFile, 0o600);
  await assert.rejects(openClient({
    ...pinEnv(origin, nestedCredFile),
  }));

  const linkedDir = join(f.parent, 'linked-credentials');
  symlinkSync(f.credentials, linkedDir);
  await assert.rejects(openClient({
    ...pinEnv(origin, join(linkedDir, 'INST-READER.json')),
  }));

  const privateFileMode = join(f.credentials, 'mode-0400.json');
  copyFileSync(reader.credentialFile, privateFileMode);
  chmodSync(privateFileMode, 0o400);
  await assert.rejects(openClient({
    ...pinEnv(origin, privateFileMode),
  }));

  const failedCli = spawnSync(process.execPath, ['--import', 'tsx', cli, '--serve'], {
    env: launcherEnv(pinEnv(origin, linked)),
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(failedCli.status, 1);
  assert.equal(failedCli.stdout, '');
  for (const secret of [reader.credential.credential, reader.credentialFile, linked, origin]) {
    assert.equal(failedCli.stderr.includes(secret), false);
  }

  const planDir = f.plan;
  const planFile = join(planDir, 'learning-plan.json');
  writeFileSync(planFile, JSON.stringify(prepareLearningPlan({ status: 'not-configured', items: [] })), { mode: 0o600 });
  const planClient = await openClient({ DI_MCP_ENABLED: 'true', DI_MCP_PLAN_DIR: planDir });
  try {
    const tools = (await planClient.listTools()).tools;
    assert.deepEqual(tools.map(tool => tool.name), ['learning_plan']);
    const result = await planClient.callTool({ name: 'learning_plan', arguments: { limit: 1 } });
    assert.equal(result.isError, undefined);
  } finally { await planClient.close(); }
  chmodSync(f.plan, 0o1700);
  const legacyPlanClient = await openClient({ DI_MCP_ENABLED: 'true', DI_MCP_PLAN_DIR: planDir });
  try {
    const tools = (await legacyPlanClient.listTools()).tools;
    assert.deepEqual(tools.map(tool => tool.name), ['learning_plan']);
  } finally { await legacyPlanClient.close(); }
  chmodSync(planDir, 0o700);
});

test('MCP pin credential inside checkout rejected without contacting node while external credential still works', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const { credentialFile, credential } = enroll(f, 'INST-READER-CHECKOUT', 'reader');
  const node = await startNode(t, f.stateDir);
  const external = await openClient(pinEnv(node.origin, credentialFile));
  try {
    const verified = await callPin(external);
    assert.equal(verified.isError, undefined);
    assert.deepEqual(verified.structuredContent, { status: 'verified', sequence: 0 });
  } finally { await external.close(); }

  let hits = 0;
  const watcher = await startHttp(t, (_request, response) => {
    hits++;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      schemaVersion: 1, installationId: credential.installationId, role: 'reader',
      pin: { selectionDigest: selectionA, sequence: 0, head: null },
    }));
  });
  const tempDir = mkdtempSync(join(apiRoot, '.mcp-pin-checkout-'));
  try {
    chmodSync(tempDir, 0o700);
    const insideFile = join(tempDir, 'reader.json');
    copyFileSync(credentialFile, insideFile);
    chmodSync(insideFile, 0o600);
    assert.equal(readFileSync(insideFile).equals(readFileSync(credentialFile)), true);
    await assert.rejects(openClient(pinEnv(watcher.origin, insideFile)));
    assert.equal(hits, 0);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
  assert.equal(existsSync(tempDir), false);

  const externalAfter = await openClient(pinEnv(node.origin, credentialFile));
  try {
    const verified = await callPin(externalAfter);
    assert.equal(verified.isError, undefined);
    assert.deepEqual(verified.structuredContent, { status: 'verified', sequence: 0 });
  } finally { await externalAfter.close(); }
});

test('real MCP stdio pin_node_status follows delegated reader grant and writer CAS sequence without mutating SQLite', { timeout: 45000 }, async t => {
  const f = fixture(t);
  const writer = enroll(f, 'INST-WRITER-MAIN', 'writer', selectionA);
  const grant = grantReaderCli(f, 'INST-WRITER-MAIN', 'INST-READER-MAIN.json');
  const otherGrant = grantReaderCli(f, 'INST-WRITER-MAIN', 'INST-READER-OTHER.json');
  assert.deepEqual(grant.output, {
    status: 'granted', installationId: 'INST-WRITER-MAIN', role: 'reader',
    pin: { selectionDigest: selectionA, sequence: 0, head: null },
    credentialFileWritten: true,
  });
  assert.equal(JSON.stringify(grant.output).includes(grant.credential.credential), false);
  assert.equal(grant.credential.installationId, 'INST-WRITER-MAIN');
  assert.equal(grant.credential.role, 'reader');
  assert.equal(otherGrant.credential.role, 'reader');
  assert.notEqual(grant.credential.credential, otherGrant.credential.credential);

  const dbPath = join(f.stateDir, 'pin-node.sqlite3');
  const node = await startNode(t, f.stateDir);
  const firstCas = {
    schemaVersion: 1,
    expected: { sequence: 0, head: null },
    selectionDigest: selectionA,
    next: { sequence: 1, head: createHash('sha256').update('main-one').digest('hex') },
  };
  const appliedFirst = await httpPin(node.origin, 'INST-WRITER-MAIN', 'POST', writer.credential.credential, firstCas);
  assert.equal(appliedFirst.status, 200);
  assert.equal(appliedFirst.json.applied, true);
  assert.deepEqual(appliedFirst.json.pin, {
    selectionDigest: selectionA, sequence: 1, head: firstCas.next.head,
  });

  const dirBefore = readdirSync(f.stateDir).sort();
  const auditCounts = () => {
    const reader = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return {
        audit: (reader.prepare('SELECT COUNT(*) AS count FROM audit').get() as { count: number }).count,
        grants: (reader.prepare('SELECT COUNT(*) AS count FROM grant_audit').get() as { count: number }).count,
      };
    } finally { reader.close(); }
  };
  const planFile = join(f.plan, 'learning-plan.json');
  const planContent = JSON.stringify(prepareLearningPlan({ status: 'not-configured', items: [] }));
  writeFileSync(planFile, planContent, { mode: 0o600 });

  const client = await openClient({
    ...pinEnv(node.origin, grant.credentialFile),
    DI_MCP_PLAN_DIR: f.plan,
  });
  try {
    const tools = (await client.listTools()).tools;
    assert.deepEqual(tools.map(tool => tool.name).sort(), ['learning_plan', 'pin_node_status']);
    const pinTool = tools.find(tool => tool.name === 'pin_node_status')!;
    assert.equal(pinTool.annotations?.readOnlyHint, true);
    assert.equal(pinTool.annotations?.destructiveHint, false);
    assert.equal(pinTool.annotations?.idempotentHint, true);
    assert.equal(pinTool.annotations?.openWorldHint, false);
    const schema = pinTool.inputSchema as { properties?: Record<string, unknown>; additionalProperties?: boolean };
    assert.deepEqual(schema.properties ?? {}, {});
    assert.equal(schema.additionalProperties, false);
    for (const secret of [grant.credential.credential, writer.credential.credential, grant.credentialFile, node.origin]) {
      assert.equal(JSON.stringify(tools).includes(secret), false);
    }

    const verifiedFirst = await callPin(client);
    assert.equal(verifiedFirst.isError, undefined);
    assert.deepEqual(verifiedFirst.structuredContent, { status: 'verified', sequence: 1 });
    assert.equal((verifiedFirst.content as Array<{ type: string; text: string }>)[0].text,
      '{"status":"verified","sequence":1}');

    const secondCas = {
      schemaVersion: 1,
      expected: { sequence: 1, head: firstCas.next.head },
      selectionDigest: selectionA,
      next: { sequence: 2, head: createHash('sha256').update('main-two').digest('hex') },
    };
    const appliedSecond = await httpPin(node.origin, 'INST-WRITER-MAIN', 'POST', writer.credential.credential, secondCas);
    assert.equal(appliedSecond.status, 200);
    assert.equal(appliedSecond.json.applied, true);

    const verified = await callPin(client);
    assert.equal(verified.isError, undefined);
    assert.deepEqual(verified.structuredContent, { status: 'verified', sequence: 2 });
    const text = (verified.content as Array<{ type: string; text: string }>)[0].text;
    assert.equal(text, '{"status":"verified","sequence":2}');
    const serialized = JSON.stringify(verified);
    for (const secret of [
      grant.credential.credential, writer.credential.credential, grant.credential.installationId,
      selectionA, secondCas.next.head, node.origin, grant.credentialFile, f.stateDir,
    ]) assert.equal(serialized.includes(secret), false);
    assert.doesNotMatch(serialized, /[a-f0-9]{64}/);

    const dbBytesBefore = readFileSync(dbPath);
    const auditBefore = auditCounts();

    const planBefore = await client.callTool({ name: 'learning_plan', arguments: { limit: 1 } });
    assert.equal(planBefore.isError, undefined);

    for (const invalidArgs of [
      { path: '/etc/passwd' },
      { credential: grant.credential.credential },
      { installationId: grant.credential.installationId },
      { sequence: 0 },
    ]) {
      const rejected = await callPin(client, invalidArgs).catch(() => ({ isError: true }));
      assert.equal(rejected.isError, true);
    }

    const planAfter = await client.callTool({ name: 'learning_plan', arguments: { limit: 1 } });
    assert.equal(planAfter.isError, undefined);
    assert.deepEqual(planAfter.structuredContent, planBefore.structuredContent);
    assert.equal(readFileSync(planFile, 'utf8'), planContent);

    writeFileSync(grant.credentialFile, `${JSON.stringify({
      schemaVersion: 1,
      installationId: grant.credential.installationId,
      role: 'writer',
      credential: grant.credential.credential,
    })}\n`);
    const writerRole = await callPin(client);
    assert.equal(writerRole.isError, true);
    assert.deepEqual(writerRole.structuredContent, { status: 'unavailable' });
    assert.equal(JSON.stringify(writerRole).includes('sequence'), false);

    writeFileSync(grant.credentialFile, grant.credentialBytes);
    chmodSync(grant.credentialFile, 0o644);
    const publicMode = await callPin(client);
    assert.equal(publicMode.isError, true);
    assert.deepEqual(publicMode.structuredContent, { status: 'unavailable' });

    chmodSync(grant.credentialFile, 0o600);
    const restored = await callPin(client);
    assert.equal(restored.isError, undefined);
    assert.deepEqual(restored.structuredContent, { status: 'verified', sequence: 2 });

    unlinkSync(grant.credentialFile);
    const missing = await callPin(client);
    assert.equal(missing.isError, true);
    assert.deepEqual(missing.structuredContent, { status: 'unavailable' });
    assert.equal(JSON.stringify(missing).includes('sequence'), false);

    writeFileSync(grant.credentialFile, grant.credentialBytes, { mode: 0o600 });
    assert.equal(readFileSync(grant.credentialFile).equals(grant.credentialBytes), true);
    assert.equal(readFileSync(dbPath).equals(dbBytesBefore), true);
    assert.deepEqual(readdirSync(f.stateDir).sort(), dirBefore);
    assert.deepEqual(auditCounts(), auditBefore);

    const revokeOutput = runPinCli([
      'revoke-reader', '--id', 'INST-WRITER-MAIN', '--credential-file', grant.credentialFile,
    ], f.env);
    assert.deepEqual(revokeOutput, {
      status: 'reader-grant-revoked', installationId: 'INST-WRITER-MAIN', alreadyRevoked: false,
    });
    assert.equal(JSON.stringify(revokeOutput).includes(grant.credential.credential), false);

    const revoked = await callPin(client);
    assert.equal(revoked.isError, true);
    assert.deepEqual(revoked.structuredContent, { status: 'revoked' });
    const revokedText = JSON.stringify(revoked);
    assert.equal(revokedText.includes('sequence'), false);
    assert.equal(revokedText.includes(grant.credential.credential), false);
    assert.equal(revokedText.includes('INST-WRITER-MAIN'), false);

    const grantHttp = await httpPin(node.origin, 'INST-WRITER-MAIN', 'GET', grant.credential.credential);
    assert.equal(grantHttp.status, 403);
    assert.deepEqual(grantHttp.json, { error: 'revoked' });
    const writerRead = await httpPin(node.origin, 'INST-WRITER-MAIN', 'GET', writer.credential.credential);
    assert.equal(writerRead.status, 200);
    assert.equal(writerRead.json.role, 'writer');
    assert.deepEqual(writerRead.json.pin, {
      selectionDigest: selectionA, sequence: 2, head: secondCas.next.head,
    });
    const thirdCas = {
      schemaVersion: 1,
      expected: { sequence: 2, head: secondCas.next.head },
      selectionDigest: selectionA,
      next: { sequence: 3, head: createHash('sha256').update('main-three').digest('hex') },
    };
    const writerCas = await httpPin(node.origin, 'INST-WRITER-MAIN', 'POST', writer.credential.credential, thirdCas);
    assert.equal(writerCas.status, 200);
    assert.equal(writerCas.json.applied, true);
    const writerAfter = await httpPin(node.origin, 'INST-WRITER-MAIN', 'GET', writer.credential.credential);
    assert.deepEqual(writerAfter.json.pin, {
      selectionDigest: selectionA, sequence: 3, head: thirdCas.next.head,
    });
  } finally { await client.close(); }

  await node.close();
  const downClient = await openClient(pinEnv(node.origin, otherGrant.credentialFile));
  try {
    const down = await callPin(downClient);
    assert.equal(down.isError, true);
    assert.deepEqual(down.structuredContent, { status: 'unavailable' });
    assert.equal(JSON.stringify(down).includes('sequence'), false);
  } finally { await downClient.close(); }
});

test('revoked credential fails closed without cached projection and does not modify audit', { timeout: 25000 }, async t => {
  const f = fixture(t);
  const { credentialFile, credential } = enroll(f, 'INST-READER-REVOKE', 'reader');
  const node = await startNode(t, f.stateDir);
  const client = await openClient(pinEnv(node.origin, credentialFile));
  try {
    const verified = await callPin(client);
    assert.equal(verified.isError, undefined);
    assert.deepEqual(verified.structuredContent, { status: 'verified', sequence: 0 });
    node.store.revoke('INST-READER-REVOKE');
    const dbPath = join(f.stateDir, 'pin-node.sqlite3');
    const dbBefore = readFileSync(dbPath);
    const auditCount = () => {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        return (db.prepare('SELECT COUNT(*) AS count FROM audit').get() as { count: number }).count;
      } finally { db.close(); }
    };
    const auditBefore = auditCount();
    const revoked = await callPin(client);
    assert.equal(revoked.isError, true);
    assert.deepEqual(revoked.structuredContent, { status: 'revoked' });
    const serialized = JSON.stringify(revoked);
    assert.equal(serialized.includes('sequence'), false);
    assert.equal(serialized.includes(credential.credential), false);
    assert.equal(serialized.includes('INST-READER-REVOKE'), false);
    assert.equal(readFileSync(dbPath).equals(dbBefore), true);
    assert.equal(auditCount(), auditBefore);
  } finally { await client.close(); }
});

test('MCP pin client does not follow redirects, never leaks raw bodies, and bounds response bytes and time', { timeout: 30000 }, async t => {
  const f = fixture(t);
  const { credentialFile, credential } = enroll(f, 'INST-READER-NET', 'reader');

  let targetHits = 0;
  const target = await startHttp(t, (_request, response) => {
    targetHits++;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      schemaVersion: 1, installationId: 'INST-READER-NET', role: 'reader',
      pin: { selectionDigest: selectionA, sequence: 99, head },
    }));
  });
  let redirectHits = 0;
  const redirect = await startHttp(t, (_request, response) => {
    redirectHits++;
    response.writeHead(302, { location: `${target.origin}/v1/installations/INST-READER-NET/pin` });
    response.end('redirect-body-secret');
  });
  const redirectClient = await openClient(pinEnv(redirect.origin, credentialFile));
  try {
    const result = await callPin(redirectClient);
    assert.equal(result.isError, true);
    assert.deepEqual(result.structuredContent, { status: 'unavailable' });
    assert.equal(JSON.stringify(result).includes('redirect-body-secret'), false);
    assert.equal(JSON.stringify(result).includes(credential.credential), false);
    assert.equal(redirectHits, 1);
    assert.equal(targetHits, 0);
  } finally { await redirectClient.close(); }

  const rawBody = await startHttp(t, (_request, response) => {
    response.writeHead(403, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: 'revoked', detail: 'raw-body-secret' }));
  });
  const rawClient = await openClient(pinEnv(rawBody.origin, credentialFile));
  try {
    const result = await callPin(rawClient);
    assert.equal(result.isError, true);
    assert.deepEqual(result.structuredContent, { status: 'unavailable' });
    assert.equal(JSON.stringify(result).includes('raw-body-secret'), false);
  } finally { await rawClient.close(); }

  const oversized = await startHttp(t, (_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      schemaVersion: 1, installationId: 'INST-READER-NET', role: 'reader',
      pin: { selectionDigest: selectionA, sequence: 0, head: null },
      padding: 'x'.repeat(9000),
    }));
  });
  const oversizedClient = await openClient(pinEnv(oversized.origin, credentialFile));
  try {
    const result = await callPin(oversizedClient);
    assert.equal(result.isError, true);
    assert.deepEqual(result.structuredContent, { status: 'unavailable' });
  } finally { await oversizedClient.close(); }

  const slow = await startHttp(t, () => undefined);
  const slowClient = await openClient(pinEnv(slow.origin, credentialFile));
  try {
    const startedAt = Date.now();
    const result = await callPin(slowClient);
    assert.equal(result.isError, true);
    assert.deepEqual(result.structuredContent, { status: 'unavailable' });
    assert.ok(Date.now() - startedAt < 6_000);
  } finally { await slowClient.close(); }
});
