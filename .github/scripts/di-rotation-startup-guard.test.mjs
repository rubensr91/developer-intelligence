import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync, chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, symlinkSync, writeFileSync
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import directoryLock from '../../apps/api/src/delivery/directory-lock.js';
import {
  beginRotationStartupGuard, coordinateRotationStartupGuard, probeRotationStartupGuard,
  revalidateRotationStartupAfter, rotationStartupGuard, withRotationStartupAfterAwait
} from './di-rotation-startup-guard.mjs';

const LEGACY_JOURNAL = {
  schemaVersion: 1, bindingDigest: 'a'.repeat(64), lastFingerprint: null,
  lastPostAt: null, posts: 0, requests: []
};

function temporary(t, prefix = 'di-rotation-guard-') {
  const base = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(base, 0o700);
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return base;
}

function fixture(t) {
  const base = temporary(t);
  const dirs = {
    stateDir: join(base, 'state'),
    diagnosticDir: join(base, 'diagnostic'),
    controlDir: join(base, 'control'),
    relayDir: join(base, 'relay'),
    releaseConfigDir: join(base, 'config')
  };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { mode: 0o700 });
  const relayConfig = join(dirs.relayDir, 'relay.json');
  const releaseConfig = join(dirs.releaseConfigDir, 'release.json');
  writeFileSync(relayConfig, '{}', { mode: 0o600 });
  writeFileSync(releaseConfig, JSON.stringify({
    schemaVersion: 1, repository: 'example/di', repositoryId: '1234',
    origin: 'https://github.com/example/di.git', branch: 'develop', workflowId: '5678'
  }), { mode: 0o600 });
  return { base, ...dirs, relayConfig, releaseConfig };
}

function guardInput(f) {
  return { stateDir: f.stateDir, diagnosticDir: f.diagnosticDir, controlDir: f.controlDir, relayConfig: f.relayConfig };
}

function snapshot(root) {
  const rows = {};
  const walk = path => {
    const info = lstatSync(path);
    const name = relative(root, path) || '.';
    if (info.isDirectory()) {
      rows[name] = { kind: 'dir', mode: info.mode & 0o7777 };
      for (const child of readdirSync(path).sort()) walk(join(path, child));
    } else if (info.isSymbolicLink()) {
      rows[name] = { kind: 'link' };
    } else if (info.isFile()) {
      rows[name] = { kind: 'file', mode: info.mode & 0o7777, bytes: readFileSync(path).toString('base64') };
    } else {
      rows[name] = { kind: 'other', mode: info.mode & 0o7777 };
    }
  };
  walk(root);
  return rows;
}

function simulatedSupervisorRestart(input) {
  const guard = rotationStartupGuard(input);
  if (guard.state !== 'clear') return { launched: false, guard };
  return { launched: true, guard };
}

function linuxDeviceParts(dev) {
  const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn);
  const minor = (dev & 0xffn) | ((dev >> 12n) & ~0xffn);
  return `${major.toString(16)}:${minor.toString(16)}`;
}

function watcherScriptFixture(f) {
  const repo = join(f.stateDir, `release-${'a'.repeat(40)}`, 'repo');
  const script = join(repo, '.github/scripts/di-diagnostic-relay.mjs');
  mkdirSync(dirname(script), { recursive: true, mode: 0o700 });
  writeFileSync(script, '// synthetic watcher only\n', { mode: 0o600 });
  const cwd = join(repo, 'apps/api');
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  return { repo, script, cwd };
}

function fakeProcRoot(t) {
  const root = temporary(t, 'di-rotation-proc-');
  mkdirSync(join(root, 'sys/kernel/random'), { recursive: true, mode: 0o700 });
  writeFileSync(join(root, 'sys/kernel/random/boot_id'), 'synthetic-boot\n', { mode: 0o600 });
  writeFileSync(join(root, 'locks'), '', { mode: 0o600 });
  return root;
}

