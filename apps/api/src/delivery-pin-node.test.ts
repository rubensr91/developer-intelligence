import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  assertLoopbackHost, createPinNodeHttpServer, ensurePrivateStateDir, PinNodeError,
  PinNodeStore, resolveInstallationStateDir, type PinNodeRole,
} from './delivery/pin-node';

const apiRoot = join(__dirname, '..');
const selectionA = 'a'.repeat(64);
const selectionB = 'b'.repeat(64);
const selectionOther = 'c'.repeat(64);
const head = (seed: string) => createHash('sha256').update(seed).digest('hex');

const launcherEnv = (env: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  ...process.env,
  ...env,
  PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}`,
});

function runCli(args: string[], options: { env?: NodeJS.ProcessEnv } = {}) {
  const result = spawnSync('pnpm', ['--silent', 'run', 'pin:node', ...args], {
    cwd: apiRoot,
    env: launcherEnv(options.env),
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

function runCliAsync(args: string[], options: { env?: NodeJS.ProcessEnv } = {}) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolveResult, rejectResult) => {
    const child = spawn('pnpm', ['--silent', 'run', 'pin:node', ...args], {
      cwd: apiRoot,
      env: launcherEnv(options.env),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.on('error', rejectResult);
    child.on('close', code => resolveResult({ status: code, stdout, stderr }));
  });
}

function cliOk(args: string[], options: { env?: NodeJS.ProcessEnv } = {}) {
  const result = runCli(args, options);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

function cliFail(args: string[], options: { env?: NodeJS.ProcessEnv } = {}) {
  const result = runCli(args, options);
  assert.equal(result.status, 1, result.stdout);
  const parsed = JSON.parse(result.stderr) as { status: string; error: string };
  assert.equal(parsed.status, 'error');
  return parsed;
}

function fixture(t: TestContext) {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'di-pin-node-')));
  const xdg = join(parent, 'xdg');
  const home = join(parent, 'home');
  const credentials = join(parent, 'credentials');
  mkdirSync(credentials, { mode: 0o700 });
  mkdirSync(home, { mode: 0o700 });
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const stateDir = join(xdg, 'di-pin-node');
  const env = { XDG_STATE_HOME: xdg, HOME: home };
  return { parent, xdg, home, stateDir, credentials, env };
}

type CredentialFile = { schemaVersion: number; installationId: string; role: PinNodeRole; credential: string };

function enrollCli(f: ReturnType<typeof fixture>, installationId: string, role: PinNodeRole,
  selectionDigest: string, credentialName = `${installationId}.json`) {
  const credentialFile = join(f.credentials, credentialName);
  const output = cliOk([
    'enroll',
    '--id', installationId,
    '--role', role,
    '--selection-digest', selectionDigest,
    '--credential-file', credentialFile,
  ], { env: f.env });
  assert.deepEqual(output, {
    status: 'enrolled',
    installationId,
    role,
    selectionDigest,
    pin: { selectionDigest, sequence: 0, head: null },
    credentialFileWritten: true,
  });
  const credentialBytes = readFileSync(credentialFile);
  const parsed = JSON.parse(credentialBytes.toString('utf8')) as CredentialFile;
  assert.equal(parsed.schemaVersion, 1);
  assert.equal(parsed.installationId, installationId);
  assert.equal(parsed.role, role);
  assert.match(parsed.credential, /^[A-Za-z0-9_-]{43}$/);
  const stat = lstatSync(credentialFile, { bigint: true });
  assert.equal(stat.isFile(), true);
  assert.equal(stat.isSymbolicLink(), false);
  assert.equal(stat.nlink, 1n);
  assert.equal(Number(stat.mode & 0o7777n), 0o600);
  assert.equal(stat.uid, BigInt(process.getuid!()));
  return { credentialFile, credential: parsed.credential, output };
}

function grantReaderCli(f: ReturnType<typeof fixture>, installationId: string, name: string) {
  const credentialFile = join(f.credentials, name);
  const output = cliOk([
    'grant-reader', '--id', installationId, '--credential-file', credentialFile,
  ], { env: f.env });
  const parsed = JSON.parse(readFileSync(credentialFile, 'utf8')) as CredentialFile;
  return { credentialFile, parsed, credential: parsed.credential, output };
}

type TestServer = { url: string; close: () => Promise<void> };

async function startServer(t: TestContext, stateDir: string): Promise<TestServer> {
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
  t.after(() => close());
  return { url: `http://127.0.0.1:${address.port}`, close };
}

