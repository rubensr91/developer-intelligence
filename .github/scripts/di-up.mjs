import { spawn, spawnSync } from 'node:child_process';
import {
  accessSync, appendFileSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, readlinkSync, readSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createServer, request } from 'node:http';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compatibleNode, loopbackProbe } from './di-doctor.mjs';
import { readReleaseConfig, releaseFailureCodes } from './di-release-attestation.mjs';
import { verifyStagePnpm, stageFailureReport, diskDetails } from './di-release-stage.mjs';
import { archivePreviousBootLock, releaseSha, verifyReleaseDirectory, within } from './di-release-state.mjs';
import { linuxBootTime, portsFree, validateObservationDirs } from './di-release-supervisor.mjs';
import { isOpenCodeVersion, openCodeInfoContract, readSharedOpenCodeService, sameSharedOpenCodeIdentity } from './di-opencode-service.mjs';
import { agentObservationGrantId, openAgentObservationState, revokeStoppedAgentObservation } from './di-agent-observation-grant.mjs';
import { verifyLocalHeadRepo } from './di-release-local.mjs';
import {
  beginRotationStartupGuard, diagnosticLeaseDecision, probeRotationStartupGuard, revalidateRotationStartupAfter,
  rotationLaunchAllowed, rotationStartupGuard
} from './di-rotation-startup-guard.mjs';
import epochPointerCore from '../../apps/api/src/delivery/diagnostic-epoch-pointer-core.js';
import { spawnRotationBootstrapped } from './di-rotation-startup-bootstrap.mjs';
import relayLimits from '../../apps/api/src/delivery/relay-limits.js';

const script = fileURLToPath(import.meta.url);
const root = realpathSync(resolve(dirname(script), '../..'));
const port = 49166;
const serverCredentialKey = 'OPENCODE_SERVER_PASSWORD';
const interval = 5000;
const PROVISIONAL_OPENCODE_TIMEOUT_MS = 15000;
const STOP_OWNED_TIMEOUT_MS = 18000;
const CONTROL_REQUEST_TIMEOUT_MS = STOP_OWNED_TIMEOUT_MS * 2 + PROVISIONAL_OPENCODE_TIMEOUT_MS + 10000;
const { RELAY_MAILBOX_LIMIT, RELAY_SNAPSHOT_BYTES } = relayLimits;
const snapshotLimit = 256 * 1024;
const commands = ['start', 'update', 'status', 'stop', 'logs'];
const processNames = ['supervisor', 'opencode', 'observer', 'history', 'inbox', 'diagnostics'];
const supervisorEvents = [
  'running', 'rolled-back', 'stopped', 'blocked', 'foreign-or-unknown-port', 'release-unverified',
  'update-unverified', 'journal-capacity', 'journal-rotated', 'up-to-date', 'candidate-blocked'
];
const stageErrors = [
  'runtime', 'lock-or-dependency', 'install', 'disk-limit', 'journal-capacity', 'source-changed',
  'cancelled', 'unknown', 'project-policy', 'candidate-moved', 'checkout', 'build', 'git-clone', 'tree-policy',
  'state-or-configuration-unverified', 'rotation-startup-guard', 'diagnostic-stop-unconfirmed', ...releaseFailureCodes
];
const diagnosticStages = ['bootstrap', 'lease', 'configuration', 'journal', 'credential', 'provider', 'delivery'];
const childEvents = ['started', 'exited', 'retry', 'stop-unconfirmed', 'bootstrap', 'bootstrap-verified', 'diagnostic-initialized', 'diagnostic-blocked', 'mailbox-checked', 'posted', 'agent-observation-ready', 'agent-observation-revoked'];
const status = (state, reason, extra = {}) => ({ state, reason, ...extra });
const blocked = reason => { throw new LocalError(reason); };
class LocalError extends Error {}

export function releaseStatusFromEvent(event, active) {
  if (!supervisorEvents.includes(event.state) || ['journal-rotated', 'stopped'].includes(event.state)) return null;
  const provenance = event.provenance === 'local-head' ? { provenance: 'local-head' } : {};
  if (['running', 'rolled-back', 'up-to-date'].includes(event.state)) {
    return releaseSha(event.sha) ? status(event.state === 'rolled-back' ? 'degraded' : 'healthy', event.state, provenance) : null;
  }
  const reason = stageErrors.includes(event.reason) ? event.reason : event.state;
  const hasFallback = active && ['update-unverified', 'journal-capacity', 'candidate-blocked'].includes(event.state);
  const retryAt = typeof event.retryAt === 'string' ? Date.parse(event.retryAt) : NaN;
  const cooldown = reason === 'github-rate-limited' && Number.isFinite(retryAt) &&
    new Date(retryAt).toISOString() === event.retryAt ? { retryAt: event.retryAt } : {};
  const disk = reason === 'disk-limit' && diskDetails.includes(event.detail) ? { detail: event.detail } : {};
  return status(hasFallback ? 'degraded' : 'blocked', reason, { ...cooldown, ...provenance, ...disk });
}

function isPrivate(info, mode) {
  return info.uid === process.getuid() && (info.mode & 0o7777) === mode;
}

function privateDirectory(path, create = false) {
  if (create) {
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const info = lstatSync(path);
  if (!info.isDirectory() || !isPrivate(info, 0o700) || realpathSync(path) !== path) blocked('directory-ownership-or-mode');
  return path;
}

function privateFile(path, limit = snapshotLimit, optional = false) {
  return withPrivateFile(path, limit, optional, (fd, info) => {
    const bytes = Buffer.alloc(info.size);
    if (readSync(fd, bytes, 0, bytes.length, null) !== info.size || fstatSync(fd).size !== info.size) blocked('file-changed');
    return bytes.toString('utf8');
  });
}

function withPrivateFile(path, limit, optional, use) {
  let fd;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (optional && error.code === 'ENOENT') return null; throw error; }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || !isPrivate(info, 0o600) || info.nlink !== 1 || info.size > limit || realpathSync(path) !== path) {
      blocked('file-ownership-or-mode');
    }
    return use(fd, info);
  } finally { closeSync(fd); }
}

export function layout(base) {
  const control = join(base, 'di-up');
  const relay = join(base, 'di-relay');
  const registry = join(base, 'di-agent-registry');
  const opencode = join(base, 'di-opencode-observer');
  return {
    base, control, socket: join(control, 'control.sock'), lock: join(control, 'control.lock'),
    anchor: join(base, 'di-rotation-anchor'),
    epochPointer: join(control, 'diagnostic-epoch.json'),
    release: join(base, 'di-releases'), localRelease: join(base, 'di-releases-local'), releaseConfig: join(base, 'di-release-control', 'release.json'),
    diagnostics: join(base, 'di-diagnostics'), doctorState: join(base, 'di-doctor-state'), history: join(base, 'di-relay-history'),
    registry, selection: join(registry, 'opencode-observer.json'), manifest: join(registry, 'registry.json'),
    relay, relayConfig: join(relay, 'relay.json'), spool: join(relay, 'relay-inbox.json'),
    opencode, password: join(opencode, 'password'), serverData: join(opencode, 'server'),
    serverIdentity: join(opencode, 'di-up-server.json')
  };
}

function validAgentObservation(value) {
  const validRef = ref => typeof ref === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(ref) &&
    !ref.includes('..') && !ref.includes('//') && !/[/.]$/.test(ref) &&
    ref.split('/').every(part => !part.startsWith('.') && !part.endsWith('.lock'));
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).sort().join(',') === 'baseRef,grantDigest,grantId,headRef,stateDigest' &&
    validRef(value.baseRef) && validRef(value.headRef) && value.baseRef !== value.headRef &&
    typeof value.grantId === 'string' && agentObservationGrantId.test(value.grantId) &&
    [value.grantDigest,value.stateDigest].every(digest=>typeof digest==='string'&&/^[a-f0-9]{64}$/.test(digest));
}

const GRANT_CONTEXT = 'agent-observation-grant.json';
const STOP_UNCONFIRMED = 'stop-unconfirmed.json';

function writePrivateJson(dir, name, value) {
  const path = join(dir, name);
  privateFile(path, 4096, true);
  const temporary = join(dir, `.${name}-${randomUUID()}.tmp`);
  let fd;
  try {
    fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    writeFileSync(fd, JSON.stringify(value));
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, path);
    const parent = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(parent); } finally { closeSync(parent); }
  } finally {
    if (fd !== undefined) closeSync(fd);
    rmSync(temporary, { force: true });
  }
}

function readGrantContext(paths) {
  const raw = privateFile(join(paths.control, GRANT_CONTEXT), 4096, true);
  if (raw === null) return { present: false, grant: null };
  let value;
  try { value = JSON.parse(raw); } catch { blocked('agent-observation-state-unverified'); }
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join(',') !== 'agentObservation,schemaVersion' ||
      value.schemaVersion !== 1 ||
      (value.agentObservation !== null && !validAgentObservation(value.agentObservation))) {
    blocked('agent-observation-state-unverified');
  }
  return { present: true, grant: value.agentObservation };
}

function writeGrantContext(paths, grant) {
  writePrivateJson(paths.control, GRANT_CONTEXT, { schemaVersion: 1, agentObservation: grant ?? null });
}

function grantState(paths, grant) {
  try {
    const state = openAgentObservationState(paths.diagnostics);
    if (state.stateDigest !== grant.stateDigest || state.revoked(grant.grantId)) return 'agent-observation-revoked';
    return null;
  } catch { return 'agent-observation-state-unverified'; }
}

function controlStorageReady(paths) {
  privateDirectory(paths.control);
  accessSync(paths.control, constants.W_OK);
  const probeId = randomUUID();
  const temporary = join(paths.control, `.di-control-probe-${probeId}.tmp`);
  const ready = join(paths.control, `.di-control-probe-${probeId}.ready`);
  let fd;
  try {
    fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    writeFileSync(fd, JSON.stringify({ schemaVersion: 1, probe: probeId }));
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, ready);
    const renamedParent = openSync(paths.control, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(renamedParent); } finally { closeSync(renamedParent); }
    privateFile(ready, 1024);
    unlinkSync(ready);
    const parent = openSync(paths.control, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(parent); } finally { closeSync(parent); }
  } finally {
    if (fd !== undefined) closeSync(fd);
    rmSync(temporary, { force: true });
    rmSync(ready, { force: true });
  }
}

function readStopUnconfirmed(paths) {
  const raw = privateFile(join(paths.control, STOP_UNCONFIRMED), 1024, true);
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === 'object' && !Array.isArray(value) &&
        Object.keys(value).sort().join(',') === 'component,schemaVersion,token' &&
        value.schemaVersion === 1 && processNames.includes(value.component) &&
        (value.token === null || typeof value.token === 'string')) return value;
  } catch { /* unreadable uncertainty marker remains blocking */ }
  return { schemaVersion: 1, component: 'unknown', token: null };
}

function markStopUnconfirmed(paths, component, token) {
  try {
    writePrivateJson(paths.control, STOP_UNCONFIRMED, { schemaVersion: 1, component, token });
    return true;
  } catch { return false; }
}

function epochPointerPresent(paths) {
  if (typeof paths.epochPointer !== 'string') return false;
  try { lstatSync(paths.epochPointer); return true; }
  catch (error) { return error.code !== 'ENOENT'; }
}

function verifiedEpochPointer(paths) {
  if (!epochPointerPresent(paths)) return null;
  try {
    const verified = epochPointerCore.verifyDiagnosticEpochPointer(paths.epochPointer, root);
    if (!verified || verified.status !== 'verified' || verified.handoffVerified !== true ||
      verified.root !== realpathSync(root) ||
      verified.sourceConfig !== paths.relayConfig ||
      (verified.sourceStateDir !== paths.diagnostics && verified.sourceJournalDir !== paths.diagnostics)) return null;
    return verified;
  } catch { return null; }
}

function handoffActive(paths) {
  return verifiedEpochPointer(paths) !== null;
}

function activeRelayConfig(paths, handoffLatched = false, config = {}) {
  try {
    const guard = rotationStartupGuard(diUpGuardInput(paths, config));
    if (guard.state === 'handoff') {
      const verified = verifiedEpochPointer(paths);
      return verified?.destinationConfig ?? null;
    }
    if (guard.state === 'clear' && !handoffLatched) return paths.relayConfig;
    return null;
  } catch { return null; }
}

function epochOwnerLockBusy(controlDir) {
  const lockPath = join(controlDir, 'epoch-owner.lock');
  let fd;
  try {
    const info = lstatSync(lockPath, { bigint: true });
    if (!info.isFile() || info.isSymbolicLink() || process.getuid === undefined ||
        info.uid !== BigInt(process.getuid()) || (info.mode & 0o7777n) !== 0o600n ||
        info.nlink !== 1n) return 'unknown';
    fd = openSync(lockPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = fstatSync(fd, { bigint: true });
    if (opened.dev !== info.dev || opened.ino !== info.ino) return 'unknown';
    const result = spawnSync('/usr/bin/flock', ['-n', '-E', '75', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', fd], encoding: 'utf8', timeout: 5000, maxBuffer: 1024,
    });
    if (result.error || result.status === null) return 'unknown';
    if (result.status === 0) return 'free';
    if (result.status === 75) return 'busy';
    return 'unknown';
  } catch (error) {
    if (error.code === 'ENOENT') return 'absent';
    return 'unknown';
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* closed */ } }
  }
}

