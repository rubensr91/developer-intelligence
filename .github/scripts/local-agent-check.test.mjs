import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { spawnSync } from 'node:child_process';
import { localAgentCheck } from './local-agent-check.mjs';

test('inventory detects executable metadata without invoking it or leaking paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'di-local-check-'));
  try {
    const marker = join(dir, 'ran');
    const executable = join(dir, 'opencode');
    writeFileSync(executable, '#!/bin/sh\ntouch "' + marker + '"\n', { mode: 0o700 });
    chmodSync(executable, 0o700);
    // Not executable: must not count.
    writeFileSync(join(dir, 'bwrap'), 'fixture', { mode: 0o600 });
    const output = localAgentCheck({ path: ['.', dir].join(delimiter), platform:'linux',
      arch:'x64', node:'26.15.1', readLinuxNumber: () => 1, linuxFileExists: () => true });
    assert.equal(output.executablesOnAbsolutePath.opencode, true);
    assert.equal(output.executablesOnAbsolutePath.bwrap, false);
    assert.equal(output.engineInvoked, false);
    assert.equal(output.sandboxVerified, false);
    assert.equal(output.cancellationVerified, false);
    assert.equal(output.decision, 'no-go-until-explicit-isolated-probe');
    assert.equal(existsSync(marker), false);
    assert.ok(!JSON.stringify(output).includes(dir));
    assert.equal(output.engineVersion, null);
  } finally { rmSync(dir, { recursive:true, force:true }); }
});

test('unsupported platforms are unknown, not falsely verified', () => {
  const output = localAgentCheck({ path:'/not-used', platform:'darwin', readLinuxNumber: () => { throw Error('unexpected'); } });
  assert.equal(output.linuxHints, null);
  assert.equal(output.executablesOnAbsolutePath, null);
  assert.equal(output.decision, 'no-go-until-explicit-isolated-probe');
});

test('CLI emits only bounded JSON, and rejects arbitrary arguments', () => {
  const cmd = new URL('./local-agent-check.mjs', import.meta.url);
  const ok = spawnSync(process.execPath, [cmd.pathname], { encoding:'utf8', env: { PATH:'/nonexistent' } });
  assert.equal(ok.status, 0);
  assert.equal(JSON.parse(ok.stdout).mode, 'inventory-only');
  assert.equal(JSON.parse(ok.stdout).engineInvoked, false);
  const bad = spawnSync(process.execPath, [cmd.pathname, '--execute'], { encoding:'utf8', env: { PATH:'/nonexistent' } });
  assert.equal(bad.status, 2);
  assert.equal(bad.stdout, '');
});
