import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { acquireDirectoryLock } from './delivery/directory-lock.js';
import { autoOpenCodeSessionKey } from './delivery/opencode-session-key';
import {
  MCP_USAGE_EVIDENCE_TTL_MS, MCP_USAGE_QUEUE_LIMIT, MCP_USAGE_WORKER_DEADLINE_MS,
  McpUsageEvidence, McpUsageWriter, openCodeSessionIdFromMeta, persistOverlayMarker,
} from './delivery/mcp-usage-evidence';

const instanceId = 'INSTANCE-OPENCODE';
const sessionA = 'ses_fixtureA';
const sessionB = 'ses_fixtureB';
const runFile = promisify(execFile);

function writeOverlayConfig(directory: string) {
  writeFileSync(join(directory, 'usage-config.json'), JSON.stringify({
    schemaVersion: 1, client: 'opencode', instanceId,
  }), { mode: 0o600 });
}
function writeRegistry(directory: string, active = true) {
  writeFileSync(join(directory, 'registry.json'), JSON.stringify({ schemaVersion: 1, sources: [
    { instanceId, adapter: 'opencode', version: '2.6.6', mode: 'external', retention: 'live' },
  ] }), { mode: 0o600 });
  writeFileSync(join(directory, 'opencode-observer.json'), JSON.stringify(active
    ? { schemaVersion: 2, instanceId, discovery: 'active' }
    : { instanceId, sessions: [{ openCodeSessionId: sessionA, agentId: 'AGENT-DEMO', binding: null }] }),
  { mode: 0o600 });
}
function privateDirectory(path: string) {
  mkdirSync(path, { mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}
function fixture(options: { config?: boolean } = {}) {
  const base = mkdtempSync(join(realpathSync(tmpdir()), 'di-mcp-usage-'));
  chmodSync(base, 0o700);
  const overlay = privateDirectory(join(base, 'overlay'));
  const registry = privateDirectory(join(base, 'registry'));
  writeRegistry(registry);
  if (options.config !== false) writeOverlayConfig(overlay);
  return { base, overlay, registry, clean: () => rmSync(base, { recursive: true, force: true }) };
}
const markerFiles = (directory: string) => readdirSync(directory).filter(name => /^SESSION-[A-F0-9]{40}\.json$/.test(name)).sort();
function childPids(): number[] {
  const pids = new Set<number>();
  for (const task of readdirSync('/proc/self/task')) {
    try {
      const raw = readFileSync(`/proc/self/task/${task}/children`, 'utf8');
      for (const value of raw.trim().split(/\s+/)) if (value) pids.add(Number(value));
    } catch { /* task may disappear */ }
  }
  return [...pids];
}
async function waitForValue<T>(check: () => T | false | undefined | null, timeout = 3000): Promise<T> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('Synthetic fixture wait timeout');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
async function waitForNewChild(before: Set<number>, timeout = 3000): Promise<number> {
  return waitForValue(() => childPids().find(pid => !before.has(pid)), timeout);
}

test('shared opaque session key matches the live observer autoSessionKey salt and metadata parsing is exact', () => {
  const expected = 'SESSION-' + createHash('sha256')
    .update(`di-opencode-auto-session-v1\0${instanceId}:${sessionA}`).digest('hex').slice(0, 40).toUpperCase();
  assert.equal(autoOpenCodeSessionKey(instanceId, sessionA), expected);
  assert.equal(openCodeSessionIdFromMeta({ 'ai.opencode/sessionID': sessionA }), sessionA);
  assert.equal(openCodeSessionIdFromMeta({ 'ai.opencode/sessionID': sessionA, instanceId: 'INSTANCE-SPOOF' }), sessionA);
  for (const invalid of [null, undefined, [], {}, { 'ai.opencode/sessionID': 42 },
    { 'ai.opencode/sessionID': 'ses_bad-id' }, { 'ai.opencode/sessionID': 'ses_' + 'a'.repeat(97) },
    Object.create({ 'ai.opencode/sessionID': sessionA })]) {
    assert.equal(openCodeSessionIdFromMeta(invalid), null);
  }
});

test('worker validates message timestamps with its lock-time clock and rejects future, delayed, equal-regression and queued TTL entries', async () => {
  const f = fixture();
  try {
    const base = 1_800_000_000_000;
    const iso = (ms: number) => new Date(ms).toISOString();
    const keyA = autoOpenCodeSessionKey(instanceId, sessionA);
    const markerA = join(f.overlay, `${keyA}.json`);
    const run = (key: string, observedAt: string, clockMs = base) =>
      persistOverlayMarker(f.overlay, f.registry, instanceId, key, observedAt, () => clockMs);
    assert.equal(run(keyA, iso(base), base), true);
    const first = lstatSync(markerA);
    assert.equal(run(keyA, iso(base), base), true);
    assert.equal(lstatSync(markerA).ino, first.ino);
    assert.equal(JSON.parse(readFileSync(markerA, 'utf8')).observedAt, iso(base));

    assert.equal(run(keyA, iso(base + 1000), base + 1000), true);
    assert.equal(run(keyA, iso(base + 500), base + 1000), false);
    assert.equal(JSON.parse(readFileSync(markerA, 'utf8')).observedAt, iso(base + 1000));
    assert.equal(run(keyA, iso(base + 5000), base + 4000), false);
    assert.equal(run(keyA, iso(base), base + MCP_USAGE_EVIDENCE_TTL_MS + 1), false);
    assert.equal(run(keyA, 'not-a-date', base), false);
    assert.equal(run(keyA, iso(base) + '.0', base), false);

    const keyB = autoOpenCodeSessionKey(instanceId, sessionB);
    const later = base + 1000 + MCP_USAGE_EVIDENCE_TTL_MS + 1;
    assert.equal(run(keyB, iso(later), later), true);
    assert.equal(existsSync(markerA), false);
    assert.equal(existsSync(join(f.overlay, `${keyB}.json`)), true);

    const keyC = autoOpenCodeSessionKey(instanceId, 'ses_futuremark');
    writeFileSync(join(f.overlay, `${keyC}.json`), JSON.stringify({
      schemaVersion: 1, observedAt: iso(later + MCP_USAGE_EVIDENCE_TTL_MS + 100),
    }), { mode: 0o600 });
    const keyD = autoOpenCodeSessionKey(instanceId, 'ses_afterfuture');
    assert.equal(run(keyD, iso(later), later), true);
    assert.equal(existsSync(join(f.overlay, `${keyC}.json`)), false);

    const past = McpUsageWriter.open(f.overlay, f.registry, () => Date.now() - MCP_USAGE_EVIDENCE_TTL_MS - 1000);
    assert.ok(past);
    assert.equal(past.record({ 'ai.opencode/sessionID': 'ses_pastqueue' }), true);
    await past.flush();
    assert.equal(existsSync(join(f.overlay, `${autoOpenCodeSessionKey(instanceId, 'ses_pastqueue')}.json`)), false);
    const future = McpUsageWriter.open(f.overlay, f.registry, () => Date.now() + 60_000);
    assert.ok(future);
    assert.equal(future.record({ 'ai.opencode/sessionID': 'ses_futurequeue' }), true);
    await future.flush();
    assert.equal(existsSync(join(f.overlay, `${autoOpenCodeSessionKey(instanceId, 'ses_futurequeue')}.json`)), false);
  } finally { f.clean(); }
});

test('opt-in writer persists opaque fresh markers asynchronously and reader isolates sessions until expiry', async () => {
  const f = fixture();
  try {
    const now = Date.now();
    const writer = McpUsageWriter.open(f.overlay, f.registry, () => now);
    assert.ok(writer);
    assert.equal(writer.instanceId, instanceId);
    assert.equal(writer.record({ 'ai.opencode/sessionID': sessionA }), true);
    assert.equal(writer.record({ 'ai.opencode/sessionID': sessionB, instanceId: 'INSTANCE-SPOOF' }), true);
    assert.equal(writer.record({}), false);
    assert.equal(writer.record({ 'ai.opencode/sessionID': 'ses_bad-id' }), false);
    await writer.flush();
    const keyA = autoOpenCodeSessionKey(instanceId, sessionA);
    const keyB = autoOpenCodeSessionKey(instanceId, sessionB);
    const entries = readdirSync(f.overlay).sort();
    assert.deepEqual(entries, ['usage-config.json', `${keyA}.json`, `${keyB}.json`].sort());
    const markerText = readFileSync(join(f.overlay, `${keyA}.json`), 'utf8');
    assert.deepEqual(JSON.parse(markerText), { schemaVersion: 1, observedAt: new Date(now).toISOString() });
    assert.equal(markerText.includes(sessionA), false);
    assert.equal(markerText.includes('INSTANCE-SPOOF'), false);
    assert.equal(entries.some(name => name.includes('ses_')), false);

    const reader = new McpUsageEvidence(f.overlay, () => now + 1000, f.registry);
    assert.equal(reader.enabled, true);
    const fresh = reader.fresh();
    assert.equal(fresh?.instanceId, instanceId);
    assert.deepEqual([...(fresh?.sessionIds ?? [])].sort(), [keyA, keyB].sort());

    const expired = new McpUsageEvidence(f.overlay, () => now + MCP_USAGE_EVIDENCE_TTL_MS + 1, f.registry);
    assert.equal(expired.enabled, true);
    assert.equal(expired.fresh()?.sessionIds.size, 0);

    const futureWriter = McpUsageWriter.open(f.overlay, f.registry, () => now + 10_000);
    assert.ok(futureWriter);
    assert.equal(futureWriter.record({ 'ai.opencode/sessionID': 'ses_future' }), true);
    await futureWriter.flush();
    assert.equal(existsSync(join(f.overlay, `${autoOpenCodeSessionKey(instanceId, 'ses_future')}.json`)), false);
    assert.equal(reader.fresh()?.sessionIds.has(keyA), true);
    assert.equal(reader.fresh()?.sessionIds.has(keyB), true);
  } finally { f.clean(); }
});

test('unavailable or unsafe overlay never throws or claims and config, links, permissions and bounded load fail closed', async () => {
  const f = fixture({ config: false });
  try {
    const disabled = new McpUsageEvidence(f.overlay, () => 1_800_000_000_000, f.registry);
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.fresh(), null);
    assert.equal(McpUsageWriter.open(f.overlay, f.registry), null);

    const configPath = join(f.overlay, 'usage-config.json');
    writeOverlayConfig(f.overlay);
    for (const invalidConfig of [
      { schemaVersion: 1, client: 'other', instanceId },
      { schemaVersion: 1, client: 'opencode', instanceId, extra: true },
      { schemaVersion: 1, client: 'opencode', instanceId: 'INSTANCE-BAD ID' },
    ]) {
      writeFileSync(configPath, JSON.stringify(invalidConfig), { mode: 0o600 });
      assert.equal(new McpUsageEvidence(f.overlay, () => 1, f.registry).enabled, false);
      assert.equal(McpUsageWriter.open(f.overlay, f.registry), null);
    }
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, client: 'opencode', instanceId }), { mode: 0o600 });
    writeFileSync(configPath, `{"schemaVersion":1,"client":"opencode","instanceId":"${instanceId}","schemaVersion":1}`, { mode: 0o600 });
    assert.equal(new McpUsageEvidence(f.overlay, () => 1, f.registry).enabled, false);
    assert.equal(McpUsageWriter.open(f.overlay, f.registry), null);
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, client: 'opencode', instanceId }), { mode: 0o600 });
    chmodSync(configPath, 0o644);
    assert.equal(new McpUsageEvidence(f.overlay, () => 1, f.registry).enabled, false);
    assert.equal(McpUsageWriter.open(f.overlay, f.registry), null);
    chmodSync(configPath, 0o600);

    const alias = join(f.base, 'overlay-alias');
    symlinkSync(f.overlay, alias);
    assert.equal(new McpUsageEvidence(alias, () => 1, f.registry).enabled, false);
    assert.equal(McpUsageWriter.open(alias, f.registry), null);
    chmodSync(f.overlay, 0o755);
    assert.equal(new McpUsageEvidence(f.overlay, () => 1, f.registry).enabled, false);
    assert.equal(McpUsageWriter.open(f.overlay, f.registry), null);
    chmodSync(f.overlay, 0o700);

    const now = Date.now();
    const writer = McpUsageWriter.open(f.overlay, f.registry, () => now);
    assert.ok(writer);
    chmodSync(f.overlay, 0o500);
    assert.equal(writer.record({ 'ai.opencode/sessionID': sessionA }), true);
    await writer.flush();
    assert.deepEqual(markerFiles(f.overlay), []);
    chmodSync(f.overlay, 0o700);

    const validKey = autoOpenCodeSessionKey(instanceId, sessionA);
    const marker = join(f.overlay, `${validKey}.json`);
    writeFileSync(marker, JSON.stringify({ schemaVersion: 1, observedAt: new Date(now).toISOString() }), { mode: 0o600 });
    writeFileSync(join(f.overlay, 'SESSION-INVALID.json'), '{}', { mode: 0o600 });
    const reader = new McpUsageEvidence(f.overlay, () => now, f.registry);
    assert.deepEqual([...(reader.fresh()?.sessionIds ?? [])], [validKey]);

    for (let index = 0; index < 130; index++) {
      writeFileSync(join(f.overlay, `junk-${index}`), 'x', { mode: 0o600 });
    }
    assert.equal(reader.fresh()?.sessionIds.size, 0);
    const boundedWriter = McpUsageWriter.open(f.overlay, f.registry, () => now);
    assert.ok(boundedWriter);
    assert.equal(boundedWriter.record({ 'ai.opencode/sessionID': sessionB }), true);
    await boundedWriter.flush();
    assert.equal(existsSync(join(f.overlay, `${autoOpenCodeSessionKey(instanceId, sessionB)}.json`)), false);
  } finally { f.clean(); }
});

