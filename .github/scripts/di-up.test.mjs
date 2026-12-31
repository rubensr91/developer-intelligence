import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { copyFileSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request } from 'node:http';
import { chmod, mkdir, mkdtemp, readFile, readlink, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { archivePreviousBootLock, rotationCandidate } from './di-release-state.mjs';
import { portsFree } from './di-release-supervisor.mjs';
import { beginRotationStartupGuard } from './di-rotation-startup-guard.mjs';
import {
  cleanupProvisionalOpenCodeHandle, diagnosticCapacityStatus, diagnosticWorkerPlan, diagnosticsEpochStatus, layout,
  diUpPreflightRotation, diUpRotationGuard, diUpStartPreflight, diUpSupervisorLaunch,
  diUpWatcherRotationGuard, grantMutationRequiresConfirmedStop, openCodeSourceVersionConfigured,
  openCodeVersionFromToolOutput, ownsLoopbackListener,
  probeDiUpRotationGuard, observerRecoveryDecision, registryEvidence, relayEvidence, releaseStatusFromEvent, verifiedOpenCodeHealth,
  settleProvisionalOpenCode, settings, optionalGatewayObservationDir, optionalNativeTapObservationDir, optionalQuotaCacheDir, supervisorReadinessConfirmed, waitForAuthenticatedOpenCode,
  withDiUpRotationGate
} from './di-up.mjs';
import { openAgentObservationState, revokeStoppedAgentObservation } from './di-agent-observation-grant.mjs';
import { dependencyEvidence } from './di-doctor.mjs';
import { canonicalJson, createHandoffFixture, fixtureSha } from './di-epoch-pointer-fixture.mjs';

const bash = fileURLToPath(new URL('./di-up.sh', import.meta.url));
const diUpScript = fileURLToPath(new URL('./di-up.mjs', import.meta.url));
const run = promisify(execFile);
for (const ip of ['/usr/sbin/ip', '/sbin/ip', '/usr/bin/ip']) {
  const result = spawnSync(ip, ['link', 'set', 'lo', 'up'], { stdio: 'ignore' });
  if (!result.error && result.status === 0) break;
}
const now = Date.parse('2026-01-01T12:00:00Z');
const iso = offset => new Date(now + offset).toISOString();

test('shared observer requires explicit private setting and rejects unknown sources', async t => {
  const dir = await stateDir(t);
  const paths = { control: dir };
  assert.deepEqual(settings(paths), {});
  const file = join(dir, 'settings.json');
  await writeFile(file, JSON.stringify({ observerSource: 'shared' }), { mode: 0o600 });
  assert.equal(settings(paths).observerSource, 'shared');
  await writeFile(file, JSON.stringify({ observerSource: 'remote' }));
  assert.throws(() => settings(paths), /settings-invalid/);
  await chmod(file, 0o644);
  assert.throws(() => settings(paths), /file-ownership-or-mode/);
});

async function stateDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'di-up-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function provisionAnchor(dir) {
  await writeFile(join(dir, 'di-rotation-anchor'), '', { mode: 0o600 });
  return join(dir, 'di-rotation-anchor');
}

async function invoke(dir, command) {
  try {
    const { stdout } = await run('/bin/bash', [bash, command], { env: { ...process.env, XDG_STATE_HOME: dir }, timeout: 10000 });
    return { code: 0, value: JSON.parse(stdout) };
  } catch (error) {
    if (!error.stdout) throw error;
    return { code: error.code, value: JSON.parse(error.stdout) };
  }
}

test('di-up layout separates private doctor state from diagnostic journal', async t => {
  const dir = await stateDir(t);
  const paths = layout(join(dir, 'state'));
  assert.equal(paths.epochPointer, join(dir, 'state', 'di-up', 'diagnostic-epoch.json'));
  assert.equal(paths.diagnostics, join(dir, 'state', 'di-diagnostics'));
  assert.equal(paths.doctorState, join(dir, 'state', 'di-doctor-state'));
  assert.notEqual(paths.diagnostics, paths.doctorState);
  const legacy = { ...paths, doctorState: undefined };
  assert.equal(diagnosticWorkerPlan(legacy, null, undefined, false).args[5], paths.diagnostics);
});

test('cold preflight and simultaneous Bash entry points share one private controller', async t => {
  if (!await portsFree([3000, 4200, 49166])) return t.skip('requires unused DI ports');
  const dir = await stateDir(t);
  await provisionAnchor(dir);
  assert.equal((await invoke(dir, 'status')).value.reason, 'di-not-running');
  try {
    const results = await Promise.all([invoke(dir, 'start'), invoke(dir, 'start')]);
    for (const result of results) assert.deepEqual(result, {
      code: 2, value: { state: 'not-configured', reason: 'set-up-release-config' }
    });
    const socket = join(dir, 'di-up', 'control.sock');
    const first = await stat(socket);
    assert.equal(first.mode & 0o777, 0o700);
    assert.equal((await invoke(dir, 'start')).value.reason, 'set-up-release-config');
    assert.equal((await stat(socket)).ino, first.ino);
    assert.equal((await stat(join(dir, 'di-up', 'control.lock'))).mode & 0o777, 0o600);
  } finally {
    assert.equal((await invoke(dir, 'stop')).value.reason, 'di-stopped');
  }
});

test('Bash refuses a foreign well-known port without touching its listener', async t => {
  const server = createServer();
  try {
    await new Promise((ok, fail) => server.once('error', fail).listen(49166, '127.0.0.1', ok));
  } catch (error) {
    if (error.code === 'EADDRINUSE') return t.skip('requires unused OpenCode port');
    throw error;
  }
  t.after(() => new Promise(ok => server.close(ok)));
  const dir = await stateDir(t);
  await provisionAnchor(dir);
  try {
    assert.deepEqual(await invoke(dir, 'start'), { code: 1, value: { state: 'blocked', reason: 'foreign-or-unknown-port' } });
    assert.equal(server.listening, true);
    assert.equal(ownsLoopbackListener(process.pid, 49166), true);
    assert.equal(ownsLoopbackListener(process.ppid, 49166), false);
  } finally { await invoke(dir, 'stop'); }
  assert.equal(server.listening, true);
});

test('shared mode ignores an unused dedicated port and retains its foreign listener', async t=>{
  if (!await portsFree([3000,4200])) return t.skip('requires unused DI ports');
  const server=createServer();
  try {await new Promise((resolve,reject)=>server.once('error',reject).listen(49166,'127.0.0.1',resolve));}
  catch(error){if(error.code==='EADDRINUSE')return t.skip('requires unused fixture port');throw error;}
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const dir=await stateDir(t),control=join(dir,'di-up');
  await provisionAnchor(dir);
  await mkdir(control,{mode:0o700});
  await writeFile(join(control,'settings.json'),JSON.stringify({observerSource:'shared'}),{mode:0o600});
  try {
    assert.equal((await invoke(dir,'start')).value.reason,'set-up-release-config');
    assert.equal(server.listening,true);
  } finally {await invoke(dir,'stop');}
  assert.equal(server.listening,true);
});

test('Bash fails closed on state directory permissions without fixing them', async t => {
  const dir = await stateDir(t);
  const control = join(dir, 'di-up');
  await mkdir(control);
  await chmod(control, 0o755);
  assert.deepEqual(await invoke(dir, 'start'), { code: 1, value: { state: 'blocked', reason: 'directory-ownership-or-mode' } });
  assert.equal((await stat(control)).mode & 0o777, 0o755);
});

test('registry distinguishes fresh idle observations, missing selections and old snapshots', () => {
  const instance = 'INSTANCE-DEMO';
  const api = { status: 'ok', sources: { observed: 1 } };
  const snapshot = { instanceId: instance, adapter: 'opencode', version: '2.6.6', observedAt: iso(-1000),
    sessions: [{ state: 'idle' }] };
  assert.deepEqual(registryEvidence(api, snapshot, instance, now - 2000, now), {
    state: 'healthy', reason: 'registry-observed', observed: 1
  });
  for (const version of ['2.6.7', '2.6.8', '2.7.0', '3.0.0-rc.1']) {
    assert.deepEqual(registryEvidence(api, { ...snapshot, version }, instance, now - 2000, now), {
      state: 'healthy', reason: 'registry-observed', observed: 1
    });
  }
  for (const version of ['unsupported', '2.7', 2.7, undefined]) {
    assert.equal(registryEvidence(api, { ...snapshot, version }, instance, now - 2000, now).reason,
      'registry-observation-unverified');
  }
  assert.equal(registryEvidence(api, snapshot, instance, now, now).reason, 'registry-observation-unverified');
  assert.equal(registryEvidence(api, { ...snapshot, observedAt: iso(-121000) }, instance, 0, now).reason, 'registry-observation-stale');
  assert.deepEqual(registryEvidence(api, { ...snapshot, sessions: [] }, instance, now - 2000, now),
    { state: 'healthy', reason: 'registry-observed', observed: 0 });
  assert.equal(registryEvidence({ status: 'unavailable' },
    { ...snapshot, sessions: [], coverage: { selected: 1, unavailable: 1 } }, instance, 0, now).reason,
  'selected-session-unavailable');
});

test('shared observer watchdog requires a stable stale sample and limits recovery to one attempt', () => {
  const observation = { schemaVersion:1, kind:'snapshot', sequence:2, instanceId:'INSTANCE-DEMO', adapter:'opencode', version:'2.7.0', observedAt:iso(-180000), sessions:[] };
  const evidence = { observation, instance:'INSTANCE-DEMO', startedAt:now-180000, now, prior:null, eligible:true, unlocked:true, attempts:0 };
  const first = observerRecoveryDecision(evidence);
  assert.equal(first.state, 'confirming-stale');
  assert.equal(observerRecoveryDecision({...evidence, prior:first.sample, now:now+14999}).state, 'confirming-stale');
  assert.equal(observerRecoveryDecision({...evidence, prior:first.sample, now:now+15000}).state, 'restart-owned-watcher');
  assert.equal(observerRecoveryDecision({...evidence, prior:first.sample, now:now+15000, attempts:1}).state, 'budget-exhausted');
  assert.equal(observerRecoveryDecision({...evidence, prior:first.sample, now:now+15000, startedAt:now-170000}).state, 'confirming-stale');
  assert.equal(observerRecoveryDecision({...evidence, prior:first.sample, now:now+15000, observation:{...observation,observedAt:iso(-175000)}}).state, 'confirming-stale');
  assert.equal(observerRecoveryDecision({...evidence, prior:first.sample, now:now-1}).state, 'confirming-stale');
});

test('watchdog abstains on fresh empty observations, startup grace, lock, unavailable identity and bad metadata', () => {
  const observation = { schemaVersion:1, kind:'snapshot', sequence:2, instanceId:'INSTANCE-DEMO', adapter:'opencode', version:'2.7.0', observedAt:iso(-180000), sessions:[] };
  const evidence = { observation, instance:'INSTANCE-DEMO', startedAt:now-180000, now, prior:null, eligible:true, unlocked:true, attempts:0 };
  const prior = observerRecoveryDecision(evidence).sample;
  for (const change of [ { eligible:false }, { unlocked:false }, { startedAt:now-120000 }, { startedAt:NaN },
    { instance:'INSTANCE-OTHER' }, { attempts:NaN }, { observation:null }, { observation:{...observation,adapter:'other'} },
    { observation:{...observation,schemaVersion:2} }, { observation:{...observation,sequence:0} },
    { observation:{...observation,version:'invalid'} }, { observation:{...observation,sessions:null} },
    { observation:{...observation,observedAt:iso(-1000)} }, { observation:{...observation,observedAt:iso(1)} } ]) {
    assert.deepEqual(observerRecoveryDecision({...evidence, prior, ...change}), {state:'not-eligible',sample:null});
  }
});

test('OpenCode tool version parser accepts valid upgrades and rejects malformed output', () => {
  assert.equal(openCodeVersionFromToolOutput('opencode v2.6.6'), '2.6.6');
  assert.equal(openCodeVersionFromToolOutput('opencode v2.7.0'), '2.7.0');
  assert.equal(openCodeVersionFromToolOutput('opencode v3.0.0-rc.1'), '3.0.0-rc.1');
  assert.equal(openCodeVersionFromToolOutput('warning: update available\nopencode v2.7.0\n'), '2.7.0');
  for (const output of ['', 'opencode v2.7', 'opencode v02.7.0', 'opencode 2.7.0', 'other v2.7.0',
    'opencode v2.7.0\nopencode v2.7.1', undefined]) {
    assert.equal(openCodeVersionFromToolOutput(output), null);
  }
});

test('OpenCode authenticated health requires expected version, verified pid and 200 JSON contract', () => {
  const valid = { code: 200, value: { version: '2.7.0', pid: 123 } };
  assert.equal(verifiedOpenCodeHealth(valid, { pid: 123, expected: '2.7.0' }), true);
  for (const [member, options] of [
    [valid, { pid: 123, expected: undefined }],
    [{ code: 401, value: null }, { pid: 123, expected: '2.7.0' }],
    [{ code: 200, value: { version: '2.6.6', pid: 123 } }, { pid: 123, expected: '2.7.0' }],
    [{ code: 200, value: { version: '2.7.0' } }, { pid: 123, expected: '2.7.0' }],
    [{ code: 200, value: { version: '2.7.0', pid: 999 } }, { pid: 123, expected: '2.7.0' }],
    [{ code: 200, value: { version: '2.7.0', pid: '123' } }, { pid: 123, expected: '2.7.0' }],
    [{ code: 200, value: { version: 'unsupported', pid: 123 } }, { pid: 123, expected: '2.7.0' }]
  ]) {
    assert.equal(verifiedOpenCodeHealth(member, options), false);
  }
});

test('OpenCode source registration version mismatch is observable and never silently accepted', () => {
  const manifest = { schemaVersion: 1, sources: [
    { instanceId: 'INSTANCE-OK', adapter: 'opencode', version: '2.7.0', mode: 'external' },
    { instanceId: 'INSTANCE-SHORT', adapter: 'opencode', version: '2.7', mode: 'external' },
    { instanceId: 'INSTANCE-LABEL', adapter: 'opencode', version: 'latest', mode: 'external' },
    { instanceId: 'INSTANCE-OTHER', adapter: 'fixture', version: '1', mode: 'fixture' }
  ] };
  assert.equal(openCodeSourceVersionConfigured(manifest, 'INSTANCE-OK'), true);
  assert.equal(openCodeSourceVersionConfigured(manifest, 'INSTANCE-SHORT'), false);
  assert.equal(openCodeSourceVersionConfigured(manifest, 'INSTANCE-LABEL'), false);
  assert.equal(openCodeSourceVersionConfigured(manifest, 'INSTANCE-OTHER'), false);
  assert.equal(openCodeSourceVersionConfigured(manifest, 'INSTANCE-MISSING'), false);
  assert.equal(openCodeSourceVersionConfigured(null, 'INSTANCE-OK'), false);
});

test('fresh private relay requires a current correlated reply and capacity; stale or unavailable is not healthy', () => {
  const inbox = { kind: 'relay-local-spool', state: 'observed', checkedAt: iso(-1000), snapshot: {
    mode: 'github-provider-observation', privateMailboxVerified: true, executionAuthorized: false, mailboxCount: 40, mailboxLimit: 100
  } };
  const entries = [
    { messageId: 'MSG-A', direction: 'agent-to-dot', acknowledgedBy: 'MSG-B', sentAt: iso(-5000), expiresAt: iso(1000) },
    { messageId: 'MSG-B', direction: 'dot-to-agent', sentAt: iso(-4000), expiresAt: iso(1000),
      payload: { kind: 'ack', replyTo: 'MSG-A' } }
  ];
  const history = { state: 'observed', reportedSource: 'github-provider-observation', checkedAt: inbox.checkedAt, history: { entries } };
  assert.equal(relayEvidence(null, history, null, now).reason, 'inbox-unverified');
  assert.equal(relayEvidence(inbox, { ...history, checkedAt: iso(-181000) }, null, now).reason, 'history-unverified');
  assert.equal(relayEvidence(inbox, { ...history, history: { entries: [entries[0]] } }, null, now).reason, 'no-current-round-trip');
  assert.deepEqual(relayEvidence(inbox, history, null, now),
    { state: 'healthy', reason: 'correlated-round-trip', remaining: 60 });
  assert.deepEqual(relayEvidence(inbox, history, { at: iso(-1000), remaining: 0 }, now),
    { state: 'blocked', reason: 'mailbox-capacity', remaining: 0 });
});

