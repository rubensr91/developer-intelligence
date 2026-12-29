import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync
} from 'node:fs';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import {
  ROTATION_LAYOUT_WRITERS, beginRotationStartupGuard, probeRotationStartupGuard,
  revalidateRotationStartupAfter, rotationStartupGuard, withRotationStartupAfterAwait
} from './di-rotation-startup-guard.mjs';
import { canonicalJson, createHandoffFixture } from './di-epoch-pointer-fixture.mjs';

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
  const rotationAnchor = join(base, 'rotation-anchor');
  writeFileSync(rotationAnchor, '', { mode: 0o600 });
  const relayConfig = join(dirs.relayDir, 'relay.json');
  const releaseConfig = join(dirs.releaseConfigDir, 'release.json');
  writeFileSync(relayConfig, '{}', { mode: 0o600 });
  writeFileSync(releaseConfig, JSON.stringify({
    schemaVersion: 1, repository: 'example/di', repositoryId: '1234',
    origin: 'https://github.com/example/di.git', branch: 'develop', workflowId: '5678'
  }), { mode: 0o600 });
  return { base, ...dirs, rotationAnchor, relayConfig, releaseConfig };
}

function guardInput(f) {
  return { stateDir: f.stateDir, diagnosticDir: f.diagnosticDir, controlDir: f.controlDir, relayConfig: f.relayConfig, rotationAnchor: f.rotationAnchor };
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

async function spawnManualWatcher(t, f) {
  const guardUrl = new URL('./di-rotation-startup-guard.mjs', import.meta.url).href;
  const script = join(f.stateDir, `release-${'a'.repeat(40)}`, 'repo/.github/scripts/di-diagnostic-relay.mjs');
  mkdirSync(join(f.stateDir, `release-${'a'.repeat(40)}`, 'repo/.github/scripts'), { recursive: true, mode: 0o700 });
  writeFileSync(script, `import { beginRotationStartupGuard } from ${JSON.stringify(guardUrl)};
const input = JSON.parse(process.env.MANUAL_GUARD_INPUT);
const gate = beginRotationStartupGuard(input);
if (gate.decision.state !== 'clear') process.exit(2);
process.stdout.write('READY\\n');
process.stdin.resume();
process.stdin.on('end', () => { gate.release(); process.exit(0); });
setInterval(() => {}, 1000);
`, { mode: 0o600 });
  const child = spawn(process.execPath, [script, '--config', f.relayConfig,
    '--state-dir', f.diagnosticDir, '--expect', 'api,web', '--execute'], {
    cwd: join(f.stateDir, `release-${'a'.repeat(40)}`, 'repo'),
    env: { ...process.env, MANUAL_GUARD_INPUT: JSON.stringify(guardInput(f)) },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.stdin.end();
    await Promise.race([
      new Promise(resolve => child.once('close', resolve)),
      new Promise(resolve => setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 3000))
    ]);
  });
  await new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error('manual watcher did not lock')), 5000);
    child.stdout.on('data', chunk => {
      output += chunk;
      if (output.includes('READY')) { clearTimeout(timer); resolve(); }
    });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`manual watcher exited ${code}`)); });
  });
  return child;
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
  const watcher = beginRotationStartupGuard(guardInput(f));
  assert.equal(watcher.decision.state, 'clear');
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
    watcher.release();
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
  const omitted = rotationStartupGuard({ stateDir: join(f.base, 'missing'), diagnosticDir: join(f.base, 'missing-two') });
  assert.equal(omitted.state, 'blocked');
  assert.equal(omitted.reason, 'rotation-state-unverified');
  const missing = rotationStartupGuard({
    stateDir: join(f.base, 'missing'), diagnosticDir: join(f.base, 'missing-two'),
    controlDir: join(f.base, 'missing-three'), relayConfig: join(f.base, 'missing-relay', 'relay.json'),
    rotationAnchor: f.rotationAnchor
  });
  assert.equal(missing.state, 'clear');
  assert.equal(missing.reason, 'legacy-no-rotation');
  const alias = join(f.base, 'state-link');
  symlinkSync(f.stateDir, alias);
  const linked = rotationStartupGuard({ ...guardInput(f), stateDir: alias });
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
      '--relay-config', f.relayConfig, '--rotation-anchor', f.rotationAnchor,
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


