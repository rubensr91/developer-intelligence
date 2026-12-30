import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, rmSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  bootstrapEntryFromEnv, leaseExpectation, linuxMonotonicMs, parseBootstrapRequest, parseProvisionAnchorArgs,
  provisionRotationAnchor, runRotationStartupBootstrapChild, spawnRotationBootstrapped
} from './di-rotation-startup-bootstrap.mjs';
import { beginRotationStartupGuard } from './di-rotation-startup-guard.mjs';
import { createHandoffFixture } from './di-epoch-pointer-fixture.mjs';
import directoryLock from '../../apps/api/src/delivery/directory-lock.js';

const bootstrapUrl = new URL('./di-rotation-startup-bootstrap.mjs', import.meta.url).href;

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'di-rotation-bootstrap-'));
  chmodSync(base, 0o700);
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const stateDir = join(base, 'state');
  const diagnosticDir = join(base, 'diagnostic');
  const controlDir = join(base, 'control');
  const relayDir = join(base, 'relay');
  for (const dir of [stateDir, diagnosticDir, controlDir, relayDir]) mkdirSync(dir, { mode: 0o700 });
  const relayConfig = join(relayDir, 'relay.json');
  writeFileSync(relayConfig, '{}', { mode: 0o600 });
  const rotationAnchor = join(base, 'rotation-anchor');
  provisionRotationAnchor(rotationAnchor);
  const input = { stateDir, diagnosticDir, controlDir, relayConfig, rotationAnchor };
  return { base, input };
}

function childScript(t, mode = 'write') {
  const path = join(t.name ? mkdtempSync(join(tmpdir(), 'di-bootstrap-child-')) : tmpdir(), 'child.mjs');
  chmodSync(join(path, '..'), 0o700);
  t.after(() => rmSync(join(path, '..'), { recursive: true, force: true }));
  const source = `import { spawnSync } from 'node:child_process';
import { writeFileSync, readdirSync, readlinkSync } from 'node:fs';
import { bootstrapEntryFromEnv } from ${JSON.stringify(bootstrapUrl)};
const result = await bootstrapEntryFromEnv();
if (!result.ok) process.exit(1);
if (${JSON.stringify(mode)} === 'write') writeFileSync(process.env.CHILD_STARTED, 'started', { mode: 0o600 });
if (${JSON.stringify(mode)} === 'grandchild') {
  const probe = spawnSync(process.execPath, ['-e', \`
    const fs=require('fs');
    const links=fs.readdirSync('/proc/self/fd').map(fd=>{try{return fs.readlinkSync('/proc/self/fd/'+fd)}catch{return ''}});
    process.stdout.write(JSON.stringify(links));
  \`], { stdio: ['ignore', 'pipe', 'inherit'] });
  writeFileSync(process.env.CHILD_GRANDCHILD, probe.stdout);
}
process.stdout.write('STARTED\\n');
if (${JSON.stringify(mode)} === 'hold') {
  setInterval(() => {}, 1000);
}
`;
  writeFileSync(path, source, { mode: 0o600 });
  return path;
}

function waitExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  return new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
}

async function waitLine(child, needle) {
  const chunks = [];
  let read = false;
  return await new Promise((resolve, reject) => {
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      chunks.push(chunk);
      if (!read && chunks.join('').includes(needle)) { read = true; resolve(chunks.join('')); }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', () => {});
    child.once('exit', code => { if (!read) reject(new Error(`exited ${code}`)); });
  });
}

