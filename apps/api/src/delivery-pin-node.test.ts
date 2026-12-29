import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  assertLoopbackHost, createPinNodeHttpServer, PinNodeError, PinNodeStore,
  resolveInstallationStateDir, type PinNodeRole,
} from './delivery/pin-node';

const apiRoot = join(__dirname, '..');
const selectionA = 'a'.repeat(64);
const selectionB = 'b'.repeat(64);
const selectionOther = 'c'.repeat(64);
const head = (seed: string) => createHash('sha256').update(seed).digest('hex');

function runCli(args: string[], options: { env?: NodeJS.ProcessEnv } = {}) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/pin-node-cli.ts', ...args], {
    cwd: apiRoot,
    env: { ...process.env, ...options.env },
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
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

  // A second installation survives independently across the same restart.
  const beta = enrollCli(f, 'INST-BETA', 'reader', selectionB);
  await secondServer.close();
  const thirdServer = await startServer(t, f.stateDir);
  assert.equal((await httpJson(thirdServer, 'GET', '/v1/installations/INST-BETA/pin', beta.credential)).status, 200);
  assert.equal((await httpJson(thirdServer, 'GET', '/v1/installations/INST-ALPHA/pin', alpha.credential))
    .json.pin !== undefined, true);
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