test('writer requires configured live external OpenCode source and never writes for explicit or foreign sources, revalidating live', async () => {
  const f = fixture();
  try {
    assert.ok(McpUsageWriter.open(f.overlay, f.registry));
    writeRegistry(f.registry, false);
    assert.equal(McpUsageWriter.open(f.overlay, f.registry), null);
    writeRegistry(f.registry, true);
    const now = Date.now();
    const writer = McpUsageWriter.open(f.overlay, f.registry, () => now);
    const reader = new McpUsageEvidence(f.overlay, () => now, f.registry);
    assert.ok(writer);
    const keyA = autoOpenCodeSessionKey(instanceId, sessionA);
    const keyB = autoOpenCodeSessionKey(instanceId, sessionB);
    const markerA = join(f.overlay, `${keyA}.json`);
    const markerB = join(f.overlay, `${keyB}.json`);
    assert.equal(writer.record({ 'ai.opencode/sessionID': sessionA }), true);
    await writer.flush();
    assert.equal(reader.fresh()?.sessionIds.has(keyA), true);

    const configPath = join(f.overlay, 'usage-config.json');
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, client: 'other', instanceId }), { mode: 0o600 });
    assert.equal(writer.record({ 'ai.opencode/sessionID': sessionB }), true);
    await writer.flush();
    assert.equal(existsSync(markerB), false);
    assert.equal(reader.fresh(), null);
    assert.equal(reader.enabled, false);

    writeOverlayConfig(f.overlay);
    writeRegistry(f.registry, false);
    assert.equal(writer.record({ 'ai.opencode/sessionID': sessionB }), true);
    await writer.flush();
    assert.equal(existsSync(markerB), false);
    assert.equal(reader.fresh(), null);
    writeRegistry(f.registry, true);
    assert.equal(writer.record({ 'ai.opencode/sessionID': sessionB }), true);
    await writer.flush();
    assert.equal(existsSync(markerB), true);
    assert.equal(reader.fresh()?.sessionIds.has(keyB), true);
    assert.equal(existsSync(markerA), true);

    writeFileSync(join(f.registry, 'registry.json'), JSON.stringify({ schemaVersion: 1, sources: [
      { instanceId: 'INSTANCE-OTHER', adapter: 'opencode', version: '2.6.6', mode: 'external', retention: 'live' },
    ] }), { mode: 0o600 });
    assert.equal(McpUsageWriter.open(f.overlay, f.registry), null);
  } finally { f.clean(); }
});