test('diagnostic capacity distinguishes verified healthy, near-full, full and stale without inventing evidence', () => {
  const sample = remaining => ({ at: iso(-1000), remaining });
  assert.deepEqual(diagnosticCapacityStatus(sample(21), now),
    { state: 'healthy', reason: 'diagnostic-mailbox-checked', remaining: 21 });
  for (const remaining of [20, 1]) assert.deepEqual(diagnosticCapacityStatus(sample(remaining), now),
    { state: 'degraded', reason: 'diagnostic-mailbox-near-capacity', remaining });
  assert.deepEqual(diagnosticCapacityStatus(sample(0), now),
    { state: 'blocked', reason: 'diagnostic-mailbox-capacity', remaining: 0 });
  assert.deepEqual(diagnosticCapacityStatus({ at: iso(-120001), remaining: 20 }, now),
    { state: 'degraded', reason: 'diagnostic-mailbox-unverified' });
  assert.deepEqual(diagnosticCapacityStatus({ at: iso(1000), remaining: 90 }, now),
    { state: 'degraded', reason: 'diagnostic-mailbox-unverified' });
  assert.deepEqual(diagnosticCapacityStatus({ at: iso(-1), remaining: -1 }, now),
    { state: 'degraded', reason: 'diagnostic-mailbox-unverified' });
});

test('pre-boot lock archival preserves evidence and refuses locks from the current boot', async t => {
  const dir = await stateDir(t);
  const lock = join(dir, 'witness.lock');
  await writeFile(lock, 'fixture', { mode: 0o600 });
  const info = await stat(lock);
  assert.equal(archivePreviousBootLock(lock, Math.floor(info.ctimeMs) - 1), false);
  await new Promise(ok => setTimeout(ok, 20));
  assert.equal(archivePreviousBootLock(lock, Date.now()), true);
  await assert.rejects(stat(lock), { code: 'ENOENT' });
});

test('a completed failed stage can be archived; active, rollback and unknown remain protected', () => {
  const [failed, active, rollback, protectedStage, head] = ['a', 'b', 'c', 'd', 'e'].map(c => c.repeat(40));
  const current = { phase: 'running', active, previous: rollback, failed: [], candidate: null };
  const stage = { records: [
    { sha: failed, state: 'failed' }, { sha: active, previous: protectedStage, state: 'ready' },
    { sha: rollback, state: 'ready' }, { sha: protectedStage, state: 'ready' }
  ] };
  assert.equal(rotationCandidate(stage, current, head), failed);
  assert.equal(rotationCandidate(stage, current, failed), null);
  stage.records[0].state = 'unknown';
  assert.equal(rotationCandidate(stage, current, head), null);
});