test('bootstrap handshake keeps child silent until GO, blocks cooperative writer and releases copies', async t => {
  const f = fixture(t);
  const script = childScript(t, 'write');
  const started = join(f.base, 'started');
  let writerDecision = null;
  const spawned = await spawnRotationBootstrapped({
    input: f.input,
    args: [script],
    env: { ...process.env, CHILD_STARTED: started },
    timeoutMs: 3000,
    onValidated: async () => {
      assert.equal(existsSync(started), false);
      const writer = spawn(process.execPath, ['--input-type=module', '-e', `
        import { beginRotationStartupGuard } from ${JSON.stringify(new URL('./di-rotation-startup-guard.mjs', import.meta.url).href)};
        const input = JSON.parse(process.env.BOOT_INPUT);
        const gate = beginRotationStartupGuard(input);
        process.stdout.write(gate.decision.state + ':' + gate.decision.reason + '\\n');
        if (gate.decision.state === 'clear') gate.release();
      `], { env: { ...process.env, BOOT_INPUT: JSON.stringify(f.input) }, stdio: ['ignore', 'pipe', 'pipe'] });
      writerDecision = await new Promise((resolve, reject) => {
        let out = '';
        writer.stdout.on('data', chunk => { out += chunk; });
        writer.once('close', () => resolve(out.trim()));
        writer.once('error', reject);
      });
    }
  });
  assert.equal(spawned.started, true, spawned.decision?.reason);
  const output = await waitLine(spawned.child, 'STARTED');
  assert.match(output, /STARTED/);
  assert.equal(existsSync(started), true);
  assert.equal(writerDecision, 'blocked:rotation-state-busy');
  assert.equal(spawned.gate.assertCurrent(), true);
  await waitExit(spawned.child);
  assert.equal(spawned.gate.assertCurrent(), true);
  assert.equal(spawned.gate.recheck().state, 'clear');
  spawned.gate.release();
  const after = beginRotationStartupGuard(f.input);
  assert.equal(after.decision.state, 'clear');
  after.release();
});