test('live real flock and manual watcher process stay untouched on BUSY without spawn', async t => {
  const f = fixture(t);
  const journal = join(f.diagnosticDir, 'di-relay-diagnostic-journal.json');
  const raw = JSON.stringify(LEGACY_JOURNAL);
  writeFileSync(journal, raw, { mode: 0o600 });
  const child = await spawnManualWatcher(t, f);
  try {
    const before = snapshot(f.base);
    const opened = beginRotationStartupGuard(guardInput(f));
    assert.equal(opened.decision.state, 'blocked');
    assert.equal(opened.decision.reason, 'rotation-state-busy');
    assert.equal(opened.locked, false);
    const probed = probeRotationStartupGuard(guardInput(f));
    assert.equal(probed.state, 'blocked');
    assert.equal(probed.reason, 'rotation-state-busy');
    let calls = 0;
    const awaited = await withRotationStartupAfterAwait(guardInput(f), Promise.resolve(true), () => {
      calls++;
      return ['must-not-run'];
    });
    assert.equal(awaited.ran, false);
    assert.equal(awaited.decision.reason, 'rotation-state-busy');
    assert.equal(calls, 0);
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
    assert.deepEqual(snapshot(f.base), before);
    assert.equal(readFileSync(journal, 'utf8'), raw);
    assert.equal(probeRotationStartupGuard(guardInput(f)).reason, 'rotation-state-busy');
  } finally {
    child.stdin.end();
    await new Promise(resolve => child.exitCode !== null || child.signalCode !== null
      ? resolve() : child.once('close', resolve));
  }
  assert.equal(probeRotationStartupGuard(guardInput(f)).state, 'clear');
});

test('missing required directory blocks gate and cannot be bypassed if parent appears later', async t => {
  const f = fixture(t);
  const missing = join(f.base, 'missing-control');
  const input = { ...guardInput(f), controlDir: missing };
  const opened = beginRotationStartupGuard(input);
  assert.equal(opened.decision.state, 'blocked');
  assert.equal(opened.decision.reason, 'rotation-state-unverified');
  assert.equal(opened.locked, false);
  assert.throws(() => lstatSync(missing), { code: 'ENOENT' });

  let calls = 0;
  const marker = join(missing, 'diagnostic-epoch-selection.json');
  const later = await withRotationStartupAfterAwait(input, Promise.resolve().then(() => {
    mkdirSync(missing, { mode: 0o700 });
    writeFileSync(marker, '{}', { mode: 0o600 });
    return true;
  }), () => { calls++; return ['must-not-run']; });
  assert.equal(later.ran, false);
  assert.equal(later.decision.state, 'blocked');
  assert.equal(later.decision.reason, 'rotation-selection-marker');
  assert.equal(calls, 0);
  assert.equal(readFileSync(marker, 'utf8'), '{}');

  const plain = fixture(t);
  const missingDiagnostic = { ...guardInput(plain), diagnosticDir: join(plain.base, 'absent-diagnostic') };
  const denied = beginRotationStartupGuard(missingDiagnostic);
  assert.equal(denied.decision.state, 'blocked');
  assert.equal(denied.decision.reason, 'rotation-state-unverified');
  assert.equal(denied.locked, false);
});

test('marker written during awaited check blocks gate launch and preserves bytes', async t => {
  const f = fixture(t);
  const marker = join(f.diagnosticDir, 'di-relay-diagnostic-retired.json');
  let calls = 0;
  const raced = await withRotationStartupAfterAwait(guardInput(f), Promise.resolve().then(() => {
    writeFileSync(marker, '{"retired":true}', { mode: 0o600 });
    return true;
  }), () => { calls++; return ['must-not-run']; });
  assert.equal(raced.ran, false);
  assert.equal(raced.decision.reason, 'rotation-retired');
  assert.equal(calls, 0);
  assert.equal(readFileSync(marker, 'utf8'), '{"retired":true}');
});


