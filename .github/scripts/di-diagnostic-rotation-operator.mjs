import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRelayDestinationPreflight } from '../../apps/api/src/delivery/relay-destination-preflight.ts';
import { localRelayConfig, privateRelayFile } from '../../apps/api/src/delivery/relay-local-config.ts';
import {
  activateDiagnosticRotation, inspectDiagnosticRotationTransition,
  previewDiagnosticRotationActivation, reconcileDiagnosticRotationTransition,
} from '../../apps/api/src/delivery/diagnostic-rotation-activation.ts';
import {
  appendDiagnosticRotationStore, initializeDiagnosticRotationStore,
  inspectDiagnosticRotationStore,
} from '../../apps/api/src/delivery/diagnostic-rotation-store.ts';
import {
  evaluateDiagnosticSupervisorEpoch, selectDiagnosticSupervisorEpoch,
} from '../../apps/api/src/delivery/diagnostic-rotation-supervisor.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const KIND = 'di-diagnostic-rotation-operator';
const HEX = /^[a-f0-9]{64}$/;
const ROTATION_FLAGS = {
  '--state-dir': 'stateDir',
  '--prior-config': 'priorConfig',
  '--prior-journal-dir': 'priorJournalDir',
  '--next-config': 'nextConfig',
  '--next-journal-dir': 'nextJournalDir',
};
const ROTATION_FIELDS = Object.keys(ROTATION_FLAGS).map(flag => ROTATION_FLAGS[flag]);
const COMMANDS = {
  preflight: {
    flags: { '--config': 'config', '--base-ref': 'baseRef', '--head-ref': 'headRef' },
    required: ['config', 'baseRef', 'headRef'],
    execute: true,
  },
  activate: {
    flags: { ...ROTATION_FLAGS, '--plan-digest': 'planDigest', '--consent-digest': 'consentDigest' },
    required: [...ROTATION_FIELDS, 'planDigest', 'consentDigest'],
    execute: true,
  },
  reconcile: {
    flags: { ...ROTATION_FLAGS, '--plan-digest': 'planDigest', '--consent-digest': 'consentDigest' },
    required: [...ROTATION_FIELDS, 'planDigest', 'consentDigest'],
    execute: true,
  },
  'evidence-init': {
    flags: { '--evidence-dir': 'evidenceDir' },
    required: ['evidenceDir'],
    execute: true,
  },
  'evidence-append': {
    flags: { '--evidence-dir': 'evidenceDir', '--pin-file': 'pinFile', '--event-file': 'eventFile' },
    required: ['evidenceDir', 'pinFile', 'eventFile'],
    execute: true,
  },
  'select-epoch': {
    flags: {
      '--supervisor-dir': 'supervisorDir',
      ...ROTATION_FLAGS,
      '--evidence-dir': 'evidenceDir',
      '--pins-file': 'pinsFile',
      '--provider-evidence-file': 'providerEvidenceFile',
    },
    required: ['supervisorDir', ...ROTATION_FIELDS, 'evidenceDir', 'pinsFile', 'providerEvidenceFile'],
    execute: true,
  },
};

const invalid = () => new Error('DI diagnostic rotation operator blocked');
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const hasControl = value => [...value].some(c => {
  const cp = c.codePointAt(0);
  return cp < 32 || cp === 127;
});
const inside = (root, path) => {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('../') && rel !== '..' && !isAbsolute(rel));
};
const canonicalRoot = input => {
  if (typeof input !== 'string' || input.length === 0 || input.length > 4096 || hasControl(input) ||
    !isAbsolute(input) || resolve(input) !== input || realpathSync(input) !== input ||
    !lstatSync(input).isDirectory()) throw invalid();
  return input;
};

function parseArgs(argv) {
  if (!Array.isArray(argv) || argv.some(value => typeof value !== 'string')) throw invalid();
  if (argv.length === 0 || argv.length === 1 && argv[0] === '--help') return null;
  const [command, ...rest] = argv;
  if (!own(COMMANDS, command)) throw invalid();
  const spec = COMMANDS[command];
  const parsed = { command, execute: false };
  const seen = new Set();
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token === '--execute') {
      if (!spec.execute || seen.has(token)) throw invalid();
      seen.add(token);
      parsed.execute = true;
      continue;
    }
    if (!own(spec.flags, token) || seen.has(token)) throw invalid();
    seen.add(token);
    const value = rest[i + 1];
    if (typeof value !== 'string' || value.length === 0 || value.length > 4096 ||
      value.startsWith('--') || hasControl(value)) throw invalid();
    i++;
    parsed[spec.flags[token]] = value;
  }
  for (const field of spec.required) {
    if (!own(parsed, field)) throw invalid();
  }
  if (own(parsed, 'planDigest') && !HEX.test(parsed.planDigest)) throw invalid();
  if (own(parsed, 'consentDigest') && !HEX.test(parsed.consentDigest)) throw invalid();
  return parsed;
}