test('writer enforces 64 physical markers via serialized eviction and purges expired marks after TTL', async () => {
  const f = fixture();
  try {
    const base = Date.now() - 60_000;
    let now = base;
    const writer = McpUsageWriter.open(f.overlay, f.registry, () => now);
    assert.ok(writer);
    for (let index = 0; index < 65; index++) {
      now = base + index * 500;
      assert.equal(writer.record({ 'ai.opencode/sessionID': `ses_fixture${index}` }), true);
      if ((index + 1) % 8 === 0) await writer.flush();
      assert.ok(markerFiles(f.overlay).length <= 64);
    }
    await writer.flush();
    const names = markerFiles(f.overlay);
    assert.equal(names.length, 64);
    assert.equal(names.includes(`${autoOpenCodeSessionKey(instanceId, 'ses_fixture0')}.json`), false);
    assert.equal(names.includes(`${autoOpenCodeSessionKey(instanceId, 'ses_fixture64')}.json`), true);
    assert.equal(readdirSync(f.overlay).some(name => name.startsWith('.tmp-') || name === '.lock'), false);
    writeFileSync(join(f.overlay, '.lock'), 'foreign legacy lock', { mode: 0o600 });

    for (const name of names) {
      writeFileSync(join(f.overlay, name), JSON.stringify({
        schemaVersion: 1, observedAt: new Date(Date.now() - MCP_USAGE_EVIDENCE_TTL_MS - 5000).toISOString(),
      }), { mode: 0o600 });
    }
    now = Date.now();
    const after = 'ses_afterttl';
    assert.equal(writer.record({ 'ai.opencode/sessionID': after }), true);
    await writer.flush();
    const keyAfter = autoOpenCodeSessionKey(instanceId, after);
    assert.deepEqual(markerFiles(f.overlay), [`${keyAfter}.json`]);
    assert.equal(readFileSync(join(f.overlay, '.lock'), 'utf8'), 'foreign legacy lock');
    const reader = new McpUsageEvidence(f.overlay, () => Date.now(), f.registry);
    assert.deepEqual([...(reader.fresh()?.sessionIds ?? [])], [keyAfter]);
  } finally { f.clean(); }
});

