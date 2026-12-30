import { spawn } from 'node:child_process';
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  beginRotationStartupGuard, rotationLaunchAllowed, validateInheritedRotationLease
} from './di-rotation-startup-guard.mjs';

const BOOTSTRAP_ENV = 'DI_ROTATION_BOOTSTRAP';
const DEFAULT_TIMEOUT_MS = 10000;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 120000;

export function linuxMonotonicMs() {
  const raw = readFileSync('/proc/uptime', 'utf8').trim();
  const match = /^(\d+)\.(\d+)/.exec(raw);
  if (!match) throw new Error('invalid Linux monotonic clock');
  const value = Number(match[1]) * 1000 + Number((match[2] + '000').slice(0, 3));
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('invalid Linux monotonic clock');
  return value;
}

const blockedDecision = reason => Object.freeze({
  schemaVersion: 1, mode: 'di-rotation-startup-guard', state: 'blocked', reason,
  rotationObserved: true, legacyCompatible: false, blockLaunch: true,
  executionAuthorized: false, providerVerified: false, automaticActivation: false,
  automaticReplay: false, externalNetworkUsed: false
});

function serialiseIdentity(item) {
  return {
    path: item.path,
    dev: String(item.dev),
    ino: String(item.ino),
    uid: String(item.uid),
    mode: String(item.mode)
  };
}

export function leaseExpectation(gate) {
  return {
    anchorIdentity: serialiseIdentity(gate.anchorIdentity),
    layoutIdentities: gate.layoutIdentities.map(serialiseIdentity)
  };
}

export function provisionRotationAnchor(path) {
  if (typeof path !== 'string' || path.length === 0 || path.length > 4096 ||
      !isAbsolute(path) || resolve(path) !== path) throw new Error('invalid anchor path');
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n || (info.mode & 0o7777n) !== 0o600n) throw new Error('invalid anchor');
    if (realpathSync(path) !== path) throw new Error('invalid anchor');
  } finally {
    closeSync(fd);
  }
  return path;
}

function parseInput(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid bootstrap input');
  const keys = ['stateDir', 'diagnosticDir', 'controlDir', 'relayConfig', 'rotationAnchor'];
  if (!Object.prototype.hasOwnProperty.call(value, 'stateDir') ||
      Object.keys(value).some(key => !keys.includes(key) && key !== 'epochPointer' && key !== 'root') ||
      keys.some(key => !Object.prototype.hasOwnProperty.call(value, key))) throw new Error('invalid bootstrap input');
  const out = {};
  for (const key of keys) {
    if (typeof value[key] !== 'string') throw new Error('invalid bootstrap input');
    out[key] = value[key];
  }
  if (Object.prototype.hasOwnProperty.call(value, 'epochPointer')) {
    if (typeof value.epochPointer !== 'string') throw new Error('invalid bootstrap input');
    out.epochPointer = value.epochPointer;
  }
  if (Object.prototype.hasOwnProperty.call(value, 'root')) {
    if (typeof value.root !== 'string') throw new Error('invalid bootstrap input');
    out.root = value.root;
  }
  return out;
}

function parseExpected(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      !value.anchorIdentity || !Array.isArray(value.layoutIdentities)) throw new Error('invalid bootstrap expectation');
  const identity = item => {
    if (!item || typeof item !== 'object' || Array.isArray(item) ||
        Object.keys(item).sort().join(',') !== 'dev,ino,mode,path,uid') throw new Error('invalid bootstrap identity');
    for (const key of ['path', 'dev', 'ino', 'uid', 'mode']) if (typeof item[key] !== 'string') throw new Error('invalid bootstrap identity');
    return item;
  };
  return {
    anchorIdentity: identity(value.anchorIdentity),
    layoutIdentities: value.layoutIdentities.map(identity)
  };
}

function validTimeout(value) {
  return Number.isSafeInteger(value) && value >= MIN_TIMEOUT_MS && value <= MAX_TIMEOUT_MS;
}

export function parseBootstrapRequest(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 32768) throw new Error('invalid bootstrap request');
  const value = JSON.parse(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join(',') !== 'deadlineMs,directoryFds,expected,fd,input,nonce,timeoutMs,version' ||
      value.version !== 1 || !Number.isSafeInteger(value.fd) || value.fd < 3 ||
      !Number.isSafeInteger(value.deadlineMs) || value.deadlineMs < 0 ||
      typeof value.nonce !== 'string' || !/^[a-f0-9]{32,128}$/.test(value.nonce) ||
      !validTimeout(value.timeoutMs) || !Array.isArray(value.directoryFds) || value.directoryFds.length > 32 ||
      value.directoryFds.some(fd => !Number.isSafeInteger(fd) || fd < 3 || fd === value.fd) ||
      new Set(value.directoryFds).size !== value.directoryFds.length) throw new Error('invalid bootstrap request');
  const expected = parseExpected(value.expected);
  if (value.directoryFds.length !== expected.layoutIdentities.length) throw new Error('invalid bootstrap request');
  return {
    version: 1,
    fd: value.fd,
    directoryFds: [...value.directoryFds],
    deadlineMs: value.deadlineMs,
    nonce: value.nonce,
    timeoutMs: value.timeoutMs,
    input: parseInput(value.input),
    expected
  };
}