function addFakeWatcher(root, f, watcher, pid, options = {}) {
  const directory = options.dir ?? f.diagnosticDir;
  const fd = String(options.fd ?? 17);
  const mutate = options.mutate ?? {};
  const pdir = join(root, String(pid));
  mkdirSync(join(pdir, 'fd'), { recursive: true, mode: 0o700 });
  mkdirSync(join(pdir, 'fdinfo'), { recursive: true, mode: 0o700 });
  const uid = mutate.uid ?? process.getuid();
  writeFileSync(join(pdir, 'status'), `Name:\tnode\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`, { mode: 0o600 });
  const rest = new Array(20).fill('0');
  rest[0] = mutate.state ?? 'S';
  rest[19] = String(mutate.start ?? (90000 + pid));
  writeFileSync(join(pdir, 'stat'), `${pid} (node) ${rest.join(' ')}\n`, { mode: 0o600 });
  symlinkSync(mutate.exe ?? realpathSync(process.execPath), join(pdir, 'exe'));
  symlinkSync(mutate.cwd ?? watcher.cwd, join(pdir, 'cwd'));
  const script = mutate.script ?? watcher.script;
  const args = mutate.args ?? [
    realpathSync(process.execPath), '--import', 'tsx', script, '--config', f.relayConfig,
    '--state-dir', f.diagnosticDir, '--expect', 'api,web', '--execute'
  ];
  writeFileSync(join(pdir, 'cmdline'), Buffer.from(args.join('\0') + '\0', 'utf8'), { mode: 0o600 });
  symlinkSync(directory, join(pdir, 'fd', fd));
  const info = lstatSync(directory, { bigint: true });
  const stalePid = String(options.lockPid ?? pid + 1000);
  const lockLine = `FLOCK  ADVISORY  WRITE ${stalePid} ${linuxDeviceParts(info.dev)}:${info.ino} 0 EOF`;
  appendFileSync(join(root, 'locks'), `1: ${lockLine}\n`, { mode: 0o600 });
  writeFileSync(join(pdir, 'fdinfo', fd), `pos:\t0\nflags:\t02700000\nlock:\t1: ${lockLine}\n`, { mode: 0o600 });
  return { pid, directory, fd };
}

function assertDeniedFlags(result) {
  assert.equal(result.state, 'blocked');
  assert.equal(result.blockLaunch, true);
  assert.equal(result.legacyCompatible, false);
  assert.equal(result.rotationObserved, true);
  for (const flag of ['executionAuthorized', 'providerVerified', 'automaticActivation',
    'automaticReplay', 'externalNetworkUsed']) assert.equal(result[flag], false);
}

test('clean legacy is byte-identical across restart and simulated launch', t => {
  const f = fixture(t);
  writeFileSync(join(f.diagnosticDir, 'di-relay-diagnostic-journal.json'),
    JSON.stringify(LEGACY_JOURNAL), { mode: 0o600 });
  writeFileSync(join(f.diagnosticDir, 'di-api-diagnostics.json'), '{"status":"observed"}', { mode: 0o600 });
  writeFileSync(join(f.controlDir, 'settings.json'), '{}', { mode: 0o600 });
  const before = snapshot(f.base);
  const first = simulatedSupervisorRestart(guardInput(f));
  const second = simulatedSupervisorRestart(guardInput(f));
  assert.equal(first.launched, true);
  assert.equal(second.launched, true);
  for (const result of [first.guard, second.guard]) {
    assert.equal(result.state, 'clear');
    assert.equal(result.reason, 'legacy-no-rotation');
    assert.equal(result.rotationObserved, false);
    assert.equal(result.legacyCompatible, true);
    assert.equal(result.blockLaunch, false);
    for (const flag of ['executionAuthorized', 'providerVerified', 'automaticActivation',
      'automaticReplay', 'externalNetworkUsed']) assert.equal(result[flag], false);
  }
  assert.deepEqual(snapshot(f.base), before);
});