function readPrivateJson(path) {
  return JSON.parse(privateRelayFile(path).toString('utf8'));
}
function readPrivateText(path) {
  return privateRelayFile(path).toString('utf8');
}
function assertEmptyPrivateDir(dir, root) {
  if (typeof dir !== 'string' || dir.length === 0 || dir.length > 4096 || hasControl(dir) ||
    !isAbsolute(dir) || resolve(dir) !== dir || realpathSync(dir) !== dir) throw invalid();
  if (inside(root, dir) || inside(dir, root)) throw invalid();
  if (process.getuid === undefined) throw invalid();
  const stat = lstatSync(dir, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== BigInt(process.getuid()) ||
    (stat.mode & 0o7777n) !== 0o700n) throw invalid();
  if (readdirSync(dir).length !== 0) throw invalid();
}
function projectPin(pin) {
  return {
    schemaVersion: pin.schemaVersion,
    storeId: pin.storeId,
    genesisSha256: pin.genesisSha256,
    sequence: pin.sequence,
    head: pin.head,
  };
}
function projectRecovery(recovery) {
  return {
    schemaVersion: recovery.schemaVersion,
    state: recovery.state,
    head: recovery.head,
    epochs: recovery.epochs,
    retainedRequests: recovery.retainedRequests,
    lastPriorPostAt: recovery.lastPriorPostAt,
    priorJournalVersion: recovery.priorJournalVersion,
    nextJournalVersion: recovery.nextJournalVersion,
    ancestralGuarantee: recovery.ancestralGuarantee,
    requiredReview: recovery.requiredReview,
    evidence: recovery.evidence,
    providerVerified: false,
    retirementVerified: false,
    executionAuthorized: false,
    automaticReplay: false,
    automaticActivation: false,
  };
}
function rotationInput(parsed) {
  return {
    stateDir: parsed.stateDir,
    priorConfig: parsed.priorConfig,
    priorJournalDir: parsed.priorJournalDir,
    nextConfig: parsed.nextConfig,
    nextJournalDir: parsed.nextJournalDir,
  };
}
function projectPlan(plan) {
  return {
    mode: plan.mode,
    planDigest: plan.planDigest,
    priorJournalSha256: plan.priorJournalSha256,
    priorConfigSha256: plan.priorConfigSha256,
    nextConfigSha256: plan.nextConfigSha256,
    priorBindingDigest: plan.priorBindingDigest,
    nextBindingDigest: plan.nextBindingDigest,
    priorPosts: plan.priorPosts,
    priorReservedRequests: plan.priorReservedRequests,
    priorJournalRetained: true,
    providerVerified: false,
    executionAuthorized: false,
    externalNetworkUsed: false,
  };
}
function projectActivation(result) {
  return {
    mode: result.mode,
    status: result.status,
    planDigest: result.planDigest,
    transitionId: result.transitionId,
    activationDigest: result.activationDigest,
    priorPosts: result.priorPosts,
    priorReservedRequests: result.priorReservedRequests,
    ancestors: result.ancestors,
    sourceRetirementLockRetained: result.sourceRetirementLockRetained,
    sourceSendLockRetained: result.sourceSendLockRetained,
    priorJournalRetained: result.priorJournalRetained,
    globalWriterExclusion: false,
    providerVerified: false,
    externalNetworkUsed: false,
    executionAuthorized: false,
    automaticReplay: false,
  };
}
function projectSupervisorDecision(decision) {
  return {
    mode: decision.mode,
    state: decision.state,
    reason: decision.reason,
    selectedEpoch: decision.selectedEpoch,
    selectionDigest: decision.selectionDigest,
    lifecycle: decision.lifecycle,
    sequence: decision.sequence,
    handoffVerified: decision.handoffVerified,
    pinsVerified: decision.pinsVerified,
    evidenceStoreVerified: decision.evidenceStoreVerified,
    providerEvidenceGate: decision.providerEvidenceGate,
    v3Grant: decision.v3Grant,
    realActivationBlocked: true,
    realActivationBlockedReason: decision.realActivationBlockedReason,
    executionAuthorized: false,
    providerVerified: false,
    workerLaunchPermitted: false,
    externalAntiRollbackPinStore: false,
    moduleExternalNetworkUsed: false,
    moduleInferenceUsed: false,
    externalNetworkUsed: false,
    automaticActivation: false,
    automaticReplay: false,
    globalWriterExclusion: false,
  };
}