test('dependency evidence differentiates a stale installed lockfile from a matching one', async t => {
  const dir = await stateDir(t);
  await mkdir(join(dir, 'node_modules/.pnpm'), { recursive: true });
  await writeFile(join(dir, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
  await writeFile(join(dir, 'node_modules/.pnpm/lock.yaml'), "lockfileVersion: '8.0'\n");
  assert.equal(dependencyEvidence(dir).lock, 'different');
  await writeFile(join(dir, 'node_modules/.pnpm/lock.yaml'), "lockfileVersion: '9.0'\n");
  assert.equal(dependencyEvidence(dir).lock, 'match');
});

test('startup preserves the running release and exposes only validated verification reasons', () => {
  const update = { state: 'update-unverified', reason: 'github-rate-limited', retryAt: iso(120000) };
  assert.deepEqual(releaseStatusFromEvent(update, 'a'.repeat(40)),
    { state: 'degraded', reason: 'github-rate-limited', retryAt: update.retryAt });
  assert.deepEqual(releaseStatusFromEvent({ ...update, retryAt: 'untrusted text' }, null),
    { state: 'blocked', reason: 'github-rate-limited' });
  assert.deepEqual(releaseStatusFromEvent({ ...update, reason: 'ci-pending' }, 'a'.repeat(40)),
    { state: 'degraded', reason: 'ci-pending' });
  assert.deepEqual(releaseStatusFromEvent({ ...update, reason: 'secret from provider' }, 'a'.repeat(40)),
    { state: 'degraded', reason: 'update-unverified' });
  assert.deepEqual(releaseStatusFromEvent({ state: 'blocked', reason: 'rotation-startup-guard' }, null),
    { state: 'blocked', reason: 'rotation-startup-guard' });
});

test('rotation preflight blocks start/update before dirs/controller and before already-running', async t => {
  const dir = await stateDir(t);
  const paths = {
    control: join(dir, 'di-up'), diagnostics: join(dir, 'di-diagnostics'),
    relay: join(dir, 'di-relay'), release: join(dir, 'di-releases'), localRelease: join(dir, 'di-releases-local'),
    relayConfig: join(dir, 'di-relay', 'relay.json'), anchor: await provisionAnchor(dir)
  };
  const marker = join(paths.diagnostics, 'di-relay-diagnostic-retired.json');
  await mkdir(paths.diagnostics, { mode: 0o700 });
  await mkdir(paths.relay, { mode: 0o700 });
  await writeFile(marker, '{"retired":true}', { mode: 0o600 });
  assert.equal(diUpRotationGuard(paths, {}).state, 'blocked');
  assert.equal(diUpRotationGuard(paths, {}).reason, 'rotation-retired');
  assert.equal(diUpPreflightRotation(paths).reason, 'rotation-retired');
  for (const command of ['start', 'update']) {
    const result = await invoke(dir, command);
    assert.deepEqual(result, { code: 1, value: { state: 'blocked', reason: 'rotation-startup-guard' } });
    await assert.rejects(stat(paths.control), { code: 'ENOENT' });
    assert.equal(await readFile(marker, 'utf8'), '{"retired":true}');
  }
  assert.deepEqual(diUpStartPreflight(paths, {}, true),
    { state: 'blocked', reason: 'rotation-startup-guard' });
  await rm(marker);
  assert.deepEqual(diUpStartPreflight(paths, {}, true),
    { state: 'degraded', reason: 'already-running' });
});

test('ordered di-up stop is never gated and keeps markers intact with its own controller', async t => {
  const dir = await stateDir(t);
  const control = join(dir, 'di-up'), diagnostics = join(dir, 'di-diagnostics');
  const marker = join(diagnostics, 'di-relay-diagnostic-retired.json');
  await mkdir(control, { mode: 0o700 });
  await mkdir(diagnostics, { mode: 0o700 });
  await writeFile(marker, '{"retired":true}', { mode: 0o600 });
  const controller = spawn('/bin/bash', ['-c', 'umask 077; exec "$1" "$2" _controller', 'di-up-controller', process.execPath, diUpScript], {
    env: { ...process.env, XDG_STATE_HOME: dir }, stdio: 'ignore'
  });
  t.after(() => { if (controller.exitCode === null) controller.kill('SIGKILL'); });
  const socket = join(control, 'control.sock');
  let ready = false;
  for (let attempt = 0; attempt < 80; attempt++) {
    try { await stat(socket); ready = true; break; } catch { await sleep(25); }
  }
  assert.equal(ready, true);
  const stopped = await invoke(dir, 'stop');
  assert.equal(stopped.code, 0);
  assert.equal(stopped.value.state, 'healthy');
  assert.equal(stopped.value.reason, 'di-stopped');
  assert.equal(await readFile(marker, 'utf8'), '{"retired":true}');
});

test('healthy v1 with watcher directory lock does not block di-up preflight or already-running; exclusion remains busy', async t => {
  const dir = await stateDir(t);
  const paths = {
    control: join(dir, 'di-up'), diagnostics: join(dir, 'di-diagnostics'),
    relay: join(dir, 'di-relay'), release: join(dir, 'di-releases'), localRelease: join(dir, 'di-releases-local'),
    relayConfig: join(dir, 'di-relay', 'relay.json'), anchor: await provisionAnchor(dir)
  };
  await mkdir(paths.control, { mode: 0o700 });
  await mkdir(paths.diagnostics, { mode: 0o700 });
  await mkdir(paths.relay, { mode: 0o700 });
  await mkdir(paths.release, { mode: 0o700 });
  await writeFile(join(paths.diagnostics,'di-relay-diagnostic-journal.json'),JSON.stringify({
    schemaVersion:1,bindingDigest:'a'.repeat(64),lastFingerprint:null,lastPostAt:null,posts:0,requests:[]
  }),{mode:0o600});
  const watcher=beginRotationStartupGuard({stateDir:paths.release,diagnosticDir:paths.diagnostics,
    controlDir:paths.control,relayConfig:paths.relayConfig,rotationAnchor:paths.anchor});
  assert.equal(watcher.decision.state,'clear');
  try{
    assert.equal(diUpRotationGuard(paths,{}).state,'clear');
    assert.equal(diUpPreflightRotation(paths,{}).state,'clear');
    assert.deepEqual(diUpStartPreflight(paths,{},true),{state:'degraded',reason:'already-running'});
    const busy=probeDiUpRotationGuard(paths,{});
    assert.equal(busy.state,'blocked');
    assert.equal(busy.reason,'rotation-state-busy');
    const blockedBusy=diUpWatcherRotationGuard(paths,{});
    assert.equal(blockedBusy.allowed,false);
    assert.equal(blockedBusy.decision.reason,'rotation-state-unverified');
    assert.equal(blockedBusy.value,undefined);
    await writeFile(join(paths.diagnostics,'di-relay-diagnostic-retired.json'),'{}',{mode:0o600});
    assert.equal(diUpPreflightRotation(paths,{}).reason,'rotation-retired');
  }finally{watcher.release();}
});

test('di-up supervisor launch holds the gate through spawn and blocks unknown busy without side effects', async t => {
  const dir=await stateDir(t);
  const paths={
    control:join(dir,'di-up'),diagnostics:join(dir,'di-diagnostics'),relay:join(dir,'di-relay'),
    release:join(dir,'di-releases'),localRelease:join(dir,'di-releases-local'),relayConfig:join(dir,'di-relay','relay.json'),
    anchor: await provisionAnchor(dir)
  };
  await mkdir(paths.control,{mode:0o700});
  await mkdir(paths.diagnostics,{mode:0o700});
  await mkdir(paths.relay,{mode:0o700});
  await mkdir(paths.release,{mode:0o700});
  let launches=0;
  const launched=await diUpSupervisorLaunch(paths,{},()=>{
    launches++;
    assert.equal(probeDiUpRotationGuard(paths,{}).reason,'rotation-state-busy');
    return ['mock-supervisor'];
  });
  assert.equal(launched.ran,true);
  assert.equal(launched.decision.state,'clear');
  assert.equal(launches,1);
  assert.deepEqual(launched.result,['mock-supervisor']);
  assert.equal(probeDiUpRotationGuard(paths,{}).state,'clear');

  const watcher=beginRotationStartupGuard({stateDir:paths.release,diagnosticDir:paths.diagnostics,
    controlDir:paths.control,relayConfig:paths.relayConfig,rotationAnchor:paths.anchor});
  assert.equal(watcher.decision.state,'clear');
  try{
    let blockedCalls=0;
    const blocked=await diUpSupervisorLaunch(paths,{},()=>{blockedCalls++;return ['must-not-launch'];});
    assert.equal(blocked.ran,false);
    assert.equal(blocked.decision.state,'blocked');
    assert.equal(blocked.decision.reason,'rotation-state-busy');
    assert.equal(blockedCalls,0);
    assert.equal(probeDiUpRotationGuard(paths,{}).reason,'rotation-state-busy');
  }finally{watcher.release();}
  assert.equal(probeDiUpRotationGuard(paths,{}).state,'clear');

  const missingRelease={...paths,release:join(dir,'missing-release')};
  let missingCalls=0;
  const missing=await diUpSupervisorLaunch(missingRelease,{},()=>{missingCalls++;return ['must-not-launch'];});
  assert.equal(missing.ran,false);
  assert.equal(missing.decision.state,'blocked');
  assert.equal(missing.decision.reason,'rotation-state-unverified');
  assert.equal(missingCalls,0);
});

test('di-up gate blocks before prepare/openCode and holds gate through action', async t => {
  const dir=await stateDir(t);
  const paths={
    control:join(dir,'di-up'),diagnostics:join(dir,'di-diagnostics'),relay:join(dir,'di-relay'),
    release:join(dir,'di-releases'),localRelease:join(dir,'di-releases-local'),relayConfig:join(dir,'di-relay','relay.json'),
    anchor: await provisionAnchor(dir)
  };
  await mkdir(paths.control,{mode:0o700});await mkdir(paths.diagnostics,{mode:0o700});
  await mkdir(paths.relay,{mode:0o700});await mkdir(paths.release,{mode:0o700});
  const watcher=beginRotationStartupGuard({stateDir:paths.release,diagnosticDir:paths.diagnostics,
    controlDir:paths.control,relayConfig:paths.relayConfig,rotationAnchor:paths.anchor});
  assert.equal(watcher.decision.state,'clear');
  try{
    let prepared=0,actions=0;
    const denied=await withDiUpRotationGate(paths,{},()=>{prepared++;},()=>{actions++;return true;});
    assert.equal(denied.ran,false);
    assert.equal(denied.decision.reason,'rotation-state-busy');
    assert.equal(prepared,0);assert.equal(actions,0);
  }finally{watcher.release();}
  let prepared=0,actions=0;
  const allowed=await withDiUpRotationGate(paths,{},
    ()=>{prepared++;assert.equal(probeDiUpRotationGuard(paths,{}).reason,'rotation-state-busy');},
    ()=>{actions++;assert.equal(probeDiUpRotationGuard(paths,{}).reason,'rotation-state-busy');return ['ok'];});
  assert.equal(allowed.ran,true);assert.equal(allowed.decision.state,'clear');
  assert.equal(prepared,1);assert.equal(actions,1);assert.deepEqual(allowed.result,['ok']);
  assert.equal(probeDiUpRotationGuard(paths,{}).state,'clear');
});

test('diagnostic watcher auto-start fails closed without gate-to-worker protocol', async t => {
  const dir = await stateDir(t);
  const paths = {
    control: join(dir, 'di-up'), diagnostics: join(dir, 'di-diagnostics'),
    relay: join(dir, 'di-relay'), release: join(dir, 'di-releases'), localRelease: join(dir, 'di-releases-local'),
    relayConfig: join(dir, 'di-relay', 'relay.json'), anchor: await provisionAnchor(dir)
  };
  await mkdir(paths.control, { mode: 0o700 });
  await mkdir(paths.diagnostics, { mode: 0o700 });
  await mkdir(paths.relay, { mode: 0o700 });
  await mkdir(paths.release, { mode: 0o700 });
  writeFileSync(join(paths.diagnostics, 'di-relay-diagnostic-journal.json'), JSON.stringify({
    schemaVersion: 1, bindingDigest: 'a'.repeat(64), lastFingerprint: null,
    lastPostAt: null, posts: 0, requests: []
  }), { mode: 0o600 });
  const clean = diUpWatcherRotationGuard(paths, {});
  assert.equal(clean.allowed, false);
  assert.equal(clean.decision.state, 'blocked');
  assert.equal(clean.decision.reason, 'rotation-state-unverified');
  assert.equal(clean.value, undefined);
  assert.equal(probeDiUpRotationGuard(paths, {}).state, 'clear');
  writeFileSync(join(paths.diagnostics, 'di-relay-diagnostic-retired.json'), '{}', { mode: 0o600 });
  const late = diUpWatcherRotationGuard(paths, {});
  assert.equal(late.allowed, false);
  assert.equal(late.decision.reason, 'rotation-retired');
  assert.equal(late.value, undefined);
});

test('persistent agent observation is explicit, strict and scoped to fixed managed paths', async t => {
  const dir=await stateDir(t),paths={control:dir,registry:join(dir,'registry'),relayConfig:join(dir,'relay.json'),diagnostics:join(dir,'diagnostics'),doctorState:join(dir,'doctor-state')};
  const file=join(dir,'settings.json');
  const pin={baseRef:'develop',headRef:'relay/private',grantId:'11111111-2222-4333-8444-555555555555',grantDigest:'a'.repeat(64),stateDigest:'c'.repeat(64)};
  const put=agentObservation=>writeFile(file,JSON.stringify({observerSource:'shared',agentObservation}),{mode:0o600});
  await put(pin);
  assert.deepEqual(settings(paths).agentObservation,pin);
  const old=diagnosticWorkerPlan(paths,'release-a',undefined,true);
  assert.equal(old.observation.state,'not-configured');
  assert(!old.args.some(arg=>arg.startsWith('--agent-observation')));
  assert.equal(old.args[old.args.indexOf('--state-dir')+1],paths.diagnostics);
  assert.equal(old.args[old.args.indexOf('--doctor-state-dir')+1],paths.doctorState);
  const unsupported=diagnosticWorkerPlan(paths,'release-a',pin,false);
  assert.deepEqual(unsupported.args,old.args);
  assert.equal(unsupported.observation.reason,'agent-observation-release-unavailable');
  const approved=diagnosticWorkerPlan(paths,'release-a',pin,true);
  assert.equal(approved.key,unsupported.key);
  assert.deepEqual(approved.args.slice(old.args.length),['--agent-observation-dir',paths.registry,
    '--agent-observation-base-ref','develop','--agent-observation-head-ref','relay/private',
    '--agent-observation-grant-id',pin.grantId,'--agent-observation-expected-digest',pin.grantDigest,'--agent-observation-state-digest',pin.stateDigest]);
  assert.equal(approved.observation.reason,'agent-observation-awaiting-proof');
  assert.notEqual(approved.key,old.key);
  assert.notEqual(approved.key,diagnosticWorkerPlan(paths,'release-b',pin,true).key);
  assert.notEqual(approved.key,diagnosticWorkerPlan(paths,'release-a',{...pin,grantDigest:'b'.repeat(64)},true).key);
  assert.equal(approved.key,diagnosticWorkerPlan(paths,'release-a',{stateDigest:pin.stateDigest,grantDigest:pin.grantDigest,grantId:pin.grantId,headRef:pin.headRef,baseRef:pin.baseRef},true).key);
  for(const candidate of [null,{},true,{...pin,registryDir:'/tmp/other'},{...pin,headRef:'develop'},
    {...pin,headRef:'x/.private'},{...pin,headRef:'x..y'},{...pin,headRef:'x.lock'},{...pin,grantDigest:'a'},
    {...pin,stateDigest:'z'},{...pin,grantId:'../other'}]){
    await put(candidate);assert.throws(()=>settings(paths),/settings-invalid/);
  }
  await put(pin);await chmod(file,0o644);assert.throws(()=>settings(paths),/file-ownership-or-mode/);
});


test('provisional dedicated OpenCode cleanup only touches its own handle and reports stop-unconfirmed', async () => {
  const existing = { child: { pid: 1 } };
  const provisional = { child: { pid: 2 } };
  let stops = 0;
  const stop = async () => { stops++; return true; };
  assert.deepEqual(await cleanupProvisionalOpenCodeHandle(null, existing, stop),
    { cleaned: true, stopped: false, reason: 'none' });
  assert.equal(stops, 0);
  assert.deepEqual(await cleanupProvisionalOpenCodeHandle(provisional, existing, stop),
    { cleaned: true, stopped: false, reason: 'not-owned' });
  assert.equal(stops, 0);
  assert.deepEqual(await cleanupProvisionalOpenCodeHandle(provisional, provisional, stop),
    { cleaned: true, stopped: true, reason: 'stopped-provisional' });
  assert.equal(stops, 1);
  const failed = await cleanupProvisionalOpenCodeHandle(provisional, provisional, async () => { stops++; return false; });
  assert.deepEqual(failed, { cleaned: false, stopped: false, reason: 'stop-unconfirmed' });
  assert.equal(stops, 2);
  assert.equal(existing.child.pid, 1);
});


test('OpenCode provisional consolidates only on real readiness event, not on GO', () => {
  const sha = 'a'.repeat(40);
  assert.equal(supervisorReadinessConfirmed({ state: 'blocked', sha }), false);
  assert.equal(supervisorReadinessConfirmed({ state: 'stopped', sha }), false);
  assert.equal(supervisorReadinessConfirmed({ state: 'running', sha: 'invalid' }), false);
  assert.equal(supervisorReadinessConfirmed({ state: 'running', sha }), true);
  assert.equal(supervisorReadinessConfirmed({ state: 'rolled-back', sha }), true);
});


test('grant mutation with live supervisor requires confirmed stop; busy lock never succeeds', async t => {
  const dir = await stateDir(t);
  const paths = {
    control: join(dir, 'di-up'), diagnostics: join(dir, 'di-diagnostics'),
    relay: join(dir, 'di-relay'), release: join(dir, 'di-releases'), localRelease: join(dir, 'di-releases-local'),
    relayConfig: join(dir, 'di-relay', 'relay.json'), anchor: await provisionAnchor(dir)
  };
  await mkdir(paths.control, { mode: 0o700 });
  await mkdir(paths.diagnostics, { mode: 0o700 });
  await mkdir(paths.relay, { mode: 0o700 });
  await mkdir(paths.release, { mode: 0o700 });
  const state = openAgentObservationState(paths.diagnostics);
  const grant = { grantId: '11111111-2222-4333-8444-555555555555', stateDigest: state.stateDigest };
  assert.equal(grantMutationRequiresConfirmedStop({ previousGrant: grant, supervisorAlive: true }), true);
  assert.equal(grantMutationRequiresConfirmedStop({ previousGrant: grant, supervisorAlive: false }), false);
  const gate = beginRotationStartupGuard({
    stateDir: paths.release, diagnosticDir: paths.diagnostics, controlDir: paths.control,
    relayConfig: paths.relayConfig, rotationAnchor: paths.anchor
  });
  assert.equal(gate.decision.state, 'clear');
  try {
    assert.throws(() => revokeStoppedAgentObservation(paths.diagnostics, grant),
      error => error && error.code === 'DI_EXCLUSION_BUSY');
    assert.equal(state.revoked(grant.grantId), false);
    assert.equal(gate.assertCurrent(), true);
  } finally {
    gate.release();
  }
  revokeStoppedAgentObservation(paths.diagnostics, grant);
  assert.equal(state.revoked(grant.grantId), true);
});

test('provisional OpenCode settles by authenticated health deadline even on same-SHA update', async () => {
  let now = 0;
  const sleep = async ms => { now += ms; };
  const healthSeq = [
    { state: 'degraded', reason: 'server-not-running' },
    { state: 'degraded', reason: 'server-auth-or-version-unverified' },
    { state: 'healthy', reason: 'authenticated-loopback', version: '2.6.6' }
  ];
  let healthCalls = 0;
  const healthy = await waitForAuthenticatedOpenCode({
    health: async () => healthSeq[Math.min(healthCalls++, healthSeq.length - 1)],
    deadline: 500, now: () => now, sleep
  });
  assert.equal(healthy.state, 'healthy');
  assert.equal(healthCalls, 3);
  assert.equal(supervisorReadinessConfirmed({ state: 'up-to-date', sha: 'a'.repeat(40) }), true);

  let cleaned = 0;
  const provisional = { child: { pid: 2 } };
  const existing = { child: { pid: 1 } };
  let notOwnedHealth = 0;
  const notOwned = await settleProvisionalOpenCode({
    provisional, current: existing, health: async () => { notOwnedHealth++; return { state: 'healthy' }; },
    cleanup: async () => { cleaned++; return true; }, timeoutMs: 100, now: () => now, sleep
  });
  assert.equal(notOwned.reason, 'not-owned');
  assert.equal(notOwned.cleaned, true);
  assert.equal(notOwned.stopUnconfirmed, false);
  assert.equal(notOwnedHealth, 0);
  assert.equal(cleaned, 0);
  const ready = await settleProvisionalOpenCode({
    provisional, current: provisional, health: async () => ({ state: 'healthy' }),
    cleanup: async () => { cleaned++; return true; }, timeoutMs: 100, now: () => now, sleep
  });
  assert.equal(ready.ready, true);
  assert.equal(ready.reason, 'authenticated-health');
  assert.equal(cleaned, 0);
  const timedOut = await settleProvisionalOpenCode({
    provisional, current: provisional,
    health: async () => ({ state: 'degraded', reason: 'server-auth-or-version-unverified' }),
    cleanup: async () => { cleaned++; return true; }, timeoutMs: 200, now: () => now, sleep
  });
  assert.equal(timedOut.ready, false);
  assert.equal(timedOut.cleaned, true);
  assert.equal(timedOut.stopUnconfirmed, false);
  const failedCleanup = await settleProvisionalOpenCode({
    provisional, current: provisional,
    health: async () => ({ state: 'degraded', reason: 'server-auth-or-version-unverified' }),
    cleanup: async () => false, timeoutMs: 200, now: () => now, sleep
  });
  assert.equal(failedCleanup.cleaned, false);
  assert.equal(failedCleanup.stopUnconfirmed, true);
  let lateHealth = 0, lateCleanup = 0;
  const expiredAtCreation = await settleProvisionalOpenCode({
    provisional, current: provisional,
    health: async () => { lateHealth++; return { state: 'healthy', reason: 'authenticated-loopback' }; },
    cleanup: async () => { lateCleanup++; return true; },
    timeoutMs: 100, startedAt: 1000, now: () => 5000,
    sleep: async () => { throw new Error('must not wait after creation deadline'); }
  });
  assert.equal(expiredAtCreation.ready, false);
  assert.equal(expiredAtCreation.reason, 'timeout-cleaned');
  assert.equal(expiredAtCreation.cleaned, true);
  assert.equal(lateHealth, 1);
  assert.equal(lateCleanup, 1);
});


async function controlPost(dir, command) {
  return await new Promise((resolve, reject) => {
    const req = request({
      socketPath: join(dir, 'di-up', 'control.sock'), path: `/${command}`, method: 'POST',
      headers: { accept: 'application/json' }
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (error) { reject(error); }
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(75000, () => req.destroy(new Error('control timeout')));
    req.end();
  });
}

async function spawnController(t, dir, { script = diUpScript, env = {} } = {}) {
  const child = spawn('/bin/bash', ['-c', 'umask 077; exec "$1" "$2" _controller',
    'di-up-controller', process.execPath, script], {
    env: { ...process.env, XDG_STATE_HOME: dir, ...env }, stdio: 'ignore'
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const socket = join(dir, 'di-up', 'control.sock');
  let ready = false;
  for (let attempt = 0; attempt < 120; attempt++) {
    try { await stat(socket); ready = true; break; } catch { await sleep(25); }
  }
  if (!ready) throw new Error('controller socket not ready');
  return child;
}

async function waitFor(predicate, timeoutMs = 5000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await predicate()) return true;
    await sleep(50);
  }
  return await predicate();
}

async function waitChildExit(child, timeoutMs = 5000) {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return await new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once('close', () => { clearTimeout(timer); resolve(true); });
  });
}

test('real controller revocation persists through offline config removal, restart and busy lock', async t => {
  const dir = await stateDir(t);
  const control = join(dir, 'di-up');
  const diagnostics = join(dir, 'di-diagnostics');
  await mkdir(control, { mode: 0o700 });
  await mkdir(diagnostics, { mode: 0o700 });
  await provisionAnchor(dir);
  const state = openAgentObservationState(diagnostics);
  const grant = {
    baseRef: 'develop', headRef: 'relay/private',
    grantId: '11111111-2222-4333-8444-555555555555',
    grantDigest: 'a'.repeat(64), stateDigest: state.stateDigest
  };
  const settingsFile = join(control, 'settings.json');
  const contextFile = join(control, 'agent-observation-grant.json');
  const marker = join(diagnostics, `di-agent-observation-revoked-${grant.grantId}`);
  await writeFile(settingsFile, JSON.stringify({ agentObservation: grant }), { mode: 0o600 });

  let child = await spawnController(t, dir);
  const started = await controlPost(dir, 'start');
  assert.equal(started.reason !== 'agent-observation-state-unverified', true);
  assert.deepEqual(JSON.parse(await readFile(contextFile, 'utf8')).agentObservation, grant);
  const stopped = await controlPost(dir, 'stop');
  assert.equal(stopped.state, 'healthy');
  await waitChildExit(child);

  await writeFile(settingsFile, '{}', { mode: 0o600 });
  child = await spawnController(t, dir);
  // A held diagnostic directory lock blocks revocation without claiming success.
  const { default: directoryLock } = await import('../../apps/api/src/delivery/directory-lock.js');
  const held = directoryLock.acquireDirectoryLocks([diagnostics]);
  try {
    const blocked = await controlPost(dir, 'start');
    assert.equal(blocked.state, 'blocked');
    assert.equal(blocked.reason, 'agent-observation-revocation-unverified');
    await assert.rejects(stat(marker), { code: 'ENOENT' });
    assert.deepEqual(JSON.parse(await readFile(contextFile, 'utf8')).agentObservation, grant);
  } finally { held.releaseAll(); }
  const revoked = await controlPost(dir, 'start');
  assert.notEqual(revoked.reason, 'agent-observation-revocation-unverified');
  const markerInfo = await stat(marker);
  assert.equal(markerInfo.mode & 0o777, 0o600);
  assert.equal(markerInfo.size, 0);
  assert.equal(JSON.parse(await readFile(contextFile, 'utf8')).agentObservation, null);
  assert.equal((await controlPost(dir, 'stop')).state, 'healthy');
  await waitChildExit(child);

  // Restoring the old object and restarting does not reactivate the revoked grant.
  await writeFile(settingsFile, JSON.stringify({ agentObservation: grant }), { mode: 0o600 });
  child = await spawnController(t, dir);
  const restored = await controlPost(dir, 'start');
  assert.deepEqual(restored, { state: 'blocked', reason: 'agent-observation-revoked' });
  await stat(marker);
  await controlPost(dir, 'stop');
  await waitChildExit(child);
});

test('real controller blocks next start after persisted uncertain stop without touching foreign state', async t => {
  const dir = await stateDir(t);
  const control = join(dir, 'di-up');
  await mkdir(control, { mode: 0o700 });
  await provisionAnchor(dir);
  const marker = join(control, 'stop-unconfirmed.json');
  await writeFile(marker, JSON.stringify({ schemaVersion: 1, component: 'supervisor', token: 'placeholder-prior' }), { mode: 0o600 });
  const child = await spawnController(t, dir);
  assert.deepEqual(await controlPost(dir, 'start'), { state: 'blocked', reason: 'stop-unconfirmed' });
  const observed = await controlPost(dir, 'status');
  assert.equal(observed.release.state, 'blocked');
  assert.equal(observed.release.reason, 'stop-unconfirmed');
  assert.deepEqual(await controlPost(dir, 'stop'), { state: 'blocked', reason: 'stop-unconfirmed' });
  assert.equal(JSON.parse(await readFile(marker, 'utf8')).token, 'placeholder-prior');
  child.kill('SIGKILL');
});

const fakeSupervisorSource = `import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
export { linuxBootTime, portsFree, validateObservationDirs } from './di-release-supervisor-real.mjs';
import { requestDiagnosticsDrain } from './di-release-supervisor-real.mjs';
import { bootstrapEntryFromEnv } from './di-rotation-startup-bootstrap.mjs';
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const boot = await bootstrapEntryFromEnv();
  if (!boot?.ok) process.exit(1);
  const argv = process.argv.slice(2);
  const value = flag => argv[argv.indexOf(flag) + 1];
  const control = value('--control-dir');
  let config = {};
  try { config = JSON.parse(readFileSync(join(control, 'fake-supervisor.json'), 'utf8')); } catch {}
  const logFile = join(control, 'fake-supervisor-events.log');
  const record = type => appendFileSync(logFile, JSON.stringify({ type }) + '\\n', { mode: 0o600 });
  writeFileSync(join(control, 'fake-supervisor-started'), String(process.pid), { mode: 0o600 });
  process.on('disconnect', () => process.exit(0));
  record('boot');
  const emit = state => {
    record(state);
    process.stdout.write(JSON.stringify({ schemaVersion: 1, mode: 'local-release-supervisor', state,
      sha: config.sha ?? 'a'.repeat(40) }) + '\\n');
  };
  let hupIndex = 0;
  process.on('SIGHUP', () => {
    const events = config.onHup ?? ['rolled-back'];
    const state = events[Math.min(hupIndex++, events.length - 1)];
    if (state) emit(state);
  });
  process.on('SIGTERM', () => {
    record('stop-signal');
    if (config.ignoreTerm) return;
    setTimeout(() => process.exit(config.exitCode ?? 0), config.stopDelay ?? 0);
  });
  if (config.drainOnFile) {
    const watch = setInterval(async () => {
      if (!existsSync(join(control, config.drainOnFile))) return;
      clearInterval(watch);
      record('drain-requested');
      const confirmed = await requestDiagnosticsDrain();
      record(confirmed ? 'drain-confirmed' : 'drain-unconfirmed');
      if (confirmed) emit('running');
    }, 25);
  }
  if (config.afterStartExit) setTimeout(() => process.exit(config.afterStartExit), config.exitDelay ?? 100);
  const emitStart = () => { if (config.startState !== false) emit(config.startState ?? 'running'); };
  if (config.waitForFile) {
    const watch = setInterval(() => {
      if (existsSync(join(control, config.waitForFile))) { clearInterval(watch); emitStart(); }
    }, 25);
  } else if (config.startDelay || config.startState) {
    setTimeout(emitStart, config.startDelay ?? 50);
  }
  setInterval(() => {}, 1000);
}
`;

const fakeOpenCodeSource = `#include <arpa/inet.h>
#include <netinet/in.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <signal.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>
int main(int argc, char **argv) {
  if (argc == 2 && strcmp(argv[1], "--version") == 0) { puts("opencode v2.6.6"); return 0; }
  static const char *pidfile = @OPENCODE_PIDFILE@;
  if (pidfile && pidfile[0]) {
    FILE *pf = fopen(pidfile, "a");
    if (pf) { fprintf(pf, "%d\\n", (int)getpid()); fclose(pf); }
  }
  const char *password = getenv("OPENCODE_SERVER_PASSWORD");
  if (password && strstr(password, "tamper")) { chmod("../di-up-server.json", 0644); }
  if (password && strstr(password, "stubborn")) signal(SIGTERM, SIG_IGN);
  if (password && strstr(password, "silent")) { for (;;) sleep(1); }
  if (password && strstr(password, "vanish")) { sleep(1); return 0; }
  int port = 49166;
  for (int i = 1; i + 1 < argc; i++) if (strcmp(argv[i], "--port") == 0) port = atoi(argv[i + 1]);
  int s = socket(AF_INET, SOCK_STREAM, 0);
  if (s < 0) return 1;
  int one = 1;
  setsockopt(s, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
  struct sockaddr_in a;
  memset(&a, 0, sizeof(a));
  a.sin_family = AF_INET;
  a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  a.sin_port = htons((unsigned short)port);
  if (bind(s, (struct sockaddr *)&a, sizeof(a)) < 0) return 1;
  if (listen(s, 8) < 0) return 1;
  for (;;) {
    int c = accept(s, 0, 0);
    if (c < 0) continue;
    char buf[4096];
    size_t used = 0;
    int complete = 0;
    while (used < sizeof(buf) - 1 && !complete) {
      ssize_t n = read(c, buf + used, sizeof(buf) - 1 - used);
      if (n <= 0) break;
      used += (size_t)n;
      buf[used] = 0;
      if (strstr(buf, "\\r\\n\\r\\n")) complete = 1;
    }
    buf[used] = 0;
    int auth = strstr(buf, "Authorization:") != 0 || strstr(buf, "authorization:") != 0;
    char body[128];
    int len;
    if (auth) len = snprintf(body, sizeof(body), "{\\"version\\":\\"2.6.6\\",\\"pid\\":%d}", (int)getpid());
    else { strcpy(body, "{\\"error\\":\\"auth\\"}"); len = (int)strlen(body); }
    char head[512];
    int h = snprintf(head, sizeof(head),
      "HTTP/1.1 %d %s\\r\\nContent-Type: application/json\\r\\nContent-Length: %d\\r\\nConnection: close\\r\\n\\r\\n",
      auth ? 200 : 401, auth ? "OK" : "Unauthorized", len);
    write(c, head, h);
    write(c, body, len);
    close(c);
  }
}
`;

async function buildFakeOpenCode(f) {
  const source = join(f.base, 'fake-opencode.c');
  const pidfile = join(f.base, 'fake-opencode.pid');
  await writeFile(source, fakeOpenCodeSource.replace('@OPENCODE_PIDFILE@', JSON.stringify(pidfile)), { mode: 0o600 });
  await run('cc', ['-O2', '-o', join(f.bin, 'opencode'), source]);
  await chmod(join(f.bin, 'opencode'), 0o755);
}

async function killPidIfMatches(pid, matches) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return;
  try {
    const exe = await readlink(`/proc/${pid}/exe`).catch(() => '');
    const cmd = await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '');
    if (!matches(exe, cmd)) return;
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  } catch { /* process gone */ }
}