export function diagnosticsEpochStatus(paths) {
  const present = epochPointerPresent(paths);
  let verified;
  try { verified = present ? verifiedEpochPointer(paths) : null; } catch { verified = null; }
  const lockState = epochOwnerLockBusy(paths.control);
  const pointerVerified = verified !== null && verified.status === 'verified' && verified.handoffVerified === true;
  const lifecycleOpen = pointerVerified ? verified.lifecycleOpen === true : false;
  const lifecycleSequence = pointerVerified && Number.isSafeInteger(verified.lifecycleSequence)
    ? verified.lifecycleSequence : null;
  const stopUnconfirmed = !pointerVerified || lifecycleOpen ||
    (lifecycleSequence !== null && lifecycleSequence > 0);
  const state = !present ? 'not-configured' :
    !pointerVerified ? 'blocked' :
      lifecycleOpen ? 'open-start-unconfirmed' : 'handoff-verified';
  return {
    schemaVersion: 1,
    state,
    handoffVerified: pointerVerified,
    pointerPresent: present,
    pointerState: !present ? 'absent' : pointerVerified ? 'verified' : 'blocked',
    lifecycleOpen,
    ...(lifecycleSequence !== null ? { lifecycleSequence } : {}),
    lockState,
    ownerState: 'unverified',
    workerState: 'unverified',
    stopConfirmed: false,
    stopUnconfirmed,
    preSpawnOnly: pointerVerified,
    operationalWorkerSupport: false,
    scope: 'offline-pre-first-start',
    readOnly: true,
    executionAuthorized: false,
    providerVerified: false,
    automaticReplay: false,
    externalNetworkUsed: false,
  };
}

function diUpGuardInput(paths, config = {}) {
  return {
    stateDir: config.releaseMode === 'local-head' ? paths.localRelease : paths.release,
    diagnosticDir: paths.diagnostics,
    controlDir: paths.control,
    relayConfig: paths.relayConfig,
    rotationAnchor: paths.anchor,
    root,
    ...(epochPointerPresent(paths) ? { epochPointer: paths.epochPointer } : {})
  };
}

export function diUpRotationGuard(paths, config = {}) {
  return rotationStartupGuard(diUpGuardInput(paths, config));
}

export function probeDiUpRotationGuard(paths, config = {}) {
  return probeRotationStartupGuard(diUpGuardInput(paths, config));
}

export function diUpPreflightRotation(paths, config = null) {
  const selected = config && typeof config.releaseMode === 'string'
    ? [config.releaseMode === 'local-head' ? paths.localRelease : paths.release]
    : [paths.release, paths.localRelease];
  let accepted = null;
  for (const stateDir of [...new Set(selected)]) {
    const result = rotationStartupGuard({
      stateDir,
      diagnosticDir: paths.diagnostics,
      controlDir: paths.control,
      relayConfig: paths.relayConfig,
      rotationAnchor: paths.anchor,
      root,
      ...(epochPointerPresent(paths) ? { epochPointer: paths.epochPointer } : {})
    });
    if (!rotationLaunchAllowed(result)) return result;
    if (result.state === 'handoff' || accepted === null) accepted = result;
  }
  return accepted ?? rotationStartupGuard(diUpGuardInput(paths, config ?? {}));
}

export function diUpStartPreflight(paths, config, running = false) {
  const rotation = diUpPreflightRotation(paths, config);
  if (!rotationLaunchAllowed(rotation)) return status('blocked', 'rotation-startup-guard');
  if (running) return status('degraded', 'already-running');
  return null;
}

function blockedRotationDecision(reason = 'rotation-state-unverified') {
  return Object.freeze({
    schemaVersion: 1, mode: 'di-rotation-startup-guard', state: 'blocked', reason,
    rotationObserved: true, legacyCompatible: false, handoffVerified: false, blockLaunch: true,
    executionAuthorized: false, providerVerified: false, automaticActivation: false,
    automaticReplay: false, externalNetworkUsed: false
  });
}

export function grantMutationRequiresConfirmedStop({ previousGrant, supervisorAlive }) {
  return Boolean(previousGrant && supervisorAlive);
}

export function supervisorReadinessConfirmed(event) {
  return Boolean(event && typeof event === 'object' &&
    ['running', 'rolled-back', 'up-to-date'].includes(event.state) && releaseSha(event.sha));
}

export async function waitForAuthenticatedOpenCode({ health, deadline, now = Date.now, sleep }) {
  let observed;
  for (;;) {
    observed = await health();
    if (observed?.state === 'healthy' && now() <= deadline) return observed;
    if (observed?.state === 'degraded' && observed.reason === 'provisional-exited') return observed;
    const remaining = deadline - now();
    if (remaining <= 0) {
      return observed?.state === 'healthy' ? status('degraded', 'opencode-health-unverified')
        : observed ?? status('degraded', 'opencode-health-unverified');
    }
    await sleep(Math.min(250, remaining));
  }
}

export async function settleProvisionalOpenCode({
  provisional, current, health, cleanup, timeoutMs = PROVISIONAL_OPENCODE_TIMEOUT_MS,
  startedAt = null, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
}) {
  if (!provisional) return { ready: false, cleaned: false, stopUnconfirmed: false, reason: 'none' };
  if (current !== provisional) {
    return { ready: false, cleaned: true, stopUnconfirmed: false, reason: 'not-owned' };
  }
  const created = Number.isFinite(startedAt) ? startedAt : now();
  const deadline = created + timeoutMs;
  const observed = await waitForAuthenticatedOpenCode({ health, deadline, now, sleep });
  if (observed?.state === 'healthy') {
    return { ready: true, cleaned: false, stopUnconfirmed: false, reason: 'authenticated-health' };
  }
  const cleaned = await cleanup();
  return {
    ready: false, cleaned, stopUnconfirmed: !cleaned,
    reason: cleaned ? (observed?.reason === 'provisional-exited' ? 'provisional-absent' : 'timeout-cleaned') : 'stop-unconfirmed'
  };
}

export async function cleanupProvisionalOpenCodeHandle(provisional, current, stop) {
  if (!provisional) return { cleaned: true, stopped: false, reason: 'none' };
  if (current !== provisional) return { cleaned: true, stopped: false, reason: 'not-owned' };
  const stopped = await stop();
  return stopped
    ? { cleaned: true, stopped: true, reason: 'stopped-provisional' }
    : { cleaned: false, stopped: false, reason: 'stop-unconfirmed' };
}

export async function withDiUpRotationGate(paths, config, prepare, action) {
  const gate = beginRotationStartupGuard(diUpGuardInput(paths, config));
  if (!rotationLaunchAllowed(gate.decision)) return { decision: gate.decision, ran: false, result: undefined };
  let result;
  let actionError = null;
  let ran = false;
  let releaseFailed = false;
  let checked;
  try {
    if (prepare) await prepare();
    try { gate.assertCurrent(); checked = gate.recheck(); }
    catch { checked = blockedRotationDecision(); }
  } catch (error) {
    actionError = error;
  }
  if (!actionError && rotationLaunchAllowed(checked)) {
    try { result = action(); ran = true; }
    catch (error) { actionError = error; }
  }
  try { gate.release(); } catch { releaseFailed = true; }
  if (actionError) throw actionError;
  if (releaseFailed) return { decision: blockedRotationDecision(), ran, result };
  return { decision: checked ?? gate.decision, ran, result };
}

export async function diUpSupervisorLaunch(paths, config, launch) {
  return withDiUpRotationGate(paths, config, null, launch);
}

export function diUpWatcherRotationGuard(paths, config, lease = null) {
  const input = diUpGuardInput(paths, config);
  const observed = rotationStartupGuard(input);
  if (lease && observed.state === 'clear') {
    try {
      lease.assertCurrent();
      const checked = diagnosticLeaseDecision(input, lease.recheck());
      const matches = [input.stateDir, input.diagnosticDir, input.controlDir, dirname(input.relayConfig)]
        .every(path => lease.layoutFds.some(item => item.path === path));
      if (checked.state === 'clear' && matches && lease.anchorIdentity.path === input.rotationAnchor) {
        return { allowed: true, decision: checked, value: lease };
      }
      if (checked.state === 'blocked') return { allowed: false, decision: checked, value: undefined };
    } catch { /* lease no longer verifies */ }
  }
  const blockedDecision = observed.state === 'blocked' ? observed : Object.freeze({
    ...observed,
    state: 'blocked',
    reason: observed.state === 'handoff' ? 'rotation-startup-guard' : 'rotation-state-unverified',
    rotationObserved: true,
    legacyCompatible: false,
    handoffVerified: false,
    blockLaunch: true
  });
  return { allowed: false, decision: blockedDecision, value: undefined };
}

export function diagnosticWorkerPlan(paths, active, grant, supported) {
  if (grant !== undefined && !validAgentObservation(grant)) blocked('settings-invalid');
  const args = ['--config', paths.relayConfig, '--state-dir', paths.diagnostics, '--doctor-state-dir', paths.doctorState ?? paths.diagnostics, '--expect', 'api,web', '--execute'];
  const key = JSON.stringify([active,grant ? [grant.baseRef,grant.headRef,grant.grantId,grant.grantDigest,grant.stateDigest] : null]);
  if (!grant) return {key,args,observation:status('not-configured','optional-agent-observation')};
  if (!supported) return {key,args,observation:status('degraded','agent-observation-release-unavailable')};
  args.push('--agent-observation-dir',paths.registry,'--agent-observation-base-ref',grant.baseRef,
    '--agent-observation-head-ref',grant.headRef,'--agent-observation-grant-id',grant.grantId,
    '--agent-observation-expected-digest',grant.grantDigest,'--agent-observation-state-digest',grant.stateDigest);
  return {key,args,observation:status('degraded','agent-observation-awaiting-proof')};
}

export function settings(paths) {
  const value = JSON.parse(privateFile(join(paths.control, 'settings.json'), 8192, true) ?? '{}');
  const validRef = ref => typeof ref === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(ref);
  if (!value || Array.isArray(value) || typeof value !== 'object' ||
      Object.keys(value).some(key => !['historyBaseRef', 'historyHeadRef', 'taskMetricsDir', 'quotaCacheDir', 'gatewayObservationDir', 'nativeTapObservationDir', 'allowJournalRotation', 'observerSource', 'agentObservation', 'releaseMode', 'pnpmPath'].includes(key)) ||
      ('releaseMode' in value && !['attested', 'local-head'].includes(value.releaseMode)) ||
      ('pnpmPath' in value && (typeof value.pnpmPath !== 'string' || !isAbsolute(value.pnpmPath) || resolve(value.pnpmPath) !== value.pnpmPath)) ||
      ('agentObservation' in value && !validAgentObservation(value.agentObservation)) ||
      ('allowJournalRotation' in value && typeof value.allowJournalRotation !== 'boolean') ||
      ('observerSource' in value && !['dedicated', 'shared'].includes(value.observerSource)) ||
      ('taskMetricsDir' in value && (typeof value.taskMetricsDir !== 'string' || !isAbsolute(value.taskMetricsDir))) ||
      ('quotaCacheDir' in value && (typeof value.quotaCacheDir !== 'string' || !isAbsolute(value.quotaCacheDir) || resolve(value.quotaCacheDir)!==value.quotaCacheDir)) ||
      ('gatewayObservationDir' in value && (typeof value.gatewayObservationDir !== 'string' || !isAbsolute(value.gatewayObservationDir) || resolve(value.gatewayObservationDir) !== value.gatewayObservationDir)) ||
      ('nativeTapObservationDir' in value && (typeof value.nativeTapObservationDir !== 'string' || !isAbsolute(value.nativeTapObservationDir) || resolve(value.nativeTapObservationDir) !== value.nativeTapObservationDir)) ||
      (('historyBaseRef' in value || 'historyHeadRef' in value) &&
        (!validRef(value.historyBaseRef) || !validRef(value.historyHeadRef) || value.historyBaseRef === value.historyHeadRef))) {
    blocked('settings-invalid');
  }
  return value;
}

/** Optional observation must never prevent DI's ordinary release from starting
 * just because a quota cache has not been installed or is unsafe. Omit the
 * grant; the local quota panel reports not configured instead of reading it. */
export function optionalQuotaCacheDir(config, paths, releaseDir, projectRoot=root) {
  if (!config.quotaCacheDir) return null;
  try {
    const quotaCacheDir=privateDirectory(config.quotaCacheDir);
    validateObservationDirs({stateDir:releaseDir,diagnosticDir:paths.doctorState??paths.diagnostics,journalDir:paths.diagnostics,
      configPath:config.releaseMode==='local-head'?undefined:paths.releaseConfig,localHeadRepo:config.releaseMode==='local-head'?projectRoot:undefined,
      controlDir:paths.control,relayConfig:paths.relayConfig,rotationAnchor:paths.anchor,epochPointer:paths.epochPointer,
      historyDir:paths.history,agentRegistryDir:paths.registry,taskMetricsDir:config.taskMetricsDir,quotaCacheDir},projectRoot);
    return quotaCacheDir;
  } catch { return null; }
}

export function optionalGatewayObservationDir(config, paths, releaseDir, projectRoot=root) {
  if (!config.gatewayObservationDir) return null;
  try {
    const gatewayObservationDir = privateDirectory(config.gatewayObservationDir);
    const otherStates = [paths.release, paths.localRelease, paths.opencode, dirname(paths.releaseConfig),
      join(paths.base, 'opencode')];
    if (otherStates.some(other => within(other, gatewayObservationDir) || within(gatewayObservationDir, other))) return null;
    validateObservationDirs({ stateDir: releaseDir, diagnosticDir: paths.doctorState ?? paths.diagnostics,
      journalDir: paths.diagnostics, configPath: paths.releaseConfig, controlDir: paths.control,
      relayConfig: paths.relayConfig, rotationAnchor: paths.anchor, epochPointer: paths.epochPointer,
      historyDir: paths.history, agentRegistryDir: paths.registry, taskMetricsDir: config.taskMetricsDir,
      quotaCacheDir: optionalQuotaCacheDir(config, paths, releaseDir, projectRoot) ?? undefined, gatewayObservationDir }, projectRoot);
    return gatewayObservationDir;
  } catch { return null; }
}