test('mistaken, partial and legacy-retired starts block without mutating or leaking paths', t => {
  const cases = [
    ['selection', f => writeFileSync(join(f.stateDir, 'diagnostic-epoch-selection.json'), '{}', { mode: 0o600 }), 'rotation-selection-marker'],
    ['orphan start', f => writeFileSync(join(f.stateDir, 'start-0001.json'), '{}', { mode: 0o600 }), 'rotation-selection-marker'],
    ['orphan stop', f => writeFileSync(join(f.controlDir, 'stop-0001.json'), '{}', { mode: 0o600 }), 'rotation-selection-marker'],
    ['retired only', f => writeFileSync(join(f.diagnosticDir, 'di-relay-diagnostic-retired.json'), '{}', { mode: 0o600 }), 'rotation-retired'],
    ['epoch only', f => writeFileSync(join(f.diagnosticDir, 'di-relay-diagnostic-epoch.json'), '{}', { mode: 0o600 }), 'rotation-epoch-marker'],
    ['transition only', f => writeFileSync(join(f.diagnosticDir, 'di-relay-diagnostic-transition.json'), '{}', { mode: 0o600 }), 'rotation-handoff-marker'],
    ['pending only', f => writeFileSync(join(f.relayDir, 'relay.json.rotation-pending.json'), '{}', { mode: 0o600 }), 'rotation-config-marker'],
    ['completed only', f => writeFileSync(join(f.relayDir, 'relay.json.rotation-completed.json'), '{}', { mode: 0o600 }), 'rotation-config-marker'],
    ['pending and completed', f => {
      writeFileSync(join(f.relayDir, 'relay.json.rotation-pending.json'), '{}', { mode: 0o600 });
      writeFileSync(join(f.relayDir, 'relay.json.rotation-completed.json'), '{}', { mode: 0o600 });
    }, 'rotation-config-marker'],
    ['send lock', f => writeFileSync(join(f.relayDir, 'relay.json.send.lock'), 'legacy', { mode: 0o600 }), 'rotation-legacy-lock'],
    ['journal lock', f => writeFileSync(join(f.diagnosticDir, 'di-relay-diagnostic-journal.lock'), 'legacy', { mode: 0o600 }), 'rotation-legacy-lock'],
    ['rotated journal', f => writeFileSync(join(f.diagnosticDir, 'di-relay-diagnostic-journal.json'),
      JSON.stringify({ ...LEGACY_JOURNAL, schemaVersion: 2, mode: 'activated-diagnostic-journal', ancestors: [] }),
      { mode: 0o600 }), 'rotation-journal-state'],
    ['unknown journal schema', f => writeFileSync(join(f.diagnosticDir, 'di-relay-diagnostic-journal.json'),
      JSON.stringify({ ...LEGACY_JOURNAL, schemaVersion: 3 }), { mode: 0o600 }), 'rotation-state-unverified'],
    ['malformed journal', f => writeFileSync(join(f.diagnosticDir, 'di-relay-diagnostic-journal.json'),
      '{not-json', { mode: 0o600 }), 'rotation-state-unverified']
  ];
  for (const [label, mutate, reason] of cases) {
    const f = fixture(t);
    writeFileSync(join(f.diagnosticDir, 'di-relay-diagnostic-journal.json'),
      JSON.stringify(LEGACY_JOURNAL), { mode: 0o600 });
    mutate(f);
    const before = snapshot(f.base);
    const first = simulatedSupervisorRestart(guardInput(f));
    const second = simulatedSupervisorRestart(guardInput(f));
    assert.equal(first.launched, false, label);
    assert.equal(second.launched, false, label);
    for (const result of [first.guard, second.guard]) {
      assertDeniedFlags(result);
      assert.equal(result.reason, reason, label);
      assert.equal(JSON.stringify(result).includes(f.base), false, label);
    }
    assert.deepEqual(snapshot(f.base), before, `${label} mutated files`);
  }
});

test('old retired source blocked while independent clean legacy remains intact', t => {
  const old = fixture(t);
  const legacy = fixture(t);
  writeFileSync(join(old.diagnosticDir, 'di-relay-diagnostic-retired.json'), '{"retired":true}', { mode: 0o600 });
  writeFileSync(join(legacy.diagnosticDir, 'di-relay-diagnostic-journal.json'),
    JSON.stringify(LEGACY_JOURNAL), { mode: 0o600 });
  const oldBefore = snapshot(old.base);
  const legacyBefore = snapshot(legacy.base);
  const oldResult = simulatedSupervisorRestart(guardInput(old));
  const legacyResult = simulatedSupervisorRestart(guardInput(legacy));
  assert.equal(oldResult.launched, false);
  assertDeniedFlags(oldResult.guard);
  assert.equal(oldResult.guard.reason, 'rotation-retired');
  assert.equal(legacyResult.launched, true);
  assert.equal(legacyResult.guard.reason, 'legacy-no-rotation');
  assert.deepEqual(snapshot(old.base), oldBefore);
  assert.deepEqual(snapshot(legacy.base), legacyBefore);
});