test('bounded asynchronous queue discards under pressure without blocking callers', async () => {
  const f = fixture();
  try {
    const now = Date.now();
    const writer = McpUsageWriter.open(f.overlay, f.registry, () => now);
    assert.ok(writer);
    const accepted = Array.from({ length: 100 }, (_, index) =>
      writer.record({ 'ai.opencode/sessionID': `ses_queued${index}` }));
    assert.equal(accepted.filter(Boolean).length, MCP_USAGE_QUEUE_LIMIT);
    await writer.flush();
    assert.equal(markerFiles(f.overlay).length, MCP_USAGE_QUEUE_LIMIT);
    for (const name of readdirSync(f.overlay)) {
      assert.equal(readFileSync(join(f.overlay, name), 'utf8').includes('ses_'), false);
    }
  } finally { f.clean(); }
});

test('anchored directory operations reject symlink, hardlink and concurrent ancestor substitution without writing targets', async () => {
  const f = fixture();
  try {
    const now = Date.now();
    const writer = McpUsageWriter.open(f.overlay, f.registry, () => now);
    assert.ok(writer);
    const victim = join(f.base, 'victim');
    writeFileSync(victim, 'private victim content', { mode: 0o600 });
    const keyA = autoOpenCodeSessionKey(instanceId, sessionA);
    const keyB = autoOpenCodeSessionKey(instanceId, sessionB);
    const markerA = join(f.overlay, `${keyA}.json`);
    symlinkSync(victim, markerA);
    assert.equal(writer.record({ 'ai.opencode/sessionID': sessionA }), true);
    await writer.flush();
    const statA = lstatSync(markerA);
    assert.equal(statA.isFile() && !statA.isSymbolicLink() && (statA.mode & 0o7777) === 0o600, true);
    assert.equal(readFileSync(victim, 'utf8'), 'private victim content');

    const markerB = join(f.overlay, `${keyB}.json`);
    linkSync(victim, markerB);
    assert.equal(writer.record({ 'ai.opencode/sessionID': sessionB }), true);
    await writer.flush();
    const statB = lstatSync(markerB);
    assert.equal(statB.isFile() && !statB.isSymbolicLink() && statB.nlink === 1 && (statB.mode & 0o7777) === 0o600, true);
    assert.equal(readFileSync(victim, 'utf8'), 'private victim content');
  } finally { f.clean(); }

  const root = mkdtempSync(join(realpathSync(tmpdir()), 'di-mcp-usage-race-'));
  chmodSync(root, 0o700);
  const registry = privateDirectory(join(root, 'registry'));
  writeRegistry(registry);
  const parent = privateDirectory(join(root, 'parent'));
  const overlay = privateDirectory(join(parent, 'overlay'));
  writeOverlayConfig(overlay);
  const moved = join(root, 'moved-parent');
  const victimParent = privateDirectory(join(root, 'victim-parent'));
  const victimOverlay = privateDirectory(join(victimParent, 'overlay'));
  writeOverlayConfig(victimOverlay);
  try {
    const now = Date.now();
    const writer = McpUsageWriter.open(overlay, registry, () => now);
    assert.ok(writer);
    let stopping = false;
    const swapper = (async () => {
      while (!stopping) {
        try {
          renameSync(parent, moved);
          symlinkSync(victimParent, parent);
          unlinkSync(parent);
          renameSync(moved, parent);
        } catch { /* the writer may observe an intermediate gap */ }
        await new Promise(resolve => setImmediate(resolve));
      }
    })();
    for (let index = 0; index < 40; index++) {
      writer.record({ 'ai.opencode/sessionID': `ses_race${index}` });
      if ((index + 1) % 8 === 0) await writer.flush();
    }
    await writer.flush();
    stopping = true;
    await swapper;
    assert.deepEqual(markerFiles(victimOverlay), []);
    assert.ok(markerFiles(overlay).length <= 64);
  } finally {
    try { unlinkSync(parent); } catch { /* already restored or removed */ }
    rmSync(root, { recursive: true, force: true });
  }

  const f2 = fixture();
  try {
    const writer = McpUsageWriter.open(f2.overlay, f2.registry);
    assert.ok(writer);
    const victim = privateDirectory(join(f2.base, 'victim-dir'));
    renameSync(f2.overlay, join(f2.base, 'moved-overlay'));
    symlinkSync(victim, f2.overlay);
    writer.record({ 'ai.opencode/sessionID': sessionA });
    await writer.flush();
    assert.deepEqual(readdirSync(victim), []);
    assert.equal(new McpUsageEvidence(f2.overlay, () => 1, f2.registry).enabled, false);
  } finally { f2.clean(); }
});