export function bootstrapRequestFromEnv(env = process.env) {
  return parseBootstrapRequest(env?.[BOOTSTRAP_ENV]);
}

function sendMessage(send, message) {
  return new Promise((resolve, reject) => {
    try {
      send(message, error => error ? reject(error) : resolve());
    } catch (error) {
      reject(error);
    }
  });
}

const waitForChannelMessage = (request, type) => new Promise(resolve => {
  let finished = false;
  const finish = value => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    process.off('message', onMessage);
    process.off('disconnect', onDisconnect);
    resolve(value);
  };
  const onMessage = message => {
    if (!message || typeof message !== 'object' || Array.isArray(message) ||
        message.version !== 1 || message.nonce !== request.nonce) {
      finish({ ok: false, reason: 'bootstrap-channel-invalid' });
      return;
    }
    if (message.type === 'ABORT') finish({ ok: false, reason: 'bootstrap-aborted' });
    else if (message.type === type) finish({ ok: true });
    else finish({ ok: false, reason: 'bootstrap-channel-invalid' });
  };
  const onDisconnect = () => finish({ ok: false, reason: 'bootstrap-disconnected' });
  const timer = setTimeout(() => finish({ ok: false, reason: 'bootstrap-timeout' }), request.timeoutMs);
  process.on('message', onMessage);
  process.once('disconnect', onDisconnect);
});

export async function runRotationStartupBootstrapChild(request, io = {}) {
  const send = io.send ?? (typeof process.send === 'function' ? process.send.bind(process) : null);
  const wait = io.waitForMessage ?? (type => waitForChannelMessage(request, type));
  const check = () => {
    const checked = validateInheritedRotationLease(request.input, request.expected, request.fd, request.directoryFds);
    return io.checkDecision ? io.checkDecision(checked) : checked;
  };
  const monotonicMs = io.monotonicMs ?? linuxMonotonicMs;
  const expired = () => {
    try { return monotonicMs() > request.deadlineMs; } catch { return true; }
  };
  if (!send) return { ok: false, decision: blockedDecision('rotation-state-unverified') };
  const reject = async (decision) => {
    try { await sendMessage(send, { version: 1, type: 'REJECTED', nonce: request.nonce, reason: decision.reason }); }
    catch { /* channel closed */ }
    return { ok: false, decision };
  };
  if (expired()) return reject(blockedDecision('rotation-state-unverified'));
  const initial = check();
  if (!rotationLaunchAllowed(initial)) return reject(initial);
  if (expired()) return reject(blockedDecision('rotation-state-unverified'));
  const go = io.waitForMessage ? null : wait('GO');
  try { await sendMessage(send, { version: 1, type: 'VALIDATED', nonce: request.nonce }); }
  catch { return { ok: false, decision: blockedDecision('rotation-state-unverified') }; }
  const reply = await (go ?? wait('GO'));
  if (!reply?.ok || expired()) return { ok: false, decision: blockedDecision('rotation-state-unverified') };
  let recheck = check();
  if (!rotationLaunchAllowed(recheck)) return reject(recheck);
  if (expired()) return reject(blockedDecision('rotation-state-unverified'));
  const commit = io.confirmAck ? wait('COMMIT') : null;
  try { await sendMessage(send, { version: 1, type: 'ACK', nonce: request.nonce }); }
  catch { return { ok: false, decision: blockedDecision('rotation-state-unverified') }; }
  if (commit) {
    if (!(await commit)?.ok || expired()) return { ok: false, decision: blockedDecision('rotation-state-unverified') };
    recheck = check();
    if (!rotationLaunchAllowed(recheck)) return reject(recheck);
    if (expired()) return reject(blockedDecision('rotation-state-unverified'));
  }
  return {
    ok: true, decision: recheck,
    lease: { fd: request.fd, directoryFds: [...request.directoryFds], input: request.input, expected: request.expected }
  };
}

export async function bootstrapEntryFromEnv(env = process.env) {
  let request;
  try { request = bootstrapRequestFromEnv(env); }
  catch { return { ok: false, decision: blockedDecision('rotation-state-unverified') }; }
  return runRotationStartupBootstrapChild(request);
}