test('held gate rejects replacement or absence under lock before any spawn', t => {
  const f = fixture(t);
  const replaced = beginRotationStartupGuard(guardInput(f));
  assert.equal(replaced.decision.state, 'clear');
  assert.equal(replaced.locked, true);
  renameSync(f.diagnosticDir, `${f.diagnosticDir}-moved`);
  mkdirSync(f.diagnosticDir, { mode: 0o700 });
  assert.throws(() => replaced.assertCurrent());
  const recheck = replaced.recheck();
  assert.equal(recheck.state, 'blocked');
  assert.equal(recheck.reason, 'rotation-state-unverified');
  assert.throws(() => replaced.release());

  const g = fixture(t);
  const absent = beginRotationStartupGuard(guardInput(g));
  assert.equal(absent.decision.state, 'clear');
  assert.equal(absent.locked, true);
  rmSync(g.diagnosticDir, { recursive: true, force: true });
  assert.throws(() => absent.assertCurrent());
  assert.equal(absent.recheck().reason, 'rotation-state-unverified');
  assert.throws(() => absent.release());
});


test('missing, non-private or replaced anchor fails closed without creating or changing it', t => {
  const f = fixture(t);
  rmSync(f.rotationAnchor);
  const missing = beginRotationStartupGuard(guardInput(f));
  assert.equal(missing.decision.state, 'blocked');
  assert.equal(missing.decision.reason, 'rotation-state-unverified');
  assert.equal(missing.locked, false);
  assert.throws(() => lstatSync(f.rotationAnchor), { code: 'ENOENT' });
  writeFileSync(f.rotationAnchor, '', { mode: 0o644 });
  const exposed = beginRotationStartupGuard(guardInput(f));
  assert.equal(exposed.decision.reason, 'rotation-state-unverified');
  assert.equal(lstatSync(f.rotationAnchor).mode & 0o777, 0o644);
  chmodSync(f.rotationAnchor, 0o600);
  const gate = beginRotationStartupGuard(guardInput(f));
  assert.equal(gate.decision.state, 'clear');
  renameSync(f.rotationAnchor, `${f.rotationAnchor}-old`);
  writeFileSync(f.rotationAnchor, '', { mode: 0o600 });
  assert.throws(() => gate.assertCurrent());
  assert.equal(gate.recheck().reason, 'rotation-state-unverified');
  assert.throws(() => gate.release());
});

test('writer inventory marks migrated and legacy writers explicitly and legacy artifacts block', t => {
  const migrated = ROTATION_LAYOUT_WRITERS.filter(item => item.anchorBound === true).map(item => item.path);
  const legacy = ROTATION_LAYOUT_WRITERS.filter(item => item.anchorBound === false);
  assert.ok(migrated.includes('.github/scripts/di-rotation-startup-bootstrap.mjs'));
  assert.ok(migrated.includes('.github/scripts/di-release-supervisor.mjs'));
  assert.ok(migrated.includes('.github/scripts/di-up.mjs'));
  assert.ok(legacy.length > 0 && legacy.every(item => item.status === 'legacy-unverified'));
  const f = fixture(t);
  writeFileSync(join(f.diagnosticDir, 'di-relay-diagnostic-journal.lock'), 'legacy', { mode: 0o600 });
  const blocked = beginRotationStartupGuard(guardInput(f));
  assert.equal(blocked.decision.state, 'blocked');
  assert.equal(blocked.decision.reason, 'rotation-legacy-lock');
  assert.equal(readFileSync(join(f.diagnosticDir, 'di-relay-diagnostic-journal.lock'), 'utf8'), 'legacy');
});