test('legacy journal v1 strict schema matches worker and rejects incomplete variants byte-identically', t => {
  const valid = {
    schemaVersion: 1, bindingDigest: 'a'.repeat(64), lastFingerprint: 'b'.repeat(64),
    lastPostAt: '2026-01-01T00:00:00.000Z', posts: 1,
    requests: [{ id: 'MSG-VALID-1', digest: 'c'.repeat(64) }]
  };
  const f = fixture(t);
  const journal = join(f.diagnosticDir, 'di-relay-diagnostic-journal.json');
  const rawValid = JSON.stringify(valid);
  writeFileSync(journal, rawValid, { mode: 0o600 });
  const before = snapshot(f.base);
  assert.equal(rotationStartupGuard(guardInput(f)).state, 'clear');
  assert.equal(probeRotationStartupGuard(guardInput(f)).state, 'clear');
  assert.deepEqual(snapshot(f.base), before);
  assert.equal(readFileSync(journal, 'utf8'), rawValid);

  const invalid = [
    ['missing requests', JSON.stringify({ ...valid, requests: undefined })],
    ['extra root key', JSON.stringify({ ...valid, extra: true })],
    ['short binding digest', JSON.stringify({ ...valid, bindingDigest: 'a'.repeat(63) })],
    ['bad fingerprint', JSON.stringify({ ...valid, lastFingerprint: 'G'.repeat(64) })],
    ['non-ISO timestamp', JSON.stringify({ ...valid, lastPostAt: '2026-01-01' })],
    ['posts zero with timestamp', JSON.stringify({ ...valid, posts: 0, requests: [] })],
    ['requests longer than posts', JSON.stringify({ ...valid, requests: [
      { id: 'MSG-A', digest: 'c'.repeat(64) }, { id: 'MSG-B', digest: 'd'.repeat(64) }
    ] })],
    ['duplicate reservation id', JSON.stringify({ ...valid, posts: 2, requests: [
      { id: 'MSG-A', digest: 'c'.repeat(64) }, { id: 'MSG-A', digest: 'd'.repeat(64) }
    ] })],
    ['invalid message id', JSON.stringify({ ...valid, requests: [{ id: 'BAD', digest: 'c'.repeat(64) }] })],
    ['extra reservation key', JSON.stringify({ ...valid, requests: [{ id: 'MSG-A', digest: 'c'.repeat(64), extra: 1 }] })],
    ['non-integer posts', JSON.stringify({ ...valid, posts: 1.5 })],
    ['posts above mailbox limit', JSON.stringify({ ...valid, posts: 101 })],
    ['duplicate JSON key', rawValid.replace('{"schemaVersion":1,', '{"schemaVersion":1,"schemaVersion":1,')]
  ];
  for (const [label, raw] of invalid) {
    writeFileSync(journal, raw, { mode: 0o600 });
    const beforeInvalid = snapshot(f.base);
    const pure = rotationStartupGuard(guardInput(f));
    const locked = probeRotationStartupGuard(guardInput(f));
    assert.equal(pure.state, 'blocked', label);
    assert.equal(pure.reason, 'rotation-state-unverified', label);
    assert.equal(locked.state, 'blocked', label);
    assert.equal(locked.reason, 'rotation-state-unverified', label);
    assert.deepEqual(snapshot(f.base), beforeInvalid, `${label} mutated bytes`);
    assert.equal(readFileSync(journal, 'utf8'), raw, label);
  }
});