function waitForClose(child, timeoutMs, alreadyClosed = () => false) {
  if (alreadyClosed()) return Promise.resolve(true);
  return new Promise(resolve => {
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('close', onClose);
      resolve(value);
    };
    const onClose = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    if (alreadyClosed()) { finish(true); return; }
    child.once('close', onClose);
  });
}

async function abortBootstrappedChild(child, nonce, isClosed) {
  if (!child) return true;
  if (isClosed()) return true;
  try {
    if (child.connected) child.send({ version: 1, type: 'ABORT', nonce });
  } catch { /* channel already closed */ }
  if (await waitForClose(child, 500, isClosed)) return true;
  try { child.kill('SIGTERM'); } catch { return false; }
  return await waitForClose(child, 2000, isClosed);
}

export async function spawnRotationBootstrapped({
  input,
  args,
  cwd,
  env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  onValidated = null,
  confirmAck = false,
  gate: providedGate = null,
  monotonicMs = linuxMonotonicMs
}) {
  if (!Array.isArray(args) || args.length === 0 || args.some(arg => typeof arg !== 'string')) {
    return { started: false, decision: blockedDecision('rotation-state-unverified'), child: null, gate: null, stopUnconfirmed: false };
  }
  if (!validTimeout(timeoutMs)) {
    return { started: false, decision: blockedDecision('rotation-state-unverified'), child: null, gate: null, stopUnconfirmed: false };
  }
  let parsedInput;
  try { parsedInput = parseInput(input); }
  catch { return { started: false, decision: blockedDecision('rotation-state-unverified'), child: null, gate: null, stopUnconfirmed: false }; }
  let gate = providedGate;
  const ownsGate = gate === null;
  if (ownsGate) {
    gate = beginRotationStartupGuard(parsedInput);
    if (!rotationLaunchAllowed(gate.decision)) {
      return { started: false, decision: gate.decision, child: null, gate: null, stopUnconfirmed: false };
    }
  } else {
    try {
      gate.assertCurrent();
      const checked = gate.recheck();
      if (!rotationLaunchAllowed(checked)) {
        return { started: false, decision: checked, child: null, gate: null, stopUnconfirmed: false };
      }
    } catch {
      return { started: false, decision: blockedDecision('rotation-state-unverified'), child: null, gate: null, stopUnconfirmed: false };
    }
  }
  let deadlineMs;
  try { deadlineMs = monotonicMs() + timeoutMs; }
  catch { if (ownsGate) gate.release(); return { started: false, decision: blockedDecision('rotation-state-unverified'), child: null, gate: null, stopUnconfirmed: false }; }
  if (!Number.isSafeInteger(deadlineMs)) {
    if (ownsGate) gate.release();
    return { started: false, decision: blockedDecision('rotation-state-unverified'), child: null, gate: null, stopUnconfirmed: false };
  }
  const nonce = randomBytes(16).toString('hex');
  const expected = leaseExpectation(gate);
  if (!Array.isArray(gate.layoutFds) || gate.layoutFds.length !== expected.layoutIdentities.length) {
    if (ownsGate) { try { gate.release(); } catch { /* invalidated */ } }
    return { started: false, decision: blockedDecision('rotation-state-unverified'), child: null, gate: null, stopUnconfirmed: false };
  }
  const byPath = (left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
  const layoutFds = [...gate.layoutFds].sort(byPath);
  for (let index = 0; index < layoutFds.length; index++) {
    if (layoutFds[index].path !== [...expected.layoutIdentities].sort(byPath)[index].path) {
      if (ownsGate) { try { gate.release(); } catch { /* invalidated */ } }
      return { started: false, decision: blockedDecision('rotation-state-unverified'), child: null, gate: null, stopUnconfirmed: false };
    }
  }
  const request = {
    version: 1, fd: 4, directoryFds: layoutFds.map((_, index) => 5 + index),
    nonce, deadlineMs, timeoutMs, input: parsedInput, expected
  };
  let child;
  try {
    child = spawn(process.execPath, args, {
      cwd,
      env: { ...env, [BOOTSTRAP_ENV]: JSON.stringify(request) },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc', gate.leaseFd, ...layoutFds.map(item => item.fd)],
      detached: false
    });
  } catch {
    if (ownsGate) gate.release();
    return { started: false, decision: blockedDecision('rotation-state-unverified'), child: null, gate: null, stopUnconfirmed: false };
  }
  let closeConfirmed = false;
  child.once('close', () => { closeConfirmed = true; });
  return await new Promise(resolve => {
    let settled = false;
    const isClosed = () => closeConfirmed;
    const finish = async result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('error', onError);
      child.off('exit', onExit);
      if (!result.started) {
        const closed = await abortBootstrappedChild(child, nonce, isClosed);
        if (ownsGate) {
          try { gate.release(); } catch { /* invalidated before release */ }
        }
        resolve({ ...result, gate: null, child: closed ? null : child, stopUnconfirmed: !closed, isClosed });
        return;
      }
      resolve(result);
    };
    const fail = decision => finish({
      started: false,
      decision: decision?.state === 'blocked' ? decision : blockedDecision('rotation-state-unverified'),
      child: null,
      gate: null
    });
    let validated = false;
    let goSent = false;
    let ackReceived = false;
    let acceptedDecision = null;
    const timer = setTimeout(() => { void fail(blockedDecision('rotation-state-unverified')); }, timeoutMs);
    const onError = () => { void fail(blockedDecision('rotation-state-unverified')); };
    const onExit = () => { void fail(blockedDecision('rotation-state-unverified')); };
    const onMessage = async message => {
      if (settled) return;
      if (!message || typeof message !== 'object' || Array.isArray(message) ||
          message.version !== 1 || message.nonce !== nonce) {
        void fail(blockedDecision('rotation-state-unverified'));
        return;
      }
      if (message.type === 'REJECTED') {
        void fail(blockedDecision(typeof message.reason === 'string' && message.reason.startsWith('rotation-')
          ? message.reason : 'rotation-state-unverified'));
        return;
      }
      if (message.type === 'ACK') {
        if (!goSent || !acceptedDecision || ackReceived) {
          void fail(blockedDecision('rotation-state-unverified'));
          return;
        }
        ackReceived = true;
        try {
          if (confirmAck) {
            gate.assertCurrent();
            acceptedDecision = gate.recheck();
            if (!rotationLaunchAllowed(acceptedDecision)) {
              void fail(acceptedDecision);
              return;
            }
          }
          if (monotonicMs() > deadlineMs) throw new Error('bootstrap deadline elapsed');
          if (confirmAck) await sendMessage(child.send.bind(child), { version: 1, type: 'COMMIT', nonce });
          await finish({ started: true, decision: acceptedDecision, child, gate, nonce, isClosed });
        } catch {
          void fail(blockedDecision('rotation-state-unverified'));
        }
        return;
      }
      if (message.type !== 'VALIDATED' || validated || goSent) {
        void fail(blockedDecision('rotation-state-unverified'));
        return;
      }
      validated = true;
      try {
        if (typeof onValidated === 'function') await onValidated({ child, gate });
        if (settled) return;
        gate.assertCurrent();
        const recheck = gate.recheck();
        if (!rotationLaunchAllowed(recheck)) {
          void fail(recheck);
          return;
        }
        acceptedDecision = recheck;
        goSent = true;
        let nowMs;
        try { nowMs = monotonicMs(); } catch { nowMs = deadlineMs + 1; }
        if (nowMs > deadlineMs) {
          void fail(blockedDecision('rotation-state-unverified'));
          return;
        }
        await new Promise((resolveSend, rejectSend) => {
          try {
            child.send({ version: 1, type: 'GO', nonce }, error => error ? rejectSend(error) : resolveSend());
          } catch (error) { rejectSend(error); }
        });
      } catch {
        void fail(blockedDecision('rotation-state-unverified'));
      }
    };
    child.once('error', onError);
    child.once('exit', onExit);
    child.on('message', onMessage);
  });
}