test('guard resolves flock from verified absolute path, ignoring writable PATH spoof and directory lock too', async t => {
  const f = fixture(t);
  const bin = join(f.base, 'fake-bin');
  mkdirSync(bin, { mode: 0o700 });
  const marker = join(f.base, 'spoof-used');
  writeFileSync(join(bin, 'flock'), `#!/bin/sh\nprintf spoof > ${JSON.stringify(marker)}\nexit 75\n`, { mode: 0o755 });
  const previous = process.env.PATH;
  process.env.PATH = bin;
  try {
    const gate = beginRotationStartupGuard(guardInput(f));
    assert.equal(gate.decision.state, 'clear');
    gate.release();
    assert.throws(() => lstatSync(marker), { code: 'ENOENT' });
    const { default: directoryLock } = await import('../../apps/api/src/delivery/directory-lock.js');
    const held = directoryLock.acquireDirectoryLocks([f.diagnosticDir]);
    held.releaseAll();
    assert.throws(() => lstatSync(marker), { code: 'ENOENT' });
  } finally {
    process.env.PATH = previous;
  }
});


test('clean supervisor CLI without bootstrap fails closed before journals or config effects', t => {
  const f = fixture(t);
  const script = new URL('./di-release-supervisor.mjs', import.meta.url).pathname;
  const before = snapshot(f.base);
  const run = spawnSync(process.execPath, [script,
    '--config', f.releaseConfig, '--state-dir', f.stateDir, '--diagnostic-dir', f.diagnosticDir,
    '--relay-config', f.relayConfig, '--control-dir', f.controlDir, '--rotation-anchor', f.rotationAnchor,
    '--pnpm', '/bin/true', '--allow-network-install', '--allow-start', '--execute'],
  { cwd: f.base, encoding: 'utf8', timeout: 10000,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: f.base, LC_ALL: 'C' } });
  assert.equal(run.status, 1);
  const report = JSON.parse(run.stdout.trim().split('\n').at(-1));
  assert.equal(report.state, 'blocked');
  assert.equal(report.reason, 'rotation-startup-guard');
  assert.equal(run.stdout.includes(f.base), false);
  assert.deepEqual(snapshot(f.base), before);
});

test('verified B.4 epoch pointer enables handoff without clear/legacy authority or mutation', async t => {
  const f = createHandoffFixture(t);
  const input = f.guardInput();
  const before = snapshot(f.parent);
  const direct = rotationStartupGuard(input);
  assert.equal(direct.state, 'handoff');
  assert.equal(direct.reason, 'verified-diagnostic-handoff');
  assert.equal(direct.rotationObserved, true);
  assert.equal(direct.legacyCompatible, false);
  assert.equal(direct.handoffVerified, true);
  assert.equal(direct.blockLaunch, false);
  for (const flag of ['executionAuthorized', 'providerVerified', 'automaticActivation',
    'automaticReplay', 'externalNetworkUsed']) assert.equal(direct[flag], false);
  assert.equal(JSON.stringify(direct).includes(f.base), false);
  assert.equal(probeRotationStartupGuard(input).state, 'handoff');
  const gate = beginRotationStartupGuard(input);
  assert.equal(gate.decision.state, 'handoff');
  assert.equal(gate.decision.blockLaunch, false);
  assert.equal(gate.locked, true);
  const busy = probeRotationStartupGuard(input);
  assert.equal(busy.state, 'blocked');
  assert.equal(busy.reason, 'rotation-state-busy');
  assert.equal(gate.recheck().state, 'handoff');
  gate.release();
  assert.equal(probeRotationStartupGuard(input).state, 'handoff');
  const awaited = await withRotationStartupAfterAwait(input, Promise.resolve(true), () => ({
    lockDuringAction: probeRotationStartupGuard(input),
  }));
  assert.equal(awaited.ran, true);
  assert.equal(awaited.decision.state, 'handoff');
  assert.equal(awaited.result.lockDuringAction.reason, 'rotation-state-busy');
  assert.equal(probeRotationStartupGuard(input).state, 'handoff');
  assert.deepEqual(snapshot(f.parent), before);
});