test('kernel directory lock blocks competitors, releases on abrupt holder death and lets two isolated processes recover', async () => {
  const f = fixture();
  const holderScript = join(f.base, 'hold-lock.cjs');
  writeFileSync(holderScript, `const { acquireDirectoryLock } = require(process.env.DI_LOCK_MODULE);
acquireDirectoryLock(process.env.DI_OVERLAY);
process.stdout.write('locked\\n');
setInterval(() => {}, 1000);
`, { mode: 0o600 });
  const holder = spawn(process.execPath, [holderScript], {
    env: { PATH: process.env.PATH ?? '', DI_LOCK_MODULE: join(__dirname, 'delivery/directory-lock.js'), DI_OVERLAY: f.overlay },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    await new Promise<void>((resolve, reject) => {
      let output = '';
      const timer = setTimeout(() => reject(new Error('holder timeout')), 5000);
      holder.stdout.on('data', chunk => {
        output += String(chunk);
        if (output.includes('locked')) { clearTimeout(timer); resolve(); }
      });
      holder.once('error', error => { clearTimeout(timer); reject(error); });
      holder.once('exit', code => { if (!output.includes('locked')) { clearTimeout(timer); reject(new Error(`holder exited ${code}`)); } });
    });
    const now = Date.now();
    const writer = McpUsageWriter.open(f.overlay, f.registry, () => now);
    assert.ok(writer);
    const keyA = autoOpenCodeSessionKey(instanceId, sessionA);
    assert.equal(writer.record({ 'ai.opencode/sessionID': sessionA }), true);
    await writer.flush();
    assert.equal(existsSync(join(f.overlay, `${keyA}.json`)), false);
    assert.equal(existsSync(join(f.overlay, '.lock')), false);

    const exited = new Promise<void>(resolve => holder.once('exit', () => resolve()));
    holder.kill('SIGKILL');
    await exited;

    const script = join(f.base, 'recover.cjs');
    writeFileSync(script, `const { McpUsageWriter } = require(process.env.DI_MCP_SRC);
(async () => {
  const writer = McpUsageWriter.open(process.env.DI_MCP_OVERLAY, process.env.DI_MCP_REGISTRY);
  if (!writer) process.exit(2);
  if (!writer.record({ 'ai.opencode/sessionID': 'ses_' + process.env.DI_MCP_PREFIX })) process.exit(3);
  await writer.flush();
  process.stdout.write('ok');
})().catch(() => process.exit(4));
`, { mode: 0o600 });
    const source = join(__dirname, 'delivery/mcp-usage-evidence.ts');
    const recover = async (prefix: string) => {
      const result = await runFile(process.execPath, ['--import', 'tsx', script], {
        cwd: join(__dirname, '..'), timeout: 20000,
        env: { PATH: process.env.PATH ?? '', DI_MCP_SRC: source,
          DI_MCP_OVERLAY: f.overlay, DI_MCP_REGISTRY: f.registry, DI_MCP_PREFIX: prefix },
      });
      return result.stdout;
    };
    assert.deepEqual(await Promise.all([recover('alpha'), recover('beta')]), ['ok', 'ok']);
    assert.equal(existsSync(join(f.overlay, `${autoOpenCodeSessionKey(instanceId, 'ses_alpha')}.json`)), true);
    assert.equal(existsSync(join(f.overlay, `${autoOpenCodeSessionKey(instanceId, 'ses_beta')}.json`)), true);
    assert.equal(existsSync(join(f.overlay, '.lock')), false);
  } finally {
    if (holder.exitCode === null) holder.kill('SIGKILL');
    f.clean();
  }
});

test('killed live worker fails soft and the next capture recovers without orphan children', async () => {
  const f = fixture();
  let held: ReturnType<typeof acquireDirectoryLock> | undefined;
  try {
    held = acquireDirectoryLock(f.overlay);
    const writer = McpUsageWriter.open(f.overlay, f.registry);
    assert.ok(writer);
    const before = new Set(childPids());
    assert.equal(writer.record({ 'ai.opencode/sessionID': sessionA }), true);
    const pid = await waitForNewChild(before);
    process.kill(pid, 'SIGKILL');
    await writer.flush();
    held.release();
    held = undefined;
    assert.deepEqual(markerFiles(f.overlay), []);
    assert.equal(writer.record({ 'ai.opencode/sessionID': sessionB }), true);
    await writer.flush();
    assert.equal(existsSync(join(f.overlay, `${autoOpenCodeSessionKey(instanceId, sessionB)}.json`)), true);
    await waitForValue(() => childPids().every(pidValue => before.has(pidValue)), 2000);
  } finally {
    try { held?.release(); } catch { /* already released */ }
    f.clean();
  }
});

test('unresponsive worker times out with bounded queue, is retired and later capture recovers cleanly', { timeout: 15000 }, async () => {
  const f = fixture();
  let held: ReturnType<typeof acquireDirectoryLock> | undefined;
  try {
    held = acquireDirectoryLock(f.overlay);
    const writer = McpUsageWriter.open(f.overlay, f.registry);
    assert.ok(writer);
    const before = new Set(childPids());
    assert.equal(writer.record({ 'ai.opencode/sessionID': sessionA }), true);
    const pid = await waitForNewChild(before);
    process.kill(pid, 'SIGSTOP');
    held.release();
    held = undefined;
    const start = Date.now();
    let accepted = 1;
    for (let index = 1; index < MCP_USAGE_QUEUE_LIMIT + 4; index++) {
      if (writer.record({ 'ai.opencode/sessionID': `ses_hung${index}` })) accepted++;
    }
    assert.equal(accepted, MCP_USAGE_QUEUE_LIMIT);
    assert.ok(Date.now() - start < 500);
    await writer.flush();
    assert.ok(Date.now() - start >= MCP_USAGE_WORKER_DEADLINE_MS - 100);
    assert.equal(existsSync(join(f.overlay, `${autoOpenCodeSessionKey(instanceId, sessionA)}.json`)), false);
    const recovered = markerFiles(f.overlay);
    assert.ok(recovered.length > 0 && recovered.length <= MCP_USAGE_QUEUE_LIMIT - 1);
    await waitForValue(() => childPids().every(pidValue => before.has(pidValue)), 2000);
    assert.equal(writer.record({ 'ai.opencode/sessionID': sessionB }), true);
    await writer.flush();
    assert.equal(existsSync(join(f.overlay, `${autoOpenCodeSessionKey(instanceId, sessionB)}.json`)), true);
    await waitForValue(() => childPids().every(pidValue => before.has(pidValue)), 2000);
  } finally {
    try { held?.release(); } catch { /* already released */ }
    f.clean();
  }
});

test('registry validation keeps one anchored fd for manifest and selection and rejects registry substitution', async () => {
  const f = fixture();
  try {
    const now = Date.now();
    assert.ok(McpUsageWriter.open(f.overlay, f.registry, () => now));
    assert.equal(new McpUsageEvidence(f.overlay, () => now, f.registry).enabled, true);
    const victim = privateDirectory(join(f.base, 'victim-registry'));
    writeFileSync(join(victim, 'registry.json'), JSON.stringify({ schemaVersion: 1, sources: [
      { instanceId: 'INSTANCE-OTHER', adapter: 'opencode', version: '2.6.6', mode: 'external', retention: 'live' },
    ] }), { mode: 0o600 });
    writeFileSync(join(victim, 'opencode-observer.json'), JSON.stringify({
      schemaVersion: 2, instanceId: 'INSTANCE-OTHER', discovery: 'active',
    }), { mode: 0o600 });
    const moved = join(f.base, 'moved-registry');
    renameSync(f.registry, moved);
    symlinkSync(victim, f.registry);
    assert.equal(McpUsageWriter.open(f.overlay, f.registry, () => now), null);
    assert.equal(new McpUsageEvidence(f.overlay, () => now, f.registry).enabled, false);
    unlinkSync(f.registry);
    renameSync(moved, f.registry);
    assert.equal(new McpUsageEvidence(f.overlay, () => now, f.registry).enabled, true);

    let stopping = false;
    const victimParent = privateDirectory(join(f.base, 'victim-parent'));
    const victimRegistry = privateDirectory(join(victimParent, 'registry'));
    writeFileSync(join(victimRegistry, 'registry.json'), JSON.stringify({ schemaVersion: 1, sources: [
      { instanceId: 'INSTANCE-OTHER', adapter: 'opencode', version: '2.6.6', mode: 'external', retention: 'live' },
    ] }), { mode: 0o600 });
    writeFileSync(join(victimRegistry, 'opencode-observer.json'), JSON.stringify({
      schemaVersion: 2, instanceId: 'INSTANCE-OTHER', discovery: 'active',
    }), { mode: 0o600 });
    const registryParent = privateDirectory(join(f.base, 'registry-parent'));
    const outsideRegistry = privateDirectory(join(registryParent, 'registry'));
    writeRegistry(outsideRegistry);
    const movedParent = join(f.base, 'moved-registry-parent');
    const swapper = (async () => {
      while (!stopping) {
        try {
          renameSync(registryParent, movedParent);
          symlinkSync(victimParent, registryParent);
          unlinkSync(registryParent);
          renameSync(movedParent, registryParent);
        } catch { /* intermediate gap */ }
        await new Promise(resolve => setImmediate(resolve));
      }
    })();
    for (let index = 0; index < 30; index++) {
      const writer = McpUsageWriter.open(f.overlay, outsideRegistry, () => now);
      if (writer) assert.equal(writer.instanceId, instanceId);
      const reader = new McpUsageEvidence(f.overlay, () => now, outsideRegistry);
      if (reader.enabled) assert.equal(reader.fresh()?.instanceId, instanceId);
    }
    stopping = true;
    await swapper;
    rmSync(victimParent, { recursive: true, force: true });
  } finally { f.clean(); }
});

test('real concurrent writer processes stay serialized and never exceed the physical marker cap', async () => {
  const f = fixture();
  try {
    const script = join(f.base, 'write-many.cjs');
    writeFileSync(script, `const { McpUsageWriter } = require(process.env.DI_MCP_SRC);
(async () => {
  const writer = McpUsageWriter.open(process.env.DI_MCP_OVERLAY, process.env.DI_MCP_REGISTRY);
  if (!writer) process.exit(2);
  let accepted = 0;
  for (let index = 0; index < 40; index++) {
    if (writer.record({ 'ai.opencode/sessionID': 'ses_' + process.env.DI_MCP_PREFIX + index })) accepted++;
    if ((index + 1) % 8 === 0) await writer.flush();
  }
  await writer.flush();
  process.stdout.write(String(accepted));
})().catch(() => process.exit(3));
`, { mode: 0o600 });
    const source = join(__dirname, 'delivery/mcp-usage-evidence.ts');
    const run = async (prefix: string) => {
      const result = await runFile(process.execPath, ['--import', 'tsx', script], {
        cwd: join(__dirname, '..'), timeout: 20000,
        env: { PATH: process.env.PATH ?? '', DI_MCP_SRC: source,
          DI_MCP_OVERLAY: f.overlay, DI_MCP_REGISTRY: f.registry, DI_MCP_PREFIX: prefix },
      });
      return Number(result.stdout);
    };
    const results = await Promise.all([run('alpha'), run('beta')]);
    assert.deepEqual(results, [40, 40]);
    const names = markerFiles(f.overlay);
    assert.equal(names.length, 64);
    assert.equal(readdirSync(f.overlay).some(name => name.startsWith('.tmp-') || name === '.lock'), false);
    const reader = new McpUsageEvidence(f.overlay, Date.now, f.registry);
    assert.equal(reader.fresh()?.sessionIds.size, 64);
    for (const name of readdirSync(f.overlay)) {
      assert.equal(readFileSync(join(f.overlay, name), 'utf8').includes('ses_'), false);
    }
  } finally { f.clean(); }
});