export function verifiedLeaseView(lease) {
  const check = () => validateInheritedRotationLease(lease.input, lease.expected, lease.fd, lease.directoryFds);
  return Object.freeze({
    fd: lease.fd,
    directoryFds: [...lease.directoryFds],
    input: lease.input,
    expected: lease.expected,
    recheck: check,
    assertCurrent() {
      const decision = check();
      if (!rotationLaunchAllowed(decision)) throw new Error('DI rotation startup lease unverified');
      return true;
    }
  });
}

export function parseProvisionAnchorArgs(args) {
  if (!Array.isArray(args) || args.length === 0 || (args.length === 1 && args[0] === '--help')) return null;
  if (args.length !== 3 || args[0] !== '--provision-anchor' || args[2] !== '--execute' ||
      typeof args[1] !== 'string' || args[1].length === 0 || args[1].length > 4096 ||
      !isAbsolute(args[1]) || resolve(args[1]) !== args[1]) throw new Error('invalid anchor provisioning arguments');
  return { anchorPath: args[1] };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const opts = parseProvisionAnchorArgs(process.argv.slice(2));
    if (!opts) {
      console.log(JSON.stringify({ mode: 'preview', usage: '--provision-anchor /absolute/private/di-rotation-anchor --execute', executionAuthorized: false }));
    } else {
      provisionRotationAnchor(opts.anchorPath);
      console.log(JSON.stringify({ schemaVersion: 1, mode: 'local-anchor-provision', state: 'provisioned', executionAuthorized: false }));
    }
  } catch {
    console.error('DI rotation anchor provisioning blocked.');
    process.exitCode = 1;
  }
}