async function httpJson(server: TestServer, method: string, path: string,
  credential: string | null, body?: unknown) {
  const headers: Record<string, string> = {};
  if (credential !== null) headers.authorization = `Bearer ${credential}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${server.url}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed: unknown = null;
  try { parsed = JSON.parse(text); } catch { /* raw response asserted by caller */ }
  return { status: response.status, headers: response.headers, text, json: parsed as Record<string, unknown> };
}

test('operator CLI enroll/revoke: private files, digest-only DB, loopback constraints and HOME/XDG', t => {
  const f = fixture(t);
  const help = cliOk(['--help']);
  assert.equal(help.status, 'preview');
  assert.equal(help.executionAuthorized, false);
  assert.equal(help.networkAuthorized, false);
  assert.equal(help.adminApi, false);
  const apiPackage = JSON.parse(readFileSync(join(apiRoot, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>;
  };
  assert.equal(apiPackage.scripts['pin:node'],
    'node --disable-warning=ExperimentalWarning --import tsx src/pin-node-cli.ts');

  const a = enrollCli(f, 'INST-ALPHA', 'writer', selectionA);
  assert.equal(a.output && JSON.stringify(a.output).includes(a.credential), false);
  assert.equal(readdirSync(f.stateDir).includes('pin-node.sqlite3'), true);
  const dbPath = join(f.stateDir, 'pin-node.sqlite3');
  const dbStat = lstatSync(dbPath, { bigint: true });
  assert.equal(Number(dbStat.mode & 0o7777n), 0o600);
  assert.equal(lstatSync(f.stateDir, { bigint: true }).mode & 0o7777n, 0o700n);
  const dbBytes = readFileSync(dbPath);
  assert.equal(dbBytes.includes(Buffer.from(a.credential)), false);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare('SELECT credential_digest, selection_digest FROM installations WHERE installation_id = ?')
      .get('INST-ALPHA') as { credential_digest: string; selection_digest: string };
    assert.equal(row.credential_digest, createHash('sha256').update(a.credential).digest('hex'));
    assert.equal(row.selection_digest, selectionA);
    const columns = db.prepare("SELECT name FROM pragma_table_info('installations')").all() as Array<{ name: string }>;
    assert.deepEqual(columns.map(column => column.name).sort(),
      ['created_at', 'credential_digest', 'installation_id', 'revoked_at', 'role', 'selection_digest']);
  } finally { db.close(); }

  const b = enrollCli(f, 'INST-BETA', 'reader', selectionB);
  assert.notEqual(a.credential, b.credential);
  const bOutput = cliOk(['revoke', '--id', 'INST-BETA'], { env: f.env });
  assert.deepEqual(bOutput, { status: 'revoked', installationId: 'INST-BETA', alreadyRevoked: false });
  const bAgain = cliOk(['revoke', '--id', 'INST-BETA'], { env: f.env });
  assert.deepEqual(bAgain, { status: 'revoked', installationId: 'INST-BETA', alreadyRevoked: true });
  assert.equal(cliFail(['revoke', '--id', 'INST-MISSING'], { env: f.env }).error, 'not-found');
  assert.equal(cliFail([
    'enroll', '--id', 'INST-BETA', '--role', 'reader', '--selection-digest', selectionB,
    '--credential-file', join(f.credentials, 'again.json'),
  ], { env: f.env }).error, 'already-enrolled');
  assert.deepEqual(readdirSync(f.credentials).sort(), ['INST-ALPHA.json', 'INST-BETA.json']);

  const homeEnv = { HOME: f.home, XDG_STATE_HOME: '' };
  assert.equal(resolveInstallationStateDir({ ...process.env, ...homeEnv }),
    join(f.home, '.local', 'state', 'di-pin-node'));
  assert.equal(resolveInstallationStateDir({ ...process.env, XDG_STATE_HOME: f.xdg }),
    join(f.xdg, 'di-pin-node'));
  assert.throws(() => resolveInstallationStateDir({ HOME: 'relative', XDG_STATE_HOME: '' }), PinNodeError);
  assert.throws(() => resolveInstallationStateDir({ HOME: f.home, XDG_STATE_HOME: 'relative' }), PinNodeError);

  const homeCredential = join(f.credentials, 'home-install.json');
  const homeOut = cliOk([
    'enroll', '--id', 'INST-HOME', '--role', 'reader', '--selection-digest', selectionOther,
    '--credential-file', homeCredential,
  ], { env: homeEnv });
  assert.equal(homeOut.status, 'enrolled');
  assert.equal(lstatSync(join(f.home, '.local', 'state', 'di-pin-node', 'pin-node.sqlite3'), { bigint: true }).isFile(), true);

  assert.equal(cliFail(['enroll', '--id', 'INST-X', '--role', 'admin', '--selection-digest', selectionA,
    '--credential-file', join(f.credentials, 'x.json')], { env: f.env }).error, 'invalid-input');
  assert.equal(cliFail(['serve', '--state-dir', f.stateDir, '--host', '0.0.0.0', '--port', '0'],
    { env: f.env }).error, 'invalid-input:non-loopback-host');
  assert.throws(() => assertLoopbackHost('192.0.2.1'), PinNodeError);
  assert.doesNotThrow(() => assertLoopbackHost('127.0.0.1'));
  assert.doesNotThrow(() => assertLoopbackHost('::1'));

  const badParent = join(f.parent, 'public-creds');
  mkdirSync(badParent, { mode: 0o755 });
  chmodSync(badParent, 0o755);
  assert.equal(cliFail([
    'enroll', '--id', 'INST-BAD', '--role', 'reader', '--selection-digest', selectionA,
    '--credential-file', join(badParent, 'bad.json'),
  ], { env: f.env }).error, 'invalid-input');
  assert.deepEqual(readdirSync(badParent), []);

  const existing = join(f.credentials, 'existing.json');
  writeFileSync(existing, 'do-not-overwrite', { mode: 0o600 });
  assert.equal(cliFail([
    'enroll', '--id', 'INST-EXISTING', '--role', 'reader', '--selection-digest', selectionA,
    '--credential-file', existing,
  ], { env: f.env }).error, 'invalid-input');
  assert.equal(readFileSync(existing, 'utf8'), 'do-not-overwrite');
});

test('reduced HTTP API: role, identity ACL, missing/invalid auth, revocation and no admin surface', async t => {
  const f = fixture(t);
  const alpha = enrollCli(f, 'INST-ALPHA', 'writer', selectionA);
  const beta = enrollCli(f, 'INST-BETA', 'reader', selectionB);
  const server = await startServer(t, f.stateDir);

  const alphaRead = await httpJson(server, 'GET', '/v1/installations/INST-ALPHA/pin', alpha.credential);
  assert.equal(alphaRead.status, 200);
  assert.deepEqual(alphaRead.json, {
    schemaVersion: 1, installationId: 'INST-ALPHA', role: 'writer',
    pin: { selectionDigest: selectionA, sequence: 0, head: null },
  });
  const betaRead = await httpJson(server, 'GET', '/v1/installations/INST-BETA/pin', beta.credential);
  assert.equal(betaRead.status, 200);
  assert.equal((betaRead.json.pin as { selectionDigest: string }).selectionDigest, selectionB);

  assert.equal((await httpJson(server, 'GET', '/v1/installations/INST-BETA/pin', alpha.credential)).status, 403);
  assert.equal((await httpJson(server, 'GET', '/v1/installations/INST-ALPHA/pin', beta.credential)).status, 403);
  assert.equal((await httpJson(server, 'GET', '/v1/installations/INST-MISSING/pin', alpha.credential)).status, 403);
  assert.equal((await httpJson(server, 'GET', '/v1/installations/INST-ALPHA/pin', null)).status, 401);
  assert.equal((await httpJson(server, 'GET', '/v1/installations/INST-ALPHA/pin', 'A'.repeat(43))).status, 401);
  assert.equal((await httpJson(server, 'GET', '/v1/installations/INST-ALPHA/pin', 'short')).status, 401);

  const casBody = {
    schemaVersion: 1,
    expected: { sequence: 0, head: null },
    selectionDigest: selectionB,
    next: { sequence: 1, head: head('beta-1') },
  };
  const readerCas = await httpJson(server, 'POST', '/v1/installations/INST-BETA/pin/cas', beta.credential, casBody);
  assert.equal(readerCas.status, 403);
  assert.deepEqual(readerCas.json, { error: 'forbidden' });

  assert.equal((await httpJson(server, 'POST', '/v1/installations/INST-ALPHA/pin/cas', alpha.credential, {
    schemaVersion: 1,
    expected: { sequence: 0, head: null },
    selectionDigest: selectionA,
    next: { sequence: 1, head: head('alpha-1') },
  })).status, 200);

  assert.equal((await httpJson(server, 'POST', '/admin/enroll', alpha.credential, {})).status, 404);
  assert.equal((await httpJson(server, 'GET', '/v1/installations/INST-ALPHA/pin?admin=1', alpha.credential)).status, 404);
  assert.equal((await httpJson(server, 'POST', '/v1/installations/INST-ALPHA/pin/cas', alpha.credential, {
    schemaVersion: 1,
    expected: { sequence: 1, head: head('alpha-1') },
    selectionDigest: selectionA,
    next: { sequence: 2, head: head('alpha-2') },
    command: 'id',
  })).status, 400);
  assert.equal((await httpJson(server, 'GET', '/terminal', alpha.credential)).status, 404);

  const revoked = cliOk(['revoke', '--id', 'INST-BETA'], { env: f.env });
  assert.equal(revoked.alreadyRevoked, false);
  const afterRevoke = await httpJson(server, 'GET', '/v1/installations/INST-BETA/pin', beta.credential);
  assert.equal(afterRevoke.status, 403);
  assert.deepEqual(afterRevoke.json, { error: 'revoked' });
  const afterRevokeCas = await httpJson(server, 'POST', '/v1/installations/INST-BETA/pin/cas', beta.credential, casBody);
  assert.equal(afterRevokeCas.status, 403);
  assert.deepEqual(afterRevokeCas.json, { error: 'revoked' });
  assert.equal((await httpJson(server, 'GET', '/v1/installations/INST-ALPHA/pin', alpha.credential)).status, 200);
  assert.equal(JSON.stringify([alphaRead.json, betaRead.json, readerCas.json, afterRevoke.json]).includes(alpha.credential), false);
});

test('CAS: immutable selection, exact idempotent repeat, conflict reasons, audit and input rejection', async t => {
  const f = fixture(t);
  const alpha = enrollCli(f, 'INST-ALPHA', 'writer', selectionA);
  const store = new PinNodeStore(f.stateDir);
  t.after(() => store.close());
  const server = await startServer(t, f.stateDir);
  const path = '/v1/installations/INST-ALPHA/pin/cas';
  const readPath = '/v1/installations/INST-ALPHA/pin';
  const mk = (prevSeq: number, prevHead: string | null, nextSeq: number, nextHead: string,
    selectionDigest = selectionA) => ({
    schemaVersion: 1,
    expected: { sequence: prevSeq, head: prevHead },
    selectionDigest,
    next: { sequence: nextSeq, head: nextHead },
  });

  const first = await httpJson(server, 'POST', path, alpha.credential, mk(0, null, 1, head('one')));
  assert.equal(first.status, 200);
  assert.deepEqual(first.json, {
    schemaVersion: 1, installationId: 'INST-ALPHA', applied: true, idempotent: false,
    pin: { selectionDigest: selectionA, sequence: 1, head: head('one') },
  });
  const repeat = await httpJson(server, 'POST', path, alpha.credential, mk(0, null, 1, head('one')));
  assert.equal(repeat.status, 200);
  assert.deepEqual(repeat.json, {
    schemaVersion: 1, installationId: 'INST-ALPHA', applied: false, idempotent: true,
    pin: { selectionDigest: selectionA, sequence: 1, head: head('one') },
  });
  assert.equal((await httpJson(server, 'POST', path, alpha.credential,
    mk(0, null, 1, head('different')))).status, 409);
  const duplicate = await httpJson(server, 'POST', path, alpha.credential, mk(0, null, 1, head('different')));
  assert.equal(duplicate.json.reason, 'conflicting-duplicate');

  const selectionConflict = await httpJson(server, 'POST', path, alpha.credential,
    mk(1, head('one'), 2, head('two'), selectionOther));
  assert.equal(selectionConflict.status, 409);
  assert.equal(selectionConflict.json.reason, 'selection-digest-immutable');
  assert.equal((selectionConflict.json.current as { selectionDigest: string }).selectionDigest, selectionA);

  const gap = await httpJson(server, 'POST', path, alpha.credential, mk(1, head('one'), 3, head('three')));
  assert.equal(gap.status, 409);
  assert.equal(gap.json.reason, 'sequence-gap');
  const rollbackSame = await httpJson(server, 'POST', path, alpha.credential, mk(1, head('one'), 1, head('again')));
  assert.equal(rollbackSame.status, 409);
  assert.equal(rollbackSame.json.reason, 'sequence-rollback');
  const headMismatch = await httpJson(server, 'POST', path, alpha.credential, mk(1, head('wrong'), 2, head('two')));
  assert.equal(headMismatch.status, 409);
  assert.equal(headMismatch.json.reason, 'head-mismatch');

  const second = await httpJson(server, 'POST', path, alpha.credential, mk(1, head('one'), 2, head('two')));
  assert.equal(second.status, 200);
  assert.equal(second.json.applied, true);
  const repeatSecond = await httpJson(server, 'POST', path, alpha.credential, mk(1, head('one'), 2, head('two')));
  assert.equal(repeatSecond.status, 200);
  assert.equal(repeatSecond.json.applied, false);
  assert.equal(repeatSecond.json.idempotent, true);
  const staleHistory = await httpJson(server, 'POST', path, alpha.credential, mk(0, null, 1, head('one')));
  assert.equal(staleHistory.status, 409);
  assert.equal(staleHistory.json.reason, 'stale-history');
  assert.deepEqual(staleHistory.json.current, {
    selectionDigest: selectionA, sequence: 2, head: head('two'),
  });
  const stale = await httpJson(server, 'POST', path, alpha.credential, mk(1, head('one'), 2, head('other')));
  assert.equal(stale.status, 409);
  assert.equal(stale.json.reason, 'conflicting-duplicate');
  const oldRollback = await httpJson(server, 'POST', path, alpha.credential, mk(1, head('one'), 1, head('one')));
  assert.equal(oldRollback.status, 409);
  assert.equal(oldRollback.json.reason, 'sequence-rollback');

  const beforeInvalid = await httpJson(server, 'GET', readPath, alpha.credential);
  assert.deepEqual(beforeInvalid.json.pin, { selectionDigest: selectionA, sequence: 2, head: head('two') });
  assert.equal((await httpJson(server, 'POST', path, alpha.credential, '{')).status, 400);
  assert.equal((await httpJson(server, 'POST', path, alpha.credential, '[]')).status, 400);
  assert.equal((await httpJson(server, 'POST', path, alpha.credential, {
    ...mk(2, head('two'), 3, head('three')), extra: true,
  })).status, 400);
  assert.equal((await httpJson(server, 'POST', path, alpha.credential, {
    schemaVersion: 1, expected: { sequence: 0, head: head('bad') },
    selectionDigest: selectionA, next: { sequence: 1, head: head('x') },
  })).status, 400);
  assert.equal((await httpJson(server, 'POST', path, alpha.credential, {
    schemaVersion: 1, expected: { sequence: 2, head: head('two') },
    selectionDigest: selectionA, next: { sequence: 0, head: head('x') },
  })).status, 400);
  const tooLarge = await httpJson(server, 'POST', path, alpha.credential, 'x'.repeat(5000));
  assert.equal(tooLarge.status, 413);
  assert.equal((await httpJson(server, 'GET', readPath, alpha.credential)).json.pin !== undefined, true);

  const audit = store.readAudit('INST-ALPHA');
  assert.equal(audit.filter(row => row.event === 'enroll').length, 1);
  const casRows = audit.filter(row => row.event === 'pin.cas');
  assert.equal(casRows.length, 2);
  assert.deepEqual(casRows.map(row => [row.previousSequence, row.previousHead, row.nextSequence, row.nextHead]), [
    [0, null, 1, head('one')],
    [1, head('one'), 2, head('two')],
  ]);
  assert.equal(JSON.stringify(audit).includes(alpha.credential), false);
});

test('concurrent CAS with one prior pin allows a single append and rejected conflicts leave state intact', async t => {
  const f = fixture(t);
  const alpha = enrollCli(f, 'INST-ALPHA', 'writer', selectionA);
  const server = await startServer(t, f.stateDir);
  const path = '/v1/installations/INST-ALPHA/pin/cas';
  const mk = (nextHead: string) => ({
    schemaVersion: 1,
    expected: { sequence: 0, head: null },
    selectionDigest: selectionA,
    next: { sequence: 1, head: nextHead },
  });
  const [left, right] = await Promise.all([
    httpJson(server, 'POST', path, alpha.credential, mk(head('race-left'))),
    httpJson(server, 'POST', path, alpha.credential, mk(head('race-right'))),
  ]);
  assert.deepEqual([left.status, right.status].sort(), [200, 409]);
  const winner = left.status === 200 ? left : right;
  assert.equal((winner.json.pin as { head: string }).head,
    left.status === 200 ? head('race-left') : head('race-right'));
  const read = await httpJson(server, 'GET', '/v1/installations/INST-ALPHA/pin', alpha.credential);
  assert.deepEqual(read.json.pin, winner.json.pin);
  const store = new PinNodeStore(f.stateDir);
  try {
    assert.equal(store.readAudit('INST-ALPHA').filter(row => row.event === 'pin.cas').length, 1);
  } finally { store.close(); }
});

test('persistence across restart reconciles an uncertain response by reading the pin and exact retry', async t => {
  const f = fixture(t);
  const alpha = enrollCli(f, 'INST-ALPHA', 'writer', selectionA);
  const firstServer = await startServer(t, f.stateDir);
  const cas = {
    schemaVersion: 1,
    expected: { sequence: 0, head: null },
    selectionDigest: selectionA,
    next: { sequence: 1, head: head('persisted') },
  };
  const applied = await httpJson(firstServer, 'POST', '/v1/installations/INST-ALPHA/pin/cas', alpha.credential, cas);
  assert.equal(applied.status, 200);
  // Client loses the successful response, then restarts against the same private store.
  await firstServer.close();

  const secondServer = await startServer(t, f.stateDir);
  const reconciled = await httpJson(secondServer, 'GET', '/v1/installations/INST-ALPHA/pin', alpha.credential);
  assert.equal(reconciled.status, 200);
  assert.deepEqual(reconciled.json.pin, {
    selectionDigest: selectionA, sequence: 1, head: head('persisted'),
  });
  const retried = await httpJson(secondServer, 'POST', '/v1/installations/INST-ALPHA/pin/cas', alpha.credential, cas);
  assert.equal(retried.status, 200);
  assert.equal(retried.json.applied, false);
  assert.equal(retried.json.idempotent, true);
  const secondCas = {
    schemaVersion: 1,
    expected: { sequence: 1, head: head('persisted') },
    selectionDigest: selectionA,
    next: { sequence: 2, head: head('persisted-two') },
  };
  assert.equal((await httpJson(secondServer, 'POST', '/v1/installations/INST-ALPHA/pin/cas',
    alpha.credential, secondCas)).status, 200);

  // A second installation survives independently across the same restart.
  const beta = enrollCli(f, 'INST-BETA', 'reader', selectionB);
  await secondServer.close();
  const thirdServer = await startServer(t, f.stateDir);
  assert.equal((await httpJson(thirdServer, 'GET', '/v1/installations/INST-BETA/pin', beta.credential)).status, 200);
  const persisted = await httpJson(thirdServer, 'GET', '/v1/installations/INST-ALPHA/pin', alpha.credential);
  assert.deepEqual(persisted.json.pin, {
    selectionDigest: selectionA, sequence: 2, head: head('persisted-two'),
  });
  const staleAfterRestart = await httpJson(thirdServer, 'POST',
    '/v1/installations/INST-ALPHA/pin/cas', alpha.credential, cas);
  assert.equal(staleAfterRestart.status, 409);
  assert.equal(staleAfterRestart.json.reason, 'stale-history');
  assert.deepEqual(staleAfterRestart.json.current, persisted.json.pin);
  const repeatAfterRestart = await httpJson(thirdServer, 'POST',
    '/v1/installations/INST-ALPHA/pin/cas', alpha.credential, secondCas);
  assert.equal(repeatAfterRestart.status, 200);
  assert.equal(repeatAfterRestart.json.applied, false);
  assert.equal(repeatAfterRestart.json.idempotent, true);
});

test('private storage rejects unsafe directories, permissions, symlinks and malformed CLI credentials', t => {
  const f = fixture(t);
  const looseState = join(f.parent, 'loose-state');
  mkdirSync(looseState, { mode: 0o755 });
  chmodSync(looseState, 0o755);
  assert.throws(() => new PinNodeStore(looseState), PinNodeError);

  const linkState = join(f.parent, 'link-state');
  symlinkSync(looseState, linkState);
  assert.throws(() => new PinNodeStore(linkState), PinNodeError);

  const state = join(f.parent, 'private-state');
  mkdirSync(state, { mode: 0o700 });
  const first = new PinNodeStore(state);
  first.close();
  const dbPath = join(state, 'pin-node.sqlite3');
  chmodSync(dbPath, 0o644);
  assert.throws(() => new PinNodeStore(state), PinNodeError);
  chmodSync(dbPath, 0o600);
  const reopened = new PinNodeStore(state);
  reopened.close();

  const looseDbParent = join(f.parent, 'loose-db');
  mkdirSync(looseDbParent, { mode: 0o700 });
  const looseDb = join(looseDbParent, 'pin-node.sqlite3');
  writeFileSync(looseDb, '', { mode: 0o644 });
  chmodSync(looseDb, 0o644);
  assert.throws(() => new PinNodeStore(looseDbParent), PinNodeError);

  const badCredential = join(f.credentials, 'bad-credential.json');
  const result = runCli([
    'enroll', '--id', 'INST-X', '--role', 'writer', '--selection-digest', selectionA,
    '--credential-file', badCredential, '--credential', 'inline-is-forbidden',
  ], { env: f.env });
  assert.equal(result.status, 1);
  assert.deepEqual(readdirSync(f.credentials), []);
});

test('HTTP server does not expose a terminal, shell, admin API or DI data and handles aborted bodies safely', async t => {
  const f = fixture(t);
  const alpha = enrollCli(f, 'INST-ALPHA', 'writer', selectionA);
  const server = await startServer(t, f.stateDir);
  for (const probe of ['/shell', '/exec', '/terminal', '/api/agents', '/api/mailbox', '/v1/admin/installations']) {
    const response = await httpJson(server, 'GET', probe, alpha.credential);
    assert.equal(response.status, 404);
    assert.deepEqual(response.json, { error: 'not-found' });
    assert.equal(response.text.includes(alpha.credential), false);
  }
  const wrongMethod = await httpJson(server, 'POST', '/v1/installations/INST-ALPHA/pin', alpha.credential, {});
  assert.equal(wrongMethod.status, 405);

  // A client that drops the connection mid-body must not mutate the pin.
  const raw = await new Promise<number>((resolveStatus) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port: Number(new URL(server.url).port),
      path: '/v1/installations/INST-ALPHA/pin/cas',
      method: 'POST',
      headers: {
        authorization: `Bearer ${alpha.credential}`,
        'content-type': 'application/json',
        'content-length': '100',
      },
    }, response => {
      response.resume();
      resolveStatus(response.statusCode ?? 0);
    });
    req.on('error', () => resolveStatus(0));
    req.write('{"schemaVersion":1');
    req.destroy();
  });
  assert.equal(raw, 0);
  const read = await httpJson(server, 'GET', '/v1/installations/INST-ALPHA/pin', alpha.credential);
  assert.deepEqual(read.json.pin, { selectionDigest: selectionA, sequence: 0, head: null });
});

test('defensive path validation: trusted sticky temp allowed, group-writable ancestors and symlinks rejected', t => {
  const f = fixture(t);
  const groupDir = join(f.parent, 'group-ancestor');
  mkdirSync(groupDir, { mode: 0o700 });
  chmodSync(groupDir, 0o770);
  assert.throws(() => ensurePrivateStateDir(join(groupDir, 'state')), (error: unknown) =>
    error instanceof PinNodeError && error.code === 'storage');
  const nestedPrivate = join(groupDir, 'private');
  mkdirSync(nestedPrivate, { mode: 0o700 });
  assert.throws(() => new PinNodeStore(join(nestedPrivate, 'state')), (error: unknown) =>
    error instanceof PinNodeError && error.code === 'storage');
  const result = runCli([
    'enroll', '--id', 'INST-GROUP', '--role', 'writer', '--selection-digest', selectionA,
    '--credential-file', join(nestedPrivate, 'credential.json'),
  ], { env: f.env });
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stderr).error, 'storage');
  assert.deepEqual(readdirSync(nestedPrivate), []);

  const linkParent = join(f.parent, 'link-parent');
  symlinkSync(f.credentials, linkParent);
  const viaLink = runCli([
    'enroll', '--id', 'INST-LINK', '--role', 'writer', '--selection-digest', selectionA,
    '--credential-file', join(linkParent, 'credential.json'),
  ], { env: f.env });
  assert.equal(viaLink.status, 1);
  assert.equal(JSON.parse(viaLink.stderr).error, 'storage');
  assert.deepEqual(readdirSync(f.credentials), []);
});

test('state directory creation validates each ancestor before descending and creates no component under untrusted paths', t => {
  const f = fixture(t);
  const unsafe = join(f.parent, 'unsafe-ancestor');
  mkdirSync(unsafe, { mode: 0o700 });
  chmodSync(unsafe, 0o770);
  assert.throws(() => ensurePrivateStateDir(join(unsafe, 'a', 'b', 'state')), (error: unknown) =>
    error instanceof PinNodeError && error.code === 'storage');
  assert.deepEqual(readdirSync(unsafe), []);

  const linked = join(f.parent, 'linked-ancestor');
  symlinkSync(f.credentials, linked);
  assert.throws(() => ensurePrivateStateDir(join(linked, 'new', 'state')), (error: unknown) =>
    error instanceof PinNodeError && error.code === 'storage');
  assert.deepEqual(readdirSync(f.credentials), []);

  const safeParent = join(f.parent, 'safe-new-parent');
  const created = ensurePrivateStateDir(join(safeParent, 'nested', 'state'));
  assert.equal(created, join(safeParent, 'nested', 'state'));
  for (const component of [safeParent, join(safeParent, 'nested'), created]) {
    const stat = lstatSync(component, { bigint: true });
    assert.equal(stat.isDirectory(), true);
    assert.equal(Number(stat.mode & 0o7777n), 0o700);
  }
});

test('hot SQLite substitution fails closed, stays latched while running and restores only with node stopped', async t => {
  const f = fixture(t);
  const alpha = enrollCli(f, 'INST-ALPHA', 'writer', selectionA);
  const first = await startServer(t, f.stateDir);
  const readPath = '/v1/installations/INST-ALPHA/pin';
  assert.equal((await httpJson(first, 'GET', readPath, alpha.credential)).status, 200);
  const dbPath = join(f.stateDir, 'pin-node.sqlite3');
  const backup = join(f.parent, 'pin-node-original.sqlite3');
  renameSync(dbPath, backup);
  writeFileSync(dbPath, readFileSync(backup), { mode: 0o600 });
  const substituted = await httpJson(first, 'GET', readPath, alpha.credential);
  assert.equal(substituted.status, 503);
  assert.deepEqual(substituted.json, { error: 'unavailable' });
  unlinkSync(dbPath);
  renameSync(backup, dbPath);
  const restoredWhileRunning = await httpJson(first, 'GET', readPath, alpha.credential);
  assert.equal(restoredWhileRunning.status, 503);
  assert.deepEqual(restoredWhileRunning.json, { error: 'unavailable' });
  await first.close();
  const restarted = await startServer(t, f.stateDir);
  const afterRestart = await httpJson(restarted, 'GET', readPath, alpha.credential);
  assert.equal(afterRestart.status, 200);
  assert.deepEqual(afterRestart.json.pin, { selectionDigest: selectionA, sequence: 0, head: null });
});

test('authorization runs before body parsing and CAS revalidates revocation inside the transaction', async t => {
  const f = fixture(t);
  const alpha = enrollCli(f, 'INST-ALPHA', 'writer', selectionA);
  const beta = enrollCli(f, 'INST-BETA', 'reader', selectionB);
  const server = await startServer(t, f.stateDir);
  const huge = 'x'.repeat(5000);
  assert.equal((await httpJson(server, 'POST', '/v1/installations/INST-BETA/pin/cas',
    beta.credential, huge)).status, 403);
  assert.equal((await httpJson(server, 'POST', '/v1/installations/INST-BETA/pin/cas',
    alpha.credential, huge)).status, 403);
  assert.equal((await httpJson(server, 'POST', '/v1/installations/INST-ALPHA/pin/cas',
    null, huge)).status, 401);
  assert.equal((await httpJson(server, 'POST', '/v1/installations/INST-ALPHA/pin/cas',
    'A'.repeat(43), huge)).status, 401);
  assert.equal((await httpJson(server, 'POST', '/v1/installations/INST-BETA/pin/cas',
    beta.credential, {
      schemaVersion: 1,
      expected: { sequence: 0, head: null },
      selectionDigest: selectionB,
      next: { sequence: 1, head: head('reader-forbidden') },
    })).status, 403);

  const preflightStore = new PinNodeStore(f.stateDir);
  const revokeStore = new PinNodeStore(f.stateDir);
  t.after(() => { preflightStore.close(); revokeStore.close(); });
  preflightStore.authorizeWriter(alpha.credential, 'INST-ALPHA');
  revokeStore.revoke('INST-ALPHA');
  const cas = {
    schemaVersion: 1,
    expected: { sequence: 0, head: null },
    selectionDigest: selectionA,
    next: { sequence: 1, head: head('after-revoke') },
  };
  assert.throws(() => preflightStore.casPin(alpha.credential, 'INST-ALPHA', cas), (error: unknown) =>
    error instanceof PinNodeError && error.code === 'revoked');
  assert.throws(() => preflightStore.authorizeWriter(alpha.credential, 'INST-ALPHA'), (error: unknown) =>
    error instanceof PinNodeError && error.code === 'revoked');
  const postRevoke = await httpJson(server, 'POST', '/v1/installations/INST-ALPHA/pin/cas',
    alpha.credential, huge);
  assert.equal(postRevoke.status, 403);
  assert.deepEqual(postRevoke.json, { error: 'revoked' });
  const raw = new DatabaseSync(join(f.stateDir, 'pin-node.sqlite3'), { readOnly: true });
  try {
    const row = raw.prepare('SELECT sequence, head FROM pins WHERE installation_id = ?')
      .get('INST-ALPHA') as { sequence: number; head: string | null };
    assert.equal(Number(row.sequence), 0);
    assert.equal(row.head, null);
  } finally { raw.close(); }
});

test('bounded SQLITE_BUSY returns 503 unavailable without partial write and retry succeeds', async t => {
  const f = fixture(t);
  const alpha = enrollCli(f, 'INST-ALPHA', 'writer', selectionA);
  const server = await startServer(t, f.stateDir);
  const cas = {
    schemaVersion: 1,
    expected: { sequence: 0, head: null },
    selectionDigest: selectionA,
    next: { sequence: 1, head: head('busy-retry') },
  };
  const blocker = new DatabaseSync(join(f.stateDir, 'pin-node.sqlite3'));
  try {
    blocker.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;');
    const started = Date.now();
    const busy = await httpJson(server, 'POST', '/v1/installations/INST-ALPHA/pin/cas',
      alpha.credential, cas);
    const elapsed = Date.now() - started;
    assert.equal(busy.status, 503);
    assert.deepEqual(busy.json, { error: 'unavailable' });
    assert.ok(elapsed < 2000, `busy wait too long: ${elapsed}ms`);
    const unchanged = await httpJson(server, 'GET', '/v1/installations/INST-ALPHA/pin', alpha.credential);
    assert.deepEqual(unchanged.json.pin, { selectionDigest: selectionA, sequence: 0, head: null });
    blocker.exec('ROLLBACK');
  } finally {
    try { blocker.close(); } catch { /* already closed */ }
  }
  const retried = await httpJson(server, 'POST', '/v1/installations/INST-ALPHA/pin/cas',
    alpha.credential, cas);
  assert.equal(retried.status, 200);
  assert.equal(retried.json.applied, true);
  assert.deepEqual(retried.json.pin, {
    selectionDigest: selectionA, sequence: 1, head: head('busy-retry'),
  });
});

test('closing another store in the process does not release an active SQLite write lock or let process B write', t => {
  const f = fixture(t);
  const alpha = enrollCli(f, 'INST-ALPHA', 'writer', selectionA);
  const dbPath = join(f.stateDir, 'pin-node.sqlite3');
  const storeToClose = new PinNodeStore(f.stateDir);
  const connA = new DatabaseSync(dbPath);
  try {
    connA.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;');
    storeToClose.close();
    const probe = (expectBusy: boolean) => {
      const script = `
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(process.argv[1]);
        db.exec('PRAGMA busy_timeout = 0;');
        try {
          db.exec('BEGIN IMMEDIATE');
          db.exec('ROLLBACK');
          db.close();
          process.stdout.write('acquired');
          process.exit(0);
        } catch (error) {
          db.close();
          process.stdout.write('busy');
          process.exit(error?.errcode === 5 || error?.errcode === 517 ? 0 : 3);
        }
      `;
      const result = spawnSync(process.execPath, [
        '--disable-warning=ExperimentalWarning', '-e', script, dbPath,
      ], { encoding: 'utf8', timeout: 15_000 });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, expectBusy ? 'busy' : 'acquired');
    };
    probe(true);
    connA.exec('ROLLBACK');
    connA.close();
    probe(false);
  } finally {
    try { connA.close(); } catch { /* already closed */ }
  }
  const store = new PinNodeStore(f.stateDir);
  try {
    assert.equal(store.readPin(alpha.credential, 'INST-ALPHA').pin.sequence, 0);
  } finally { store.close(); }
});

test('concurrent cold open by two real processes yields one winner and one valid database', async t => {
  const f = fixture(t);
  const credentialA = join(f.credentials, 'race-a.json');
  const credentialB = join(f.credentials, 'race-b.json');
  const args = (credentialFile: string) => [
    'enroll', '--id', 'INST-RACE', '--role', 'writer', '--selection-digest', selectionA,
    '--credential-file', credentialFile,
  ];
  const [left, right] = await Promise.all([
    runCliAsync(args(credentialA), { env: f.env }),
    runCliAsync(args(credentialB), { env: f.env }),
  ]);
  const results = [left, right];
  const winners = results.filter(result => result.status === 0);
  const losers = results.filter(result => result.status !== 0);
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 1);
  assert.equal(JSON.parse(losers[0].stderr).error, 'already-enrolled');
  assert.equal(winners[0].stderr.includes('ExperimentalWarning'), false);
  const winnerCredentialFile = left.status === 0 ? credentialA : credentialB;
  // The failed process removes its own credential file.
  assert.deepEqual(readdirSync(f.credentials), [winnerCredentialFile.split('/').pop()]);
  const credential = (JSON.parse(readFileSync(winnerCredentialFile, 'utf8')) as CredentialFile).credential;
  const db = new DatabaseSync(join(f.stateDir, 'pin-node.sqlite3'), { readOnly: true });
  try {
    const installs = db.prepare('SELECT COUNT(*) AS count FROM installations').get() as { count: number };
    const audit = db.prepare("SELECT COUNT(*) AS count FROM audit WHERE event = 'enroll'").get() as { count: number };
    assert.equal(Number(installs.count), 1);
    assert.equal(Number(audit.count), 1);
  } finally { db.close(); }
  const store = new PinNodeStore(f.stateDir);
  try {
    assert.deepEqual(store.readPin(credential, 'INST-RACE').pin, {
      selectionDigest: selectionA, sequence: 0, head: null,
    });
  } finally { store.close(); }
});


test('delegated reader grant shares writer pin, effective role, revoke grant and installation revocation', async t => {
  const f = fixture(t);
  const writer = enrollCli(f, 'INST-ALPHA', 'writer', selectionA);
  const grant = grantReaderCli(f, 'INST-ALPHA', 'grant-alpha.json');
  assert.deepEqual(grant.output, {
    status: 'granted', installationId: 'INST-ALPHA', role: 'reader',
    pin: { selectionDigest: selectionA, sequence: 0, head: null },
    credentialFileWritten: true,
  });
  assert.equal(JSON.stringify(grant.output).includes(grant.credential), false);
  assert.equal(JSON.stringify(grant.output).includes(writer.credential), false);
  assert.equal(grant.parsed.schemaVersion, 1);
  assert.equal(grant.parsed.installationId, 'INST-ALPHA');
  assert.equal(grant.parsed.role, 'reader');
  assert.notEqual(grant.credential, writer.credential);
  const grantStat = lstatSync(grant.credentialFile, { bigint: true });
  assert.equal(grantStat.isFile(), true);
  assert.equal(grantStat.nlink, 1n);
  assert.equal(Number(grantStat.mode & 0o7777n), 0o600);
  const dbPath = join(f.stateDir, 'pin-node.sqlite3');
  const rawBytes = readFileSync(dbPath);
  assert.equal(rawBytes.includes(Buffer.from(grant.credential)), false);
  assert.equal(rawBytes.includes(Buffer.from(writer.credential)), false);
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = raw.prepare('SELECT installation_id, role, credential_digest, revoked_at FROM credential_grants')
      .get() as { installation_id: string; role: string; credential_digest: string; revoked_at: string | null };
    assert.equal(row.installation_id, 'INST-ALPHA');
    assert.equal(row.role, 'reader');
    assert.equal(row.credential_digest, createHash('sha256').update(grant.credential).digest('hex'));
    assert.equal(row.revoked_at, null);
    const audit = raw.prepare('SELECT event FROM grant_audit ORDER BY grant_audit_id').all() as Array<{ event: string }>;
    assert.deepEqual(audit.map(row => row.event), ['grant']);
  } finally { raw.close(); }

  const missingFile = join(f.credentials, 'missing-grant.json');
  assert.equal(cliFail(['grant-reader', '--id', 'INST-MISSING', '--credential-file', missingFile],
    { env: f.env }).error, 'not-found');
  assert.deepEqual(readdirSync(f.credentials), ['INST-ALPHA.json', 'grant-alpha.json']);

  const beta = enrollCli(f, 'INST-BETA', 'reader', selectionB);
  const badRoleFile = join(f.credentials, 'bad-role.json');
  assert.equal(cliFail(['grant-reader', '--id', 'INST-BETA', '--credential-file', badRoleFile],
    { env: f.env }).error, 'forbidden');
  assert.equal(existsSync(badRoleFile), false);

  const existing = join(f.credentials, 'existing-grant.json');
  writeFileSync(existing, 'keep-me', { mode: 0o600 });
  assert.equal(cliFail(['grant-reader', '--id', 'INST-ALPHA', '--credential-file', existing],
    { env: f.env }).error, 'invalid-input');
  assert.equal(readFileSync(existing, 'utf8'), 'keep-me');
  unlinkSync(existing);

  enrollCli(f, 'INST-GAMMA', 'writer', selectionOther);
  const revokedInstallGrant = join(f.credentials, 'gamma-grant.json');
  cliOk(['revoke', '--id', 'INST-GAMMA'], { env: f.env });
  assert.equal(cliFail(['grant-reader', '--id', 'INST-GAMMA', '--credential-file', revokedInstallGrant],
    { env: f.env }).error, 'revoked');
  assert.equal(existsSync(revokedInstallGrant), false);

  const server = await startServer(t, f.stateDir);
  const grantRead = await httpJson(server, 'GET', '/v1/installations/INST-ALPHA/pin', grant.credential);
  assert.equal(grantRead.status, 200);
  assert.deepEqual(grantRead.json, {
    schemaVersion: 1, installationId: 'INST-ALPHA', role: 'reader',
    pin: { selectionDigest: selectionA, sequence: 0, head: null },
  });
  const crossRead = await httpJson(server, 'GET', '/v1/installations/INST-BETA/pin', grant.credential);
  assert.equal(crossRead.status, 403);
  assert.deepEqual(crossRead.json, { error: 'forbidden' });
  assert.equal((await httpJson(server, 'GET', '/v1/installations/INST-BETA/pin', beta.credential)).json.role, 'reader');
  const grantCas = await httpJson(server, 'POST', '/v1/installations/INST-ALPHA/pin/cas',
    grant.credential, {
      schemaVersion: 1, expected: { sequence: 0, head: null }, selectionDigest: selectionA,
      next: { sequence: 1, head: head('grant-forbidden') },
    });
  assert.equal(grantCas.status, 403);
  assert.deepEqual(grantCas.json, { error: 'forbidden' });

  const writerCas = await httpJson(server, 'POST', '/v1/installations/INST-ALPHA/pin/cas',
    writer.credential, {
      schemaVersion: 1, expected: { sequence: 0, head: null }, selectionDigest: selectionA,
      next: { sequence: 1, head: head('delegated-one') },
    });
  assert.equal(writerCas.status, 200);
  assert.equal(writerCas.json.applied, true);
  const sharedRead = await httpJson(server, 'GET', '/v1/installations/INST-ALPHA/pin', grant.credential);
  assert.deepEqual(sharedRead.json, {
    schemaVersion: 1, installationId: 'INST-ALPHA', role: 'reader',
    pin: { selectionDigest: selectionA, sequence: 1, head: head('delegated-one') },
  });

  const publicGrant = join(f.credentials, 'public-grant-copy.json');
  writeFileSync(publicGrant, readFileSync(grant.credentialFile), { mode: 0o600 });
  chmodSync(publicGrant, 0o644);
  const publicRevoke = runCli([
    'revoke-reader', '--id', 'INST-ALPHA', '--credential-file', publicGrant,
  ], { env: f.env });
  assert.equal(publicRevoke.status, 1);
  assert.equal(JSON.parse(publicRevoke.stderr).error, 'invalid-input');
  assert.equal(publicRevoke.stderr.includes(grant.credential), false);
  unlinkSync(publicGrant);
  const writerFileRevoke = cliFail([
    'revoke-reader', '--id', 'INST-ALPHA', '--credential-file', writer.credentialFile,
  ], { env: f.env });
  assert.equal(writerFileRevoke.error, 'invalid-input');
  assert.equal((await httpJson(server, 'GET', '/v1/installations/INST-ALPHA/pin', writer.credential)).status, 200);

  const revokeOutput = cliOk([
    'revoke-reader', '--id', 'INST-ALPHA', '--credential-file', grant.credentialFile,
  ], { env: f.env });
  assert.deepEqual(revokeOutput, {
    status: 'reader-grant-revoked', installationId: 'INST-ALPHA', alreadyRevoked: false,
  });
  assert.equal(JSON.stringify(revokeOutput).includes(grant.credential), false);
  const again = cliOk([
    'revoke-reader', '--id', 'INST-ALPHA', '--credential-file', grant.credentialFile,
  ], { env: f.env });
  assert.deepEqual(again, {
    status: 'reader-grant-revoked', installationId: 'INST-ALPHA', alreadyRevoked: true,
  });
  assert.equal((await httpJson(server, 'GET', '/v1/installations/INST-ALPHA/pin', grant.credential)).status, 403);
  assert.deepEqual((await httpJson(server, 'GET', '/v1/installations/INST-ALPHA/pin', grant.credential)).json,
    { error: 'revoked' });
  assert.equal((await httpJson(server, 'POST', '/v1/installations/INST-ALPHA/pin/cas',
    grant.credential, {
      schemaVersion: 1, expected: { sequence: 1, head: head('delegated-one') }, selectionDigest: selectionA,
      next: { sequence: 2, head: head('delegated-two') },
    })).status, 403);

  const writerReadAfter = await httpJson(server, 'GET', '/v1/installations/INST-ALPHA/pin', writer.credential);
  assert.equal(writerReadAfter.status, 200);
  assert.equal(writerReadAfter.json.role, 'writer');
  assert.deepEqual(writerReadAfter.json.pin, {
    selectionDigest: selectionA, sequence: 1, head: head('delegated-one'),
  });
  const writerSecond = await httpJson(server, 'POST', '/v1/installations/INST-ALPHA/pin/cas',
    writer.credential, {
      schemaVersion: 1, expected: { sequence: 1, head: head('delegated-one') }, selectionDigest: selectionA,
      next: { sequence: 2, head: head('delegated-two') },
    });
  assert.equal(writerSecond.status, 200);
  assert.equal(writerSecond.json.applied, true);

  const deltaWriter = enrollCli(f, 'INST-DELTA', 'writer', selectionOther);
  const deltaGrant = grantReaderCli(f, 'INST-DELTA', 'grant-delta.json');
  const revoked = cliOk(['revoke', '--id', 'INST-DELTA'], { env: f.env });
  assert.equal(revoked.alreadyRevoked, false);
  const deltaWriterRead = await httpJson(server, 'GET', '/v1/installations/INST-DELTA/pin', deltaWriter.credential);
  assert.equal(deltaWriterRead.status, 403);
  assert.deepEqual(deltaWriterRead.json, { error: 'revoked' });
  const deltaGrantRead = await httpJson(server, 'GET', '/v1/installations/INST-DELTA/pin', deltaGrant.credential);
  assert.equal(deltaGrantRead.status, 403);
  assert.deepEqual(deltaGrantRead.json, { error: 'revoked' });
  const deltaGrantCas = await httpJson(server, 'POST', '/v1/installations/INST-DELTA/pin/cas',
    deltaGrant.credential, {
      schemaVersion: 1, expected: { sequence: 0, head: null }, selectionDigest: selectionOther,
      next: { sequence: 1, head: head('delta-revoked') },
    });
  assert.equal(deltaGrantCas.status, 403);
  assert.deepEqual(deltaGrantCas.json, { error: 'revoked' });
  assert.equal(JSON.stringify([grantRead.json, sharedRead.json, writerReadAfter.json, deltaGrantRead.json])
    .includes(grant.credential), false);
});

test('reader grants are isolated per installation and never expose another tenant pin', async t => {
  const f = fixture(t);
  const writerA = enrollCli(f, 'INST-ALPHA', 'writer', selectionA);
  const writerB = enrollCli(f, 'INST-BETA', 'writer', selectionB);
  const grantA = grantReaderCli(f, 'INST-ALPHA', 'grant-a.json');
  const grantB = grantReaderCli(f, 'INST-BETA', 'grant-b.json');
  const server = await startServer(t, f.stateDir);
  assert.equal((await httpJson(server, 'GET', '/v1/installations/INST-ALPHA/pin', grantA.credential)).status, 200);
  assert.equal((await httpJson(server, 'GET', '/v1/installations/INST-BETA/pin', grantB.credential)).status, 200);
  assert.deepEqual((await httpJson(server, 'GET', '/v1/installations/INST-BETA/pin', grantA.credential)).json,
    { error: 'forbidden' });
  assert.deepEqual((await httpJson(server, 'GET', '/v1/installations/INST-ALPHA/pin', grantB.credential)).json,
    { error: 'forbidden' });
  assert.deepEqual((await httpJson(server, 'POST', '/v1/installations/INST-BETA/pin/cas', grantA.credential, {
    schemaVersion: 1, expected: { sequence: 0, head: null }, selectionDigest: selectionB,
    next: { sequence: 1, head: head('cross-a') },
  })).json, { error: 'forbidden' });
  assert.deepEqual((await httpJson(server, 'POST', '/v1/installations/INST-ALPHA/pin/cas', grantB.credential, {
    schemaVersion: 1, expected: { sequence: 0, head: null }, selectionDigest: selectionA,
    next: { sequence: 1, head: head('cross-b') },
  })).json, { error: 'forbidden' });
  const betaRead = await httpJson(server, 'GET', '/v1/installations/INST-BETA/pin', writerB.credential);
  assert.deepEqual(betaRead.json.pin, { selectionDigest: selectionB, sequence: 0, head: null });
  assert.equal((await httpJson(server, 'POST', '/v1/installations/INST-BETA/pin/cas', writerB.credential, {
    schemaVersion: 1, expected: { sequence: 0, head: null }, selectionDigest: selectionB,
    next: { sequence: 1, head: head('beta-own') },
  })).status, 200);
  assert.equal((await httpJson(server, 'GET', '/v1/installations/INST-BETA/pin', grantA.credential)).status, 403);
  assert.equal((await httpJson(server, 'GET', '/v1/installations/INST-ALPHA/pin', grantA.credential)).json.role, 'reader');
  assert.equal((await httpJson(server, 'GET', '/v1/installations/INST-ALPHA/pin', writerA.credential)).status, 200);
});

test('opening a #286 schema database migrates additively and preserves pins, audit and grants across reopen', t => {
  const f = fixture(t);
  const stateDir = ensurePrivateStateDir(f.stateDir);
  const dbPath = join(stateDir, 'pin-node.sqlite3');
  const legacyCredential = 'L'.repeat(43);
  const legacyDigest = createHash('sha256').update(legacyCredential).digest('hex');
  const legacyHead = head('legacy-pin');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE installations (
        installation_id TEXT PRIMARY KEY,
        role TEXT NOT NULL CHECK (role IN ('reader', 'writer')),
        credential_digest TEXT NOT NULL UNIQUE CHECK (length(credential_digest) = 64),
        selection_digest TEXT NOT NULL CHECK (length(selection_digest) = 64),
        created_at TEXT NOT NULL,
        revoked_at TEXT
      ) STRICT;
      CREATE TABLE pins (
        installation_id TEXT PRIMARY KEY REFERENCES installations(installation_id) ON DELETE RESTRICT,
        selection_digest TEXT NOT NULL CHECK (length(selection_digest) = 64),
        sequence INTEGER NOT NULL CHECK (sequence >= 0 AND sequence <= 1000000),
        head TEXT CHECK (head IS NULL OR length(head) = 64),
        updated_at TEXT NOT NULL,
        CHECK ((sequence = 0 AND head IS NULL) OR (sequence > 0 AND head IS NOT NULL))
      ) STRICT;
      CREATE TABLE audit (
        audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
        installation_id TEXT NOT NULL REFERENCES installations(installation_id) ON DELETE RESTRICT,
        event TEXT NOT NULL CHECK (event IN ('enroll', 'revoke', 'pin.cas')),
        previous_sequence INTEGER,
        previous_head TEXT,
        next_sequence INTEGER,
        next_head TEXT,
        selection_digest TEXT,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX audit_installation ON audit(installation_id, audit_id);
    `);
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO installations
      (installation_id, role, credential_digest, selection_digest, created_at, revoked_at)
      VALUES (?, ?, ?, ?, ?, NULL)`).run('INST-LEGACY', 'writer', legacyDigest, selectionA, now);
    db.prepare(`INSERT INTO pins
      (installation_id, selection_digest, sequence, head, updated_at)
      VALUES (?, ?, ?, ?, ?)`).run('INST-LEGACY', selectionA, 1, legacyHead, now);
    db.prepare(`INSERT INTO audit
      (installation_id, event, previous_sequence, previous_head, next_sequence, next_head, selection_digest, created_at)
      VALUES (?, 'enroll', NULL, NULL, 0, NULL, ?, ?)`).run('INST-LEGACY', selectionA, now);
    db.prepare(`INSERT INTO audit
      (installation_id, event, previous_sequence, previous_head, next_sequence, next_head, selection_digest, created_at)
      VALUES (?, 'pin.cas', 0, NULL, 1, ?, ?, ?)`).run('INST-LEGACY', legacyHead, selectionA, now);
  } finally { db.close(); }
  chmodSync(dbPath, 0o600);

  const store = new PinNodeStore(stateDir);
  try {
    assert.deepEqual(store.readPin(legacyCredential, 'INST-LEGACY'), {
      installationId: 'INST-LEGACY', role: 'writer',
      pin: { selectionDigest: selectionA, sequence: 1, head: legacyHead },
    });
    assert.equal(store.readAudit('INST-LEGACY').length, 2);
    const grantCredential = 'G'.repeat(43);
    const grant = store.grantReader({ installationId: 'INST-LEGACY' }, grantCredential);
    assert.equal(grant.role, 'reader');
    assert.deepEqual(grant.pin, { selectionDigest: selectionA, sequence: 1, head: legacyHead });
    assert.deepEqual(store.readPin(grantCredential, 'INST-LEGACY'), {
      installationId: 'INST-LEGACY', role: 'reader',
      pin: { selectionDigest: selectionA, sequence: 1, head: legacyHead },
    });
    const cas = store.casPin(legacyCredential, 'INST-LEGACY', {
      schemaVersion: 1, expected: { sequence: 1, head: legacyHead }, selectionDigest: selectionA,
      next: { sequence: 2, head: head('legacy-two') },
    });
    assert.equal(cas.applied, true);
  } finally { store.close(); }

  const raw = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = raw.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{ name: string }>;
    for (const table of ['credential_grants', 'grant_audit', 'installations', 'pins', 'audit']) {
      assert.equal(tables.some(row => row.name === table), true);
    }
    assert.equal((raw.prepare('SELECT COUNT(*) AS count FROM audit').get() as { count: number }).count, 3);
    assert.equal((raw.prepare('SELECT COUNT(*) AS count FROM credential_grants').get() as { count: number }).count, 1);
  } finally { raw.close(); }
  assert.equal(readFileSync(dbPath).includes(Buffer.from(legacyCredential)), false);
  assert.equal(readFileSync(dbPath).includes(Buffer.from('G'.repeat(43))), false);

  const reopened = new PinNodeStore(stateDir);
  try {
    assert.deepEqual(reopened.readPin('G'.repeat(43), 'INST-LEGACY'), {
      installationId: 'INST-LEGACY', role: 'reader',
      pin: { selectionDigest: selectionA, sequence: 2, head: head('legacy-two') },
    });
    assert.deepEqual(reopened.readPin(legacyCredential, 'INST-LEGACY'), {
      installationId: 'INST-LEGACY', role: 'writer',
      pin: { selectionDigest: selectionA, sequence: 2, head: head('legacy-two') },
    });
    assert.equal(reopened.revokeGrant('INST-LEGACY', 'G'.repeat(43)).alreadyRevoked, false);
    assert.throws(() => reopened.readPin('G'.repeat(43), 'INST-LEGACY'), (error: unknown) =>
      error instanceof PinNodeError && error.code === 'revoked');
    assert.equal(reopened.readPin(legacyCredential, 'INST-LEGACY').pin.sequence, 2);
  } finally { reopened.close(); }
});

test('credential digests are unique across installations and grants even after revocation', t => {
  const f = fixture(t);
  const store = new PinNodeStore(f.stateDir);
  t.after(() => store.close());
  const credentialA = 'D'.repeat(43);
  const credentialB = 'F'.repeat(43);
  const credentialGrant = 'E'.repeat(43);
  const invalid = (fn: () => unknown) => assert.throws(fn, (error: unknown) =>
    error instanceof PinNodeError && error.code === 'invalid-input');

  store.enroll({ installationId: 'INST-A', role: 'writer', selectionDigest: selectionA }, credentialA);
  invalid(() => store.enroll({
    installationId: 'INST-C', role: 'writer', selectionDigest: selectionOther,
  }, credentialA));
  invalid(() => store.grantReader({ installationId: 'INST-A' }, credentialA));

  store.grantReader({ installationId: 'INST-A' }, credentialGrant);
  invalid(() => store.enroll({
    installationId: 'INST-C', role: 'reader', selectionDigest: selectionOther,
  }, credentialGrant));
  invalid(() => store.grantReader({ installationId: 'INST-A' }, credentialGrant));

  store.enroll({ installationId: 'INST-B', role: 'writer', selectionDigest: selectionB }, credentialB);
  invalid(() => store.grantReader({ installationId: 'INST-B' }, credentialGrant));
  invalid(() => store.grantReader({ installationId: 'INST-B' }, credentialB));

  assert.deepEqual(store.revokeGrant('INST-A', credentialGrant), {
    installationId: 'INST-A', alreadyRevoked: false,
  });
  invalid(() => store.enroll({
    installationId: 'INST-C', role: 'writer', selectionDigest: selectionOther,
  }, credentialGrant));
  invalid(() => store.grantReader({ installationId: 'INST-B' }, credentialGrant));
  invalid(() => store.grantReader({ installationId: 'INST-A' }, credentialGrant));

  store.revoke('INST-A');
  invalid(() => store.enroll({
    installationId: 'INST-C', role: 'writer', selectionDigest: selectionOther,
  }, credentialA));
  invalid(() => store.grantReader({ installationId: 'INST-B' }, credentialA));

  const dbPath = join(f.stateDir, 'pin-node.sqlite3');
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const installs = raw.prepare('SELECT installation_id FROM installations ORDER BY installation_id')
      .all() as Array<{ installation_id: string }>;
    assert.deepEqual(installs.map(row => row.installation_id), ['INST-A', 'INST-B']);
    const pins = raw.prepare('SELECT installation_id FROM pins ORDER BY installation_id')
      .all() as Array<{ installation_id: string }>;
    assert.deepEqual(pins.map(row => row.installation_id), ['INST-A', 'INST-B']);
    const grants = raw.prepare('SELECT installation_id, credential_digest, revoked_at FROM credential_grants')
      .all() as Array<{ installation_id: string; credential_digest: string; revoked_at: string | null }>;
    assert.equal(grants.length, 1);
    assert.equal(grants[0].installation_id, 'INST-A');
    assert.equal(grants[0].credential_digest, createHash('sha256').update(credentialGrant).digest('hex'));
    assert.notEqual(grants[0].revoked_at, null);
    const audits = raw.prepare('SELECT installation_id, event FROM audit ORDER BY audit_id')
      .all() as Array<{ installation_id: string; event: string }>;
    assert.deepEqual(audits.map(row => [row.installation_id, row.event]), [
      ['INST-A', 'enroll'],
      ['INST-B', 'enroll'],
      ['INST-A', 'revoke'],
    ]);
    const grantAudits = raw.prepare('SELECT event FROM grant_audit ORDER BY grant_audit_id')
      .all() as Array<{ event: string }>;
    assert.deepEqual(grantAudits.map(row => row.event), ['grant', 'revoke_grant']);
  } finally { raw.close(); }
  const bytes = readFileSync(dbPath);
  for (const secret of [credentialA, credentialB, credentialGrant]) {
    assert.equal(bytes.includes(Buffer.from(secret)), false);
  }
});