test('cooperative directory locks exclude transition, block live overlap and release cleanly', t => {
  const f = fixture(t);
  const held = beginRotationStartupGuard(guardInput(f));
  assert.equal(held.decision.state, 'clear');
  assert.equal(held.locked, true);
  const busy = probeRotationStartupGuard(guardInput(f));
  assert.equal(busy.state, 'blocked');
  assert.equal(busy.reason, 'rotation-state-busy');
  held.release();
  assert.equal(probeRotationStartupGuard(guardInput(f)).state, 'clear');
  writeFileSync(join(f.controlDir, 'diagnostic-epoch-selection.json'), '{}', { mode: 0o600 });
  const controlBlocked = rotationStartupGuard(guardInput(f));
  assert.equal(controlBlocked.state, 'blocked');
  assert.equal(controlBlocked.reason, 'rotation-selection-marker');
});

test('healthy v1 with live watcher directory lock stays observed clear while exclusion is busy', async t => {
  const f = fixture(t);
  writeFileSync(join(f.diagnosticDir, 'di-relay-diagnostic-journal.json'),
    JSON.stringify(LEGACY_JOURNAL), { mode: 0o600 });
  const watcher = directoryLock.acquireDirectoryLocks([f.diagnosticDir]);
  try {
    assert.equal(rotationStartupGuard(guardInput(f)).state, 'clear');
    const revalidated = await revalidateRotationStartupAfter(guardInput(f), Promise.resolve('observed'));
    assert.equal(revalidated.value, 'observed');
    assert.equal(revalidated.decision.state, 'clear');
    const busy = beginRotationStartupGuard(guardInput(f));
    assert.equal(busy.decision.state, 'blocked');
    assert.equal(busy.decision.reason, 'rotation-state-busy');
    assert.equal(busy.locked, false);
    const probed = probeRotationStartupGuard(guardInput(f));
    assert.equal(probed.state, 'blocked');
    assert.equal(probed.reason, 'rotation-state-busy');
    writeFileSync(join(f.diagnosticDir, 'di-relay-diagnostic-retired.json'), '{}', { mode: 0o600 });
    assert.equal(rotationStartupGuard(guardInput(f)).reason, 'rotation-retired');
  } finally {
    watcher.releaseAll();
  }
  assert.equal(probeRotationStartupGuard(guardInput(f)).reason, 'rotation-retired');
});

test('markers appearing during awaited checks block revalidation and guarded spawn', async t => {
  const f = fixture(t);
  const revalidated = await revalidateRotationStartupAfter(guardInput(f), Promise.resolve().then(() => {
    writeFileSync(join(f.diagnosticDir, 'di-relay-diagnostic-retired.json'), '{}', { mode: 0o600 });
    return true;
  }));
  assert.equal(revalidated.value, true);
  assert.equal(revalidated.decision.state, 'blocked');
  assert.equal(revalidated.decision.reason, 'rotation-retired');

  const g = fixture(t);
  let spawnCalls = 0;
  const denied = await withRotationStartupAfterAwait(guardInput(g), Promise.resolve().then(() => {
    writeFileSync(join(g.diagnosticDir, 'di-relay-diagnostic-retired.json'), '{}', { mode: 0o600 });
    return true;
  }), () => { spawnCalls++; return ['mock-child']; });
  assert.equal(denied.ran, false);
  assert.equal(spawnCalls, 0);
  assert.equal(denied.decision.reason, 'rotation-retired');

  const h = fixture(t);
  const ran = await withRotationStartupAfterAwait(guardInput(h), Promise.resolve(true), () => ({
    lockDuringAction: probeRotationStartupGuard(guardInput(h)),
    children: ['mock-child']
  }));
  assert.equal(ran.ran, true);
  assert.equal(ran.decision.state, 'clear');
  assert.equal(ran.result.lockDuringAction.reason, 'rotation-state-busy');
  assert.deepEqual(ran.result.children, ['mock-child']);
  assert.equal(probeRotationStartupGuard(guardInput(h)).state, 'clear');
});