async function killFixtureOpenCode(f) {
  let binary;
  try { binary = realpathSync(join(f.bin, 'opencode')); } catch { return; }
  const pids = new Set();
  try {
    for (const line of (await readFile(join(f.base, 'fake-opencode.pid'), 'utf8')).split(/\s+/)) {
      const pid = Number(line);
      if (Number.isSafeInteger(pid) && pid > 1) pids.add(pid);
    }
  } catch { /* no pid file */ }
  try {
    const identity = JSON.parse(await readFile(join(f.base, 'di-opencode-observer', 'di-up-server.json'), 'utf8'));
    if (Number.isSafeInteger(identity.pid) && identity.pid > 1) pids.add(identity.pid);
  } catch { /* no server identity */ }
  for (const pid of pids) await killPidIfMatches(pid, exe => exe === binary);
}

async function cleanupFixtureProcesses(f) {
  await killFixtureOpenCode(f);
  try {
    const pidText = await readFile(join(f.control, 'fake-supervisor-started'), 'utf8');
    const pid = Number(pidText.trim());
    const script = join(f.repo, '.github', 'scripts', 'di-release-supervisor.mjs');
    await killPidIfMatches(pid, (_exe, cmd) => cmd.includes(script));
  } catch { /* no supervisor started */ }
}

