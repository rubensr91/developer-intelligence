import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync
} from 'node:fs';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { rotationStartupGuard } from './di-rotation-startup-guard.mjs';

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
      JSON.stringify({ ...LEGACY_JOURNAL, schemaVersion: 3 }), { mode: 0o600 }), 'rotation-journal-state'],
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
    ['selection-state', f => writeFileSync(join(f.stateDir, 'diagnostic-epoch-selection.json'), '{}', { mode: 0o600 })]
  ]) {
    const f = fixture(t);
    mutate(f);
    const before = snapshot(f.base);
    const args = [
      script, '--config', f.releaseConfig, '--state-dir', f.stateDir,
      '--diagnostic-dir', f.diagnosticDir, '--relay-config', f.relayConfig,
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