async function runPreflight(parsed, options) {
  const cfg = localRelayConfig(parsed.config);
  const pem = privateRelayFile(cfg.privateKeyPath);
  const refs = { baseRef: parsed.baseRef, headRef: parsed.headRef };
  if (!parsed.execute) {
    createRelayDestinationPreflight(cfg.github, refs, pem);
    return {
      schemaVersion: 1, kind: KIND, command: 'preflight', execute: false, preview: true,
      resultKind: 'relay-destination-preflight', state: 'preview', checkedAt: null,
      reportedSource: null, readOnly: true, executionAuthorized: false, automaticActivation: false,
      writeCapabilityVerified: false, credentialScope: 'installation-read-only',
      identity: null, capacity: null, providerVerified: false, externalNetworkUsed: false,
    };
  }
  const wireOptions = {};
  if (options.wire !== undefined) wireOptions.wire = options.wire;
  if (options.clock !== undefined) wireOptions.clock = options.clock;
  const result = await createRelayDestinationPreflight(cfg.github, refs, pem, wireOptions).run();
  return {
    schemaVersion: 1, kind: KIND, command: 'preflight', execute: true, preview: false,
    resultKind: result.kind, state: result.state, checkedAt: result.checkedAt,
    reportedSource: result.reportedSource, readOnly: true, executionAuthorized: false,
    automaticActivation: false, writeCapabilityVerified: false,
    credentialScope: result.credentialScope,
    identity: {
      app: result.identity.app, installation: result.identity.installation,
      repository: result.identity.repository, privateRepository: result.identity.privateRepository,
      pullRequest: result.identity.pullRequest, draft: result.identity.draft,
      refs: result.identity.refs,
    },
    capacity: {
      limit: result.capacity.limit, used: result.capacity.used, remaining: result.capacity.remaining,
      fullCapacity: result.capacity.fullCapacity, completePagination: result.capacity.completePagination,
    },
    providerVerified: false,
    externalNetworkUsed: result.reportedSource === 'github-provider-observation',
  };
}

function runActivate(parsed, root) {
  const input = rotationInput(parsed);
  const options = { planDigest: parsed.planDigest, consentDigest: parsed.consentDigest };
  if (!parsed.execute) {
    const plan = previewDiagnosticRotationActivation(input, root);
    if (plan.planDigest !== parsed.planDigest) throw invalid();
    return {
      schemaVersion: 1, kind: KIND, command: 'activate', execute: false, preview: true,
      status: 'preview', ...projectPlan(plan),
    };
  }
  const result = activateDiagnosticRotation(input, root, options);
  return {
    schemaVersion: 1, kind: KIND, command: 'activate', execute: true, preview: false,
    status: result.status, ...projectActivation(result),
  };
}

function runReconcile(parsed, root) {
  const input = rotationInput(parsed);
  const options = { planDigest: parsed.planDigest, consentDigest: parsed.consentDigest };
  if (!parsed.execute) {
    const inspected = inspectDiagnosticRotationTransition(input, root, parsed.planDigest);
    return {
      schemaVersion: 1, kind: KIND, command: 'reconcile', execute: false, preview: true,
      mode: 'offline-diagnostic-rotation-reconcile', status: 'preview', state: inspected.status,
      planDigest: parsed.planDigest, transitionId: inspected.transitionId ?? null,
      reconciliationMayBeRequired: inspected.reconciliationMayBeRequired === true,
      providerVerified: false, executionAuthorized: false, automaticReplay: false,
      externalNetworkUsed: false,
    };
  }
  const result = reconcileDiagnosticRotationTransition(input, root, options);
  return {
    schemaVersion: 1, kind: KIND, command: 'reconcile', execute: true, preview: false,
    mode: result.mode, status: result.status, planDigest: result.planDigest,
    transitionId: result.transitionId ?? null, activationDigest: result.activationDigest ?? null,
    globalWriterExclusion: result.globalWriterExclusion === true, providerVerified: false,
    executionAuthorized: false, automaticReplay: false, externalNetworkUsed: false,
  };
}