test('invalid inputs, symlinks and unreadable states fail closed', t => {
  const f = fixture(t);
  for (const input of [null, {}, [], { stateDir: 'relative' }]) {
    const result = rotationStartupGuard(input);
    assert.equal(result.state, 'blocked');
    assert.equal(result.reason, 'rotation-state-unverified');
    assertDeniedFlags(result);
  }
  const missing = rotationStartupGuard({ stateDir: join(f.base, 'missing'), diagnosticDir: join(f.base, 'missing-two') });
  assert.equal(missing.state, 'clear');
  assert.equal(missing.reason, 'legacy-no-rotation');
  const alias = join(f.base, 'state-link');
  symlinkSync(f.stateDir, alias);
  const linked = rotationStartupGuard({ stateDir: alias, diagnosticDir: f.diagnosticDir });
  assert.equal(linked.state, 'blocked');
  assert.equal(linked.reason, 'rotation-state-unverified');

  const journal = join(f.diagnosticDir, 'di-relay-diagnostic-journal.json');
  const outside = join(f.base, 'outside-journal.json');
  writeFileSync(outside, JSON.stringify(LEGACY_JOURNAL), { mode: 0o600 });
  symlinkSync(outside, journal);
  const journalLink = rotationStartupGuard(guardInput(f));
  assert.equal(journalLink.state, 'blocked');
  assert.equal(journalLink.reason, 'rotation-state-unverified');
});

test('compatible supervisor CLI blocks retired and pending fixtures twice without side effects', t => {
  const script = new URL('./di-release-supervisor.mjs', import.meta.url).pathname;
  for (const [label, mutate] of [
    ['retired-diagnostic', f => writeFileSync(join(f.diagnosticDir, 'di-relay-diagnostic-retired.json'), '{}', { mode: 0o600 })],
    ['pending-config', f => writeFileSync(join(f.relayDir, 'relay.json.rotation-pending.json'), '{}', { mode: 0o600 })],
    ['selection-state', f => writeFileSync(join(f.stateDir, 'diagnostic-epoch-selection.json'), '{}', { mode: 0o600 })],
    ['selection-control', f => writeFileSync(join(f.controlDir, 'diagnostic-epoch-selection.json'), '{}', { mode: 0o600 })]
  ]) {
    const f = fixture(t);
    mutate(f);
    const before = snapshot(f.base);
    const args = [
      script, '--config', f.releaseConfig, '--state-dir', f.stateDir,
      '--diagnostic-dir', f.diagnosticDir, '--control-dir', f.controlDir,
      '--relay-config', f.relayConfig,
      '--pnpm', '/bin/true', '--allow-network-install', '--allow-start', '--execute'
    ];
    for (let attempt = 0; attempt < 2; attempt++) {
      const run = spawnSync(process.execPath, args, {
        cwd: f.base, encoding: 'utf8', timeout: 10000,
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: f.base, LC_ALL: 'C' }
      });
      assert.equal(run.status, 1, `${label} exit`);
      const line = run.stdout.trim().split('\n').at(-1);
      const report = JSON.parse(line);
      assert.equal(report.state, 'blocked', label);
      assert.equal(report.reason, 'rotation-startup-guard', label);
      assert.equal(run.stdout.includes(f.base), false, label);
      assert.equal(run.stdout.includes('rotation-pending'), false, label);
      assert.deepEqual(snapshot(f.base), before, `${label} mutated files`);
    }
  }
});


test('unauthenticated busy exclusion fails closed without spawn, signal or lock changes', async t => {
  const f = fixture(t);
  const watcher = watcherScriptFixture(f);
  const procRoot = fakeProcRoot(t);
  const journal = join(f.diagnosticDir, 'di-relay-diagnostic-journal.json');
  writeFileSync(journal, JSON.stringify(LEGACY_JOURNAL), { mode: 0o600 });
  addFakeWatcher(procRoot, f, watcher, 51001, {
    mutate: { args: [realpathSync(process.execPath), '--import', 'tsx', watcher.script, '--config',
      f.relayConfig, '--state-dir', f.controlDir, '--execute'] }
  });
  const held = directoryLock.acquireDirectoryLocks([f.diagnosticDir]);
  const signals = [];
  try {
    const before = snapshot(f.base);
    const result = await coordinateRotationStartupGuard(guardInput(f), {
      procRoot, signal: (pid, name) => { signals.push([pid, name]); held.releaseAll(); },
      timeoutMs: 80, pollMs: 5
    });
    assert.equal(result.decision.state, 'blocked');
    assert.equal(result.decision.reason, 'rotation-state-busy');
    assert.equal(result.coordinated, false);
    assert.equal(result.locked, false);
    assert.deepEqual(signals, []);
    assert.deepEqual(snapshot(f.base), before);
    assert.equal(probeRotationStartupGuard(guardInput(f)).reason, 'rotation-state-busy');
  } finally {
    held.releaseAll();
  }
  assert.equal(probeRotationStartupGuard(guardInput(f)).state, 'clear');
});