test('epoch handoff guard blocks every tampered or missing pointer state without mutation', t => {
  const rewrite = (path, value) => writeFileSync(path, canonicalJson(value) + '\n', { mode: 0o600 });
  const cases = [
    ['epoch without completed', f => rmSync(`${f.destinationConfig}.rotation-completed.json`)],
    ['completed does not match pending', f => rewrite(`${f.destinationConfig}.rotation-completed.json`, {
      schemaVersion: 1, mode: 'offline-diagnostic-rotation-completed', pendingSha256: 'f'.repeat(64),
    })],
    ['epoch and transition uncorrelated', f => {
      const transition = JSON.parse(readFileSync(join(f.next, 'di-relay-diagnostic-transition.json'), 'utf8'));
      rewrite(join(f.next, 'di-relay-diagnostic-transition.json'), { ...transition, activationDigest: 'f'.repeat(64) });
    }],
    ['journal without ancestors', f => {
      const journal = JSON.parse(readFileSync(join(f.next, 'di-relay-diagnostic-journal.json'), 'utf8'));
      delete journal.ancestors;
      rewrite(join(f.next, 'di-relay-diagnostic-journal.json'), journal);
    }],
    ['journal cooldown not inherited', f => {
      const journal = JSON.parse(readFileSync(join(f.next, 'di-relay-diagnostic-journal.json'), 'utf8'));
      rewrite(join(f.next, 'di-relay-diagnostic-journal.json'), { ...journal, lastPostAt: '2025-12-31T10:00:00.000Z' });
    }],
    ['source without retired', f => {
      chmodSync(f.state, 0o700);
      rmSync(join(f.state, 'di-relay-diagnostic-retired.json'));
      chmodSync(f.state, 0o500);
    }],
    ['source with completed marker', f => rewrite(`${f.sourceConfig}.rotation-completed.json`, {
      schemaVersion: 1, mode: 'offline-diagnostic-rotation-completed', pendingSha256: 'f'.repeat(64),
    })],
    ['destination pending on source config', f => rewrite(`${f.sourceConfig}.rotation-pending.json`, {
      schemaVersion: 1, mode: 'offline-diagnostic-rotation-pending', transitionId: f.transitionId,
      planDigest: f.planDigest, consentDigest: f.consentDigest, role: 'destination',
      configSha256: JSON.parse(readFileSync(f.sourceConfig, 'utf8')).sha256 ?? 'f'.repeat(64),
    })],
    ['pointer absent with markers', f => {
      rmSync(f.pointerPath);
      delete f.guardInput().epochPointer;
    }, f => {
      const input = f.guardInput();
      delete input.epochPointer;
      return input;
    }],
    ['pointer path missing with markers', f => rmSync(f.pointerPath)],
    ['different lifecycle pin', f => f.writePointer({
      lifecyclePin: { ...f.lifecyclePin, sequence: 2, head: 'f'.repeat(64) },
    })],
    ['non-canonical path', f => f.writePointer({
      sourceStateDir: `${f.state}/../di-diagnostics`,
    })],
    ['different selection digest', f => f.writePointer({ selectionDigest: 'd'.repeat(64) })],
    ['replaced destination directory', f => {
      renameSync(f.next, `${f.next}-moved`);
      mkdirSync(f.next, { mode: 0o700 });
      t.after(() => rmSync(`${f.next}-moved`, { recursive: true, force: true }));
    }],
  ];
  for (const [label, mutate, customInput] of cases) {
    const f = createHandoffFixture(t);
    mutate(f);
    const input = customInput ? customInput(f) : f.guardInput();
    const before = snapshot(f.parent);
    const result = rotationStartupGuard(input);
    assert.equal(result.state, 'blocked', label);
    assert.equal(result.blockLaunch, true, label);
    assert.equal(result.legacyCompatible, false, label);
    assert.equal(result.handoffVerified, false, label);
    assert.equal(result.rotationObserved, true, label);
    for (const flag of ['executionAuthorized', 'providerVerified', 'automaticActivation',
      'automaticReplay', 'externalNetworkUsed']) assert.equal(result[flag], false, label);
    assert.equal(JSON.stringify(result).includes(f.base), false, label);
    assert.equal(probeRotationStartupGuard(input).state, 'blocked', label);
    assert.deepEqual(snapshot(f.parent), before, `${label} mutated files`);
  }
});