function runEvidenceInit(parsed, root) {
  if (!parsed.execute) {
    assertEmptyPrivateDir(parsed.evidenceDir, root);
    return {
      schemaVersion: 1, kind: KIND, command: 'evidence-init', execute: false, preview: true,
      mode: 'offline-diagnostic-rotation-evidence', status: 'preview', directoryValidated: true,
      storage: 'offline-evidence-only', providerVerified: false, executionAuthorized: false,
      automaticReplay: false, externalNetworkUsed: false,
    };
  }
  const result = initializeDiagnosticRotationStore(parsed.evidenceDir, root);
  return {
    schemaVersion: 1, kind: KIND, command: 'evidence-init', execute: true, preview: false,
    mode: 'offline-diagnostic-rotation-evidence', status: 'initialized',
    pin: projectPin(result.pin), recovery: projectRecovery(result.recovery),
    storage: result.storage, providerVerified: false, executionAuthorized: false,
    automaticReplay: false, externalNetworkUsed: false,
  };
}

function runEvidenceAppend(parsed, root) {
  const pin = readPrivateJson(parsed.pinFile);
  const event = readPrivateJson(parsed.eventFile);
  if (!parsed.execute) {
    const inspected = inspectDiagnosticRotationStore(parsed.evidenceDir, root, pin);
    return {
      schemaVersion: 1, kind: KIND, command: 'evidence-append', execute: false, preview: true,
      mode: 'offline-diagnostic-rotation-evidence', status: 'preview', previewState: 'inspect-only',
      eventLoaded: true, eventValidated: false, pin: projectPin(inspected.pin),
      recovery: projectRecovery(inspected.recovery), storage: inspected.storage,
      providerVerified: false, executionAuthorized: false, automaticReplay: false,
      externalNetworkUsed: false,
    };
  }
  const result = appendDiagnosticRotationStore(parsed.evidenceDir, root, pin, event);
  return {
    schemaVersion: 1, kind: KIND, command: 'evidence-append', execute: true, preview: false,
    mode: 'offline-diagnostic-rotation-evidence', status: 'appended', pin: projectPin(result.pin),
    recovery: projectRecovery(result.recovery), storage: result.storage,
    providerVerified: false, executionAuthorized: false, automaticReplay: false,
    externalNetworkUsed: false,
  };
}

function runSelectEpoch(parsed, root, options) {
  const paths = {
    supervisorDir: parsed.supervisorDir, stateDir: parsed.stateDir,
    priorConfig: parsed.priorConfig, priorJournalDir: parsed.priorJournalDir,
    nextConfig: parsed.nextConfig, nextJournalDir: parsed.nextJournalDir,
    evidenceDir: parsed.evidenceDir,
  };
  const pins = readPrivateJson(parsed.pinsFile);
  const providerEvidence = readPrivateText(parsed.providerEvidenceFile);
  const now = options.now instanceof Date ? options.now : new Date();
  if (!parsed.execute) {
    const decision = evaluateDiagnosticSupervisorEpoch(paths, root, pins, providerEvidence, now);
    return {
      schemaVersion: 1, kind: KIND, command: 'select-epoch', execute: false, preview: true,
      status: 'preview', ...projectSupervisorDecision(decision),
    };
  }
  const decision = selectDiagnosticSupervisorEpoch(paths, root, pins, providerEvidence, now);
  return {
    schemaVersion: 1, kind: KIND, command: 'select-epoch', execute: true, preview: false,
    status: decision.reason, selectionStatus: decision.selectionStatus,
    lifecyclePin: decision.lifecyclePin ? { ...decision.lifecyclePin } : null,
    ...projectSupervisorDecision(decision),
  };
}

export async function runOperator(argv, options = {}) {
  try {
    const parsed = parseArgs(argv);
    if (!parsed) {
      return {
        schemaVersion: 1, kind: KIND, mode: 'preview',
        usage: '<preflight|activate|reconcile|evidence-init|evidence-append|select-epoch> [flags] [--execute]',
        commands: Object.keys(COMMANDS),
        executionAuthorized: false, externalNetworkUsed: false,
      };
    }
    const root = canonicalRoot(options.root ?? ROOT);
    if (parsed.command === 'preflight') return await runPreflight(parsed, options);
    if (parsed.command === 'activate') return runActivate(parsed, root);
    if (parsed.command === 'reconcile') return runReconcile(parsed, root);
    if (parsed.command === 'evidence-init') return runEvidenceInit(parsed, root);
    if (parsed.command === 'evidence-append') return runEvidenceAppend(parsed, root);
    return runSelectEpoch(parsed, root, options);
  } catch {
    throw invalid();
  }
}

async function main() {
  try {
    const result = await runOperator(process.argv.slice(2));
    console.log(JSON.stringify(result));
  } catch {
    console.error('DI diagnostic rotation operator blocked. Do not assume pristine state; inspect/reconcile private state before retry.');
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