test('BUSY prior blocks launch without spawning or signaling manual holder', async t => {
  const f = fixture(t);
  const script = childScript(t, 'write');
  const holder = spawn(process.execPath, ['--input-type=module', '-e', `
    import { beginRotationStartupGuard } from ${JSON.stringify(new URL('./di-rotation-startup-guard.mjs', import.meta.url).href)};
    const gate = beginRotationStartupGuard(JSON.parse(process.env.BOOT_INPUT));
    if (gate.decision.state !== 'clear') process.exit(2);
    process.stdout.write('HOLDING\\n');
    process.stdin.resume();
    process.stdin.on('end', () => { gate.release(); process.exit(0); });
  `], { env: { ...process.env, BOOT_INPUT: JSON.stringify(f.input) }, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => { if (holder.exitCode === null) holder.kill('SIGKILL'); });
  await waitLine(holder, 'HOLDING');
  const started = join(f.base, 'started');
  const blocked = await spawnRotationBootstrapped({
    input: f.input, args: [script], env: { ...process.env, CHILD_STARTED: started }, timeoutMs: 500
  });
  assert.equal(blocked.started, false);
  assert.equal(blocked.decision.state, 'blocked');
  assert.equal(blocked.decision.reason, 'rotation-state-busy');
  assert.equal(blocked.stopUnconfirmed, false);
  assert.equal(existsSync(started), false);
  assert.equal(holder.exitCode, null);
  assert.equal(holder.signalCode, null);
  holder.stdin.end();
  const closed = await waitExit(holder);
  assert.equal(closed.code, 0);
  const free = beginRotationStartupGuard(f.input);
  assert.equal(free.decision.state, 'clear');
  free.release();
});

test('child rejects absent, substituted and restored-path layout or anchor before GO', async t => {
  for (const mutate of [
    f => rmSync(f.input.diagnosticDir, { recursive: true, force: true }),
    f => {
      renameSync(f.input.diagnosticDir, `${f.input.diagnosticDir}-moved`);
      mkdirSync(f.input.diagnosticDir, { mode: 0o700 });
    },
    f => {
      renameSync(f.input.rotationAnchor, `${f.input.rotationAnchor}-old`);
      provisionRotationAnchor(f.input.rotationAnchor);
    }
  ]) {
    const f = fixture(t);
    const script = childScript(t, 'write');
    const started = join(f.base, 'started');
    const gate = beginRotationStartupGuard(f.input);
    assert.equal(gate.decision.state, 'clear');
    mutate(f);
    const result = await spawnRotationBootstrapped({
      input: f.input, gate, args: [script], env: { ...process.env, CHILD_STARTED: started }, timeoutMs: 1200
    });
    assert.equal(result.started, false);
    assert.equal(result.decision.state, 'blocked');
    assert.equal(existsSync(started), false);
    try { gate.release(); } catch { /* expected identity change */ }
  }
});

test('separate or incorrect inherited FD is rejected before GO', async t => {
  for (const kind of ['separate', 'incorrect']) {
    const f = fixture(t);
    const script = childScript(t, 'write');
    const started = join(f.base, 'started');
    const gate = beginRotationStartupGuard(f.input);
    assert.equal(gate.decision.state, 'clear');
    const nonce = randomBytes(16).toString('hex');
    const layoutFds = [...gate.layoutFds].sort((a, b) => a.path.localeCompare(b.path));
    const request = {
      version: 1, fd: 4, directoryFds: layoutFds.map((_, index) => 5 + index),
      nonce, deadlineMs: linuxMonotonicMs() + 1000, timeoutMs: 1000,
      input: f.input, expected: leaseExpectation(gate)
    };
    let wrongFd;
    if (kind === 'separate') wrongFd = openSync(f.input.rotationAnchor, 'r');
    else {
      wrongFd = openSync(join(f.base, 'wrong-file'), 'w+', 0o600);
    }
    const child = spawn(process.execPath, [script], {
      env: { ...process.env, CHILD_STARTED: started, DI_ROTATION_BOOTSTRAP: JSON.stringify(request) },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc', wrongFd, ...layoutFds.map(item => item.fd)]
    });
    const exited = await waitExit(child);
    assert.notEqual(exited.code, 0);
    assert.equal(existsSync(started), false);
    closeSync(wrongFd);
    gate.release();
  }
});

test('lease copy closes without unlocking and does not propagate to grandchildren', async t => {
  const f = fixture(t);
  const script = childScript(t, 'grandchild');
  const started = join(f.base, 'started');
  const grandchild = join(f.base, 'grandchild.json');
  const spawned = await spawnRotationBootstrapped({
    input: f.input,
    args: [script],
    env: { ...process.env, CHILD_STARTED: started, CHILD_GRANDCHILD: grandchild },
    timeoutMs: 3000
  });
  assert.equal(spawned.started, true, spawned.decision?.reason);
  await waitLine(spawned.child, 'STARTED');
  const links = JSON.parse(readFileSync(grandchild, 'utf8'));
  const forbidden = [f.input.rotationAnchor, f.input.stateDir, f.input.diagnosticDir,
    f.input.controlDir, dirname(f.input.relayConfig)];
  assert.equal(links.some(link => forbidden.includes(link)), false);
  await waitExit(spawned.child);
  assert.equal(spawned.gate.assertCurrent(), true);
  spawned.gate.release();
  const free = beginRotationStartupGuard(f.input);
  assert.equal(free.decision.state, 'clear');
  free.release();
});

test('bootstrap request parser rejects invalid version, nonce, fd, timeout or shape', () => {
  const valid = {
    version: 1, fd: 4, directoryFds: [], nonce: 'a'.repeat(32), deadlineMs: 5000, timeoutMs: 1000,
    input: {
      stateDir: '/a', diagnosticDir: '/b', controlDir: '/c',
      relayConfig: '/d/relay.json', rotationAnchor: '/e/anchor'
    },
    expected: {
      anchorIdentity: { path: '/e/anchor', dev: '1', ino: '2', uid: '3', mode: '33188' },
      layoutIdentities: []
    }
  };
  assert.deepEqual(parseBootstrapRequest(JSON.stringify(valid)), valid);
  for (const bad of [
    { ...valid, version: 2 },
    { ...valid, nonce: 'short' },
    { ...valid, fd: 2 },
    { ...valid, directoryFds: [4] },
    { ...valid, directoryFds: [5, 5] },
    { ...valid, timeoutMs: 1 },
    { ...valid, extra: true },
    { ...valid, input: { ...valid.input, extra: '/x' } },
    { ...valid, expected: { ...valid.expected, anchorIdentity: { ...valid.expected.anchorIdentity, dev: 1 } } }
  ]) assert.throws(() => parseBootstrapRequest(JSON.stringify(bad)));
  assert.throws(() => parseBootstrapRequest('{}'));
  assert.equal(typeof bootstrapEntryFromEnv, 'function');
});


test('provided parent lease is reused without self-block and released by owner', async t => {
  const f = fixture(t);
  const script = childScript(t, 'write');
  const started = join(f.base, 'started');
  const gate = beginRotationStartupGuard(f.input);
  assert.equal(gate.decision.state, 'clear');
  const spawned = await spawnRotationBootstrapped({
    input: f.input, gate, args: [script], env: { ...process.env, CHILD_STARTED: started }, timeoutMs: 3000
  });
  assert.equal(spawned.started, true, spawned.decision?.reason);
  await waitLine(spawned.child, 'STARTED');
  assert.equal(existsSync(started), true);
  await waitExit(spawned.child);
  assert.equal(gate.assertCurrent(), true);
  gate.release();
  const free = beginRotationStartupGuard(f.input);
  assert.equal(free.decision.state, 'clear');
  free.release();
});


test('real supervisor entrypoint completes bootstrap before configuration rejection without journals', async t => {
  const f = fixture(t);
  const configPath = join(f.base, 'release.json');
  writeFileSync(configPath, '{}', { mode: 0o600 });
  const supervisor = new URL('./di-release-supervisor.mjs', import.meta.url).pathname;
  const spawned = await spawnRotationBootstrapped({
    input: f.input,
    args: [supervisor, '--config', configPath, '--state-dir', f.input.stateDir,
      '--diagnostic-dir', f.input.diagnosticDir, '--relay-config', f.input.relayConfig,
      '--control-dir', f.input.controlDir, '--rotation-anchor', f.input.rotationAnchor,
      '--pnpm', '/bin/true', '--allow-network-install', '--allow-start', '--execute'],
    timeoutMs: 3000
  });
  assert.equal(spawned.started, true, spawned.decision?.reason);
  spawned.child.stdout.resume();
  let error = '';
  spawned.child.stderr.setEncoding('utf8');
  spawned.child.stderr.on('data', chunk => { error += chunk; });
  const exited = await waitExit(spawned.child);
  assert.equal(exited.code, 1);
  assert.equal(existsSync(join(f.input.stateDir, 'di-release-supervisor.json')), false);
  assert.equal(JSON.parse(error.trim().split('\n').at(-1)).reason, 'state-or-configuration-unverified');
  assert.equal(spawned.gate.assertCurrent(), true);
  spawned.gate.release();
});


test('parent revalidation before GO aborts on marker or layout absence without starting child', async t => {
  for (const mutate of [
    f => writeFileSync(join(f.input.diagnosticDir, 'di-relay-diagnostic-retired.json'), '{}', { mode: 0o600 }),
    f => rmSync(f.input.diagnosticDir, { recursive: true, force: true })
  ]) {
    const f = fixture(t);
    const script = childScript(t, 'write');
    const started = join(f.base, 'started');
    const result = await spawnRotationBootstrapped({
      input: f.input, args: [script], env: { ...process.env, CHILD_STARTED: started }, timeoutMs: 2000,
      onValidated: async () => { mutate(f); }
    });
    assert.equal(result.started, false);
    assert.equal(result.decision.state, 'blocked');
    assert.equal(existsSync(started), false);
    assert.equal(result.stopUnconfirmed, false);
  }
});


test('child holds inherited directory locks after parent loss and blocks real writer flock', async t => {
  const f = fixture(t);
  const script = childScript(t, 'hold');
  const gate = beginRotationStartupGuard(f.input);
  assert.equal(gate.decision.state, 'clear');
  const spawned = await spawnRotationBootstrapped({
    input: f.input, gate, args: [script], env: { ...process.env }, timeoutMs: 3000
  });
  assert.equal(spawned.started, true, spawned.decision?.reason);
  await waitLine(spawned.child, 'STARTED');
  gate.release();
  assert.equal(spawned.child.exitCode, null);
  assert.throws(() => directoryLock.acquireDirectoryLocks([f.input.diagnosticDir]),
    error => error && error.code === 'DI_EXCLUSION_BUSY');
  const busy = beginRotationStartupGuard(f.input);
  assert.equal(busy.decision.state, 'blocked');
  assert.equal(busy.decision.reason, 'rotation-state-busy');
  spawned.child.kill('SIGTERM');
  await waitExit(spawned.child);
  const acquired = directoryLock.acquireDirectoryLocks([f.input.diagnosticDir]);
  acquired.releaseAll();
  const free = beginRotationStartupGuard(f.input);
  assert.equal(free.decision.state, 'clear');
  free.release();
});

test('correct anchor FD but unlocked is rejected without acquiring lock', async t => {
  const f = fixture(t);
  const script = childScript(t, 'write');
  const started = join(f.base, 'started');
  const setup = beginRotationStartupGuard(f.input);
  assert.equal(setup.decision.state, 'clear');
  const expected = leaseExpectation(setup);
  const freeAnchor = openSync(f.input.rotationAnchor, 'r');
  const expectedPaths = [...expected.layoutIdentities].sort((a, b) => a.path.localeCompare(b.path));
  const openDirs = expectedPaths.map(item => openSync(item.path, 'r'));
  setup.release();
  const nonce = randomBytes(16).toString('hex');
  const request = {
    version: 1, fd: 4, directoryFds: openDirs.map((_, index) => 5 + index),
    nonce, deadlineMs: linuxMonotonicMs() + 1000, timeoutMs: 1000, input: f.input, expected
  };
  const child = spawn(process.execPath, [script], {
    env: { ...process.env, CHILD_STARTED: started, DI_ROTATION_BOOTSTRAP: JSON.stringify(request) },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc', freeAnchor, ...openDirs]
  });
  child.on('message', message => {
    if (message?.type === 'VALIDATED') child.send({ version: 1, type: 'GO', nonce });
  });
  const exited = await waitExit(child);
  assert.notEqual(exited.code, 0);
  assert.equal(existsSync(started), false);
  closeSync(freeAnchor);
  for (const fd of openDirs) { try { closeSync(fd); } catch { /* already closed */ } }
  const free = beginRotationStartupGuard(f.input);
  assert.equal(free.decision.state, 'clear');
  free.release();
});

test('parent waits for child ACK after GO and treats late reject, exit or timeout as failure', async t => {
  for (const behavior of ['late-reject', 'exit-without-ack', 'hang', 'ignore-term']) {
    const f = fixture(t);
    const script = join(f.base, `protocol-${behavior}.mjs`);
    writeFileSync(script, `const raw=process.env.DI_ROTATION_BOOTSTRAP;
const request=JSON.parse(raw);
process.send({version:1,type:'VALIDATED',nonce:request.nonce});
if (${JSON.stringify(behavior)} === 'ignore-term') process.on('SIGTERM',()=>{});
process.on('message',message=>{
  if(!message||message.type!=='GO'||message.nonce!==request.nonce)return;
  if (${JSON.stringify(behavior)} === 'late-reject') {
    process.send({version:1,type:'REJECTED',nonce:request.nonce,reason:'rotation-retired'},()=>process.exit(1));
  } else if (${JSON.stringify(behavior)} === 'exit-without-ack') {
    process.exit(0);
  }
});
setInterval(()=>{},1000);
`, { mode: 0o600 });
    const startedFile = join(f.base, 'started');
    const result = await spawnRotationBootstrapped({
      input: f.input, args: [script], env: { ...process.env, CHILD_STARTED: startedFile }, timeoutMs: 150
    });
    assert.equal(result.started, false, behavior);
    assert.equal(result.decision.state, 'blocked', behavior);
    assert.equal(existsSync(startedFile), false, behavior);
    if (behavior === 'ignore-term') {
      assert.equal(result.stopUnconfirmed, true, behavior);
      assert.ok(result.child, 'uncertain handle retained');
      result.child.kill('SIGKILL');
      await waitExit(result.child);
    } else {
      assert.equal(result.stopUnconfirmed, false, behavior);
    }
  }
});


test('parent deadline after real VALIDATED prevents GO and child effects', async t => {
  const f = fixture(t);
  const script = childScript(t, 'write');
  const started = join(f.base, 'started');
  const realGate = beginRotationStartupGuard(f.input);
  assert.equal(realGate.decision.state, 'clear');
  let now = linuxMonotonicMs();
  let consume = false;
  let validated = 0;
  const gate = {
    ...realGate,
    assertCurrent: () => realGate.assertCurrent(),
    recheck: () => {
      const decision = realGate.recheck();
      if (consume) now += 10000;
      return decision;
    }
  };
  const result = await spawnRotationBootstrapped({
    input: f.input, gate, args: [script], env: { ...process.env, CHILD_STARTED: started },
    timeoutMs: 3000, monotonicMs: () => now,
    onValidated: () => { validated++; consume = true; }
  });
  assert.equal(validated, 1, 'child reached VALIDATED before parent deadline');
  assert.equal(result.started, false);
  assert.equal(result.decision.state, 'blocked');
  assert.equal(result.decision.reason, 'rotation-state-unverified');
  assert.equal(existsSync(started), false);
  assert.equal(result.stopUnconfirmed, false);
  realGate.release();
});

test('child deadline after recheck rejects without ACK or effects', async t => {
  const f = fixture(t);
  const gate = beginRotationStartupGuard(f.input);
  assert.equal(gate.decision.state, 'clear');
  try {
    const layoutFds = [...gate.layoutFds].sort((a, b) => a.path.localeCompare(b.path));
    const request = {
      version: 1, fd: gate.leaseFd, directoryFds: layoutFds.map(item => item.fd),
      nonce: 'b'.repeat(32), deadlineMs: 1500, timeoutMs: 1000,
      input: f.input, expected: leaseExpectation(gate)
    };
    const messages = [];
    let clock = 0;
    const result = await runRotationStartupBootstrapChild(request, {
      send: (message, done) => { messages.push(message); done?.(); },
      waitForMessage: async () => ({ ok: true }),
      monotonicMs: () => { clock++; return clock <= 3 ? 1000 : 5000; }
    });
    assert.equal(result.ok, false);
    assert.equal(messageTypes(messages).includes('VALIDATED'), true);
    assert.equal(messageTypes(messages).includes('ACK'), false);
    assert.equal(messageTypes(messages).join(',').includes('REJECTED'), true);
  } finally {
    gate.release();
  }
});

function messageTypes(messages) { return messages.map(message => message.type); }


test('explicit anchor provisioning CLI is opt-in, creates once and never runs without execute', async t => {
  const f = fixture(t);
  const anchor = join(f.base, 'operator-anchor');
  const script = new URL('./di-rotation-startup-bootstrap.mjs', import.meta.url).pathname;
  const call = args => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  assert.equal(parseProvisionAnchorArgs([]), null);
  assert.deepEqual(parseProvisionAnchorArgs(['--provision-anchor', anchor, '--execute']), { anchorPath: anchor });
  for (const args of [['--provision-anchor', anchor], ['--provision-anchor', 'relative', '--execute'],
    ['--provision-anchor', anchor, '--execute', '--extra']]) assert.throws(() => parseProvisionAnchorArgs(args));
  const preview = call(['--help']);
  assert.equal(preview.status, 0);
  assert.equal(JSON.parse(preview.stdout).executionAuthorized, false);
  const missing = call(['--provision-anchor', anchor]);
  assert.equal(missing.status, 1);
  assert.throws(() => lstatSync(anchor), { code: 'ENOENT' });
  const created = call(['--provision-anchor', anchor, '--execute']);
  assert.equal(created.status, 0, created.stderr);
  assert.equal(JSON.parse(created.stdout).state, 'provisioned');
  assert.equal(lstatSync(anchor).mode & 0o777, 0o600);
  assert.equal(lstatSync(anchor).size, 0);
  const again = call(['--provision-anchor', anchor, '--execute']);
  assert.equal(again.status, 1);
  assert.equal(lstatSync(anchor).mode & 0o777, 0o600);
});


test('guard and bootstrap share code-unit path ordering for mixed-case directories', async t => {
  const base = mkdtempSync(join(tmpdir(), 'di-order-'));
  chmodSync(base, 0o700);
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const stateDir = join(base, 'a-state'), diagnosticDir = join(base, 'B-diagnostic'),
    controlDir = join(base, 'C-control'), relayDir = join(base, 'd-relay');
  for (const dir of [stateDir, diagnosticDir, controlDir, relayDir]) mkdirSync(dir, { mode: 0o700 });
  const relayConfig = join(relayDir, 'relay.json');
  writeFileSync(relayConfig, '{}', { mode: 0o600 });
  const rotationAnchor = join(base, 'anchor');
  provisionRotationAnchor(rotationAnchor);
  const input = { stateDir, diagnosticDir, controlDir, relayConfig, rotationAnchor };
  const script = childScript(t, 'write');
  const started = join(base, 'started');
  const spawned = await spawnRotationBootstrapped({
    input, args: [script], env: { ...process.env, CHILD_STARTED: started }, timeoutMs: 3000
  });
  assert.equal(spawned.started, true, spawned.decision?.reason);
  await waitLine(spawned.child, 'STARTED');
  await waitExit(spawned.child);
  assert.equal(existsSync(started), true);
  spawned.gate.release();
});

test('bootstrap and inherited lease accept a verified handoff pointer without becoming clear', async t => {
  const f = createHandoffFixture(t);
  const input = f.guardInput();
  const script = childScript(t, 'write');
  const started = join(f.base, 'handoff-child-started');
  const spawned = await spawnRotationBootstrapped({
    input,
    args: [script],
    env: { ...process.env, CHILD_STARTED: started },
    timeoutMs: 3000,
  });
  assert.equal(spawned.started, true, spawned.decision?.reason);
  assert.equal(spawned.decision.state, 'handoff');
  assert.equal(spawned.decision.legacyCompatible, false);
  assert.equal(spawned.decision.handoffVerified, true);
  await waitLine(spawned.child, 'STARTED');
  assert.equal(existsSync(started), true);
  assert.equal(spawned.gate.recheck().state, 'handoff');
  await waitExit(spawned.child);
  spawned.gate.release();
  const after = beginRotationStartupGuard(input);
  assert.equal(after.decision.state, 'handoff');
  after.release();
});

test('bootstrap blocks invalid handoff parity evidence and untrusted root before GO', async t => {
  for (const evidenceMode of ['observed-at', 'destination-posts', 'duplicate-evidence', 'previous-epoch-invalid']) {
    const f = createHandoffFixture(t, { evidenceMode });
    const script = childScript(t, 'write');
    const started = join(f.base, `invalid-${evidenceMode}-started`);
    const result = await spawnRotationBootstrapped({
      input: f.guardInput(), args: [script], env: { ...process.env, CHILD_STARTED: started }, timeoutMs: 500,
    });
    assert.equal(result.started, false, evidenceMode);
    assert.equal(result.decision.state, 'blocked', evidenceMode);
    assert.equal(result.decision.reason, 'rotation-handoff-unverified', evidenceMode);
    assert.equal(existsSync(started), false, evidenceMode);
  }
  const f = createHandoffFixture(t);
  const fakeRoot = join(f.parent, 'fake-root');
  mkdirSync(fakeRoot, { mode: 0o700 });
  f.writePointer({ root: fakeRoot });
  const script = childScript(t, 'write');
  const started = join(f.base, 'fake-root-started');
  const result = await spawnRotationBootstrapped({
    input: f.guardInput(), args: [script], env: { ...process.env, CHILD_STARTED: started }, timeoutMs: 500,
  });
  assert.equal(result.started, false);
  assert.equal(result.decision.reason, 'rotation-handoff-unverified');
  assert.equal(existsSync(started), false);
});