test('epoch handoff guard blocks parity regressions, extra markers and untrusted roots per directory', t => {
  for (const evidenceMode of ['destination-posts', 'observed-at', 'duplicate-evidence', 'previous-epoch-invalid']) {
    const f = createHandoffFixture(t, { evidenceMode });
    const before = snapshot(f.parent);
    const result = rotationStartupGuard(f.guardInput());
    assert.equal(result.state, 'blocked', evidenceMode);
    assert.equal(result.reason, 'rotation-handoff-unverified', evidenceMode);
    assert.equal(result.handoffVerified, false, evidenceMode);
    assert.equal(result.legacyCompatible, false, evidenceMode);
    for (const flag of ['executionAuthorized', 'providerVerified', 'automaticActivation',
      'automaticReplay', 'externalNetworkUsed']) assert.equal(result[flag], false, evidenceMode);
    assert.deepEqual(snapshot(f.parent), before, `${evidenceMode} mutated files`);
  }
  const rewrite = (path, value) => writeFileSync(path, canonicalJson(value) + '\n', { mode: 0o600 });
  const markerCases = [
    ['extra retired in release dir', f => rewrite(join(f.release, 'di-relay-diagnostic-retired.json'), { retired: true })],
    ['duplicate destination reservations', f => {
      const path = join(f.next, 'di-relay-diagnostic-journal.json');
      const journal = JSON.parse(readFileSync(path, 'utf8'));
      rewrite(path, {
        ...journal, posts: 2,
        requests: [
          { id: 'MSG-DUP', digest: 'a'.repeat(64) },
          { id: 'MSG-DUP', digest: 'a'.repeat(64) },
        ],
      });
    }],
    ['extra pending in control dir', f => rewrite(join(f.control, 'other.json.rotation-pending.json'), { extra: true })],
    ['extra epoch in control dir', f => rewrite(join(f.control, 'di-relay-diagnostic-epoch.json'), { extra: true })],
    ['self-declared root differs', f => {
      const fake = join(f.parent, 'fake-root');
      mkdirSync(fake, { mode: 0o700 });
      f.writePointer({ root: fake });
    }],
    ['non-derivable plan digest', f => f.writePointer({ planDigest: 'd'.repeat(64) })],
    ['trusted root mismatch', f => {
      const input = f.guardInput();
      input.root = f.parent;
      return input;
    }],
  ];
  for (const [label, mutate] of markerCases) {
    const f = createHandoffFixture(t);
    const customInput = mutate(f);
    const input = customInput && customInput.stateDir ? customInput : f.guardInput();
    const before = snapshot(f.parent);
    const result = rotationStartupGuard(input);
    assert.equal(result.state, 'blocked', label);
    assert.equal(result.reason, 'rotation-handoff-unverified', label);
    assert.equal(result.blockLaunch, true, label);
    assert.equal(result.handoffVerified, false, label);
    assert.equal(probeRotationStartupGuard(input).state, 'blocked', label);
    assert.deepEqual(snapshot(f.parent), before, `${label} mutated files`);
  }
});

test('handoff accepts source and destination configs sharing one directory', t => {
  const f = createHandoffFixture(t, { sameConfigDir: true });
  assert.equal(f.sourceConfig.slice(0, f.sourceConfig.lastIndexOf('/')),
    f.destinationConfig.slice(0, f.destinationConfig.lastIndexOf('/')));
  const before = snapshot(f.parent);
  const input = f.guardInput();
  const result = rotationStartupGuard(input);
  assert.equal(result.state, 'handoff');
  assert.equal(result.reason, 'verified-diagnostic-handoff');
  assert.equal(result.handoffVerified, true);
  assert.equal(result.legacyCompatible, false);
  assert.equal(result.blockLaunch, false);
  assert.equal(probeRotationStartupGuard(input).state, 'handoff');
  const gate = beginRotationStartupGuard(input);
  assert.equal(gate.decision.state, 'handoff');
  assert.equal(gate.recheck().state, 'handoff');
  gate.release();
  assert.deepEqual(snapshot(f.parent), before);
});