test('coordinate stops only fully authenticated diagnostic watcher then acquires gate', async t => {
  const f = fixture(t);
  const watcher = watcherScriptFixture(f);
  const procRoot = fakeProcRoot(t);
  const journal = join(f.diagnosticDir, 'di-relay-diagnostic-journal.json');
  const rawJournal = JSON.stringify({ ...LEGACY_JOURNAL, posts: 1, lastPostAt: '2026-01-01T00:00:00.000Z',
    requests: [{ id: 'MSG-OK', digest: 'c'.repeat(64) }] });
  writeFileSync(journal, rawJournal, { mode: 0o600 });
  addFakeWatcher(procRoot, f, watcher, 51002);
  const held = directoryLock.acquireDirectoryLocks([f.diagnosticDir]);
  const signals = [];
  try {
    const result = await coordinateRotationStartupGuard(guardInput(f), {
      procRoot,
      signal: (pid, name) => { signals.push([pid, name]); held.releaseAll(); },
      timeoutMs: 80, pollMs: 5
    });
    assert.equal(result.decision.state, 'clear');
    assert.equal(result.decision.reason, 'legacy-no-rotation');
    assert.equal(result.locked, true);
    assert.equal(result.coordinated, true);
    assert.deepEqual(signals, [[51002, 'SIGTERM']]);
    assert.equal(probeRotationStartupGuard(guardInput(f)).reason, 'rotation-state-busy');
    result.release();
    assert.equal(probeRotationStartupGuard(guardInput(f)).state, 'clear');
    assert.equal(readFileSync(journal, 'utf8'), rawJournal);
  } finally {
    held.releaseAll();
  }
});

test('identity, zombie, uid, script and mixed-owner mismatches never signal or touch locks', async t => {
  const variants = [
    ['wrong exe', { exe: realpathSync('/bin/sh') }],
    ['zombie', { state: 'Z' }],
    ['wrong uid', { uid: process.getuid() + 1 }],
    ['wrong script', { script: null }],
    ['missing cwd', { cwd: null }]
  ];
  for (const [label, mutate] of variants) {
    const f = fixture(t);
    const watcher = watcherScriptFixture(f);
    const procRoot = fakeProcRoot(t);
    if (mutate.script === null) {
      const outside = join(f.base, 'outside/.github/scripts/di-diagnostic-relay.mjs');
      mkdirSync(dirname(outside), { recursive: true, mode: 0o700 });
      writeFileSync(outside, '// outside\n', { mode: 0o600 });
      mutate.script = outside;
    }
    if (mutate.cwd === null) mutate.cwd = join(f.base, 'missing-cwd');
    addFakeWatcher(procRoot, f, watcher, 51010, { mutate });
    const held = directoryLock.acquireDirectoryLocks([f.diagnosticDir]);
    const signals = [];
    try {
      const result = await coordinateRotationStartupGuard(guardInput(f), {
        procRoot, signal: (pid, name) => { signals.push([pid, name]); held.releaseAll(); },
        timeoutMs: 40, pollMs: 5
      });
      assert.equal(result.decision.state, 'blocked', label);
      assert.equal(result.decision.reason, 'rotation-state-busy', label);
      assert.equal(result.coordinated, false, label);
      assert.deepEqual(signals, [], label);
      assert.equal(probeRotationStartupGuard(guardInput(f)).reason, 'rotation-state-busy', label);
    } finally {
      held.releaseAll();
    }
  }
  const f = fixture(t);
  const watcher = watcherScriptFixture(f);
  const procRoot = fakeProcRoot(t);
  addFakeWatcher(procRoot, f, watcher, 51020, { dir: f.diagnosticDir, fd: 17 });
  addFakeWatcher(procRoot, f, watcher, 51021, {
    dir: f.controlDir, fd: 18,
    mutate: { args: [realpathSync(process.execPath), '--import', 'tsx', watcher.script, '--config',
      f.relayConfig, '--state-dir', f.diagnosticDir, '--execute'] }
  });
  const held = directoryLock.acquireDirectoryLocks([f.diagnosticDir, f.controlDir]);
  const signals = [];
  try {
    const result = await coordinateRotationStartupGuard(guardInput(f), {
      procRoot, signal: (pid, name) => { signals.push([pid, name]); held.releaseAll(); },
      timeoutMs: 40, pollMs: 5
    });
    assert.equal(result.decision.state, 'blocked');
    assert.equal(result.decision.reason, 'rotation-state-busy');
    assert.deepEqual(signals, []);
  } finally {
    held.releaseAll();
  }
});