// Preserve existing Gateway observation when a conflicting native option is
// supplied. The optional grant is omitted rather than breaking DI startup.
export function optionalNativeTapObservationDir(config, paths, releaseDir, projectRoot=root) {
  if (!config.nativeTapObservationDir) return null;
  try {
    const nativeTapObservationDir = privateDirectory(config.nativeTapObservationDir);
    const otherStates = [paths.release, paths.localRelease, paths.opencode, dirname(paths.releaseConfig),
      join(paths.base, 'opencode'), config.gatewayObservationDir].filter(Boolean);
    if (otherStates.some(other => within(other, nativeTapObservationDir) || within(nativeTapObservationDir, other))) return null;
    validateObservationDirs({ stateDir: releaseDir, diagnosticDir: paths.doctorState ?? paths.diagnostics,
      journalDir: paths.diagnostics, configPath: paths.releaseConfig, controlDir: paths.control,
      relayConfig: paths.relayConfig, rotationAnchor: paths.anchor, epochPointer: paths.epochPointer,
      historyDir: paths.history, agentRegistryDir: paths.registry, taskMetricsDir: config.taskMetricsDir,
      quotaCacheDir: optionalQuotaCacheDir(config, paths, releaseDir, projectRoot) ?? undefined,
      gatewayObservationDir: optionalGatewayObservationDir(config, paths, releaseDir, projectRoot) ?? undefined,
      nativeTapObservationDir }, projectRoot);
    return nativeTapObservationDir;
  } catch { return null; }
}

function executable(name) {
  for (const dir of (process.env.PATH ?? '').split(':').filter(isAbsolute)) {
    try {
      const path = realpathSync(join(dir, name));
      const info = lstatSync(path);
      if (info.isFile() && [0, process.getuid()].includes(info.uid) &&
          (info.mode & 0o022) === 0 && (info.mode & 0o100) !== 0) return path;
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    }
  }
  return null;
}

function toolVersion(path, env) {
  return spawnSync(path, ['--version'], {
    cwd: '/', encoding: 'utf8', env, timeout: 8000, maxBuffer: 1024, stdio: ['ignore', 'pipe', 'ignore']
  }).stdout?.trim();
}

export function openCodeVersionFromToolOutput(output) {
  const matches = (output ?? '').split(/\r?\n/).map(line => line.trim())
    .map(line => /^opencode v(.+)$/.exec(line)).filter(Boolean);
  return matches.length === 1 && isOpenCodeVersion(matches[0][1]) ? matches[0][1] : null;
}

export function verifiedOpenCodeHealth(member, { pid, expected }) {
  return expected !== undefined && member?.code === 200 &&
    openCodeInfoContract(member?.value, { pid, version: expected, requirePid: true });
}

export function openCodeSourceVersionConfigured(manifest, instanceId) {
  try {
    const source = manifest?.sources?.find(item => item?.instanceId === instanceId);
    return source?.adapter === 'opencode' && source?.mode === 'external' && isOpenCodeVersion(source.version);
  } catch { return false; }
}

function wire(options, accept = 'application/json', timeout = 2500) {
  return new Promise((ok, fail) => {
    const parsed = (body, contentType) => contentType?.startsWith('application/json') ? JSON.parse(body) : null;
    const req = request({ agent: false, ...options, headers: { accept, ...options.headers } }, res => {
      let size = 0;
      const chunks = [];
      res.on('error', fail);
      res.on('data', chunk => {
        size += chunk.length;
        if (size > snapshotLimit) { req.destroy(new Error('response-limit')); return; }
        chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          const value = res.statusCode === 200 ? parsed(Buffer.concat(chunks).toString('utf8'), res.headers['content-type']) : null;
          ok({ code: res.statusCode, value });
        } catch { fail(new Error('invalid-response')); }
      });
    });
    const timer = setTimeout(() => req.destroy(new Error('timeout')), timeout);
    req.once('close', () => clearTimeout(timer));
    req.once('error', fail);
    req.end();
  });
}

async function localGet(port, path, headers) {
  return wire({ host: '127.0.0.1', port, path, headers }).catch(() => null);
}

export function ownsLoopbackListener(pid, port) {
  const suffix = ':' + port.toString(16).padStart(4, '0').toUpperCase();
  try {
    const listeners = readFileSync('/proc/net/tcp', 'utf8').trim().split('\n').slice(1)
      .map(line => line.trim().split(/\s+/))
      .filter(fields => fields[1]?.endsWith(suffix) && fields[3] === '0A');
    if (listeners.length !== 1 || listeners[0][1] !== '0100007F' + suffix) return false;
    const inode = listeners[0][9];
    const directory = `/proc/${pid}/fd`;
    return readdirSync(directory).some(fd => {
      try { return readlinkSync(join(directory, fd)) === `socket:[${inode}]`; }
      catch { return false; }
    });
  } catch { return false; }
}

function serverIdentity(pid, executable, version) {
  try {
    if (!Number.isSafeInteger(pid) || pid <= 1 || readlinkSync(`/proc/${pid}/exe`) !== executable) return null;
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (fields[0] === 'Z' || !/^\d+$/.test(fields[19] ?? '')) return null;
    const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    return { pid, started: fields[19], boot, executable, ...(version !== undefined ? { version } : {}) };
  } catch { return null; }
}

function existingServer(paths) {
  const saved = JSON.parse(privateFile(paths.serverIdentity, 4096, true) ?? 'null');
  if (!saved) return null;
  const current = serverIdentity(saved.pid, saved.executable);
  if (current?.boot !== saved.boot || current?.started !== saved.started) return null;
  if (saved.version !== undefined && !isOpenCodeVersion(saved.version)) return null;
  return saved.version !== undefined ? { ...current, version: saved.version } : current;
}

