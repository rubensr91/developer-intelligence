import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { archivePreviousBootLock, rotationCandidate } from './di-release-state.mjs';
import { portsFree } from './di-release-supervisor.mjs';
import { beginRotationStartupGuard } from './di-rotation-startup-guard.mjs';
import {
  cleanupProvisionalOpenCodeHandle, diagnosticCapacityStatus, diagnosticWorkerPlan,
  diUpPreflightRotation, diUpRotationGuard, diUpStartPreflight, diUpSupervisorLaunch,
  diUpWatcherRotationGuard, grantMutationRequiresConfirmedStop, ownsLoopbackListener,
  probeDiUpRotationGuard, registryEvidence, relayEvidence, releaseStatusFromEvent,
  settleProvisionalOpenCode, settings, supervisorReadinessConfirmed, waitForAuthenticatedOpenCode,
  withDiUpRotationGate
} from './di-up.mjs';
import { openAgentObservationState, revokeStoppedAgentObservation } from './di-agent-observation-grant.mjs';
import { dependencyEvidence } from './di-doctor.mjs';

const bash = fileURLToPath(new URL('./di-up.sh', import.meta.url));
const diUpScript = fileURLToPath(new URL('./di-up.mjs', import.meta.url));
const run = promisify(execFile);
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
  assert.deepEqual(registryEvidence(api, { ...snapshot, version: '2.6.7' }, instance, now - 2000, now), {
    state: 'healthy', reason: 'registry-observed', observed: 1
  });
  assert.equal(registryEvidence(api, { ...snapshot, version: '2.6.8' }, instance, now - 2000, now).reason,
    'registry-observation-unverified');
  assert.equal(registryEvidence(api, snapshot, instance, now, now).reason, 'registry-observation-unverified');
  assert.equal(registryEvidence(api, { ...snapshot, observedAt: iso(-121000) }, instance, 0, now).state, 'degraded');
  assert.equal(registryEvidence({ status: 'unavailable' },
    { ...snapshot, sessions: [], coverage: { selected: 1, unavailable: 1 } }, instance, 0, now).reason,
  'selected-session-unavailable');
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
    let watcherWork=0;
    const blockedBusy=diUpWatcherRotationGuard(paths,{},()=>{watcherWork++;return ['mock-child'];});
    assert.equal(blockedBusy.allowed,false);
    assert.equal(blockedBusy.decision.reason,'rotation-state-unverified');
    assert.equal(watcherWork,0);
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
  let initialWork = 0;
  const clean = diUpWatcherRotationGuard(paths, {}, () => { initialWork++; return ['must-not-spawn']; });
  assert.equal(clean.allowed, false);
  assert.equal(clean.decision.state, 'blocked');
  assert.equal(clean.decision.reason, 'rotation-state-unverified');
  assert.equal(initialWork, 0);
  assert.equal(probeDiUpRotationGuard(paths, {}).state, 'clear');
  writeFileSync(join(paths.diagnostics, 'di-relay-diagnostic-retired.json'), '{}', { mode: 0o600 });
  let lateWork = 0;
  const late = diUpWatcherRotationGuard(paths, {}, () => { lateWork++; return ['must-not-spawn']; });
  assert.equal(late.allowed, false);
  assert.equal(late.decision.reason, 'rotation-retired');
  assert.equal(lateWork, 0);
});

test('persistent agent observation is explicit, strict and scoped to fixed managed paths', async t => {
  const dir=await stateDir(t),paths={control:dir,registry:join(dir,'registry'),relayConfig:join(dir,'relay.json'),diagnostics:join(dir,'diagnostics')};
  const file=join(dir,'settings.json');
  const pin={baseRef:'develop',headRef:'relay/private',grantId:'11111111-2222-4333-8444-555555555555',grantDigest:'a'.repeat(64),stateDigest:'c'.repeat(64)};
  const put=agentObservation=>writeFile(file,JSON.stringify({observerSource:'shared',agentObservation}),{mode:0o600});
  await put(pin);
  assert.deepEqual(settings(paths).agentObservation,pin);
  const old=diagnosticWorkerPlan(paths,'release-a',undefined,true);
  assert.equal(old.observation.state,'not-configured');
  assert(!old.args.some(arg=>arg.startsWith('--agent-observation')));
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
});