async function controllerFixture(t, { dedicated = false } = {}) {
  const base = await mkdtemp(join(tmpdir(), 'di-up-test-'));
  const repo = join(base, 'repo');
  const bin = join(base, 'bin');
  const control = join(base, 'di-up');
  const home = join(base, 'home');
  for (const dir of [repo, bin, control, home]) await mkdir(dir, { mode: 0o700 });
  await mkdir(join(repo, '.github', 'scripts'), { recursive: true, mode: 0o700 });
  await mkdir(join(repo, 'apps', 'api', 'src', 'delivery'), { recursive: true, mode: 0o700 });
  const scripts = dirname(diUpScript);
  for (const name of readdirSync(scripts).filter(name => name.endsWith('.mjs') && !name.endsWith('.test.mjs') && name !== 'di-release-supervisor.mjs')) {
    copyFileSync(join(scripts, name), join(repo, '.github', 'scripts', name));
  }
  copyFileSync(join(scripts, 'di-release-supervisor.mjs'), join(repo, '.github', 'scripts', 'di-release-supervisor-real.mjs'));
  writeFileSync(join(repo, '.github', 'scripts', 'di-release-supervisor.mjs'), fakeSupervisorSource, { mode: 0o600 });
  copyFileSync(join(scripts, '..', '..', 'apps', 'api', 'src', 'delivery', 'directory-lock.js'),
    join(repo, 'apps', 'api', 'src', 'delivery', 'directory-lock.js'));
  copyFileSync(join(scripts, '..', '..', 'apps', 'api', 'src', 'delivery', 'diagnostic-epoch-pointer-core.js'),
    join(repo, 'apps', 'api', 'src', 'delivery', 'diagnostic-epoch-pointer-core.js'));
  copyFileSync(join(scripts, '..', '..', 'apps', 'api', 'src', 'delivery', 'relay-limits.js'),
    join(repo, 'apps', 'api', 'src', 'delivery', 'relay-limits.js'));
  copyFileSync(join(scripts, '..', '..', 'apps', 'api', 'src', 'delivery', 'opencode-contract.js'),
    join(repo, 'apps', 'api', 'src', 'delivery', 'opencode-contract.js'));
  writeFileSync(join(bin, 'pnpm'), '#!/bin/sh\nif [ "$1" = "--version" ]; then printf "10.28.0\\n"; exit 0; fi\nexit 1\n', { mode: 0o755 });
  await provisionAnchor(base);
  const paths = {
    control, socket: join(control, 'control.sock'), anchor: join(base, 'di-rotation-anchor'),
    release: join(base, 'di-releases'), localRelease: join(base, 'di-releases-local'),
    diagnostics: join(base, 'di-diagnostics'), history: join(base, 'di-relay-history'),
    registry: join(base, 'di-agent-registry'), relay: join(base, 'di-relay'),
    relayConfig: join(base, 'di-relay', 'relay.json'),
    releaseConfig: join(base, 'di-release-control', 'release.json')
  };
  for (const dir of [paths.release, paths.localRelease, paths.diagnostics, paths.history, paths.registry, paths.relay, dirname(paths.releaseConfig)]) {
    await mkdir(dir, { mode: 0o700 });
  }
  writeFileSync(paths.releaseConfig, JSON.stringify({
    schemaVersion: 1, repository: 'example/di', repositoryId: '1234',
    origin: 'https://github.com/example/di.git', branch: 'develop', workflowId: '5678'
  }), { mode: 0o600 });
  const settings = {};
  if (!dedicated) settings.observerSource = 'shared';
  writeFileSync(join(control, 'settings.json'), JSON.stringify(settings), { mode: 0o600 });
  if (dedicated) {
    const opencode = join(base, 'di-opencode-observer');
    await mkdir(opencode, { mode: 0o700 });
    await writeFile(join(opencode, 'password'), 'fixture-password\n', { mode: 0o600 });
  }
  const env = {
    HOME: home, PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`
  };
  const configureSupervisor = async config => {
    await writeFile(join(control, 'fake-supervisor.json'), JSON.stringify(config), { mode: 0o600 });
  };
  const fixture = { base, repo, bin, control, home, paths, env, configureSupervisor };
  t.after(async () => {
    await cleanupFixtureProcesses(fixture);
    await rm(base, { recursive: true, force: true });
  });
  return fixture;
}

test('copied controller fixture imports the real optional quota observation validator', async t => {
  const f=await controllerFixture(t);
  const scripts=join(f.repo,'.github','scripts');
  const real=await import(pathToFileURL(join(scripts,'di-release-supervisor-real.mjs')).href);
  const fixture=await import(pathToFileURL(join(scripts,'di-release-supervisor.mjs')).href);
  assert.equal(fixture.validateObservationDirs,real.validateObservationDirs);
  const copied=await import(pathToFileURL(join(scripts,'di-up.mjs')).href);
  const quota=join(f.base,'private-quota-cache');await mkdir(quota,{mode:0o700});
  assert.equal(copied.optionalQuotaCacheDir({},f.paths,f.paths.release,f.repo),null);
  assert.equal(copied.optionalQuotaCacheDir({quotaCacheDir:quota},f.paths,f.paths.release,f.repo),quota);
  assert.equal(copied.optionalQuotaCacheDir({quotaCacheDir:f.paths.history},f.paths,f.paths.release,f.repo),null);
});

for (const version of [2, 3]) test(`di-up owns a lease-bound V${version} worker through HTTP readiness, drain, update and restart`, { timeout: 75000 }, async t => {
  const f = await controllerFixture(t);
  const pinnedPnpm = join(f.bin, 'explicit-pnpm');
  await writeFile(pinnedPnpm, '#!/bin/sh\n[ "$COREPACK_ENABLE_NETWORK" = 0 ] && printf "10.28.0\\n"\n', { mode: 0o700 });
  await writeFile(join(f.bin, 'pnpm'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await writeFile(join(f.control, 'settings.json'), JSON.stringify({ observerSource: 'shared', pnpmPath: pinnedPnpm }), { mode: 0o600 });
  const sockets = [createServer(), createServer()];
  await Promise.all(sockets.map(socket => new Promise(resolve => socket.listen(0, '127.0.0.1', resolve))));
  const ports = { 3000: sockets[0].address().port, 4200: sockets[1].address().port };
  await Promise.all(sockets.map(socket => new Promise(resolve => socket.close(resolve))));
  const remapPorts = async file => writeFile(file, (await readFile(file, 'utf8')).replace(/\b(?:3000|4200)\b/g, port => ports[port]));
  const sha = 'a'.repeat(40);
  await f.configureSupervisor({ startState: 'running', onHup: ['up-to-date'], drainOnFile: 'drain-request', sha });
  const workerRepo = join(f.paths.release, `release-${sha}`, 'repo');
  const workerScripts = join(workerRepo, '.github/scripts');
  const sourceScripts = dirname(diUpScript);
  const sourceApi = join(sourceScripts, '../../apps/api');
  await mkdir(join(workerRepo, 'apps/api'), { mode: 0o700, recursive: true });
  await mkdir(workerScripts, { mode: 0o700, recursive: true });
  await symlink(join(sourceApi, 'src'), join(workerRepo, 'apps/api/src'));
  await symlink(join(sourceApi, 'node_modules'), join(workerRepo, 'apps/api/node_modules'));
  for (const name of readdirSync(sourceScripts).filter(name => name.endsWith('.mjs') && !name.endsWith('.test.mjs'))) {
    copyFileSync(join(sourceScripts, name), join(workerScripts, name));
  }
  await remapPorts(join(workerScripts, 'di-doctor.mjs'));
  const binding = {
    schemaVersion: 1, mailboxId: 'MAILBOX-TEST', sessionId: 'SESSION-TEST', taskId: 'TASK-TEST', runId: 'RUN-TEST',
    attempt: 1, repositoryId: '101', pullRequestNumber: 2, dotPrincipalId: '11', agentPrincipalId: '22'
  };
  const github = {
    schemaVersion: 1, repository: 'fixture/private-mailbox', appId: '55', appSlug: 'fixture-agent', installationId: '77', binding
  };
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privateKeyPath = join(f.paths.relay, 'fixture.pem');
  await writeFile(privateKeyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  await writeFile(f.paths.relayConfig, JSON.stringify({ github, privateKeyPath }), { mode: 0o600 });
  if (version === 3) {
    const source = { instanceId: 'INSTANCE-DEMO', adapter: 'opencode', version: '2.6.6', mode: 'external' };
    const selection = { instanceId: source.instanceId, sessions: [{ openCodeSessionId: 'ses_example', agentId: 'AGENT-DEMO', binding: null }] };
    await writeFile(join(f.paths.registry, 'registry.json'), JSON.stringify({ schemaVersion: 1, sources: [source] }), { mode: 0o600 });
    await writeFile(join(f.paths.registry, 'opencode-observer.json'), JSON.stringify(selection), { mode: 0o600 });
    const preview = await promisify(execFile)(process.execPath, ['--import', 'tsx', join(workerScripts, 'di-diagnostic-relay.mjs'),
      '--config', f.paths.relayConfig, '--state-dir', f.paths.diagnostics, '--agent-observation-dir', f.paths.registry,
      '--agent-observation-base-ref', 'relay/base', '--agent-observation-head-ref', 'relay/head', '--preview-agent-observation'],
    { cwd: join(workerRepo, 'apps/api') });
    await writeFile(join(f.control, 'settings.json'), JSON.stringify({
      observerSource: 'shared', pnpmPath: pinnedPnpm, agentObservation: JSON.parse(preview.stdout).agentObservation
    }), { mode: 0o600 });
  }
  const createdAt = new Date(Date.now() - 1000).toISOString();
  const body = JSON.stringify({
    schemaVersion: version, mailboxId: binding.mailboxId, sessionId: binding.sessionId, taskId: binding.taskId, runId: binding.runId,
    attempt: 1, ...(version === 2 ? { kind: 'diagnostic-request', request: 'di-health' } :
      { kind: 'agent-observation-request', request: 'di-agent-observations' }), messageId: 'MSG-FIXTURE-DIAG',
    sender: 'dot', receiver: 'agent', createdAt, expiresAt: new Date(Date.now() + 600000).toISOString()
  });
  const comments = [{ id: 1, user: { id: 11 }, created_at: createdAt, updated_at: createdAt, body }];
  const repo = { id: 101, private: true, visibility: 'private', full_name: github.repository };
  const prefix = '/repos/' + github.repository;
  const commentsPath = prefix + '/issues/2/comments';
  let tokenRequests = 0;
  let firstApp = null;
  let holdApp = true;
  const json = (res, value) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
  const respondApp = res => json(res, { id: 55, slug: github.appSlug });
  const server = createHttpServer(async (req, res) => {
    const path = req.url.split('?')[0];
    if (path === '/app') {
      if (holdApp) firstApp = res;
      else respondApp(res);
    } else if (path === '/app/installations/77/access_tokens') {
      tokenRequests++;
      json(res, { token: ['synthetic', 'fixture'].join('-'), expires_at: new Date(Date.now() + 3600000).toISOString(), permissions: { pull_requests: 'write' } });
    } else if (path === '/installation/repositories') json(res, { total_count: 1, repositories: [repo] });
    else if (path === '/users/fixture-agent%5Bbot%5D') json(res, { id: 22, type: 'Bot', login: 'fixture-agent[bot]' });
    else if (path === prefix) json(res, repo);
    else if (path === prefix + '/pulls/2') json(res, {
      number: 2, state: 'open', merged: false, draft: true, comments: comments.length,
      base: { repo, ref: 'relay/base' }, head: { repo, ref: 'relay/head' }
    });
    else if (path === commentsPath && req.method === 'GET') json(res, comments);
    else if (path === commentsPath && req.method === 'POST') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const at = new Date().toISOString();
      const row = { id: comments.length + 1, user: { id: 22 }, created_at: at, updated_at: at, body: JSON.parse(Buffer.concat(chunks)).body };
      comments.push(row);
      json(res, row);
    } else res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  await writeFile(join(workerScripts, 'fixture-http.mjs'), `const originalFetch=globalThis.fetch;
globalThis.fetch=(url,init)=>{
  if(url.origin!=='https://api.github.com')throw new Error('unexpected provider');
  return originalFetch(new URL(url.pathname+url.search,'http://127.0.0.1:${server.address().port}'),init);
};\n`);
  const worker = join(workerScripts, 'di-diagnostic-relay.mjs');
  await writeFile(worker, "import './fixture-http.mjs';\n" + await readFile(worker, 'utf8'));

  const script = join(f.repo, '.github/scripts/di-up.mjs');
  await remapPorts(script);
  await remapPorts(join(dirname(script), 'di-doctor.mjs'));
  const getDiagnostics = async () => (await controlPost(f.base, 'status')).diagnostics;
  const waitReady = async expected => assert.equal(await waitFor(async () =>
    tokenRequests === expected && (await getDiagnostics()).ready === true, 12000), true);
  const journal = join(f.paths.diagnostics, 'di-relay-diagnostic-journal.json');
  const events = async () => (await readFile(join(f.control, 'events.log'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const controller = await spawnController(t, f.base, { script, env: f.env });
  assert.equal((await controlPost(f.base, 'start')).reason, 'reconciling');
  assert.equal(await waitFor(() => firstApp !== null, 12000), true);
  assert.deepEqual(await getDiagnostics(), {
    state: 'degraded', reason: 'diagnostic-mailbox-unverified', running: true, ready: false, supervisorLinked: true, sha
  });
  await assert.rejects(readFile(journal), { code: 'ENOENT' });
  assert.equal(probeDiUpRotationGuard(f.paths, {}).reason, 'rotation-state-busy');
  assert.equal((await controlPost(f.base, 'start')).reason, 'already-running');
  holdApp = false;
  respondApp(firstApp);
  await waitReady(1);
  assert.deepEqual(await getDiagnostics(), {
    state: 'healthy', reason: 'diagnostic-mailbox-checked', remaining: 100,
    running: true, ready: true, supervisorLinked: true, sha
  });
  const cli = await promisify(execFile)(process.execPath, [script, 'status'], {
    env: { ...process.env, ...f.env, XDG_STATE_HOME: f.base }
  }).catch(error => {
    assert([1, 2].includes(error.code));
    return error;
  });
  assert.equal(JSON.parse(cli.stdout).diagnostics.ready, true);
  if (version === 3) assert.equal(JSON.parse(cli.stdout).agentObservation.reason, 'agent-observation-grant-authenticated');
  assert.equal(await waitFor(async () => (await events()).some(row => row.component === 'diagnostics' && row.event === 'posted')), true);
  assert.equal(comments.length, 2);
  const delivered = JSON.parse(comments[1].body);
  assert.equal(delivered.schemaVersion, version);
  assert.equal(delivered.kind, version === 2 ? 'diagnostic-result' : 'agent-observation-result');
  assert.equal(delivered.replyTo, 'MSG-FIXTURE-DIAG');
  const reserved = await readFile(journal, 'utf8');
  assert.equal(JSON.parse(reserved).posts, 1);
  assert.equal(JSON.parse(reserved).requests[0].id, delivered.replyTo);

  await writeFile(join(f.control, 'drain-request'), '', { mode: 0o600 });
  await waitReady(2);
  assert.match(await readFile(join(f.control, 'fake-supervisor-events.log'), 'utf8'), /"type":"drain-confirmed"/);
  assert.equal((await controlPost(f.base, 'update')).reason, 'reconciling');
  await waitReady(3);
  assert.equal((await controlPost(f.base, 'stop')).state, 'healthy');
  assert.equal(await waitChildExit(controller), true);
  assert.equal(probeDiUpRotationGuard(f.paths, {}).state, 'clear');
  assert.equal(await readFile(journal, 'utf8'), reserved);

  await unlink(join(f.control, 'drain-request'));
  const restarted = await spawnController(t, f.base, { script, env: f.env });
  assert.equal((await controlPost(f.base, 'start')).reason, 'reconciling');
  await waitReady(4);
  assert.equal(comments.length, 2);
  assert.equal(await readFile(journal, 'utf8'), reserved);
  const marker = join(f.control, 'di-relay-diagnostic-retired.json');
  await writeFile(marker, '{}', { mode: 0o600 });
  assert.equal((await controlPost(f.base, 'update')).reason, 'rotation-startup-guard');
  assert.equal((await getDiagnostics()).ready, false);
  assert.equal((await getDiagnostics()).reason, 'rotation-startup-guard');
  assert.equal((await controlPost(f.base, 'stop')).state, 'healthy');
  assert.equal(await waitChildExit(restarted), true);
  assert.equal(probeDiUpRotationGuard(f.paths, {}).reason, 'rotation-retired');
  assert.equal(await readFile(marker, 'utf8'), '{}');
});

test('real controller holds exclusion through supervisor handoff/rollback and reports stop uncertainty', async t => {
  if (!await portsFree([3000, 4200, 49166])) return t.skip('requires unused DI ports');
  const f = await controllerFixture(t);
  await f.configureSupervisor({ startDelay: 80, startState: 'running', onHup: ['rolled-back'], sha: 'a'.repeat(40), exitCode: 0 });
  const script = join(f.repo, '.github', 'scripts', 'di-up.mjs');
  const child = await spawnController(t, f.base, { script, env: f.env });
  const started = await controlPost(f.base, 'start');
  assert.equal(started.state, 'degraded');
  assert.equal(started.reason, 'reconciling');
  assert.equal(await waitFor(async () => {
    const value = await controlPost(f.base, 'status');
    return value.release.reason === 'rolled-back' || value.release.reason === 'running';
  }), true);
  assert.equal(probeDiUpRotationGuard(f.paths, {}).reason, 'rotation-state-busy');
  assert.equal(await waitFor(async () => {
    const value = await controlPost(f.base, 'status');
    return value.release.reason === 'rolled-back' && value.release.state === 'degraded';
  }), true);
  assert.equal(probeDiUpRotationGuard(f.paths, {}).reason, 'rotation-state-busy');
  const stopped = await controlPost(f.base, 'stop');
  assert.equal(stopped.state, 'healthy');
  await waitChildExit(child);
  assert.equal(probeDiUpRotationGuard(f.paths, {}).state, 'clear');

  const g = await controllerFixture(t);
  await g.configureSupervisor({ startDelay: 50, startState: 'running', exitCode: 1 });
  await writeFile(join(g.control, 'fake-supervisor-events.log'), '', { mode: 0o600 });
  const script2 = join(g.repo, '.github', 'scripts', 'di-up.mjs');
  const child2 = await spawnController(t, g.base, { script: script2, env: g.env });
  assert.equal((await controlPost(g.base, 'start')).state, 'degraded');
  assert.equal(await waitFor(async () => {
    try { return (await readFile(join(g.control, 'fake-supervisor-events.log'), 'utf8')).includes('"type":"running"'); }
    catch { return false; }
  }), true);
  const uncertain = await controlPost(g.base, 'stop');
  assert.deepEqual(uncertain, { state: 'blocked', reason: 'stop-unconfirmed' });
  const marker = JSON.parse(await readFile(join(g.control, 'stop-unconfirmed.json'), 'utf8'));
  assert.equal(marker.component, 'supervisor');
  assert.deepEqual(await controlPost(g.base, 'start'), { state: 'blocked', reason: 'stop-unconfirmed' });
  child2.kill('SIGKILL');
});

test('real controller busy lease blocks start without spawning supervisor', async t => {
  if (!await portsFree([3000, 4200, 49166])) return t.skip('requires unused DI ports');
  const f = await controllerFixture(t);
  await f.configureSupervisor({ startDelay: 20, startState: 'running' });
  const gate = beginRotationStartupGuard({
    stateDir: f.paths.release, diagnosticDir: f.paths.diagnostics,
    controlDir: f.paths.control, relayConfig: f.paths.relayConfig, rotationAnchor: f.paths.anchor
  });
  assert.equal(gate.decision.state, 'clear');
  try {
    const script = join(f.repo, '.github', 'scripts', 'di-up.mjs');
    const child = await spawnController(t, f.base, { script, env: f.env });
    const blocked = await controlPost(f.base, 'start');
    assert.deepEqual(blocked, { state: 'blocked', reason: 'rotation-startup-guard' });
    await assert.rejects(stat(join(f.control, 'fake-supervisor-started')), { code: 'ENOENT' });
    assert.equal(gate.assertCurrent(), true);
    assert.equal(gate.recheck().state, 'clear');
    child.kill('SIGKILL');
  } finally { gate.release(); }
});

test('real controller provisional OpenCode health deadline runs from creation without readiness and late running keeps healthy process', async t => {
  if (!await portsFree([3000, 4200, 49166])) return t.skip('requires unused DI ports');
  let compiled = true;
  try { await run('cc', ['--version']); } catch { compiled = false; }
  if (!compiled) return t.skip('requires C compiler for private fake OpenCode fixture');

  const foreign = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  t.after(() => { if (foreign.exitCode === null && foreign.signalCode === null) foreign.kill('SIGKILL'); });

  const f = await controllerFixture(t, { dedicated: true });
  await buildFakeOpenCode(f);
  t.after(() => killFixtureOpenCode(f));
  await f.configureSupervisor({ startDelay: 15500, startState: 'running', exitCode: 0 });
  const script = join(f.repo, '.github', 'scripts', 'di-up.mjs');
  const child = await spawnController(t, f.base, { script, env: f.env });
  assert.equal((await controlPost(f.base, 'start')).state, 'degraded');
  assert.equal(await waitFor(async () => {
    const value = await controlPost(f.base, 'status');
    return value.opencode.reason === 'opencode-provisional-ready';
  }, 5000), true, 'health validation runs without waiting for supervisor readiness');
  assert.equal(await portsFree([49166]), false);
  assert.equal(await waitFor(async () => {
    const value = await controlPost(f.base, 'status');
    return value.opencode.state === 'healthy' && value.opencode.reason === 'authenticated-loopback';
  }, 20000), true, 'late running consolidates healthy provisional OpenCode instead of killing it');
  assert.equal(await portsFree([49166]), false, 'late readiness must not kill healthy provisional OpenCode');
  assert.equal(foreign.exitCode, null, 'foreign process untouched');
  await assert.rejects(stat(join(f.control, 'stop-unconfirmed.json')), { code: 'ENOENT' });
  assert.equal((await controlPost(f.base, 'stop')).state, 'healthy');
  await waitChildExit(child);
  await killFixtureOpenCode(f);
  assert.equal(await waitFor(async () => (await portsFree([49166])) === true), true);

  const g = await controllerFixture(t, { dedicated: true });
  await buildFakeOpenCode(g);
  t.after(() => killFixtureOpenCode(g));
  await writeFile(join(g.base, 'di-opencode-observer', 'password'), 'fixture-silent\n', { mode: 0o600 });
  await g.configureSupervisor({ startState: false, exitCode: 0 });
  const script2 = join(g.repo, '.github', 'scripts', 'di-up.mjs');
  const child2 = await spawnController(t, g.base, { script: script2, env: g.env });
  assert.equal((await controlPost(g.base, 'start')).state, 'degraded');
  assert.equal(await waitFor(async () => {
    const value = await controlPost(g.base, 'status');
    return value.opencode.reason === 'opencode-health-unverified';
  }, 20000), true, 'deadline timer fires without any supervisor readiness event');
  assert.equal(await portsFree([49166]), true, 'unhealthy provisional OpenCode cleaned by creation deadline');
  assert.equal(foreign.exitCode, null, 'foreign process untouched');
  await assert.rejects(stat(join(g.control, 'stop-unconfirmed.json')), { code: 'ENOENT' });
  assert.equal((await controlPost(g.base, 'stop')).state, 'healthy');
  await waitChildExit(child2);

  const v = await controllerFixture(t, { dedicated: true });
  await buildFakeOpenCode(v);
  await writeFile(join(v.base, 'di-opencode-observer', 'password'), 'fixture-vanish\n', { mode: 0o600 });
  await v.configureSupervisor({ startState: false, exitCode: 0 });
  const scriptV = join(v.repo, '.github', 'scripts', 'di-up.mjs');
  const childV = await spawnController(t, v.base, { script: scriptV, env: v.env });
  assert.equal((await controlPost(v.base, 'start')).state, 'degraded');
  assert.equal(await waitFor(async () => {
    const value = await controlPost(v.base, 'status');
    return value.opencode.reason === 'opencode-health-unverified';
  }, 5000), true, 'provisional death before readiness is treated as absent, not stop-unconfirmed');
  assert.equal(await portsFree([49166]), true);
  await assert.rejects(stat(join(v.control, 'stop-unconfirmed.json')), { code: 'ENOENT' });
  assert.equal((await controlPost(v.base, 'stop')).state, 'healthy');
  await waitChildExit(childV);

  const h = await controllerFixture(t, { dedicated: true });
  await buildFakeOpenCode(h);
  await h.configureSupervisor({ startState: false, afterStartExit: 1, exitDelay: 150, exitCode: 0 });
  const script3 = join(h.repo, '.github', 'scripts', 'di-up.mjs');
  const child3 = await spawnController(t, h.base, { script: script3, env: h.env });
  assert.equal((await controlPost(h.base, 'start')).state, 'degraded');
  assert.equal(await waitFor(async () => (await portsFree([49166])) === true, 5000), true);
  assert.equal(foreign.exitCode, null, 'foreign process untouched by provisional cleanup');
  await assert.rejects(stat(join(h.control, 'stop-unconfirmed.json')), { code: 'ENOENT' });
  assert.equal((await controlPost(h.base, 'stop')).state, 'healthy');
  await waitChildExit(child3);
});


test('real controller does not consolidate provisional OpenCode if lease identity fails before readiness handoff', async t => {
  if (!await portsFree([3000, 4200, 49166])) return t.skip('requires unused DI ports');
  let compiled = true;
  try { await run('cc', ['--version']); } catch { compiled = false; }
  if (!compiled) return t.skip('requires C compiler for private fake OpenCode fixture');
  const f = await controllerFixture(t, { dedicated: true });
  await buildFakeOpenCode(f);
  await f.configureSupervisor({ waitForFile: 'trigger-running', startState: 'running', sha: 'b'.repeat(40), exitCode: 0 });
  const script = join(f.repo, '.github', 'scripts', 'di-up.mjs');
  const child = await spawnController(t, f.base, { script, env: f.env });
  assert.equal((await controlPost(f.base, 'start')).state, 'degraded');
  assert.equal(await waitFor(async () => {
    const value = await controlPost(f.base, 'status');
    return value.opencode.reason === 'opencode-provisional-ready';
  }), true);
  assert.equal(await portsFree([49166]), false);
  const moved = `${f.paths.diagnostics}-moved`;
  await (await import('node:fs/promises')).rename(f.paths.diagnostics, moved);
  await mkdir(f.paths.diagnostics, { mode: 0o700 });
  await writeFile(join(f.control, 'trigger-running'), '', { mode: 0o600 });
  assert.equal(await waitFor(async () => {
    const value = await controlPost(f.base, 'status');
    return value.opencode.reason === 'rotation-startup-guard';
  }, 5000), true);
  assert.equal(await portsFree([49166]), true, 'provisional OpenCode cleaned instead of consolidated');
  await assert.rejects(stat(join(f.control, 'stop-unconfirmed.json')), { code: 'ENOENT' });
  await controlPost(f.base, 'stop').catch(() => {});
  await waitChildExit(child);
});


test('real controller stop during initial staging is confirmed and slow shutdown keeps success', async t => {
  if (!await portsFree([3000, 4200, 49166])) return t.skip('requires unused DI ports');
  const f = await controllerFixture(t);
  await f.configureSupervisor({ startState: false, stopDelay: 250, exitCode: 0 });
  const script = join(f.repo, '.github', 'scripts', 'di-up.mjs');
  const child = await spawnController(t, f.base, { script, env: f.env });
  assert.equal((await controlPost(f.base, 'start')).state, 'degraded');
  const stopped = await controlPost(f.base, 'stop');
  assert.equal(stopped.state, 'healthy');
  await assert.rejects(stat(join(f.control, 'stop-unconfirmed.json')), { code: 'ENOENT' });
  await waitChildExit(child);
});

test('real controller refuses grant removal while supervisor is alive and validates same grant state on restart', async t => {
  if (!await portsFree([3000, 4200, 49166])) return t.skip('requires unused DI ports');
  const f = await controllerFixture(t);
  const state = openAgentObservationState(f.paths.diagnostics);
  const grant = {
    baseRef: 'develop', headRef: 'relay/private',
    grantId: '22222222-2222-4222-8222-222222222222',
    grantDigest: 'b'.repeat(64), stateDigest: state.stateDigest
  };
  const settingsFile = join(f.control, 'settings.json');
  await writeFile(settingsFile, JSON.stringify({ observerSource: 'shared', agentObservation: grant }), { mode: 0o600 });
  await f.configureSupervisor({ startDelay: 30, startState: 'running', exitCode: 0 });
  const script = join(f.repo, '.github', 'scripts', 'di-up.mjs');
  const child = await spawnController(t, f.base, { script, env: f.env });
  assert.equal((await controlPost(f.base, 'start')).state, 'degraded');
  assert.equal(await waitFor(async () => {
    try { return (await readFile(join(f.control, 'fake-supervisor-events.log'), 'utf8')).includes('"type":"running"'); }
    catch { return false; }
  }), true);
  assert.deepEqual(JSON.parse(await readFile(join(f.control, 'agent-observation-grant.json'), 'utf8')).agentObservation, grant);
  await writeFile(settingsFile, JSON.stringify({ observerSource: 'shared' }), { mode: 0o600 });
  assert.deepEqual(await controlPost(f.base, 'update'),
    { state: 'blocked', reason: 'agent-observation-revocation-requires-stop' });
  await assert.rejects(stat(join(f.paths.diagnostics, `di-agent-observation-revoked-${grant.grantId}`)), { code: 'ENOENT' });
  assert.equal((await controlPost(f.base, 'stop')).state, 'healthy');
  await waitChildExit(child);

  const child2 = await spawnController(t, f.base, { script, env: f.env });
  assert.equal((await controlPost(f.base, 'start')).state, 'degraded');
  const marker = join(f.paths.diagnostics, `di-agent-observation-revoked-${grant.grantId}`);
  assert.equal((await stat(marker)).mode & 0o777, 0o600);
  assert.equal(JSON.parse(await readFile(join(f.control, 'agent-observation-grant.json'), 'utf8')).agentObservation, null);
  assert.equal((await controlPost(f.base, 'stop')).state, 'healthy');
  await waitChildExit(child2);

  const g = await controllerFixture(t);
  const gState = openAgentObservationState(g.paths.diagnostics);
  const sameGrant = { ...grant, stateDigest: gState.stateDigest };
  const gSettings = join(g.control, 'settings.json');
  await writeFile(gSettings, JSON.stringify({ observerSource: 'shared', agentObservation: sameGrant }), { mode: 0o600 });
  await g.configureSupervisor({ startDelay: 20, startState: 'running', exitCode: 0 });
  const script2 = join(g.repo, '.github', 'scripts', 'di-up.mjs');
  const first = await spawnController(t, g.base, { script: script2, env: g.env });
  assert.equal((await controlPost(g.base, 'start')).state, 'degraded');
  assert.equal(await waitFor(async () => (await controlPost(g.base, 'status')).agentObservation.reason === 'agent-observation-awaiting-proof'), true);
  assert.equal((await controlPost(g.base, 'stop')).state, 'healthy');
  await waitChildExit(first);

  await writeFile(join(g.control, 'fake-supervisor-events.log'), '', { mode: 0o600 });
  await stat(join(g.control, 'fake-supervisor-started')).then(() => unlink(join(g.control, 'fake-supervisor-started'))).catch(() => {});
  const second = await spawnController(t, g.base, { script: script2, env: g.env });
  assert.equal((await controlPost(g.base, 'start')).state, 'degraded');
  assert.equal(await waitFor(async () => (await controlPost(g.base, 'status')).agentObservation.reason === 'agent-observation-awaiting-proof'), true);
  assert.equal((await controlPost(g.base, 'stop')).state, 'healthy');
  await waitChildExit(second);

  await stat(join(g.control, 'fake-supervisor-started')).then(() => unlink(join(g.control, 'fake-supervisor-started'))).catch(() => {});
  const moved = `${g.paths.diagnostics}-old`;
  await (await import('node:fs/promises')).rename(g.paths.diagnostics, moved);
  await mkdir(g.paths.diagnostics, { mode: 0o700 });
  const third = await spawnController(t, g.base, { script: script2, env: g.env });
  assert.deepEqual(await controlPost(g.base, 'start'), { state: 'blocked', reason: 'agent-observation-revoked' });
  await assert.rejects(stat(join(g.control, 'fake-supervisor-started')), { code: 'ENOENT' });
  third.kill('SIGKILL');
});

test('real controller stop write failure keeps in-memory stop block and unwritable control storage blocks start', async t => {
  if (!await portsFree([3000, 4200, 49166])) return t.skip('requires unused DI ports');
  const f = await controllerFixture(t);
  await f.configureSupervisor({ startDelay: 30, startState: 'running', exitCode: 1 });
  const script = join(f.repo, '.github', 'scripts', 'di-up.mjs');
  const child = await spawnController(t, f.base, { script, env: f.env });
  assert.equal((await controlPost(f.base, 'start')).state, 'degraded');
  assert.equal(await waitFor(async () => {
    try { return (await readFile(join(f.control, 'fake-supervisor-events.log'), 'utf8')).includes('"type":"running"'); }
    catch { return false; }
  }), true);
  const markerPath = join(f.control, 'stop-unconfirmed.json');
  await mkdir(markerPath, { mode: 0o700 });
  assert.deepEqual(await controlPost(f.base, 'stop'), { state: 'blocked', reason: 'stop-unconfirmed' });
  await rm(markerPath, { recursive: true, force: true });
  assert.deepEqual(await controlPost(f.base, 'start'), { state: 'blocked', reason: 'stop-unconfirmed' });
  const observed = await controlPost(f.base, 'status');
  assert.equal(observed.release.reason, 'stop-unconfirmed');
  // Explicit operator reconciliation: marker removed, all owned handles closed and ports free.
  assert.equal((await controlPost(f.base, 'stop')).state, 'healthy');
  await waitChildExit(child);

  const g = await controllerFixture(t);
  await g.configureSupervisor({ startDelay: 20, startState: 'running', exitCode: 0 });
  const script2 = join(g.repo, '.github', 'scripts', 'di-up.mjs');
  const child2 = await spawnController(t, g.base, { script: script2, env: g.env });
  await chmod(g.control, 0o500);
  try {
    assert.deepEqual(await controlPost(g.base, 'start'), { state: 'blocked', reason: 'control-state-unavailable' });
    await assert.rejects(stat(join(g.control, 'fake-supervisor-started')), { code: 'ENOENT' });
  } finally { await chmod(g.control, 0o700); }
  child2.kill('SIGKILL');
});

test('real controller revalidates provisional OpenCode health before late readiness consolidation', async t => {
  if (!await portsFree([3000, 4200, 49166])) return t.skip('requires unused DI ports');
  let compiled = true;
  try { await run('cc', ['--version']); } catch { compiled = false; }
  if (!compiled) return t.skip('requires C compiler for private fake OpenCode fixture');
  const f = await controllerFixture(t, { dedicated: true });
  await buildFakeOpenCode(f);
  t.after(() => killFixtureOpenCode(f));
  await f.configureSupervisor({ waitForFile: 'trigger-running', startState: 'running', exitCode: 0 });
  const script = join(f.repo, '.github', 'scripts', 'di-up.mjs');
  const child = await spawnController(t, f.base, { script, env: f.env });
  assert.equal((await controlPost(f.base, 'start')).state, 'degraded');
  assert.equal(await waitFor(async () => (await controlPost(f.base, 'status')).opencode.reason === 'opencode-provisional-ready'), true);
  assert.equal(await portsFree([49166]), false);
  await killFixtureOpenCode(f);
  assert.equal(await waitFor(async () => (await portsFree([49166])) === true), true);
  await writeFile(join(f.control, 'trigger-running'), '', { mode: 0o600 });
  assert.equal(await waitFor(async () => {
    const value = await controlPost(f.base, 'status');
    return value.opencode.reason === 'opencode-health-unverified';
  }, 5000), true, 'dead cached-ready OpenCode is not consolidated at late readiness');
  assert.equal(await portsFree([49166]), true);
  await assert.rejects(stat(join(f.control, 'stop-unconfirmed.json')), { code: 'ENOENT' });
  assert.equal((await controlPost(f.base, 'stop')).state, 'healthy');
  await waitChildExit(child);
});

test('real controller accumulated slow stop succeeds under real controlRequest timeout with stop-unconfirmed', async t => {
  if (!await portsFree([3000, 4200, 49166])) return t.skip('requires unused DI ports');
  let compiled = true;
  try { await run('cc', ['--version']); } catch { compiled = false; }
  if (!compiled) return t.skip('requires C compiler for private fake OpenCode fixture');
  const f = await controllerFixture(t, { dedicated: true });
  await buildFakeOpenCode(f);
  t.after(() => killFixtureOpenCode(f));
  await writeFile(join(f.base, 'di-opencode-observer', 'password'), 'fixture-stubborn\n', { mode: 0o600 });
  await f.configureSupervisor({ startState: false, ignoreTerm: true, exitCode: 0 });
  const script = join(f.repo, '.github', 'scripts', 'di-up.mjs');
  const child = await spawnController(t, f.base, { script, env: f.env });
  assert.equal((await controlPost(f.base, 'start')).state, 'degraded');
  assert.equal(await waitFor(async () => (await controlPost(f.base, 'status')).opencode.reason === 'opencode-provisional-ready'), true);
  const started = Date.now();
  const stopped = spawnSync(process.execPath, [script, 'stop'], {
    env: { ...process.env, ...f.env, XDG_STATE_HOME: f.base }, encoding: 'utf8', timeout: 75000
  });
  const elapsed = Date.now() - started;
  assert.equal(stopped.status, 1);
  const result = JSON.parse(stopped.stdout.trim().split('\n').at(-1));
  assert.deepEqual(result, { state: 'blocked', reason: 'stop-unconfirmed' });
  assert.equal(elapsed >= 35000 && elapsed < 70000, true, `accumulated stop elapsed ${elapsed}ms`);
  const marker = JSON.parse(await readFile(join(f.control, 'stop-unconfirmed.json'), 'utf8'));
  assert.equal(marker.component, 'opencode');
  assert.deepEqual(await controlPost(f.base, 'start'), { state: 'blocked', reason: 'stop-unconfirmed' });
  child.kill('SIGKILL');
});

test('real controller reconciles supervisor stop uncertainty with retained dedicated OpenCode in one stop', async t => {
  if (!await portsFree([3000, 4200, 49166])) return t.skip('requires unused DI ports');
  let compiled = true;
  try { await run('cc', ['--version']); } catch { compiled = false; }
  if (!compiled) return t.skip('requires C compiler for private fake OpenCode fixture');
  const f = await controllerFixture(t, { dedicated: true });
  await buildFakeOpenCode(f);
  t.after(() => killFixtureOpenCode(f));
  await f.configureSupervisor({ startDelay: 20, startState: 'running', exitCode: 1 });
  const script = join(f.repo, '.github', 'scripts', 'di-up.mjs');
  const child = await spawnController(t, f.base, { script, env: f.env });
  assert.equal((await controlPost(f.base, 'start')).state, 'degraded');
  assert.equal(await waitFor(async () => {
    const value = await controlPost(f.base, 'status');
    return value.opencode.state === 'healthy' && value.opencode.reason === 'authenticated-loopback';
  }), true);
  assert.deepEqual(await controlPost(f.base, 'stop'), { state: 'blocked', reason: 'stop-unconfirmed' });
  const markerPath = join(f.control, 'stop-unconfirmed.json');
  assert.equal(JSON.parse(await readFile(markerPath, 'utf8')).component, 'supervisor');
  assert.equal(await portsFree([49166]), false, 'dedicated OpenCode retained across stop');
  await unlink(markerPath);
  const reconciled = await controlPost(f.base, 'stop');
  assert.deepEqual(reconciled, { state: 'healthy', reason: 'di-stopped-opencode-retained' });
  assert.equal(await portsFree([49166]), false, 'retained OpenCode untouched by reconciliation');
  await waitChildExit(child);
});

test('real controller watchdog clears stale ready provisional when OpenCode dies without supervisor readiness', async t => {
  if (!await portsFree([3000, 4200, 49166])) return t.skip('requires unused DI ports');
  let compiled = true;
  try { await run('cc', ['--version']); } catch { compiled = false; }
  if (!compiled) return t.skip('requires C compiler for private fake OpenCode fixture');
  const f = await controllerFixture(t, { dedicated: true });
  await buildFakeOpenCode(f);
  t.after(() => killFixtureOpenCode(f));
  await f.configureSupervisor({ startState: false, exitCode: 0 });
  const script = join(f.repo, '.github', 'scripts', 'di-up.mjs');
  const child = await spawnController(t, f.base, { script, env: f.env });
  assert.equal((await controlPost(f.base, 'start')).state, 'degraded');
  assert.equal(await waitFor(async () => (await controlPost(f.base, 'status')).opencode.reason === 'opencode-provisional-ready'), true);
  assert.equal(await portsFree([49166]), false);
  await killFixtureOpenCode(f);
  assert.equal(await waitFor(async () => {
    const value = await controlPost(f.base, 'status');
    return value.opencode.reason === 'opencode-health-unverified';
  }, 5000), true, 'stale ready provisional is detected without readiness event');
  assert.equal(await portsFree([49166]), true);
  await assert.rejects(stat(join(f.control, 'stop-unconfirmed.json')), { code: 'ENOENT' });
  assert.equal((await controlPost(f.base, 'stop')).state, 'healthy');
  await waitChildExit(child);
});


test('real controller failed marker persistence blocks restart without adopting previous OpenCode', async t => {
  if (!await portsFree([3000, 4200, 49166])) return t.skip('requires unused DI ports');
  let compiled = true;
  try { await run('cc', ['--version']); } catch { compiled = false; }
  if (!compiled) return t.skip('requires C compiler for private fake OpenCode fixture');
  const f = await controllerFixture(t, { dedicated: true });
  await buildFakeOpenCode(f);
  t.after(() => killFixtureOpenCode(f));
  await f.configureSupervisor({ startDelay: 20, startState: 'running', exitCode: 1 });
  const script = join(f.repo, '.github', 'scripts', 'di-up.mjs');
  const child = await spawnController(t, f.base, { script, env: f.env });
  assert.equal((await controlPost(f.base, 'start')).state, 'degraded');
  assert.equal(await waitFor(async () => {
    const value = await controlPost(f.base, 'status');
    return value.opencode.state === 'healthy' && value.opencode.reason === 'authenticated-loopback';
  }), true);
  const identityPath = join(f.base, 'di-opencode-observer', 'di-up-server.json');
  const previousIdentity = JSON.parse(await readFile(identityPath, 'utf8'));
  const markerPath = join(f.control, 'stop-unconfirmed.json');
  await mkdir(markerPath, { mode: 0o700 });
  assert.deepEqual(await controlPost(f.base, 'stop'), { state: 'blocked', reason: 'stop-unconfirmed' });
  assert.equal(JSON.parse(await readFile(identityPath, 'utf8')).pid, previousIdentity.pid);
  assert.equal(await portsFree([49166]), false);
  await rm(markerPath, { recursive: true, force: true });
  assert.deepEqual(await controlPost(f.base, 'start'), { state: 'blocked', reason: 'stop-unconfirmed' });
  child.kill('SIGKILL');
  await waitChildExit(child);
  assert.equal(await portsFree([49166]), false, 'previous OpenCode still owns its listener');
  await chmod(f.control, 0o500);
  try {
    const restarted = spawnSync(process.execPath, [script, 'start'], {
      env: { ...process.env, ...f.env, XDG_STATE_HOME: f.base }, encoding: 'utf8', timeout: 10000
    });
    assert.equal(restarted.status, 1);
    assert.equal(JSON.parse(restarted.stdout.trim().split('\n').at(-1)).state, 'blocked');
    assert.equal(await portsFree([49166]), false, 'restart must not adopt or relaunch previous OpenCode');
    assert.equal(JSON.parse(await readFile(identityPath, 'utf8')).pid, previousIdentity.pid);
  } finally { await chmod(f.control, 0o700); }
});

test('real controller update failure does not kill existing consolidated OpenCode and cleans newly spawned provisional', async t => {
  if (!await portsFree([3000, 4200, 49166])) return t.skip('requires unused DI ports');
  let compiled = true;
  try { await run('cc', ['--version']); } catch { compiled = false; }
  if (!compiled) return t.skip('requires C compiler for private fake OpenCode fixture');
  const f = await controllerFixture(t, { dedicated: true });
  await buildFakeOpenCode(f);
  t.after(() => killFixtureOpenCode(f));
  const failMarker = join(f.base, 'fail-save-server.marker');
  const preload = join(f.base, 'fail-save-server.mjs');
  await writeFile(preload, [
    "import fs from 'node:fs';",
    "import { syncBuiltinESMExports } from 'node:module';",
    "const marker = process.env.DI_TEST_FAIL_SAVE_SERVER_MARKER;",
    'const rename = fs.renameSync;',
    'fs.renameSync = (from, to, ...rest) => {',
    "  if (marker && String(to).endsWith('/di-up-server.json') && fs.existsSync(marker)) {",
    '    const wait = new Int32Array(new SharedArrayBuffer(4));',
    '    const deadline = Date.now() + 5000;',
    '    while (Date.now() < deadline) {',
    '      try { if ((fs.statSync(to).mode & 0o777) === 0o644) break; } catch {}',
    '      Atomics.wait(wait, 0, 0, 5);',
    '    }',
    '    let tampered = false;',
    '    try { tampered = (fs.statSync(to).mode & 0o777) === 0o644; } catch {}',
    "    if (tampered) throw new Error('injected saveServer failure after fixture tamper');",
    "    throw new Error('fixture tamper not observed');",
    '  }',
    '  return rename(from, to, ...rest);',
    '};',
    'syncBuiltinESMExports();',
    '',
  ].join('\n'), { mode: 0o600 });
  const nodeOptions = `${process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : ''}--import=${pathToFileURL(preload).href}`;
  await f.configureSupervisor({ startDelay: 30, startState: 'running', exitCode: 0 });
  const script = join(f.repo, '.github', 'scripts', 'di-up.mjs');
  const child = await spawnController(t, f.base, {
    script,
    env: { ...f.env, NODE_OPTIONS: nodeOptions, DI_TEST_FAIL_SAVE_SERVER_MARKER: failMarker },
  });
  assert.equal((await controlPost(f.base, 'start')).state, 'degraded');
  assert.equal(await waitFor(async () => {
    const value = await controlPost(f.base, 'status');
    return value.opencode.state === 'healthy' && value.opencode.reason === 'authenticated-loopback';
  }), true);
  const password = join(f.base, 'di-opencode-observer', 'password');
  await chmod(password, 0o644);
  try {
    const failed = await controlPost(f.base, 'update');
    assert.equal(failed.state, 'blocked');
    assert.equal(await portsFree([49166]), false, 'existing consolidated OpenCode must not be killed');
    const running = await controlPost(f.base, 'status');
    assert.equal(running.opencode.state, 'healthy');
  } finally { await chmod(password, 0o600); }

  const identity = join(f.base, 'di-opencode-observer', 'di-up-server.json');
  const oldIdentity = JSON.parse(await readFile(identity, 'utf8'));
  await killFixtureOpenCode(f);
  assert.equal(await waitFor(async () => (await portsFree([49166])) === true), true);
  await writeFile(failMarker, 'fail\n', { mode: 0o600 });
  await writeFile(password, 'fixture-tamper\n', { mode: 0o600 });
  try {
    const failed = await controlPost(f.base, 'update');
    assert.equal(failed.state, 'blocked');
    assert.equal(await waitFor(async () => (await portsFree([49166])) === true, 5000), true,
      'new provisional OpenCode cleaned after saveServer failure');
    assert.equal((await stat(identity)).mode & 0o777, 0o644, 'saveServer failed after spawn via fixture tamper');
  } finally {
    await chmod(identity, 0o600);
    await writeFile(password, 'fixture-password\n', { mode: 0o600 });
  }
  await writeFile(identity, JSON.stringify(oldIdentity), { mode: 0o600 });
  const observed = await controlPost(f.base, 'status');
  assert.notEqual(observed.opencode.reason, 'opencode-provisional-pending');
  await assert.rejects(stat(join(f.control, 'stop-unconfirmed.json')), { code: 'ENOENT' });
  await controlPost(f.base, 'stop');
  await killFixtureOpenCode(f);
  await waitChildExit(child);
});

test('di-up accepts verified handoff for preflight/gate but still denies diagnostic watcher auto-start', async t => {
  const f = createHandoffFixture(t);
  const paths = f.paths;
  assert.equal(diUpRotationGuard(paths, {}).state, 'handoff');
  assert.equal(diUpRotationGuard(paths, {}).reason, 'verified-diagnostic-handoff');
  assert.equal(probeDiUpRotationGuard(paths, {}).state, 'handoff');
  assert.equal(diUpPreflightRotation(paths, {}).state, 'handoff');
  assert.equal(diUpStartPreflight(paths, {}, false), null);
  assert.deepEqual(diUpStartPreflight(paths, {}, true), { state: 'degraded', reason: 'already-running' });
  const watcher = diUpWatcherRotationGuard(paths, {});
  assert.equal(watcher.allowed, false);
  assert.equal(watcher.value, undefined);
  assert.equal(watcher.decision.state, 'blocked');
  assert.equal(watcher.decision.reason, 'rotation-startup-guard');
  assert.equal(watcher.decision.handoffVerified, false);
  let actions = 0;
  const launched = await diUpSupervisorLaunch(paths, {}, () => {
    actions++;
    assert.equal(probeDiUpRotationGuard(paths, {}).reason, 'rotation-state-busy');
    return ['mock-supervisor'];
  });
  assert.equal(launched.ran, true);
  assert.equal(actions, 1);
  assert.equal(launched.decision.state, 'handoff');
  assert.deepEqual(launched.result, ['mock-supervisor']);
  assert.equal(probeDiUpRotationGuard(paths, {}).state, 'handoff');
});

test('di-up handoff guard rejects parity regressions, extra markers and untrusted roots', t => {
  for (const evidenceMode of ['destination-posts', 'observed-at', 'duplicate-evidence', 'previous-epoch-invalid']) {
    const f = createHandoffFixture(t, { evidenceMode });
    const paths = f.paths;
    const result = diUpRotationGuard(paths, {});
    assert.equal(result.state, 'blocked', evidenceMode);
    assert.equal(result.reason, 'rotation-handoff-unverified', evidenceMode);
    assert.equal(diUpPreflightRotation(paths, {}).state, 'blocked', evidenceMode);
  }
  const rewrite = (path, value) => writeFileSync(path, canonicalJson(value) + '\n', { mode: 0o600 });
  for (const [label, mutate] of [
    ['extra marker in release', f => rewrite(join(f.release, 'di-relay-diagnostic-epoch.json'), { extra: true })],
    ['extra marker in control', f => rewrite(join(f.control, 'other.json.rotation-pending.json'), { extra: true })],
    ['self-declared root', f => {
      const fake = join(f.parent, 'fake-root');
      mkdirSync(fake, { mode: 0o700 });
      f.writePointer({ root: fake });
    }],
    ['non-derivable plan digest', f => f.writePointer({ planDigest: 'd'.repeat(64) })],
  ]) {
    const f = createHandoffFixture(t);
    mutate(f);
    assert.equal(diUpRotationGuard(f.paths, {}).state, 'blocked', label);
    assert.equal(diUpRotationGuard(f.paths, {}).reason, 'rotation-handoff-unverified', label);
    assert.equal(diUpWatcherRotationGuard(f.paths, {}).allowed, false, label);
  }
});

test('real controller latches handoff and blocks watcher relaunch after pointer deletion', async t => {
  if (!await portsFree([3000, 4200, 49166])) return t.skip('requires unused DI ports');
  const f = await controllerFixture(t);
  const sha = 'a'.repeat(40);
  await f.configureSupervisor({ startDelay: 20, startState: 'running', exitCode: 0, sha });
  const handoff = createHandoffFixture(t, { base: f.base, trustedRoot: f.repo });
  await writeFile(join(f.control, 'settings.json'), JSON.stringify({
    observerSource: 'shared', historyBaseRef: 'relay/base', historyHeadRef: 'relay/destination',
  }), { mode: 0o600 });
  const watcherLog = join(f.base, 'watcher-runs.log');
  const dist = join(f.paths.release, `release-${sha}`, 'repo', 'apps', 'api', 'dist');
  await mkdir(dist, { recursive: true, mode: 0o700 });
  const watcherSource = `const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(watcherLog)}, JSON.stringify({ argv: process.argv.slice(2), pid: process.pid }) + '\\n', { mode: 0o600 });
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 1000);
`;
  await writeFile(join(dist, 'relay-local-cli.js'), watcherSource, { mode: 0o600 });
  await writeFile(join(dist, 'relay-conversation-history-cli.js'), watcherSource, { mode: 0o600 });
  const watcherPids = async () => {
    try {
      return (await readFile(watcherLog, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line).pid);
    } catch { return []; }
  };
  t.after(async () => {
    for (const pid of await watcherPids()) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
    for (const dir of [handoff.state, handoff.prior]) {
      try { await chmod(dir, 0o700); } catch { /* fixture cleanup best effort */ }
    }
  });
  const script = join(f.repo, '.github', 'scripts', 'di-up.mjs');
  const child = await spawnController(t, f.base, { script, env: f.env });
  const started = await controlPost(f.base, 'start');
  assert.equal(started.state, 'degraded');
  assert.equal(await waitFor(async () => {
    const value = await controlPost(f.base, 'status');
    return value.release.sha === sha;
  }, 5000), true);
  assert.equal(await waitFor(async () => {
    try {
      const text = await readFile(watcherLog, 'utf8');
      const lines = text.split('\n').filter(Boolean);
      return lines.length >= 2 && text.includes(handoff.destinationConfig) &&
        !text.includes(handoff.sourceConfig);
    } catch { return false; }
  }, 15000), true, 'watchers must start with destination config only');
  const launched = (await readFile(watcherLog, 'utf8')).split('\n').filter(Boolean);
  assert.equal(launched.every(line => !line.includes(handoff.sourceConfig)), true);
  await rm(handoff.pointerPath);
  for (const pid of await watcherPids()) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
  }
  assert.equal(await waitFor(async () => {
    const value = await controlPost(f.base, 'status');
    return value.history.state === 'blocked' && value.history.reason === 'rotation-startup-guard' &&
      value.inbox.state === 'blocked' && value.inbox.reason === 'rotation-startup-guard' &&
      value.diagnostics.state === 'blocked' && value.diagnostics.reason === 'rotation-startup-guard';
  }, 12000), true, 'pointer removal must fail closed watcher relaunches');
  await sleep(1200);
  const after = (await readFile(watcherLog, 'utf8')).split('\n').filter(Boolean);
  assert.equal(after.length, launched.length, 'watchers must not be relaunched after pointer removal');
  assert.equal(after.every(line => !line.includes(handoff.sourceConfig)), true);
  await controlPost(f.base, 'stop').catch(() => {});
  await waitChildExit(child);
  await chmod(handoff.state, 0o700);
  await chmod(handoff.prior, 0o700);
});

test('di-up handoff regression accepts shared config directory and honors local-head release dir', t => {
  const shared = createHandoffFixture(t, { sameConfigDir: true });
  assert.equal(diUpRotationGuard(shared.paths, {}).state, 'handoff');
  assert.equal(diUpPreflightRotation(shared.paths, {}).state, 'handoff');
  assert.equal(diUpWatcherRotationGuard(shared.paths, {}).allowed, false);

  const local = createHandoffFixture(t);
  writeFileSync(join(local.localRelease, 'di-relay-diagnostic-retired.json'),
    canonicalJson({ extra: true }) + '\n', { mode: 0o600 });
  assert.equal(diUpRotationGuard(local.paths, {}).state, 'handoff');
  assert.equal(diUpRotationGuard(local.paths, { releaseMode: 'local-head' }).state, 'blocked');
  assert.equal(diUpRotationGuard(local.paths, { releaseMode: 'local-head' }).reason,
    'rotation-handoff-unverified');
  assert.equal(diUpPreflightRotation(local.paths, { releaseMode: 'local-head' }).state, 'blocked');
});


test('di-up status verifies legal live reservation read-only and blocks regressed cooldown', async t => {
  const f = createHandoffFixture(t);
  const journalPath = join(f.next, 'di-relay-diagnostic-journal.json');
  const sealed = JSON.parse(await readFile(journalPath, 'utf8'));
  const evolved = {
    ...sealed, posts: 1, lastPostAt: '2026-01-01T10:00:07.000Z',
    lastFingerprint: 'd'.repeat(64),
    requests: [{ id: 'MSG-NEW-RESERVED', digest: 'e'.repeat(64) }],
  };
  writeFileSync(journalPath, canonicalJson(evolved) + '\n', { mode: 0o600 });
  const evolvedRaw = await readFile(journalPath);
  const status = diagnosticsEpochStatus(f.paths);
  assert.equal(status.state, 'handoff-verified');
  assert.equal(status.handoffVerified, true);
  assert.equal(status.pointerState, 'verified');
  assert.equal(status.stopConfirmed, false);
  assert.equal(status.operationalWorkerSupport, false);
  assert.equal(status.readOnly, true);
  assert.equal(status.executionAuthorized, false);
  assert.equal(status.ownerState, 'unverified');
  assert.equal(status.workerState, 'unverified');
  assert.equal(diUpRotationGuard(f.paths, {}).state, 'handoff');
  assert.deepEqual(await readFile(journalPath), evolvedRaw);

  writeFileSync(journalPath, canonicalJson({
    ...evolved, lastPostAt: '2026-01-01T10:00:00.000Z',
  }) + '\n', { mode: 0o600 });
  const regressed = diagnosticsEpochStatus(f.paths);
  assert.equal(regressed.state, 'blocked');
  assert.equal(regressed.handoffVerified, false);
  assert.equal(regressed.pointerState, 'blocked');
  assert.equal(regressed.stopUnconfirmed, true);
});

test('di-up status exposes sanitized read-only diagnosticsEpoch without inferring running or stopped', async t => {
  if (!await portsFree([3000, 4200, 49166])) return t.skip('requires unused DI ports');
  const f = createHandoffFixture(t);
  const start = {
    schemaVersion: 1, mode: 'offline-supervisor-start-intent', sequence: 1,
    selectionDigest: f.selectionDigest, previousStopDigest: null,
    startedAt: '2026-01-01T10:00:06.000Z',
  };
  const startRaw = canonicalJson(start) + '\n';
  writeFileSync(join(f.supervisor, 'start-0001.json'), startRaw, { mode: 0o600 });
  let locker = null;
  const sockServer = createServer();
  const closeServer = () => new Promise(resolve => sockServer.close(() => resolve()));
  t.after(async () => {
    try { if (locker) { locker.kill('SIGKILL'); locker = null; } } catch { /* already gone */ }
    try { await closeServer(); } catch { /* already closed */ }
    await rm(join(f.control, 'epoch-owner.lock'), { force: true }).catch(() => {});
    await rm(join(f.control, 'epoch-owner.sock'), { force: true }).catch(() => {});
    await rm(join(f.control, 'epoch-owner.token'), { force: true }).catch(() => {});
    await chmod(f.state, 0o700).catch(() => {});
    await chmod(f.prior, 0o700).catch(() => {});
  });
  const child = await spawnController(t, f.base);
  const forbidden = ['running', 'stopped', 'alreadyStopped'];
  const assertUnverified = value => {
    assert.equal(value.ownerState, 'unverified');
    assert.equal(value.workerState, 'unverified');
    assert.equal(value.stopConfirmed, false);
    assert.equal(forbidden.includes(value.state), false);
    assert.equal(Object.prototype.hasOwnProperty.call(value, 'alreadyStopped'), false);
  };

  const staleStart = await controlPost(f.base, 'status');
  assert.equal(staleStart.diagnosticsEpoch.state, 'blocked');
  assert.equal(staleStart.diagnosticsEpoch.pointerState, 'blocked');
  assert.equal(staleStart.diagnosticsEpoch.handoffVerified, false);
  assert.equal(staleStart.diagnosticsEpoch.stopUnconfirmed, true);
  assertUnverified(staleStart.diagnosticsEpoch);

  const openPin = {
    schemaVersion: 1, mode: 'offline-supervisor-lifecycle-head',
    selectionDigest: f.selectionDigest, sequence: 1, head: fixtureSha(startRaw),
  };
  f.writePointer({ lifecyclePin: openPin });
  const statusOpen = await controlPost(f.base, 'status');
  assert.notEqual(statusOpen.diagnostics.state, 'healthy');
  assert.equal(statusOpen.diagnosticsEpoch.state, 'open-start-unconfirmed');
  assert.equal(statusOpen.diagnosticsEpoch.handoffVerified, true);
  assert.equal(statusOpen.diagnosticsEpoch.pointerState, 'verified');
  assert.equal(statusOpen.diagnosticsEpoch.lifecycleOpen, true);
  assert.equal(statusOpen.diagnosticsEpoch.lifecycleSequence, 1);
  assert.equal(statusOpen.diagnosticsEpoch.stopUnconfirmed, true);
  assert.equal(statusOpen.diagnosticsEpoch.preSpawnOnly, true);
  assert.equal(statusOpen.diagnosticsEpoch.operationalWorkerSupport, false);
  assert.equal(statusOpen.diagnosticsEpoch.scope, 'offline-pre-first-start');
  assert.equal(statusOpen.diagnosticsEpoch.readOnly, true);
  assert.equal(statusOpen.diagnosticsEpoch.executionAuthorized, false);
  assertUnverified(statusOpen.diagnosticsEpoch);
  assert.deepEqual(readdirSync(f.supervisor).sort(), ['diagnostic-epoch-selection.json', 'start-0001.json']);
  for (const name of ['epoch-owner.lock', 'epoch-owner.sock', 'epoch-owner.token']) {
    assert.equal(readdirSync(f.control).includes(name), false, name);
  }
  const openText = JSON.stringify(statusOpen);
  for (const secret of [
    f.base, f.pointerPath, f.root, f.planDigest, f.consentDigest, f.selectionDigest,
    f.transitionId, openPin.head, 'fixture/private', 'MAILBOX-OLD', 'MAILBOX-NEW',
  ]) assert.equal(openText.includes(secret), false, `leaked ${secret}`);

  const lockPath = join(f.control, 'epoch-owner.lock');
  writeFileSync(lockPath, '', { mode: 0o600 });
  locker = spawn('/usr/bin/flock', ['-n', lockPath, 'sleep', '30'], { stdio: 'ignore' });
  await sleep(150);
  const socketPath = join(f.control, 'epoch-owner.sock');
  await new Promise((resolve, reject) => {
    sockServer.once('error', reject);
    sockServer.listen(socketPath, resolve);
  });
  await chmod(socketPath, 0o600);
  const tokenPath = join(f.control, 'epoch-owner.token');
  writeFileSync(tokenPath, 'a'.repeat(64) + '\n', { mode: 0o600 });
  const statusBusy = await controlPost(f.base, 'status');
  assert.equal(statusBusy.diagnosticsEpoch.state, 'open-start-unconfirmed');
  assert.equal(statusBusy.diagnosticsEpoch.lockState, 'busy');
  assert.equal(statusBusy.diagnosticsEpoch.stopUnconfirmed, true);
  assertUnverified(statusBusy.diagnosticsEpoch);
  assert.equal(await readFile(tokenPath, 'utf8'), 'a'.repeat(64) + '\n');
  assert.deepEqual(readdirSync(f.supervisor).sort(), ['diagnostic-epoch-selection.json', 'start-0001.json']);

  locker.kill('SIGKILL');
  locker = null;
  await closeServer();
  await rm(socketPath, { force: true });
  await rm(tokenPath, { force: true });
  await rm(lockPath, { force: true });
  await rm(join(f.supervisor, 'start-0001.json'), { force: true });
  f.writePointer({ lifecyclePin: f.lifecyclePin });
  const directClosed = diagnosticsEpochStatus(f.paths);
  assert.equal(directClosed.state, 'handoff-verified');
  assert.equal(directClosed.lifecycleOpen, false);
  assert.equal(directClosed.stopUnconfirmed, false);
  assert.equal(directClosed.preSpawnOnly, true);
  assertUnverified(directClosed);
  const statusClosed = await controlPost(f.base, 'status');
  assert.equal(statusClosed.diagnosticsEpoch.state, 'handoff-verified');
  assert.equal(statusClosed.diagnosticsEpoch.handoffVerified, true);
  assert.equal(statusClosed.diagnosticsEpoch.preSpawnOnly, true);
  assertUnverified(statusClosed.diagnosticsEpoch);

  writeFileSync(f.pointerPath, '{"invalid":true}\n', { mode: 0o600 });
  const statusInvalid = await controlPost(f.base, 'status');
  assert.equal(statusInvalid.diagnosticsEpoch.state, 'blocked');
  assert.equal(statusInvalid.diagnosticsEpoch.pointerState, 'blocked');
  assert.equal(statusInvalid.diagnosticsEpoch.handoffVerified, false);
  assert.equal(statusInvalid.diagnosticsEpoch.stopUnconfirmed, true);
  assertUnverified(statusInvalid.diagnosticsEpoch);
  assert.equal(diagnosticsEpochStatus(f.paths).state, 'blocked');

  await rm(f.pointerPath, { force: true });
  const statusLegacy = await controlPost(f.base, 'status');
  assert.equal(statusLegacy.diagnosticsEpoch.state, 'not-configured');
  assert.equal(statusLegacy.diagnosticsEpoch.handoffVerified, false);
  assert.equal(statusLegacy.diagnosticsEpoch.readOnly, true);
  assertUnverified(statusLegacy.diagnosticsEpoch);
  await controlPost(f.base, 'stop').catch(() => {});
  await waitChildExit(child);
});

test('quota cache directory is an optional canonical local setting',async t=>{
 const dir=await stateDir(t),paths={control:dir},file=join(dir,'settings.json'),target=join(dir,'quota-cache');
 await writeFile(file,JSON.stringify({quotaCacheDir:target,observerSource:'shared'}),{mode:0o600});assert.equal(settings(paths).quotaCacheDir,target);
 for(const invalid of ['relative',target+'/../quota-cache',7,null]){await writeFile(file,JSON.stringify({quotaCacheDir:invalid}));assert.throws(()=>settings(paths),/settings-invalid/);}
 await writeFile(file,JSON.stringify({observerSource:'shared'}));assert.equal(settings(paths).quotaCacheDir,undefined);
});

test('unsafe optional quota cache is omitted instead of blocking the release',async t=>{
 const base=await stateDir(t),project=join(base,'project'),release=join(base,'release'),control=join(base,'control'),history=join(base,'history'),registry=join(base,'registry'),diagnostics=join(base,'diagnostics'),quota=join(base,'quota');
 for(const path of [project,release,control,history,registry,diagnostics,quota])await mkdir(path,{mode:0o700});
 const paths={control,history,registry,diagnostics,doctorState:diagnostics,releaseConfig:join(control,'release.json'),relayConfig:join(control,'relay.json'),anchor:join(control,'anchor'),epochPointer:join(control,'epoch')};
 assert.equal(optionalQuotaCacheDir({},paths,release,project),null);assert.equal(optionalQuotaCacheDir({quotaCacheDir:quota},paths,release,project),quota);
 for(const path of [join(base,'absent'),control,history,registry,release,project])assert.equal(optionalQuotaCacheDir({quotaCacheDir:path},paths,release,project),null);
 await chmod(quota,0o755);assert.equal(optionalQuotaCacheDir({quotaCacheDir:quota},paths,release,project),null);
});

test('gateway observation is an explicit canonical setting and omits unsafe directories', async t => {
  const base = await stateDir(t), paths = layout(base), project = join(base, 'project');
  const target = join(base, 'gateway'), alias = join(base, 'alias'), nested = join(paths.opencode, 'gateway');
  const quota = join(base, 'quota'), metrics = join(base, 'metrics'), file = join(paths.control, 'settings.json');
  for (const dir of [paths.control, paths.release, paths.localRelease, paths.relay, paths.opencode, nested,
    paths.registry, paths.history, paths.diagnostics, paths.doctorState, paths.anchor, dirname(paths.releaseConfig),
    join(base, 'opencode'), project, target, quota, metrics]) await mkdir(dir, { mode: 0o700 });
  await symlink(target, alias);
  const select = config => optionalGatewayObservationDir(config, paths, paths.release, project);
  assert.equal(select({}), null);
  assert.equal(select({gatewayObservationDir: target}), target);
  assert.equal(select({gatewayObservationDir: target, quotaCacheDir: join(base, 'absent')}), target);
  for (const value of ['relative', target + '/', target + '/../gateway', 7, null]) {
    await writeFile(file, JSON.stringify({gatewayObservationDir: value}), {mode: 0o600});
    assert.throws(() => settings(paths), /settings-invalid/);
  }
  await writeFile(file, JSON.stringify({gatewayObservationDir: target, quotaCacheDir: quota, taskMetricsDir: metrics}));
  const config = settings(paths);
  assert.equal(select(config), target);
  for (const dir of [base, alias, nested, quota, metrics, paths.control, paths.release, paths.localRelease,
    paths.relay, paths.registry, paths.history, paths.diagnostics, paths.doctorState, paths.anchor,
    dirname(paths.releaseConfig), join(base, 'opencode'), project, file, join(base, 'absent')]) {
    assert.equal(select({...config, gatewayObservationDir: dir}), null);
  }
  const native = join(base,'native'); await mkdir(native,{mode:0o700});
  const selectNative = config => optionalNativeTapObservationDir(config,paths,paths.release,project);
  assert.equal(selectNative(config),null);
  assert.equal(selectNative({...config,nativeTapObservationDir:native}),native);
  assert.equal(selectNative({...config,nativeTapObservationDir:target}),null);
  assert.equal(select({...config,nativeTapObservationDir:target}),target);
  for(const path of [base,alias,nested,quota,metrics,paths.control,paths.release,paths.registry,paths.history,project,join(base,'missing')]) {
    assert.equal(selectNative({...config,nativeTapObservationDir:path}),null);
  }
  for(const value of ['relative',native+'/',7,null]) {
    await writeFile(file,JSON.stringify({...config,nativeTapObservationDir:value}),{mode:0o600});
    assert.throws(()=>settings(paths),/settings-invalid/);
  }
  await writeFile(file,JSON.stringify({...config,nativeTapObservationDir:native}),{mode:0o600});
  assert.equal(selectNative(settings(paths)),native);
  await chmod(native,0o755); assert.equal(selectNative(settings(paths)),null);
  await chmod(target, 0o500);
  assert.equal(select(config), null);
});

test('release capacity failure reports closed disk detail without paths or subprocess output',()=>{
 const candidate={state:'candidate-blocked',reason:'disk-limit',detail:'inodes-exhausted'};
 assert.deepEqual(releaseStatusFromEvent(candidate,'a'.repeat(40)),{state:'degraded',reason:'disk-limit',detail:'inodes-exhausted'});
 assert.deepEqual(releaseStatusFromEvent({...candidate,detail:'/private/file'},null),{state:'blocked',reason:'disk-limit'});
 assert.deepEqual(releaseStatusFromEvent({...candidate,reason:'runtime'},null),{state:'blocked',reason:'runtime'});
});