function saveServer(paths, identity) {
  privateFile(paths.serverIdentity, 4096, true);
  const temporary = join(paths.opencode, `server-${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, JSON.stringify(identity), { flag: 'wx', mode: 0o600 });
    renameSync(temporary, paths.serverIdentity);
  } finally { rmSync(temporary, { force: true }); }
}

function recordLog(paths, component, event, reason) {
  const path = join(paths.control, 'events.log');
  const previous = path + '.1';
  const current = privateFile(path, 65536, true);
  if (current !== null && Buffer.byteLength(current) >= 60000) {
    privateFile(previous, 65536, true);
    renameSync(path, previous);
  }
  appendFileSync(path, JSON.stringify({ at: new Date().toISOString(), component, event, ...(reason ? { reason } : {}) }) + '\n',
    { flag: constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW, mode: 0o600 });
}

export function relayEvidence(inbox, history, capacity, now = Date.now()) {
  const fresh = (at, ttl) => Date.parse(at) <= now && now - Date.parse(at) <= ttl;
  const snapshot = inbox?.snapshot;
  if (inbox?.kind !== 'relay-local-spool' || inbox.state !== 'observed' || !fresh(inbox.checkedAt, 120000) ||
      snapshot?.mode !== 'github-provider-observation' || snapshot.privateMailboxVerified !== true ||
      snapshot.executionAuthorized !== false || !Number.isSafeInteger(snapshot.mailboxCount) ||
      !Number.isSafeInteger(snapshot.mailboxLimit) || snapshot.mailboxCount < 0 ||
      snapshot.mailboxLimit < snapshot.mailboxCount || ![100, RELAY_MAILBOX_LIMIT].includes(snapshot.mailboxLimit)) {
    return status('degraded', 'inbox-unverified');
  }
  const rawRemaining = snapshot.mailboxLimit - snapshot.mailboxCount;
  const workerRemaining = capacity && fresh(capacity.at, 120000) ? capacity.remaining : null;
  const remaining = workerRemaining === null ? rawRemaining : Math.min(rawRemaining, workerRemaining);
  if (remaining === 0) return status('blocked', 'mailbox-capacity', { remaining });
  if (history?.state !== 'observed' || history.reportedSource !== 'github-provider-observation' ||
      !fresh(history.checkedAt, 180000) || !Array.isArray(history.history?.entries)) {
    return status('degraded', 'history-unverified', { remaining });
  }
  const entries = history.history.entries;
  const byId = new Map(entries.map(row => [row.messageId, row]));
  const roundTrip = entries.some(row => {
    if (!['ack', 'response', 'diagnostic-result'].includes(row.payload?.kind)) return false;
    const sent = byId.get(row.payload.replyTo);
    return sent && ['dot-to-agent', 'agent-to-dot'].includes(row.direction) && row.direction !== sent.direction &&
      [sent, row].every(item => Date.parse(item.sentAt) <= now && Date.parse(item.expiresAt) > now) &&
      (sent.acknowledgedBy === row.messageId || sent.answeredBy === row.messageId);
  });
  return roundTrip ? status('healthy', 'correlated-round-trip', { remaining }) :
    status('degraded', 'no-current-round-trip', { remaining });
}

// Observing an old timestamp is not authority over a session. Only the local,
// already-owned watcher may be considered for recovery, never OpenCode itself.
export function observerRecoveryDecision({ observation, instance, startedAt, now, prior, eligible, unlocked, attempts }) {
  const at = Date.parse(observation?.observedAt);
  const stale = observation?.schemaVersion === 1 && observation?.kind === 'snapshot' &&
    Number.isSafeInteger(observation?.sequence) && observation.sequence > 0 &&
    observation?.instanceId === instance && observation?.adapter === 'opencode' &&
    isOpenCodeVersion(observation?.version) && Array.isArray(observation?.sessions) &&
    Number.isFinite(at) && at <= now && now - at > 120000;
  if (!eligible || !unlocked || !stale || !Number.isFinite(startedAt) || !Number.isSafeInteger(attempts) || attempts < 0 || now - startedAt <= 120000) {
    return { state: 'not-eligible', sample: null };
  }
  if (attempts >= 1) return { state: 'budget-exhausted', sample: null };
  const same = prior && prior.startedAt === startedAt && prior.observedAt === at && prior.sampleAt <= now;
  const sample = same ? prior : { startedAt, observedAt: at, sampleAt: now };
  return { state: same && now - sample.sampleAt >= 15000 ? 'restart-owned-watcher' : 'confirming-stale', sample };
}

export function registryEvidence(api, observation, instance, startedAt, now = Date.now()) {
  if (api?.status === 'not-configured') return status('not-configured', 'api-registry-not-configured');
  const at = Date.parse(observation?.observedAt);
  if (!['ok', 'partial', 'unavailable'].includes(api?.status) || observation?.instanceId !== instance || observation.adapter !== 'opencode' ||
      !isOpenCodeVersion(observation.version) || !Number.isFinite(at) ||
      at > now || !Array.isArray(observation.sessions)) {
    return status('degraded', 'registry-observation-unverified');
  }
  if (now - at > 120000) return status('degraded', 'registry-observation-stale');
  if (at < startedAt) return status('degraded', 'registry-observation-unverified');
  const unavailable = observation.coverage?.unavailable ?? 0;
  const observed = observation.sessions.length - (observation.coverage?.omittedSessionIds?.length ?? 0);
  if (!Number.isSafeInteger(observed) || observed < 0 || !Number.isSafeInteger(unavailable) || unavailable < 0) {
    return status('degraded', 'registry-observation-unverified');
  }
  if (unavailable > 0) return status('degraded', 'selected-session-unavailable', { observed, unavailable });
  if (api.sources?.observed < 1 || !Number.isSafeInteger(api.sources?.observed)) return status('degraded', 'api-registry-unverified');
  return status('healthy', 'registry-observed', { observed });
}

export function diagnosticCapacityStatus(capacity, now = Date.now()) {
  const at = Date.parse(capacity?.at);
  if (!Number.isFinite(at) || at > now || now - at > 120000 ||
      !Number.isInteger(capacity?.remaining) || capacity.remaining < 0 || capacity.remaining > 100) {
    return status('degraded', 'diagnostic-mailbox-unverified');
  }
  const remaining = capacity.remaining;
  if (remaining === 0) return status('blocked', 'diagnostic-mailbox-capacity', { remaining });
  if (remaining <= 20) return status('degraded', 'diagnostic-mailbox-near-capacity', { remaining });
  return status('healthy', 'diagnostic-mailbox-checked', { remaining });
}

function startController(paths) {
  const env = {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: process.env.HOME, LC_ALL: 'C',
    COREPACK_ENABLE_NETWORK: '0', npm_config_manage_package_manager_versions: 'false'
  };
  const children = new Map();
  const outcomes = new Map();
  let enabled = false;
  let active = null;
  let releaseState = status('not-configured', 'not-started');
  let capacity = null;
  let credential = null;
  let instance = null;
  let observerTarget = null;
  let observerRecoverySample = null;
  let observerRecoveryAttempts = 0;
  let observerRecoveryState = 'not-eligible';
  let sharedCheckedAt = 0;
  let sharedProbeTarget = null;
  let updatePending = false;
  let busy = false;
  let config = {};
  let handoffLatched = false;
  let supervisorLease = null;
  let diagnosticsRun = null;
  let diagnosticsStarting = null;
  let diagnosticsDraining = false;
  let provisionalOpencode = null;
  let provisionalHealth = null;
  let provisionalCleanupPromise = null;
  let provisionalCleanupFailed = false;
  let stopUnconfirmedBlock = null;
  let agentObservation = status('not-configured','optional-agent-observation');
  const controllerId = randomUUID();
  const log = (name, event, reason) => {
    try { recordLog(paths, name, event, reason); }
    catch { outcomes.set('logs', status('blocked', 'logs-unavailable')); }
  };
  function recordStopUnconfirmed(name) {
    const persisted = markStopUnconfirmed(paths, name, controllerId);
    stopUnconfirmedBlock = { component: name, token: String(controllerId), persisted };
    outcomes.set(name, status('blocked', 'stop-unconfirmed'));
    log(name, 'stop-unconfirmed');
    return persisted;
  }
  const alive = name => {
    const owned = children.get(name);
    return owned && owned.child.exitCode === null && owned.child.signalCode === null;
  };
  const opencodePid = () => alive('opencode') ? children.get('opencode').child.pid : existingServer(paths)?.pid;
  const stateFor = (name, previous, fallback) => alive(name) ? previous : outcomes.get(name) ?? fallback;

  function releaseSupervisorLease() {
    const held = supervisorLease;
    supervisorLease = null;
    if (!held) return true;
    try { held.release(); return true; }
    catch { outcomes.set('supervisor', status('blocked', 'rotation-startup-guard')); return false; }
  }

  function registerOwned(name, child, onLine = null, options = {}) {
    const persistent = options.persistent === true;
    if (persistent) child.unref();
    const owned = { child, startedAt: Date.now(), done: null, closing: false };
    children.set(name, owned);
    if (onLine && child.stdout) createInterface({ input: child.stdout }).on('line', line => {
      try { onLine(JSON.parse(line)); } catch { /* No raw output. */ }
    });
    owned.done = new Promise(done => {
      child.once('error', () => {});
      let finalized = false;
      const finalize = (code, signal) => {
        if (finalized) return;
        finalized = true;
        log(name, 'exited');
        if (!owned.closing && name === 'supervisor') {
          if (releaseState.state !== 'blocked') releaseState = status('blocked', 'supervisor-exited');
          updatePending = false;
        }
        if (name === 'supervisor') {
          const finish = diagnosticsStopped => {
            if (diagnosticsStopped) releaseSupervisorLease();
            if (children.get(name) === owned) children.delete(name);
            done({ code, signal });
          };
          const pending = provisionalCleanupPromise ?? (provisionalOpencode ? cleanupProvisionalOpencode() : true);
          const diagnosticsStopped = Promise.resolve(diagnosticsStarting).catch(() => {}).then(() => stopOwned('diagnostics'));
          void Promise.all([pending, diagnosticsStopped]).then(([cleaned, stopped]) => {
            if (!cleaned) {
              provisionalCleanupFailed = true;
              recordStopUnconfirmed('opencode');
            }
            finish(stopped);
          });
          return;
        }
        if (children.get(name) === owned) children.delete(name);
        done({code, signal});
      };
      child.once('close', finalize);
      if (options.isClosed ? options.isClosed() : child.exitCode !== null || child.signalCode !== null) {
        setImmediate(() => finalize(child.exitCode, child.signalCode));
      }
    });
    if (name === 'supervisor') child.once('exit', () => { void stopOwned('diagnostics'); });
    log(name, 'started');
    return owned;
  }

  function own(name, command, args, cwd, extra = {}, onLine = null) {
    const persistent = name === 'opencode';
    const child = spawn(command, args, {
      cwd, env: { ...env, ...extra }, detached: persistent, stdio: ['ignore', onLine ? 'pipe' : 'ignore', 'ignore']
    });
    return registerOwned(name, child, onLine, { persistent });
  }

  async function cleanupProvisionalOpencode() {
    if (provisionalCleanupPromise) return provisionalCleanupPromise;
    const provisional = provisionalOpencode;
    if (!provisional) return true;
    const pending = cleanupProvisionalOpenCodeHandle(
      provisional, children.get('opencode'), () => stopOwned('opencode')).then(result => {
      if (result.cleaned) {
        provisionalCleanupFailed = false;
        if (provisionalOpencode === provisional) provisionalOpencode = null;
        if (provisionalHealth?.provisional === provisional) provisionalHealth = null;
        return true;
      }
      provisionalCleanupFailed = true;
      recordStopUnconfirmed('opencode');
      return false;
    }).finally(() => {
      if (provisionalCleanupPromise === pending) provisionalCleanupPromise = null;
    });
    provisionalCleanupPromise = pending;
    return pending;
  }

  function startProvisionalHealth(provisional) {
    if (provisionalHealth?.provisional === provisional) return provisionalHealth;
    const entry = { provisional, state: 'pending', result: null, promise: null, finalizing: null };
    entry.promise = settleProvisionalOpenCode({
      provisional,
      current: children.get('opencode'),
      health: () => children.get('opencode') === provisional ? openCodeHealth()
        : status('degraded', 'provisional-exited'),
      cleanup: () => cleanupProvisionalOpencode(),
      timeoutMs: PROVISIONAL_OPENCODE_TIMEOUT_MS,
      startedAt: provisional.startedAt
    }).then(result => {
      entry.result = result;
      if (result.ready) { entry.state = 'ready'; return result; }
      entry.state = 'failed';
      if (provisionalOpencode === provisional && result.cleaned) provisionalOpencode = null;
      if (provisionalHealth === entry) provisionalHealth = null;
      if (!result.cleaned) {
        provisionalCleanupFailed = true;
        recordStopUnconfirmed('opencode');
      } else if (result.reason !== 'rotation-startup-guard') {
        outcomes.set('opencode', status('blocked', 'opencode-health-unverified'));
      }
      return result;
    });
    provisionalHealth = entry;
    return entry;
  }

  function leaseDecisionFor(lease) {
    if (!lease) return blockedRotationDecision();
    try { lease.assertCurrent(); return lease.recheck(); }
    catch { return blockedRotationDecision(); }
  }

  async function finalizeProvisionalReadiness(provisional, lease) {
    const entry = startProvisionalHealth(provisional);
    if (entry.finalizing) return entry.finalizing;
    entry.finalizing = (async () => {
      const settled = await entry.promise;
      if (!settled.ready) {
        if (provisionalOpencode === provisional && settled.cleaned) provisionalOpencode = null;
        return settled;
      }
      const fresh = await openCodeHealth();
      if (fresh?.state !== 'healthy' || children.get('opencode') !== provisional) {
        const cleaned = await cleanupProvisionalOpencode();
        if (!cleaned) {
          provisionalCleanupFailed = true;
          recordStopUnconfirmed('opencode');
        }
        return { ready: false, cleaned, stopUnconfirmed: !cleaned, reason: cleaned ? 'opencode-health-unverified' : 'stop-unconfirmed' };
      }
      const checked = leaseDecisionFor(lease);
      if (!rotationLaunchAllowed(checked)) {
        const cleaned = await cleanupProvisionalOpencode();
        if (!cleaned) {
          provisionalCleanupFailed = true;
          recordStopUnconfirmed('opencode');
        }
        return { ready: false, cleaned, stopUnconfirmed: !cleaned, reason: cleaned ? 'rotation-startup-guard' : 'stop-unconfirmed' };
      }
      if (provisionalOpencode === provisional) provisionalOpencode = null;
      if (provisionalHealth?.provisional === provisional) provisionalHealth = null;
      return settled;
    })();
    return entry.finalizing;
  }

  async function stopOwned(name) {
    const owned = children.get(name);
    if (!owned) return true;
    if (owned.stopping) return owned.stopping;
    owned.closing = true;
    owned.stopping = (async () => {
      if (alive(name)) {
        try { owned.child.kill('SIGTERM'); } catch { /* close is the only proof */ }
      }
      const result = await Promise.race([owned.done, sleep(STOP_OWNED_TIMEOUT_MS, null, { ref: false })]);
      if (result === null || (name === 'supervisor' && result.code !== 0)) {
        recordStopUnconfirmed(name);
        return false;
      }
      return true;
    })();
    return owned.stopping;
  }

  function releaseEvent(event) {
    if (event.mode !== 'local-release-supervisor' || !supervisorEvents.includes(event.state)) return;
    const observed = releaseStatusFromEvent(event, active);
    log('supervisor', event.state, observed?.reason ?? event.state);
    if (!observed) return;
    releaseState = observed;
    if (['running', 'rolled-back', 'up-to-date'].includes(event.state) && releaseSha(event.sha)) {
      active = event.sha;
      if (event.state !== 'up-to-date') diagnosticsDraining = false;
    }
    if (event.state !== 'running') updatePending = false;
  }

  async function openCodeHealth() {
    const pid = opencodePid();
    if (!pid || !credential) return outcomes.get('opencode') ?? status('degraded', 'server-not-running');
    if (!ownsLoopbackListener(pid, port)) return status('degraded', 'server-listener-unverified');
    const authenticated = { authorization: `Basic ${Buffer.from(`opencode:${credential}`).toString('base64')}` };
    const guest = await localGet(port, '/api/info');
    if (![401, 403].includes(guest?.code) || opencodePid() !== pid || !ownsLoopbackListener(pid, port)) {
      return status('degraded', 'server-auth-or-version-unverified');
    }
    const member = await localGet(port, '/api/info', authenticated);
    const expected = existingServer(paths)?.version;
    if (!verifiedOpenCodeHealth(member, { pid, expected }) || opencodePid() !== pid) {
      return status('degraded', 'server-auth-or-version-unverified');
    }
    return status('healthy', 'authenticated-loopback', { version: member.value.version });
  }

  async function startOpenCode() {
    privateDirectory(paths.opencode);
    credential = privateFile(paths.password, 1024)?.replace(/\r?\n$/, '');
    if (!credential || [...credential].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) {
      blocked('opencode-password-invalid');
    }
    if (opencodePid()) return { started: false, owned: null };
    const binary = executable('opencode');
    if (!binary) blocked('install-supported-opencode');
    const data = privateDirectory(paths.serverData, true);
    const isolated = {
      XDG_DATA_HOME: privateDirectory(join(data, 'data'), true),
      XDG_CONFIG_HOME: privateDirectory(join(data, 'config'), true),
      XDG_STATE_HOME: privateDirectory(join(data, 'state'), true),
      XDG_CACHE_HOME: privateDirectory(join(data, 'cache'), true),
      OPENCODE_DB: join(data, 'opencode.db')
    };
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        const path = isolated.OPENCODE_DB + suffix;
        const info = lstatSync(path);
        if (!info.isFile() || !isPrivate(info, 0o600) || info.nlink !== 1 || realpathSync(path) !== path) {
          blocked('opencode-db-ownership-or-mode');
        }
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    const detectedVersion = openCodeVersionFromToolOutput(toolVersion(binary, { ...env, ...isolated }));
    if (!detectedVersion) {
      blocked('install-supported-opencode');
    }
    outcomes.delete('opencode');
    const owned = own('opencode', binary, ['serve', '--hostname', '127.0.0.1', '--port', String(port), '--log-level', 'none'],
      data, { ...isolated, [serverCredentialKey]: credential });
    for (let attempt = 0; attempt < 30 && alive('opencode'); attempt++) {
      const identity = serverIdentity(owned.child.pid, binary, detectedVersion);
      if (identity) { saveServer(paths, identity); return { started: true, owned }; }
      await sleep(30);
    }
    blocked('server-identity-unverified');
  }

  async function ensureDedicatedOpenCode() {
    if (config.observerSource === 'shared') return { provisional: null, failed: false };
    const previous = children.get('opencode') ?? null;
    try {
      if (privateFile(paths.password, 1024, true) === null) {
        outcomes.set('opencode', status('not-configured', 'set-up-opencode-password'));
        return { provisional: null, failed: false };
      }
      const started = await startOpenCode();
      return { provisional: started.started ? started.owned : null, failed: false };
    } catch (error) {
      outcomes.set('opencode', status('blocked', error instanceof LocalError ? error.message : 'opencode-configuration-invalid'));
      const owned = children.get('opencode') ?? null;
      return { provisional: owned && owned !== previous ? owned : null, failed: true };
    }
  }

  async function start() {
    const initial=diUpStartPreflight(paths,config,false);
    if(initial)return initial;
    let stopMarker;
    try { stopMarker=readStopUnconfirmed(paths); }
    catch {
      outcomes.set('supervisor',status('blocked','stop-unconfirmed'));
      releaseState=status('blocked','stop-unconfirmed');
      return status('blocked','stop-unconfirmed');
    }
    if (stopUnconfirmedBlock || stopMarker || provisionalCleanupFailed) {
      const component = stopUnconfirmedBlock?.component
        ?? (stopMarker && stopMarker.component !== 'unknown' ? stopMarker.component : 'opencode');
      if (!stopMarker && !stopUnconfirmedBlock) recordStopUnconfirmed(component);
      else if (component !== 'supervisor') outcomes.set(component, status('blocked','stop-unconfirmed'));
      releaseState=status('blocked','stop-unconfirmed');
      return status('blocked','stop-unconfirmed');
    }
    try { controlStorageReady(paths); }
    catch {
      outcomes.set('logs',status('blocked','logs-unavailable'));
      releaseState=status('blocked','control-state-unavailable');
      return status('blocked','control-state-unavailable');
    }
    const handoffMode = handoffActive(paths);
    if (handoffMode) handoffLatched = true;
    let priorContext;
    try { priorContext=readGrantContext(paths); }
    catch (error) {
      const reason=error instanceof LocalError?error.message:'agent-observation-state-unverified';
      outcomes.set('diagnostics',status('blocked',reason));
      agentObservation=status('blocked',reason);
      return status('blocked',reason);
    }
    const knownGrant = priorContext.present ? priorContext.grant : (config.agentObservation ?? null);
    let nextConfig;
    try { nextConfig=settings(paths); }
    catch (error) {
      if (handoffMode) {
        if (knownGrant) {
          agentObservation=status('degraded','agent-observation-handoff-unverified');
          outcomes.set('diagnostics',agentObservation);
        }
        throw error;
      }
      // An invalid replacement must not leave the previous explicit grant
      // active. No diagnostic retry on unknown stop or uncertain journal.
      if (knownGrant) {
        if (grantMutationRequiresConfirmedStop({ previousGrant: knownGrant, supervisorAlive: alive('supervisor') })) {
          agentObservation=status('blocked','agent-observation-revocation-requires-stop');
          outcomes.set('diagnostics',status('blocked','agent-observation-revocation-requires-stop'));
          return status('blocked','agent-observation-revocation-requires-stop');
        }
        agentObservation=status('blocked','agent-observation-settings-invalid');
        outcomes.set('diagnostics',status('blocked','agent-observation-settings-invalid'));
        if (!await stopOwned('diagnostics')) {
          agentObservation=status('blocked','diagnostic-stop-unconfirmed');
          return status('blocked','diagnostic-stop-unconfirmed');
        }
        try {
          revokeStoppedAgentObservation(paths.diagnostics,knownGrant);
          writeGrantContext(paths,null);
          config={...config,agentObservation:undefined};
        } catch {
          outcomes.set('diagnostics',status('blocked','agent-observation-revocation-unverified'));
          agentObservation=status('blocked','agent-observation-revocation-unverified');
          return status('blocked','agent-observation-revocation-unverified');
        }
      }
      throw error;
    }
    if (!rotationLaunchAllowed(diUpRotationGuard(paths, nextConfig))) {
      return status('blocked', 'rotation-startup-guard');
    }
    if (alive('supervisor') && (nextConfig.releaseMode ?? 'attested') !== (config.releaseMode ?? 'attested')) {
      return status('blocked', 'release-mode-requires-stop');
    }
    if (alive('supervisor') && nextConfig.pnpmPath !== config.pnpmPath) {
      return status('blocked', 'pnpm-change-requires-stop');
    }
    const before=diagnosticWorkerPlan(paths,null,knownGrant ?? undefined,false).key;
    const after=diagnosticWorkerPlan(paths,null,nextConfig.agentObservation ?? undefined,false).key;
    if (!handoffMode && before!==after) {
      if (grantMutationRequiresConfirmedStop({ previousGrant: knownGrant, supervisorAlive: alive('supervisor') })) {
        outcomes.set('diagnostics',status('blocked','agent-observation-revocation-requires-stop'));
        agentObservation=status('blocked','agent-observation-revocation-requires-stop');
        return status('blocked','agent-observation-revocation-requires-stop');
      }
      if (!rotationLaunchAllowed(diUpRotationGuard(paths,nextConfig))) {
        return status('blocked', 'rotation-startup-guard');
      }
      const diagnosticStop=await revalidateRotationStartupAfter(diUpGuardInput(paths,nextConfig),stopOwned('diagnostics'));
      if (!rotationLaunchAllowed(diagnosticStop.decision)) return status('blocked', 'rotation-startup-guard');
      if (!diagnosticStop.value) {
        outcomes.set('diagnostics',status('blocked','diagnostic-stop-unconfirmed'));
        agentObservation=status('blocked','diagnostic-stop-unconfirmed');
        return status('blocked','diagnostic-stop-unconfirmed');
      }
      // Explicit removal/change revokes the prior grant under the existing
      // journal lock, even if other startup checks later fail. Keep the
      // old grant reference if its physical state cannot be reconciled.
      if (knownGrant) {
        try {
          revokeStoppedAgentObservation(paths.diagnostics,knownGrant);
          writeGrantContext(paths,null);
        } catch {
          outcomes.set('diagnostics',status('blocked','agent-observation-revocation-unverified'));
          agentObservation=status('blocked','agent-observation-revocation-unverified');
          return status('blocked','agent-observation-revocation-unverified');
        }
      }
      if (nextConfig.agentObservation) {
        const blocker=grantState(paths,nextConfig.agentObservation);
        if (blocker) {
          outcomes.set('diagnostics',status('blocked',blocker));
          agentObservation=status('blocked',blocker);
          return status('blocked',blocker);
        }
      }
      try { writeGrantContext(paths,nextConfig.agentObservation ?? null); }
      catch {
        outcomes.set('diagnostics',status('blocked','agent-observation-state-unverified'));
        agentObservation=status('blocked','agent-observation-state-unverified');
        return status('blocked','agent-observation-state-unverified');
      }
      // Keep diagnostic outcomes (including uncertain sends) and the journal.
      config={...config,agentObservation:nextConfig.agentObservation};
      diagnosticsRelease=null;
      capacity=null;
      agentObservation=diagnosticWorkerPlan(paths,null,nextConfig.agentObservation,true).observation;
    }
    if (handoffMode) {
      if (nextConfig.agentObservation) {
        agentObservation=status('degraded','agent-observation-handoff-unverified');
      } else {
        agentObservation=status('not-configured','optional-agent-observation');
      }
    } else if (nextConfig.agentObservation) {
      const blocker=grantState(paths,nextConfig.agentObservation);
      if (blocker) {
        outcomes.set('diagnostics',status('blocked',blocker));
        agentObservation=status('blocked',blocker);
        return status('blocked',blocker);
      }
      if (before===after) {
        agentObservation=diagnosticWorkerPlan(paths,null,nextConfig.agentObservation,true).observation;
      }
    }
    const existing = nextConfig.observerSource === 'shared' ? null : opencodePid();
    const portCheck=await revalidateRotationStartupAfter(diUpGuardInput(paths,nextConfig),portsFree([...(alive('supervisor') ? [] : [3000, 4200]),
      ...(nextConfig.observerSource === 'shared' || existing && ownsLoopbackListener(existing, port) ? [] : [port])]));
    if (!rotationLaunchAllowed(portCheck.decision)) return status('blocked', 'rotation-startup-guard');
    if (!portCheck.value) {
      return status('blocked', 'foreign-or-unknown-port');
    }
    if ((config.observerSource??'dedicated') !== (nextConfig.observerSource??'dedicated')) {
      if (!rotationLaunchAllowed(diUpRotationGuard(paths,nextConfig))) {
        return status('blocked', 'rotation-startup-guard');
      }
      const observerStop=await revalidateRotationStartupAfter(diUpGuardInput(paths,nextConfig),stopOwned('observer'));
      if (!rotationLaunchAllowed(observerStop.decision)) return status('blocked', 'rotation-startup-guard');
      if (!observerStop.value) return status('blocked','observer-stop-unconfirmed');
      observerTarget=null;
    }
    config = nextConfig;
    sharedCheckedAt = 0;
    sharedProbeTarget = null;
    if (alive('supervisor')) {
      const held = supervisorLease;
      if (!held) return status('blocked', 'rotation-startup-guard');
      if (!rotationLaunchAllowed(leaseDecisionFor(held))) {
        return status('blocked', 'rotation-startup-guard');
      }
      const opencode = await ensureDedicatedOpenCode();
      if (opencode.failed) {
        if (opencode.provisional) provisionalOpencode = opencode.provisional;
        const cleaned = await cleanupProvisionalOpencode();
        return status('blocked', cleaned ? (outcomes.get('opencode')?.reason ?? 'configuration-or-state-invalid') : 'stop-unconfirmed');
      }
      let provisional = null;
      if (opencode.provisional) {
        provisional = opencode.provisional;
        provisionalOpencode = provisional;
        startProvisionalHealth(provisional);
      }
      if (!rotationLaunchAllowed(leaseDecisionFor(held))) {
        const cleaned = await cleanupProvisionalOpencode();
        return status('blocked', cleaned ? 'rotation-startup-guard' : 'stop-unconfirmed');
      }
      if (provisional) {
        const settled = await finalizeProvisionalReadiness(provisional, held);
        if (!settled.ready) {
          const reason = settled.reason === 'rotation-startup-guard' ? 'rotation-startup-guard'
            : settled.cleaned ? 'opencode-health-unverified' : 'stop-unconfirmed';
          return status('blocked', reason);
        }
      }
      if (!updatePending) {
        const pnpm = config.pnpmPath ?? executable('pnpm');
        if (!pnpm) return status('blocked', 'install-pinned-pnpm');
        const releaseDir = config.releaseMode === 'local-head' ? paths.localRelease : paths.release;
        try { await verifyStagePnpm(pnpm, root, undefined, releaseDir); }
        catch (error) {
          const failure=stageFailureReport(error);
          return failure.reason==='disk-limit'?status('blocked','disk-limit',failure.detail?{detail:failure.detail}:{}):status('blocked','install-pinned-pnpm');
        }
        if (!alive('supervisor') || supervisorLease !== held || !rotationLaunchAllowed(leaseDecisionFor(held))) {
          return status('blocked', 'rotation-startup-guard');
        }
        if (!await stopOwned('diagnostics')) return status('blocked', 'stop-unconfirmed');
        if (!alive('supervisor') || supervisorLease !== held || !rotationLaunchAllowed(leaseDecisionFor(held))) {
          return status('blocked', 'rotation-startup-guard');
        }
        capacity = null;
        updatePending = true;
        children.get('supervisor').child.kill('SIGHUP');
      }
      enabled = true;
      return status('degraded', 'reconciling');
    }
    const localMode = config.releaseMode === 'local-head';
    if (localMode) {
      try { verifyLocalHeadRepo(root, [paths.localRelease, paths.diagnostics, paths.doctorState, paths.history, paths.registry]); }
      catch { return status('blocked', 'local-head-source-invalid'); }
    } else {
      if (!privateFile(paths.releaseConfig, 8192, true)) return status('not-configured', 'set-up-release-config');
      privateDirectory(dirname(paths.releaseConfig));
      readReleaseConfig(paths.releaseConfig);
    }
    const pnpm = config.pnpmPath ?? executable('pnpm');
    if (!pnpm) return status('blocked', 'install-pinned-pnpm');
    if (!rotationLaunchAllowed(diUpRotationGuard(paths,config))) {
      return status('blocked', 'rotation-startup-guard');
    }
    const releaseDir = localMode ? paths.localRelease : paths.release;
    privateDirectory(releaseDir, true);
    try { await verifyStagePnpm(pnpm, root, undefined, releaseDir); }
    catch (error) {
      const failure=stageFailureReport(error);
      return failure.reason==='disk-limit'?status('blocked','disk-limit',failure.detail?{detail:failure.detail}:{}):status('blocked','install-pinned-pnpm');
    }
    for (const dir of [...(handoffMode ? [] : [paths.diagnostics]), paths.doctorState, paths.history, paths.registry, paths.relay]) privateDirectory(dir, true);
    if (config.taskMetricsDir) verifyReleaseDirectory(privateDirectory(config.taskMetricsDir), root);
    const quotaCacheDir=optionalQuotaCacheDir(config,paths,releaseDir,root);
    const gatewayObservationDir=optionalGatewayObservationDir(config,paths,releaseDir,root);
    const nativeTapObservationDir=optionalNativeTapObservationDir(config,paths,releaseDir,root);
    const args = [...(localMode ? ['--local-head-repo', root, '--state-dir', releaseDir]
      : ['--config', paths.releaseConfig, '--state-dir', releaseDir]), '--diagnostic-dir', paths.doctorState ?? paths.diagnostics,
      '--journal-dir', paths.diagnostics,
      '--relay-config', paths.relayConfig, '--control-dir', paths.control,
      '--rotation-anchor', paths.anchor,
      ...(epochPointerPresent(paths) ? ['--epoch-pointer', paths.epochPointer] : []),
      '--agent-registry-dir', paths.registry, '--history-dir', paths.history,
      '--pnpm', pnpm, '--allow-network-install', '--allow-start', '--recover-after-boot', '--coordinate-diagnostics', '--execute'];
    if (config.taskMetricsDir) args.push('--task-metrics-dir', config.taskMetricsDir);
    if (quotaCacheDir) args.push('--quota-cache-dir', quotaCacheDir);
    if (gatewayObservationDir) args.push('--gateway-observation-dir', gatewayObservationDir);
    if (nativeTapObservationDir) args.push('--native-tap-observation-dir', nativeTapObservationDir);
    if (config.allowJournalRotation !== false) args.push('--allow-journal-rotation');
    if (!rotationLaunchAllowed(diUpRotationGuard(paths,config))) {
      return status('blocked', 'rotation-startup-guard');
    }
    if (children.has('diagnostics')) {
      const diagnosticStop=await revalidateRotationStartupAfter(diUpGuardInput(paths,config),stopOwned('diagnostics'));
      if(!rotationLaunchAllowed(diagnosticStop.decision)) return status('blocked','rotation-startup-guard');
      if(!diagnosticStop.value){
        outcomes.set('diagnostics',status('blocked','diagnostic-stop-unconfirmed'));
        return status('blocked','diagnostic-stop-unconfirmed');
      }
      outcomes.delete('diagnostics');
      diagnosticsRelease=null;
      capacity=null;
    }
    const rotationInput = diUpGuardInput(paths, config);
    const gate = beginRotationStartupGuard(rotationInput);
    if (!rotationLaunchAllowed(gate.decision)) {
      return status('blocked', 'rotation-startup-guard');
    }
    let first = true;
    try {
      gate.assertCurrent();
      let checked = gate.recheck();
      if (!rotationLaunchAllowed(checked)) {
        try { gate.release(); } catch { /* gate invalidated */ }
        return status('blocked', 'rotation-startup-guard');
      }
      const opencode = await ensureDedicatedOpenCode();
      if (opencode.failed) {
        if (opencode.provisional) provisionalOpencode = opencode.provisional;
        const cleaned = await cleanupProvisionalOpencode();
        try { gate.release(); } catch { /* gate invalidated */ }
        return status('blocked', cleaned ? (outcomes.get('opencode')?.reason ?? 'configuration-or-state-invalid') : 'stop-unconfirmed');
      }
      if (opencode.provisional) {
        provisionalOpencode = opencode.provisional;
        startProvisionalHealth(opencode.provisional);
      }
      gate.assertCurrent();
      checked = gate.recheck();
      if (!rotationLaunchAllowed(checked)) {
        const cleaned = await cleanupProvisionalOpencode();
        try { gate.release(); } catch { /* gate invalidated */ }
        return status('blocked', cleaned ? 'rotation-startup-guard' : 'stop-unconfirmed');
      }
      releaseState = status('degraded', 'starting');
      active = null;
      enabled = true;
      updatePending = true;
      const spawned = await spawnRotationBootstrapped({
        input: rotationInput,
        gate,
        args: [join(root, '.github/scripts/di-release-supervisor.mjs'), ...args],
        cwd: root,
        env: { ...env, TMPDIR: releaseDir },
        timeoutMs: 10000
      });
      if (!spawned.started) {
        const cleaned = await cleanupProvisionalOpencode();
        try { gate.release(); } catch { /* gate invalidated */ }
        enabled = false;
        updatePending = false;
        const stoppedOk = cleaned && spawned.stopUnconfirmed !== true;
        if (!stoppedOk) recordStopUnconfirmed(spawned.child ? 'supervisor' : 'opencode');
        releaseState = status('blocked', stoppedOk ? 'rotation-startup-guard' : 'stop-unconfirmed');
        if (!stoppedOk && spawned.child) {
          spawned.child.stdout?.resume();
          spawned.child.stderr?.resume();
          const retained = registerOwned('supervisor', spawned.child, null, { isClosed: spawned.isClosed });
          retained.closing = true;
        }
        return status('blocked', stoppedOk ? 'rotation-startup-guard' : 'stop-unconfirmed');
      }
      supervisorLease = gate;
      diagnosticsDraining = false;
      const owned = registerOwned('supervisor', spawned.child, event => {
        if (provisionalOpencode && supervisorReadinessConfirmed(event)) {
          const provisional = provisionalOpencode;
          void finalizeProvisionalReadiness(provisional, supervisorLease).then(settled => {
            if (!settled.ready) {
              const reason = settled.reason === 'rotation-startup-guard' ? 'rotation-startup-guard'
                : settled.cleaned ? 'opencode-health-unverified' : 'stop-unconfirmed';
              outcomes.set('opencode', status('blocked', reason));
            }
          });
        } else if (provisionalOpencode && ['blocked','release-unverified','foreign-or-unknown-port',
          'stopped','journal-capacity','candidate-blocked'].includes(event.state)) {
          void cleanupProvisionalOpencode().then(cleaned => {
            if (cleaned) outcomes.set('opencode', status('blocked', 'opencode-health-unverified'));
            else outcomes.set('opencode', status('blocked', 'stop-unconfirmed'));
          });
        }
        releaseEvent(event);
        if (first && event.state === 'running') {
          first = false;
          children.get('supervisor')?.child.kill('SIGHUP');
        } else if (event.state === 'running') {
          updatePending = false;
        }
      }, { isClosed: spawned.isClosed });
      spawned.child.on('message', message => {
        if (message?.type !== 'DI_DIAGNOSTICS_DRAIN' || typeof message.id !== 'string' || !/^[a-f0-9-]{36}$/.test(message.id) ||
            children.get('supervisor') !== owned) return;
        diagnosticsDraining = true;
        void (async () => {
          await diagnosticsStarting;
          const confirmed = await stopOwned('diagnostics') && !stopUnconfirmedBlock;
          if (spawned.child.connected) {
            spawned.child.send({ type: 'DI_DIAGNOSTICS_DRAINED', id: message.id, confirmed }, () => {});
          }
        })().catch(() => {});
      });
      return status('degraded', 'reconciling');
    } catch (error) {
      if (supervisorLease !== gate) {
        const cleaned = await cleanupProvisionalOpencode();
        try { gate.release(); } catch { /* gate invalidated */ }
        enabled = false;
        updatePending = false;
        if (!cleaned) throw new LocalError('stop-unconfirmed');
      }
      throw error;
    }
  }

  const relayArgs = () => {
    const selected = activeRelayConfig(paths, handoffLatched, config);
    if (!selected) blocked('rotation-startup-guard');
    return ['--config', selected];
  };
  const watcherRoot = () => join(config.releaseMode === 'local-head' ? paths.localRelease : paths.release, `release-${active}`, 'repo');
  const locks = {
    history: join(paths.history, 'di-relay-conversation-history.json.lock'),
    inbox: paths.spool + '.lock'
  };
  const watchers = {
    observer: ['apps/api/dist/opencode-observer-cli.js', () => ['--execute', '--port', String(observerTarget.port), '--watch'],
      () => ({ DI_AGENT_REGISTRY_DIR: paths.registry, [serverCredentialKey]: observerTarget.credential,
        ...(observerTarget.identity ? { DI_OPENCODE_OBSERVER_PEER: JSON.stringify(observerTarget.identity) } : {}) })],
    history: ['apps/api/dist/relay-conversation-history-cli.js',
      () => [...relayArgs(), '--history-dir', paths.history, '--base-ref', config.historyBaseRef, '--head-ref', config.historyHeadRef, '--watch', '--execute']],
    inbox: ['apps/api/dist/relay-local-cli.js', () => ['watch', ...relayArgs(), '--spool', paths.spool, '--execute']]
  };
  const retry = new Map();
  let diagnosticsRelease = null;

  async function ensureDiagnostics() {
    if (children.has('diagnostics') || outcomes.has('diagnostics') || updatePending || diagnosticsDraining || !enabled) return;
    const supervisor = children.get('supervisor'), lease = supervisorLease, sha = active;
    const linked = () => enabled && !updatePending && !diagnosticsDraining && !stopUnconfirmedBlock && !handoffLatched &&
      supervisor && !supervisor.closing && alive('supervisor') && children.get('supervisor') === supervisor &&
      supervisorLease === lease && active === sha && releaseState.state !== 'blocked';
    const check = () => linked() ? diUpWatcherRotationGuard(paths, config, lease).decision : blockedRotationDecision();
    if (check().state !== 'clear') {
      outcomes.set('diagnostics', status('blocked', 'rotation-startup-guard'));
      return;
    }
    const grant = config.agentObservation;
    const plan = diagnosticWorkerPlan(paths, sha, grant, true);
    if (grant) agentObservation = plan.observation;
    const repo = watcherRoot(), target = join(repo, '.github/scripts/di-diagnostic-relay.mjs');
    if (realpathSync(target) !== target || !lstatSync(target).isFile()) blocked('release-worker-unavailable');
    log('diagnostics', 'bootstrap');
    const spawned = await spawnRotationBootstrapped({
      input: diUpGuardInput(paths, config), cwd: join(repo, 'apps/api'), env, confirmAck: true,
      args: ['--import', 'tsx', target, ...plan.args, '--supervised-diagnostics'],
      gate: { ...lease, recheck: check }
    });
    spawned.child?.stderr?.resume();
    if (!spawned.started) {
      outcomes.set('diagnostics', status('blocked', 'rotation-startup-guard', { stage: 'bootstrap' }));
      log('diagnostics', 'diagnostic-blocked', 'bootstrap');
      if (spawned.child) {
        spawned.child.stdout?.resume();
        registerOwned('diagnostics', spawned.child, null, { isClosed: spawned.isClosed }).closing = true;
        recordStopUnconfirmed('diagnostics');
      }
      return;
    }
    log('diagnostics', 'bootstrap-verified');
    const run = { owned: null, supervisor, lease, sha, initialized: false };
    const owned = registerOwned('diagnostics', spawned.child, event => {
      if (owned.closing || children.get('diagnostics') !== owned || event?.executionAuthorized !== false) return;
      if (event.state === 'diagnostic-blocked' && diagnosticStages.includes(event.stage)) {
        outcomes.set('diagnostics', status('blocked', 'diagnostic-worker-blocked', { stage: event.stage }));
        log('diagnostics', event.state, event.stage);
      }
      if (!linked() || outcomes.has('diagnostics')) return;
      if (event.state === 'diagnostic-initialized' && !run.initialized) {
        run.initialized = true;
        log('diagnostics', event.state);
      } else if (run.initialized && event.state === 'mailbox-checked' && Number.isSafeInteger(event.remaining) && event.remaining >= 0 && event.remaining <= 100) {
        capacity = { remaining: event.remaining, at: new Date().toISOString() };
        log('diagnostics', event.state);
      } else if (grant && event.state === 'agent-observation-revoked') {
        agentObservation = status('blocked', 'agent-observation-revoked');
        log('diagnostics', event.state);
      } else if (grant && run.initialized && capacity && event.state === 'agent-observation-ready' &&
                 agentObservation.reason !== 'agent-observation-revoked') {
        agentObservation = status('healthy', 'agent-observation-grant-authenticated');
        log('diagnostics', event.state);
      } else if (event.state === 'posted') {
        log('diagnostics', event.state);
      }
    }, { isClosed: spawned.isClosed });
    run.owned = owned;
    diagnosticsRun = run;
    void owned.done.then(() => {
      if (diagnosticsRun?.owned === owned) diagnosticsRun = null;
      if (!owned.closing && !outcomes.has('diagnostics')) {
        const observed = diagnosticCapacityStatus(capacity);
        outcomes.set('diagnostics', observed.reason === 'diagnostic-mailbox-capacity' ?
          observed : status('blocked', 'diagnostic-worker-exited'));
      }
      capacity = null;
    });
    if (!linked()) await stopOwned('diagnostics');
  }

  async function refreshObserverTarget() {
    if (config.observerSource !== 'shared') {
      if ((await openCodeHealth()).state !== 'healthy') return null;
      return {port,credential,id:'dedicated',source:'dedicated'};
    }
    if (Date.now()-sharedCheckedAt<15000) return sharedProbeTarget;
    sharedCheckedAt=Date.now();
    sharedProbeTarget=null;
    try {
      const binary=executable('opencode');
      if (!binary) return null;
      const stateHome=resolve(process.env.XDG_STATE_HOME || join(process.env.HOME,'.local/state'));
      const target=await readSharedOpenCodeService(join(stateHome,'opencode','service.json'),binary);
      sharedProbeTarget={...target,version:target.public.version,source:'shared'};
      return sharedProbeTarget;
    } catch { return null; }
  }

  function ensureWatcher(name) {
    if (name === 'diagnostics') {
      diagnosticsStarting = ensureDiagnostics().finally(() => { diagnosticsStarting = null; });
      return diagnosticsStarting;
    }
    if (alive(name) || outcomes.has(name)) return;
    const now = Date.now();
    const prior = retry.get(name);
    if (prior && now < prior.next) return;
    const rotation = rotationStartupGuard(diUpGuardInput(paths, config));
    if (!rotationLaunchAllowed(rotation) || (handoffLatched && rotation.state !== 'handoff')) {
      outcomes.set(name, status('blocked', 'rotation-startup-guard'));
      return;
    }
    if (rotation.state === 'handoff') handoffLatched = true;
    if (name !== 'observer' && !activeRelayConfig(paths, handoffLatched, config)) {
      outcomes.set(name, status('blocked', 'rotation-startup-guard'));
      return;
    }
    const [relative, args, extra] = watchers[name];
    const repo = watcherRoot();
    const target = join(repo, relative);
    if (locks[name]) archivePreviousBootLock(locks[name], linuxBootTime());
    if (realpathSync(target) !== target || !lstatSync(target).isFile()) blocked('release-worker-unavailable');
    const workerArgs = args();
    const owned = own(name, process.execPath, [target, ...workerArgs], repo, extra?.(), null);
    void owned.done.then(({code}) => {
      if (owned.closing) return;
      if (name === 'history' && code === 0 && Date.now() - owned.startedAt >= 7000000) {
        retry.delete(name);
      } else if (['observer', 'history', 'inbox'].includes(name) && (prior?.count ?? 0) < 1) {
        retry.set(name, { next: Date.now() + 15000, count: 1 });
        log(name, 'retry');
      } else outcomes.set(name, status('degraded', 'watcher-exited'));
    });
  }

  function observerLockAbsent() {
    try { lstatSync(join(paths.registry, `${instance}.lock`)); return false; }
    catch (error) { return error.code === 'ENOENT'; }
  }

  async function recoverStaleSharedObserver(nextTarget) {
    const owned = children.get('observer');
    const eligible = enabled && alive('supervisor') && releaseState.state === 'healthy' && !updatePending &&
      !stopUnconfirmedBlock && !handoffLatched && nextTarget?.source === 'shared' && !!nextTarget.identity &&
      observerTarget === nextTarget && Date.now() - sharedCheckedAt < 30000 && owned && alive('observer') &&
      !owned.closing && !outcomes.has('observer') && /^INSTANCE-[A-Z0-9][A-Z0-9_-]{0,62}$/.test(instance ?? '');
    let observation = null, unlocked = false;
    if (eligible) {
      try {
        privateDirectory(paths.registry);
        const selected = JSON.parse(privateFile(paths.selection, 32768));
        const manifest = JSON.parse(privateFile(paths.manifest, 32768));
        if (selected.instanceId === instance && openCodeSourceVersionConfigured(manifest, instance)) {
          observation = JSON.parse(privateFile(join(paths.registry, `${instance}.json`), snapshotLimit, true));
          unlocked = observerLockAbsent();
        }
      } catch { /* Missing or unverifiable data never authorizes recovery. */ }
    }
    const decision = observerRecoveryDecision({ observation, instance, startedAt: owned?.startedAt,
      now: Date.now(), prior: observerRecoverySample, eligible, unlocked, attempts: observerRecoveryAttempts });
    observerRecoverySample = decision.sample;
    observerRecoveryState = decision.state;
    if (decision.state !== 'restart-owned-watcher') return false;
    // Recheck the existing launch gate before stopping, and the same lock again.
    if (!rotationLaunchAllowed(diUpRotationGuard(paths, config)) || !observerLockAbsent() || children.get('observer') !== owned) return false;
    observerRecoveryAttempts++;
    observerRecoverySample = null;
    log('observer', 'retry', 'registry-observation-stale');
    if (!await stopOwned('observer')) {
      outcomes.set('observer', status('blocked', 'stop-unconfirmed'));
      observerRecoveryState = 'stop-unconfirmed';
      return true;
    }
    if (!observerLockAbsent()) {
      outcomes.set('observer', status('blocked', 'observer-lock-present'));
      observerRecoveryState = 'lock-present';
      return true;
    }
    // Normal reconciliation performs the fresh configuration/gate checks before
    // spawning. No extra exit retry for this recovery attempt.
    retry.set('observer', { next: 0, count: 1 });
    observerRecoveryState = 'restart-requested';
    // Force a new authenticated target check on the next reconciliation tick.
    sharedCheckedAt = 0;
    return true;
  }

  async function reconcile() {
    if (!enabled || busy || !alive('supervisor') || !active) return;
    busy = true;
    try {
      const rotation = rotationStartupGuard(diUpGuardInput(paths, config));
      if (!rotationLaunchAllowed(rotation) || (handoffLatched && rotation.state !== 'handoff')) {
        for (const name of ['observer', 'history', 'inbox', 'diagnostics']) {
          outcomes.set(name, status('blocked', 'rotation-startup-guard'));
        }
        await stopOwned('diagnostics');
        return;
      }
      if (rotation.state === 'handoff') handoffLatched = true;
      if (children.has('diagnostics') && (handoffLatched || releaseState.state === 'blocked' ||
          !diUpWatcherRotationGuard(paths, config, supervisorLease).allowed)) {
        outcomes.set('diagnostics', status('blocked', 'rotation-startup-guard'));
        await stopOwned('diagnostics');
      }
      const nextTarget=await refreshObserverTarget();
      const targetChanged=observerTarget && (!nextTarget || observerTarget.id!==nextTarget.id ||
        observerTarget.source!==nextTarget.source || observerTarget.port!==nextTarget.port || observerTarget.credential!==nextTarget.credential ||
        (nextTarget.identity && !sameSharedOpenCodeIdentity(observerTarget.identity,nextTarget.identity)));
      const observerReady=!targetChanged || await stopOwned('observer');
      if (!observerReady) {
        outcomes.set('observer',status('blocked','observer-stop-unconfirmed'));
      }
      if (observerReady) {
        observerTarget=nextTarget;
        if (targetChanged) {outcomes.delete('observer');retry.delete('observer');}
      }
      if (observerReady && !nextTarget && !outcomes.has('observer')) outcomes.set('observer',status('degraded','observer-source-unavailable'));
      if (observerReady && nextTarget && ['observer-source-unavailable','observer-stop-unconfirmed'].includes(outcomes.get('observer')?.reason)) outcomes.delete('observer');
      if (observerReady && !targetChanged) {
        if (await recoverStaleSharedObserver(nextTarget)) return;
      } else { observerRecoverySample = null; observerRecoveryState = 'not-eligible'; }
      if (!enabled || !alive('supervisor')) return;
      if (observerReady && !alive('observer') && !outcomes.has('observer') && nextTarget) {
        try {
          const selected = privateFile(paths.selection, 32768, true);
          if (!selected || !privateFile(paths.manifest, 32768, true)) {
            outcomes.set('observer', status('not-configured', 'select-opencode-sessions'));
          } else {
            instance = JSON.parse(selected).instanceId;
            if (!/^INSTANCE-[A-Z0-9][A-Z0-9_-]{0,62}$/.test(instance ?? '')) blocked('registry-selection-invalid');
            const manifest = JSON.parse(privateFile(paths.manifest, 32768));
            if (!openCodeSourceVersionConfigured(manifest, instance)) {
              outcomes.set('observer', status('degraded', 'opencode-version-unconfigured'));
            } else {
              archivePreviousBootLock(join(paths.registry, `${instance}.lock`), linuxBootTime());
              ensureWatcher('observer');
            }
          }
        } catch (error) { outcomes.set('observer', status('blocked', error instanceof LocalError ? error.message : 'registry-configuration-invalid')); }
      }
      try {
        const relayConfig = activeRelayConfig(paths, handoffLatched, config);
        if (!relayConfig) blocked('rotation-startup-guard');
        if (!privateFile(relayConfig, 32768, true)) {
          for (const name of ['history', 'inbox', 'diagnostics']) outcomes.set(name, status('not-configured', 'set-up-private-relay'));
          await stopOwned('diagnostics');
          return;
        }
        privateDirectory(paths.relay);
        const pem = JSON.parse(privateFile(relayConfig, 32768)).privateKeyPath;
        if (typeof pem !== 'string' || !isAbsolute(pem)) blocked('relay-configuration-invalid');
        privateDirectory(dirname(pem));
        withPrivateFile(pem, 32768, false, (_fd, info) => { if (info.size === 0) blocked('relay-configuration-invalid'); });
      } catch {
        for (const name of ['history', 'inbox', 'diagnostics']) outcomes.set(name, status('blocked', 'relay-configuration-invalid'));
        await stopOwned('diagnostics');
        return;
      }
      if (!config.historyBaseRef) outcomes.set('history', status('not-configured', 'set-up-history-refs'));
      for (const name of ['inbox', 'history']) {
        try { ensureWatcher(name); }
        catch { outcomes.set(name, status('blocked', 'release-worker-unavailable')); }
      }
      const diagnosticKey=diagnosticWorkerPlan(paths,active,config.agentObservation,false).key;
      if (diagnosticsRelease !== diagnosticKey) {
        if (!await stopOwned('diagnostics')) {
          outcomes.set('diagnostics',status('blocked','diagnostic-stop-unconfirmed'));
          agentObservation=status('blocked','diagnostic-stop-unconfirmed');
          return;
        }
        const previous = outcomes.get('diagnostics');
        if (diagnosticsRelease !== null && (previous?.stage === 'bootstrap' || previous?.reason === 'release-worker-unavailable')) {
          outcomes.delete('diagnostics');
        }
        capacity = null;
        diagnosticsRelease = diagnosticKey;
      }
      try { await ensureWatcher('diagnostics'); }
      catch (error) { outcomes.set('diagnostics', status('blocked',error instanceof LocalError?error.message:'release-worker-unavailable')); }
    } finally { busy = false; }
  }

  async function current() {
    const stopped = status('degraded', 'not-running');
    let stopMarker;
    try { stopMarker = readStopUnconfirmed(paths); } catch { stopMarker = { component: 'unknown' }; }
    if (stopUnconfirmedBlock || stopMarker) {
      const component = stopUnconfirmedBlock?.component
        ?? (stopMarker.component !== 'unknown' ? stopMarker.component : 'supervisor');
      outcomes.set(component, status('blocked','stop-unconfirmed'));
      releaseState = status('blocked','stop-unconfirmed');
    }
    const ownedRelease = alive('supervisor') && active;
    const [oc, checks, health, usage] = await Promise.all([
      config.observerSource === 'shared' ?
        (outcomes.get('observer')?.reason !== 'observer-stop-unconfirmed' && sharedProbeTarget && observerTarget===sharedProbeTarget && Date.now()-sharedCheckedAt<30000 ?
          status('healthy','authenticated-shared-loopback',{version:sharedProbeTarget.version}) : status('degraded','observer-source-unavailable')) : openCodeHealth(),
      ownedRelease ? Promise.all(['api', 'web', 'proxy'].map(loopbackProbe)) : [],
      ownedRelease ? localGet(3000, '/api/agents/health') : null,
      ownedRelease && config.taskMetricsDir ? localGet(3000, '/api/agents/task-usage') : null
    ]);
    const api = health?.value?.schemaVersion === 1 && health.value.status === 'local' &&
      health.value.readOnly === true && health.value.executionAuthorized === false ? health.value : null;
    const ui = ownedRelease && checks.every(x => x === 'healthy') && api ?
      status('healthy', 'api-ui-proxy-agents-health') : status('degraded', 'owned-health-unverified');
    const readJson = path => {
      const limit = path === paths.spool || path === join(paths.history, 'di-relay-conversation-history.json')
        ? RELAY_SNAPSHOT_BYTES : snapshotLimit;
      try { return JSON.parse(privateFile(path, limit, true)); } catch { return null; }
    };
    const sourceReady = observerTarget?.source === (config.observerSource??'dedicated') && oc.state==='healthy';
    const selected = sourceReady && instance && alive('observer') ? children.get('observer') : null;
    const observer = ['observer-stop-unconfirmed','stop-unconfirmed','observer-lock-present'].includes(outcomes.get('observer')?.reason) ? outcomes.get('observer') : stateFor('observer', selected ?
      registryEvidence(api?.registry, readJson(join(paths.registry, `${instance}.json`)), instance, selected.startedAt) : stopped,
    observerTarget ? stopped : status('degraded', 'observer-source-unavailable'));
    const historyRecord = readJson(join(paths.history, 'di-relay-conversation-history.json'));
    const history = stateFor('history', api?.history?.status === 'fresh' && api.history.source === 'github-provider-observation' &&
      Date.parse(api.history.observedAt) >= children.get('history')?.startedAt ?
      status('healthy', 'history-fresh') : status('degraded', 'history-stale-or-unavailable'), stopped);
    const inboxRecord = alive('inbox') ? readJson(paths.spool) : null;
    const run = diagnosticsRun;
    const linked = run && enabled && !updatePending && !diagnosticsDraining &&
      run.owned === children.get('diagnostics') && !run.owned.closing && run.owned.child.connected && alive('diagnostics') &&
      run.supervisor === children.get('supervisor') && !run.supervisor.closing && alive('supervisor') &&
      run.lease === supervisorLease && run.sha === active && releaseState.state !== 'blocked' && !handoffLatched;
    const leaseVerified = linked && diUpWatcherRotationGuard(paths, config, run.lease).allowed;
    const observedCapacity = diagnosticCapacityStatus(leaseVerified ? capacity : null);
    const diagnostics = { running: false, ready: false, supervisorLinked: false, ...(outcomes.get('diagnostics') ?? (leaseVerified && run.initialized ? {
      ...observedCapacity, running: true, ready: observedCapacity.reason !== 'diagnostic-mailbox-unverified',
      supervisorLinked: true, sha: run.sha
    } : linked && !leaseVerified ? status('blocked', 'rotation-startup-guard') :
      enabled && ownedRelease ? status('degraded', 'diagnostic-bootstrap-pending', { stage: 'bootstrap' }) : stopped)) };
    const relay = relayEvidence(Date.parse(inboxRecord?.checkedAt) >= children.get('inbox')?.startedAt ? inboxRecord : null,
      history.state === 'healthy' ? historyRecord : null, leaseVerified ? capacity : null);
    const inbox = stateFor('inbox', relay.reason === 'inbox-unverified' ? status('degraded', relay.reason) :
      status('healthy', 'private-inbox-observed'), stopped);
    const observation=(!config.agentObservation && agentObservation.reason!=='agent-observation-settings-invalid')?
      agentObservation : !alive('diagnostics')&&outcomes.has('diagnostics')?
        status('blocked','agent-observation-worker-blocked') :
        agentObservation.state==='healthy'&&observedCapacity.reason==='diagnostic-mailbox-unverified'?
          status('degraded','agent-observation-awaiting-proof') : agentObservation;
    const totalTasks = usage?.value?.snapshot?.totalTasks;
    const metrics = !config.taskMetricsDir ? status('not-configured', 'optional-task-metrics') :
      usage?.value?.schemaVersion === 1 && usage.value.readOnly === true && usage.value.executionAuthorized === false &&
      usage.value.status === 'ok' && Number.isSafeInteger(totalTasks) && totalTasks >= 0 ?
        status('healthy', 'local-task-snapshot-readable', { tasks: totalTasks }) : status('degraded', 'task-metrics-unverified');
    const provenance = config.releaseMode === 'local-head' ? { provenance: 'local-head' } : {};
    let observedOpenCode;
    if (stopUnconfirmedBlock?.component === 'opencode') {
      observedOpenCode = outcomes.get('opencode') ?? status('blocked','stop-unconfirmed');
    } else if (provisionalOpencode) {
      const sameChild = children.get('opencode') === provisionalOpencode;
      const childAlive = sameChild && alive('opencode');
      const confirmedReady = provisionalHealth?.provisional === provisionalOpencode && provisionalHealth.state === 'ready';
      if (!childAlive) {
        observedOpenCode = status('degraded','opencode-health-unverified');
        if (!provisionalCleanupPromise) {
          void cleanupProvisionalOpencode().then(cleaned => {
            outcomes.set('opencode', status('blocked', cleaned ? 'opencode-health-unverified' : 'stop-unconfirmed'));
          });
        }
      } else if (confirmedReady && oc.state !== 'healthy') {
        observedOpenCode = status('degraded','opencode-health-unverified');
      } else {
        observedOpenCode = status('degraded', confirmedReady ? 'opencode-provisional-ready' : 'opencode-provisional-pending');
      }
    } else {
      observedOpenCode = oc;
    }
    return { enabled, updatePending, release: { ...releaseState, sha: active, ...provenance }, ui, opencode: observedOpenCode,
      observer: {...observer,source:config.observerSource??'dedicated',watchdog:{ attempts:observerRecoveryAttempts,state:observerRecoveryState }}, history, inbox,
      diagnostics, diagnosticsEpoch: diagnosticsEpochStatus(paths), agentObservation:observation,
      relay: inbox.state === 'not-configured' ? inbox : relay, metrics,
      logs: outcomes.get('logs') ?? status('healthy', 'redacted-event-log') };
  }

  let operation = Promise.resolve();
  async function handle(command) {
    if (command === 'status') return current();
    if (command === 'start' || command === 'update') {
      const before=diUpStartPreflight(paths,config,command==='start'&&enabled&&alive('supervisor'));
      if(before)return before;
      while (busy) await sleep(50);
      busy=true;
      try {
        const afterWait=diUpStartPreflight(paths,config,command==='start'&&enabled&&alive('supervisor'));
        if(afterWait)return afterWait;
        for (const [name, outcome] of outcomes) if (outcome.state === 'not-configured' || name !== 'diagnostics') outcomes.delete(name);
        retry.clear();
        return await start();
      } finally {busy=false;}
    }
    enabled = false;
    while (busy) await sleep(50);
    if (!await stopOwned('diagnostics')) {
      releaseState = status('blocked', 'stop-unconfirmed');
      return releaseState;
    }
    const stopNames = ['observer', 'history', 'inbox', 'supervisor'];
    const stopResults = await Promise.all(stopNames.map(async name => [name, await stopOwned(name)]));
    releaseSupervisorLease();
    let provisionalCleaned = true;
    if (provisionalCleanupPromise || provisionalOpencode) {
      provisionalCleaned = await (provisionalCleanupPromise ?? cleanupProvisionalOpencode());
    } else if (provisionalCleanupFailed || stopUnconfirmedBlock?.component === 'opencode') {
      const retried = await stopOwned('opencode');
      if (retried) {
        provisionalCleanupFailed = false;
        provisionalOpencode = null;
        provisionalHealth = null;
      }
      provisionalCleaned = retried;
    }
    active = null;
    updatePending = false;
    releaseState = status('degraded', 'stopped');
    const stopFailed = stopResults.filter(([, ok]) => !ok).map(([name]) => name);
    let priorMarker;
    try { priorMarker = readStopUnconfirmed(paths); } catch { priorMarker = { component: 'unknown', token: null }; }
    if (stopFailed.length > 0 || !provisionalCleaned || provisionalCleanupFailed) {
      releaseState = status('blocked', 'stop-unconfirmed');
      if (!priorMarker && !stopUnconfirmedBlock && stopFailed.length > 0) recordStopUnconfirmed(stopFailed[0]);
      return status('blocked', 'stop-unconfirmed');
    }
    if (stopUnconfirmedBlock || priorMarker) {
      const block = stopUnconfirmedBlock;
      const sameController = Boolean(block && block.token === controllerId);
      const ownOpenCodeFailure = Boolean(sameController && block.component === 'opencode' && provisionalCleaned &&
        (!priorMarker || (priorMarker.token === controllerId && priorMarker.component === 'opencode')));
      if (ownOpenCodeFailure) {
        let cleared = true;
        if (priorMarker) {
          try {
            privateFile(join(paths.control, STOP_UNCONFIRMED), 1024, true);
            unlinkSync(join(paths.control, STOP_UNCONFIRMED));
          } catch { cleared = false; }
        }
        if (!cleared) {
          releaseState = status('blocked', 'stop-unconfirmed');
          return status('blocked', 'stop-unconfirmed');
        }
        stopUnconfirmedBlock = null;
        provisionalCleanupFailed = false;
        outcomes.delete('opencode');
        releaseState = status('degraded', 'stopped');
      } else if (!priorMarker && block && sameController) {
        // Explicit operator reconciliation: marker absent after verification;
        // revalidate that all owned handles are closed and no DI service ports remain.
        const noUncertainChildren = [...children.entries()].every(([name, owned]) => {
          if (name === 'opencode' && !provisionalOpencode && !provisionalCleanupFailed && !provisionalCleanupPromise) return true;
          return owned.child.exitCode !== null || owned.child.signalCode !== null;
        });
        const portsVerified = block.component !== 'supervisor' || await portsFree([3000, 4200]);
        if (!noUncertainChildren || !portsVerified || provisionalOpencode || provisionalCleanupFailed || provisionalCleanupPromise) {
          releaseState = status('blocked', 'stop-unconfirmed');
          return status('blocked', 'stop-unconfirmed');
        }
        stopUnconfirmedBlock = null;
        provisionalCleanupFailed = false;
        outcomes.delete(block.component);
        releaseState = status('degraded', 'stopped');
      } else {
        releaseState = status('blocked', 'stop-unconfirmed');
        return status('blocked', 'stop-unconfirmed');
      }
    }
    if (config.observerSource==='shared') return status('healthy','di-stopped-shared-opencode-untouched');
    if (opencodePid()) return status('healthy', 'di-stopped-opencode-retained');
    return status('healthy', 'di-stopped');
  }

  const server = createServer((req, res) => {
    const command = req.url?.slice(1);
    if (req.method !== 'POST' || !commands.includes(command) || command === 'logs') { res.writeHead(404).end(); return; }
    const work = command === 'status' ? handle(command) : (operation = operation.catch(() => {}).then(() => handle(command)));
    void work.then(value => {
      if (command === 'stop' && value.state === 'healthy') {
        res.once('finish', () => { if (!enabled) { clearInterval(timer); server.close(); } });
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    },
      error => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(
        status('blocked', error instanceof LocalError ? error.message : 'configuration-or-state-invalid'))));
  });
  server.on('error', () => { process.exitCode = 1; });
  server.listen(paths.socket);
  const timer = setInterval(() => {
    if (provisionalOpencode && !provisionalCleanupPromise &&
        (!alive('opencode') || children.get('opencode') !== provisionalOpencode)) {
      void cleanupProvisionalOpencode().then(cleaned => {
        outcomes.set('opencode', status('blocked', cleaned ? 'opencode-health-unverified' : 'stop-unconfirmed'));
      });
    }
    void reconcile().catch(() => {});
  }, interval);
  server.once('error', () => clearInterval(timer));
}

async function controlRequest(paths, command) {
  const socket = lstatSync(paths.socket);
  if (!socket.isSocket() || !isPrivate(socket, 0o700)) blocked('control-socket-unverified');
  return (await wire({ socketPath: paths.socket, path: `/${command}`, method: 'POST' }, 'application/json', CONTROL_REQUEST_TIMEOUT_MS)).value;
}

async function controller(paths) {
  try { return await controlRequest(paths, 'status'); }
  catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ECONNREFUSED') throw error;
  }
  return null;
}

async function main(command) {
  const base = resolve(process.env.XDG_STATE_HOME || join(process.env.HOME, '.local/state'));
  const paths = layout(base);
  if (!compatibleNode(process.versions.node)) blocked('unsupported-node');
  if (command === '_controller') {
    privateDirectory(paths.control);
    verifyReleaseDirectory(paths.control, root);
    if (await controller(paths)) return;
    try { unlinkSync(paths.socket); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    startController(paths);
    return;
  }
  if (!commands.includes(command)) blocked('invalid-command');
  if (['start', 'update'].includes(command)) {
    try { privateDirectory(paths.control); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!rotationLaunchAllowed(diUpPreflightRotation(paths))) {
      console.log(JSON.stringify(status('blocked', 'rotation-startup-guard')));
      process.exitCode = 1;
      return;
    }
  }
  mkdirSync(base, { recursive: true, mode: 0o700 });
  privateDirectory(paths.control, true);
  verifyReleaseDirectory(paths.control, root);
  if (command === 'logs') {
    for (const suffix of ['.1', '']) {
      const text = privateFile(join(paths.control, `events.log${suffix}`), 65536, true);
      for (const line of (text ?? '').split('\n')) {
        try {
          const { at, component, event, reason } = JSON.parse(line);
          if (new Date(at).toISOString() === at && processNames.includes(component) &&
              [...supervisorEvents, ...childEvents].includes(event)) {
            const allowedReason = stageErrors.includes(reason) ||
              (component === 'diagnostics' && event === 'diagnostic-blocked' && diagnosticStages.includes(reason)) ||
              (component === 'observer' && event === 'retry' && reason === 'registry-observation-stale');
            console.log(JSON.stringify({ at, component, event, ...(allowedReason ? { reason } : {}) }));
          }
        } catch { /* No raw output. */ }
      }
    }
    return;
  }
  let snapshot = await controller(paths);
  if (['start', 'update'].includes(command) && !rotationLaunchAllowed(diUpPreflightRotation(paths))) {
    console.log(JSON.stringify(status('blocked', 'rotation-startup-guard')));
    process.exitCode = 1;
    return;
  }
  if (!snapshot && ['status', 'stop'].includes(command)) {
    let persistedStop;
    try { persistedStop = readStopUnconfirmed(paths); } catch { persistedStop = { component: 'unknown' }; }
    if (persistedStop) {
      console.log(JSON.stringify(status('blocked', 'stop-unconfirmed')));
      process.exitCode = 1;
      return;
    }
    const shared = settings(paths).observerSource==='shared';
    const retained = shared ? null : existingServer(paths);
    const ownsServer = retained && ownsLoopbackListener(retained.pid, port);
    const free = await portsFree(shared || ownsServer ? [3000, 4200] : [3000, 4200, port]);
    const baseStatus = status(free ? 'degraded' : 'blocked', free ?
      (ownsServer ? 'di-stopped-opencode-retained' : 'di-not-running') : 'foreign-or-unknown-port');
    console.log(JSON.stringify(command === 'status' ?
      { ...baseStatus, diagnosticsEpoch: diagnosticsEpochStatus(paths) } : baseStatus));
    process.exitCode = free && command === 'stop' ? 0 : free ? 2 : 1;
    return;
  }
  if (!snapshot) {
    privateFile(paths.lock, 1024, true);
    if (['start', 'update'].includes(command) && !rotationLaunchAllowed(diUpPreflightRotation(paths))) {
      console.log(JSON.stringify(status('blocked', 'rotation-startup-guard')));
      process.exitCode = 1;
      return;
    }
    const daemon = spawn('/usr/bin/flock', ['-n', '-F', paths.lock, process.execPath, script, '_controller'], {
      detached: true, stdio: 'ignore'
    });
    daemon.once('error', () => {});
    daemon.unref();
    for (let attempt = 0; attempt < 30 && !snapshot; attempt++) {
      await sleep(100);
      snapshot = await controller(paths);
    }
    if (!snapshot) blocked('controller-lock-or-startup');
  }
  let result = command === 'status' ? snapshot : await controlRequest(paths, command);
  if (['start', 'update'].includes(command) && result.state === 'degraded') {
    const deadline = Date.now() + 480000;
    do {
      result = await controlRequest(paths, 'status');
      const pendingReasons = ['server-auth-or-version-unverified', 'server-listener-unverified',
        'inbox-unverified', 'history-stale-or-unavailable', 'registry-observation-unverified', 'registry-observation-stale',
        'diagnostic-mailbox-unverified', 'diagnostic-bootstrap-pending', 'opencode-provisional-pending', 'opencode-provisional-ready', 'opencode-health-unverified',
        'stop-unconfirmed'];
      const componentsReady = result.ui.state === 'healthy' && !result.updatePending &&
        !pendingReasons.some(reason => [result.opencode, result.inbox, result.history,
          result.observer, result.diagnostics].some(component => component.reason === reason));
      if (result.release.state === 'blocked' || componentsReady || Date.now() >= deadline) break;
      await sleep(2000);
    } while (Date.now() < deadline);
  }
  console.log(JSON.stringify(result));
  const required = ['release', 'ui', 'opencode', 'observer', 'history', 'inbox', 'diagnostics', 'relay', 'logs'];
  if (result.metrics?.state !== 'not-configured') required.push('metrics');
  if (result.agentObservation && result.agentObservation.state !== 'not-configured') required.push('agentObservation');
  const states = result.state ? [result.state] : required.map(name => result[name]?.state ?? 'degraded');
  process.exitCode = states.includes('blocked') ? 1 :
    states.every(state => state === 'healthy') && !result.updatePending ? 0 : 2;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.argv[2]).catch(error => {
    console.log(JSON.stringify(status('blocked', error instanceof LocalError ? error.message : 'configuration-or-state-invalid')));
    process.exitCode = 1;
  });
}