test('identity change before signal and transition/marker races fail closed', async t => {
  const f = fixture(t);
  const watcher = watcherScriptFixture(f);
  const procRoot = fakeProcRoot(t);
  addFakeWatcher(procRoot, f, watcher, 51030);
  const held = directoryLock.acquireDirectoryLocks([f.diagnosticDir]);
  const signals = [];
  try {
    const changed = await coordinateRotationStartupGuard(guardInput(f), {
      procRoot,
      beforeSignal: () => {
        writeFileSync(join(procRoot, '51030/cmdline'), Buffer.from([
          realpathSync(process.execPath), '--import', 'tsx', watcher.script, '--config', f.relayConfig,
          '--state-dir', f.controlDir, '--execute'
        ].join('\0') + '\0'));
      },
      signal: (pid, name) => { signals.push([pid, name]); held.releaseAll(); },
      timeoutMs: 40, pollMs: 5
    });
    assert.equal(changed.decision.reason, 'rotation-state-busy');
    assert.deepEqual(signals, []);
  } finally {
    held.releaseAll();
  }

  const g = fixture(t);
  const gWatcher = watcherScriptFixture(g);
  const gProc = fakeProcRoot(t);
  addFakeWatcher(gProc, g, gWatcher, 51031);
  const gHeld = directoryLock.acquireDirectoryLocks([g.diagnosticDir]);
  const marker = join(g.diagnosticDir, 'di-relay-diagnostic-retired.json');
  try {
    const raced = await coordinateRotationStartupGuard(guardInput(g), {
      procRoot: gProc,
      signal: (pid, name) => {
        assert.equal(pid, 51031);
        assert.equal(name, 'SIGTERM');
        gHeld.releaseAll();
        writeFileSync(marker, '{"retired":true}', { mode: 0o600 });
      },
      timeoutMs: 40, pollMs: 5
    });
    assert.equal(raced.decision.state, 'blocked');
    assert.equal(raced.decision.reason, 'rotation-retired');
    assert.equal(raced.locked, false);
    assert.equal(readFileSync(marker, 'utf8'), '{"retired":true}');
  } finally {
    gHeld.releaseAll();
  }

  const h = fixture(t);
  const hWatcher = watcherScriptFixture(h);
  const hProc = fakeProcRoot(t);
  addFakeWatcher(hProc, h, hWatcher, 51032);
  const hHeld = directoryLock.acquireDirectoryLocks([h.diagnosticDir]);
  let competing = null;
  try {
    const blocked = await coordinateRotationStartupGuard(guardInput(h), {
      procRoot: hProc,
      signal: () => {
        hHeld.releaseAll();
        competing = directoryLock.acquireDirectoryLocks([h.diagnosticDir]);
      },
      timeoutMs: 40, pollMs: 5
    });
    assert.equal(blocked.decision.state, 'blocked');
    assert.equal(blocked.decision.reason, 'rotation-state-busy');
    assert.equal(blocked.locked, false);
    assert.equal(probeRotationStartupGuard(guardInput(h)).reason, 'rotation-state-busy');
    assert.equal(competing.assertHeld(h.diagnosticDir), true);
  } finally {
    hHeld.releaseAll();
    competing?.releaseAll();
  }
  assert.equal(probeRotationStartupGuard(guardInput(h)).state, 'clear');
});
