import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  assertRealDiagnosticSupervisorActivationBlocked, evaluateDiagnosticSupervisorEpoch,
  evaluateDiagnosticSupervisorWorkerLaunch, recordDiagnosticSupervisorStart,
  recordDiagnosticSupervisorStop, selectDiagnosticSupervisorEpoch,
} from './delivery/diagnostic-rotation-supervisor';
import {
  activateDiagnosticRotation, previewDiagnosticRotationActivation,
  verifyDiagnosticRuntimeActivation,
} from './delivery/diagnostic-rotation-activation';
import { acquireDirectoryLocks } from './delivery/directory-lock.js';
import {
  appendDiagnosticRotationStore, initializeDiagnosticRotationStore,
  type DiagnosticRotationStorePinV1,
} from './delivery/diagnostic-rotation-store';
import {
  rotationCompletedPath, rotationPendingPath,
} from './delivery/diagnostic-rotation-markers';
import { parseRelayBinding } from './delivery/relay';

const sha = (v: Uint8Array | string) => createHash('sha256').update(v).digest('hex');
const JOURNAL = 'di-relay-diagnostic-journal.json';
const EPOCH = 'di-relay-diagnostic-epoch.json';
const TRANSITION = 'di-relay-diagnostic-transition.json';
const retiredId = 'MSG-OLD-RESERVED';
const lastPostAt = '2026-01-01T10:00:00.000Z';
const consentDigest = 'c'.repeat(64);
const oldBinding = {
  schemaVersion: 1 as const, mailboxId: 'MAILBOX-OLD', sessionId: 'SESSION-TEST', taskId: 'TASK-TEST',
  runId: 'RUN-TEST', attempt: 1, repositoryId: '101', pullRequestNumber: 2,
  dotPrincipalId: '11', agentPrincipalId: '22',
};
const nextBinding = { ...oldBinding, mailboxId: 'MAILBOX-NEW', pullRequestNumber: 3 };
const provider = { repository: 'fixture/private', appId: '51', appSlug: 'fixture-app', installationId: '61' };
const proof = {
  schemaVersion: 1 as const, mode: 'declared-provider-mailbox-evidence' as const,
  ...provider, mailboxId: nextBinding.mailboxId, pullRequestNumber: nextBinding.pullRequestNumber,
  observedAt: '2026-01-01T10:00:05.000Z', evidenceDigest: 'e'.repeat(64),
};
const proofText = JSON.stringify(proof);
const proofBuffer = Buffer.from(proofText);
const bytes = (value: unknown) => JSON.stringify(value);
const verificationNow = new Date('2026-01-01T10:00:10.000Z');

const stamp = (offset: number) => new Date(Date.parse(lastPostAt) + offset).toISOString();
const bindingHash = (binding: unknown) => sha(JSON.stringify(parseRelayBinding(binding)));
const names = (dir: string) => readdirSync(dir).sort();
const snap = (dir: string) => Object.fromEntries(names(dir).map(name => [name, readFileSync(join(dir, name)).toString('base64')]));
const stateDigestFor = (dir: string) => {
  const info = lstatSync(dir);
  return sha('di-agent-observation-state-v1\0' + JSON.stringify({ path: dir, dev: info.dev, ino: info.ino, uid: info.uid }));
};

function fixture(t: TestContext, options: {
  evidencePlan?: (plan: Record<string, unknown>) => Record<string, unknown>;
  evidenceIncomplete?: boolean;
  evidenceProvider?: { repository: string; appId: string; appSlug: string; installationId: string };
  evidenceDestinationJournal?: (raw: string) => string;
} = {}) {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'di-rotation-supervisor-')));
  const dirs = {
    root: join(parent, 'checkout'), state: join(parent, 'logs'), prior: join(parent, 'epoch-a'),
    next: join(parent, 'epoch-b'), control: join(parent, 'control'), evidence: join(parent, 'evidence'),
    supervisor: join(parent, 'supervisor'),
  };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { mode: 0o700 });
  const priorConfig = join(dirs.control, 'prior.json'), nextConfig = join(dirs.control, 'next.json');
  const privateKeyPath = join(dirs.control, 'not-opened.pem');
  const github = { schemaVersion: 1 as const, ...provider, binding: oldBinding };
  const oldConfig = { github, privateKeyPath }, newConfig = { github: { ...github, binding: nextBinding }, privateKeyPath };
  const writeConfig = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
  writeConfig(priorConfig, oldConfig); writeConfig(nextConfig, newConfig);
  const priorJournal = {
    schemaVersion: 1 as const, bindingDigest: bindingHash(oldBinding), lastFingerprint: 'a'.repeat(64),
    lastPostAt, posts: 1, requests: [{ id: retiredId, digest: 'b'.repeat(64) }],
  };
  const priorRaw = JSON.stringify(priorJournal);
  writeFileSync(join(dirs.prior, JOURNAL), priorRaw, { mode: 0o600 });
  const rotationInput = {
    stateDir: dirs.state, priorConfig, priorJournalDir: dirs.prior, nextConfig, nextJournalDir: dirs.next,
  };
  const plan = previewDiagnosticRotationActivation(rotationInput, dirs.root);
  const activated = activateDiagnosticRotation(rotationInput, dirs.root, { planDigest: plan.planDigest, consentDigest });
  const nextJournalRaw = readFileSync(join(dirs.next, JOURNAL));
  const init = initializeDiagnosticRotationStore(dirs.evidence, dirs.root);
  const eventPlan = options.evidencePlan ? options.evidencePlan(plan as unknown as Record<string, unknown>) : plan;
  const evidenceProvider = options.evidenceProvider ?? provider;
  const intent = appendDiagnosticRotationStore(dirs.evidence, dirs.root, init.pin, {
    kind: 'intent', observedAt: stamp(1000), operatorConsentDigest: consentDigest, provider: evidenceProvider,
    plan: eventPlan, priorBinding: oldBinding, nextBinding, priorJournalRaw: priorRaw,
  });
  let evidencePin: DiagnosticRotationStorePinV1 = intent.pin;
  if (!options.evidenceIncomplete) {
    const retirement = appendDiagnosticRotationStore(dirs.evidence, dirs.root, evidencePin, {
      kind: 'retirement-evidence', observedAt: stamp(2000), intentDigest: intent.pin.head!,
      evidenceDigest: sha('retirement'), priorJournalSha256: plan.priorJournalSha256,
      declaration: 'operator-reported-source-retired-and-restart-blocked',
    });
    const destinationRaw = options.evidenceDestinationJournal
      ? options.evidenceDestinationJournal(nextJournalRaw.toString('utf8'))
      : nextJournalRaw.toString('utf8');
    const destination = appendDiagnosticRotationStore(dirs.evidence, dirs.root, retirement.pin, {
      kind: 'destination-evidence', observedAt: stamp(3000), intentDigest: intent.pin.head!,
      evidenceDigest: sha('destination'), priorJournalSha256: plan.priorJournalSha256,
      nextConfigSha256: plan.nextConfigSha256, nextJournalRaw: destinationRaw,
      declaration: 'operator-reported-target-staged-not-started',
    });
    const reconciled = appendDiagnosticRotationStore(dirs.evidence, dirs.root, destination.pin, {
      kind: 'reconciliation-evidence', observedAt: stamp(4000), intentDigest: intent.pin.head!,
      evidenceDigest: sha('reconciliation'), priorJournalSha256: plan.priorJournalSha256,
      nextConfigSha256: plan.nextConfigSha256, nextJournalSha256: sha(destinationRaw),
      declaration: 'operator-reported-retention-and-target-review',
    });
    evidencePin = reconciled.pin;
  }
  for (const dir of [dirs.state, dirs.prior]) chmodSync(dir, 0o500);
  const paths = {
    supervisorDir: dirs.supervisor, stateDir: dirs.state, priorConfig, priorJournalDir: dirs.prior,
    nextConfig, nextJournalDir: dirs.next, evidenceDir: dirs.evidence,
  };
  const pins = {
    planDigest: plan.planDigest, consentDigest, activationDigest: activated.activationDigest,
    transitionId: activated.transitionId, evidencePin, agentObservationGrant: null as null | {
      baseRef: string; headRef: string; grantId: string; grantDigest: string; stateDigest: string;
    },
    lifecyclePin: undefined as undefined | {
      schemaVersion: 1; mode: 'offline-supervisor-lifecycle-head';
      selectionDigest: string; sequence: number; head: string | null;
    },
  };
  const verify = (evidence: unknown = proofText, now: Date = verificationNow) =>
    evaluateDiagnosticSupervisorEpoch(paths, dirs.root, pins, evidence as string | null | undefined, now);
  const cleanup = () => {
    for (const dir of [dirs.state, dirs.prior, ...Object.values(dirs)]) {
      try { chmodSync(dir, 0o700); } catch { /* fixture cleanup best effort */ }
    }
    rmSync(parent, { recursive: true, force: true });
  };
  t.after(cleanup);
  return {
    parent, ...dirs, priorConfig, nextConfig, rotationInput, plan, activated, priorRaw, nextJournalRaw,
    evidencePin, paths, pins, verify, writeConfig, oldConfig, newConfig,
  };
}

test('durable optimistic selection, clean stop/restart and crash ambiguity block old resurrection without sending', t => {
  const f = fixture(t);
  const journalBefore = readFileSync(join(f.next, JOURNAL));
  assert.equal(f.verify().reason, 'retired-source-without-selection');
  assert.equal(f.verify().selectedEpoch, null);
  assert.throws(() => recordDiagnosticSupervisorStart(f.paths, f.root, f.pins, proofText, verificationNow));
  assert.deepEqual(names(f.supervisor), []);

  const selected = selectDiagnosticSupervisorEpoch(f.paths, f.root, f.pins, proofText, verificationNow);
  assert.equal(selected.state, 'offline-ready');
  assert.equal(selected.reason, 'selection-recorded');
  assert.equal(selected.selectionStatus, 'sealed');
  assert.equal(selected.selectedEpoch, 'next');
  assert.equal(selected.handoffVerified, true);
  assert.equal(selected.pinsVerified, true);
  assert.equal(selected.evidenceStoreVerified, true);
  assert.equal(selected.providerEvidenceGate, 'declared-unverified-data-matching');
  assert.equal(selected.realActivationBlocked, true);
  assert.equal(selected.executionAuthorized, false);
  assert.equal(selected.providerVerified, false);
  assert.equal(selected.workerLaunchPermitted, false);
  assert.equal(selected.externalAntiRollbackPinStore, false);
  assert.equal(selected.moduleExternalNetworkUsed, false);
  assert.equal(selected.moduleInferenceUsed, false);
  assert.equal(selected.automaticActivation, false);
  assert.equal(selected.automaticReplay, false);
  assert.equal(selected.globalWriterExclusion, false);
  assert.equal(selected.lifecyclePin.sequence, 0);
  assert.equal(selected.lifecyclePin.head, null);
  assert.deepEqual(names(f.supervisor), ['diagnostic-epoch-selection.json']);
  const selectionText = readFileSync(join(f.supervisor, 'diagnostic-epoch-selection.json'), 'utf8');
  assert.equal(selectionText.includes(f.parent), false);
  assert.equal(selectionText.includes(retiredId), false);
  assert.equal(JSON.parse(selectionText).v3GrantDigest, null);
  f.pins.lifecyclePin = selected.lifecyclePin;

  assert.throws(() => selectDiagnosticSupervisorEpoch(f.paths, f.root, f.pins, proofText, verificationNow));
  const ready = f.verify();
  assert.equal(ready.state, 'offline-ready');
  assert.equal(ready.reason, 'offline-gates-satisfied');
  assert.equal(ready.lifecycle, 'selected-not-started');
  assert.equal(ready.selectedEpoch, 'next');
  assert.equal(ready.sequence, 0);

  const started = recordDiagnosticSupervisorStart(f.paths, f.root, f.pins, proofText, new Date('2026-01-01T10:00:11.000Z'));
  assert.equal(started.reason, 'start-intent-recorded');
  assert.equal(started.sequence, 1);
  assert.equal(started.lifecycle, 'ambiguous');
  assert.equal(started.lifecyclePin.sequence, 1);
  assert.equal(started.lifecyclePin.head, started.startDigest);
  assert.match(started.startDigest, /^[a-f0-9]{64}$/);
  const afterStart = snap(f.supervisor);
  f.pins.lifecyclePin = started.lifecyclePin;
  const ambiguous = f.verify();
  assert.equal(ambiguous.state, 'blocked');
  assert.equal(ambiguous.reason, 'crash-ambiguous');
  assert.equal(ambiguous.lifecycle, 'ambiguous');
  assert.throws(() => recordDiagnosticSupervisorStart(f.paths, f.root, f.pins, proofText, verificationNow));
  // Before the explicit operator-confirmed stop, every automatic restart
  // attempt leaves selection/lifecycle/journal unchanged.
  assert.deepEqual(snap(f.supervisor), afterStart);
  assert.equal(readFileSync(join(f.next, JOURNAL)).compare(journalBefore), 0);

  const stopped = recordDiagnosticSupervisorStop(f.paths, f.root, f.pins, new Date('2026-01-01T10:00:13.000Z'));
  assert.equal(stopped.reason, 'stop-confirmed');
  assert.equal(stopped.lifecycle, 'stopped');
  assert.equal(stopped.sequence, 1);
  assert.equal(stopped.lifecyclePin.sequence, 2);
  assert.equal(stopped.lifecyclePin.head, stopped.stopDigest);
  f.pins.lifecyclePin = stopped.lifecyclePin;
  assert.equal(f.verify().state, 'offline-ready');
  assert.equal(f.verify().lifecycle, 'stopped');
  assert.equal(f.verify().sequence, 1);

  const restarted = recordDiagnosticSupervisorStart(f.paths, f.root, f.pins, proofText, new Date('2026-01-01T10:00:14.000Z'));
  assert.equal(restarted.sequence, 2);
  assert.equal(restarted.reason, 'start-intent-recorded');
  f.pins.lifecyclePin = restarted.lifecyclePin;
  const stopped2 = recordDiagnosticSupervisorStop(f.paths, f.root, f.pins, new Date('2026-01-01T10:00:15.000Z'));
  assert.equal(stopped2.sequence, 2);
  f.pins.lifecyclePin = stopped2.lifecyclePin;
  const final = f.verify();
  assert.equal(final.state, 'offline-ready');
  assert.equal(final.sequence, 2);
  assert.equal(final.selectedEpoch, 'next');
  assert.equal(final.realActivationBlocked, true);
  assert.throws(() => assertRealDiagnosticSupervisorActivationBlocked(), /real activation blocked/);
  assert.equal(readFileSync(join(f.next, JOURNAL)).compare(journalBefore), 0);
});

test('simulated supervisor restart does not launch or send after crash or partial writes', t => {
  const f = fixture(t);
  const selected = selectDiagnosticSupervisorEpoch(f.paths, f.root, f.pins, proofText, verificationNow);
  f.pins.lifecyclePin = selected.lifecyclePin;
  const moduleUrl = pathToFileURL(join(__dirname, 'delivery/diagnostic-rotation-supervisor.ts')).href;
  const childScript = `
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const input=JSON.parse(fs.readFileSync(0,'utf8'));
const markerFor=data=>Buffer.isBuffer(data)&&(
 data.includes(Buffer.from('"offline-supervisor-epoch-selection"'))&&input.fault==='partial-selection'||
 data.includes(Buffer.from('"offline-supervisor-start-intent"'))&&input.fault.startsWith('partial-start')||
 data.includes(Buffer.from('"offline-supervisor-start-intent"'))&&input.fault==='crash-after-start');
const write=fs.writeFileSync;
fs.writeFileSync=(fd,data,...rest)=>{
 if(markerFor(data)){
  if(input.fault==='partial-selection'||input.fault.startsWith('partial-start')){
   write(fd,data.subarray(0,Math.floor(data.length/2)),...rest);process.exit(77);
  }
  write(fd,data,...rest);process.exit(77);
 }
 return write(fd,data,...rest);
};
syncBuiltinESMExports();
const m=await import(${JSON.stringify(moduleUrl)});
const evidence=input.proof;
const now=new Date(input.now);
try{
 let r;
 if(input.action==='select')r=m.selectDiagnosticSupervisorEpoch(input.paths,input.root,input.pins,evidence,now);
 else if(input.action==='start')r=m.recordDiagnosticSupervisorStart(input.paths,input.root,input.pins,evidence,now);
 console.log(JSON.stringify(r));
}catch{process.exit(1);}
`;
  const childArgs = ['--import', 'tsx', '--input-type=module', '-e', childScript];
  const run = (fault: string, action = 'start', paths = f.paths, pins = f.pins) => spawnSync(
    process.execPath, childArgs, {
      input: JSON.stringify({ action, paths, root: f.root, pins, proof: proofText, now: verificationNow.toISOString(), fault }),
      encoding: 'utf8', timeout: 12000,
    },
  );
  const journalBefore = readFileSync(join(f.next, JOURNAL));
  const partialStart = run('partial-start');
  assert.equal(partialStart.status, 77, partialStart.stderr);
  assert.equal(names(f.supervisor).some(name => name.startsWith('start-')), true);
  const partialSnapshot = snap(f.supervisor);
  const blockedPartial = f.verify();
  assert.equal(blockedPartial.state, 'blocked');
  assert.equal(blockedPartial.reason, 'state-unverified');
  let launches = 0, sends = 0;
  const decision = f.verify();
  if (decision.state === 'offline-ready') {
    recordDiagnosticSupervisorStart(f.paths, f.root, f.pins, proofText, verificationNow);
    launches++; sends++;
  }
  assert.equal(decision.state, 'blocked');
  assert.equal(launches + sends, 0);
  assert.deepEqual(snap(f.supervisor), partialSnapshot);
  assert.equal(readFileSync(join(f.next, JOURNAL)).compare(journalBefore), 0);

  const crash = fixture(t);
  const crashSelected = selectDiagnosticSupervisorEpoch(crash.paths, crash.root, crash.pins, proofText, verificationNow);
  crash.pins.lifecyclePin = crashSelected.lifecyclePin;
  const crashRun = spawnSync(process.execPath, childArgs, {
    input: JSON.stringify({
      action: 'start', paths: crash.paths, root: crash.root, pins: crash.pins,
      proof: proofText, now: verificationNow.toISOString(), fault: 'crash-after-start',
    }),
    encoding: 'utf8', timeout: 12000,
  });
  assert.equal(crashRun.status, 77, crashRun.stderr);
  const crashSnapshot = snap(crash.supervisor);
  const crashed = crash.verify();
  assert.equal(crashed.state, 'blocked');
  assert.equal(crashed.reason, 'lifecycle-pin-mismatch');
  assert.equal(crashed.lifecycle, 'none');
  assert.throws(() => recordDiagnosticSupervisorStart(crash.paths, crash.root, crash.pins, proofText, verificationNow));
  assert.deepEqual(snap(crash.supervisor), crashSnapshot);
  assert.equal(readFileSync(join(crash.next, JOURNAL)).compare(crash.nextJournalRaw), 0);

  const partial = fixture(t);
  const partialSelect = spawnSync(process.execPath, childArgs, {
    input: JSON.stringify({
      action: 'select', paths: partial.paths, root: partial.root, pins: partial.pins,
      proof: proofText, now: verificationNow.toISOString(), fault: 'partial-selection',
    }),
    encoding: 'utf8', timeout: 12000,
  });
  assert.equal(partialSelect.status, 77, partialSelect.stderr);
  assert.deepEqual(names(partial.supervisor), ['diagnostic-epoch-selection.json']);
  const partialSelectionSnapshot = snap(partial.supervisor);
  assert.equal(partial.verify().state, 'blocked');
  assert.equal(partial.verify().reason, 'state-unverified');
  assert.throws(() => selectDiagnosticSupervisorEpoch(partial.paths, partial.root, partial.pins, proofText, verificationNow));
  assert.throws(() => recordDiagnosticSupervisorStart(partial.paths, partial.root, partial.pins, proofText, verificationNow));
  assert.deepEqual(snap(partial.supervisor), partialSelectionSnapshot);
});

test('handoff, journal, pins, trusted evidence and provider evidence all gate destination start', t => {
  const cases: Array<{ mutate: (f: ReturnType<typeof fixture>) => void; reason: string; now?: Date }> = [];
  cases.push({ mutate: f => rmSync(rotationCompletedPath(f.nextConfig)), reason: 'handoff-unverified' });
  cases.push({ mutate: f => writeFileSync(join(f.next, EPOCH), '{"torn":', { mode: 0o600 }), reason: 'handoff-unverified' });
  cases.push({ mutate: f => writeFileSync(join(f.next, TRANSITION), '{"torn":', { mode: 0o600 }), reason: 'handoff-unverified' });
  cases.push({ mutate: f => writeFileSync(join(f.next, JOURNAL), f.nextJournalRaw.toString('utf8') + '\n', { mode: 0o600 }), reason: 'activation-unverified' });
  cases.push({ mutate: f => { f.pins.planDigest = 'f'.repeat(64); }, reason: 'retirement-unverified' });
  cases.push({ mutate: f => { f.pins.consentDigest = 'f'.repeat(64); }, reason: 'retirement-unverified' });
  cases.push({ mutate: f => { f.pins.activationDigest = 'f'.repeat(64); }, reason: 'handoff-unverified' });
  cases.push({ mutate: f => { f.pins.transitionId = '123e4567-e89b-42d3-a456-426614174000'; }, reason: 'retirement-unverified' });
  cases.push({ mutate: f => { f.pins.evidencePin = { ...f.pins.evidencePin, head: 'f'.repeat(64) }; }, reason: 'evidence-store-unverified' });
  cases.push({ mutate: f => writeFileSync(join(f.next, 'unrelated'), 'x', { mode: 0o600 }), reason: 'handoff-unverified' });
  for (const item of cases) {
    const f = fixture(t);
    item.mutate(f);
    const before = snap(f.supervisor);
    const result = f.verify(proofText, item.now ?? verificationNow);
    assert.equal(result.state, 'blocked', item.reason);
    assert.equal(result.reason, item.reason);
    assert.equal(result.selectedEpoch, null);
    assert.equal(result.executionAuthorized, false);
    assert.throws(() => selectDiagnosticSupervisorEpoch(f.paths, f.root, f.pins, proofText, verificationNow));
    assert.deepEqual(snap(f.supervisor), before);
  }

  const incomplete = fixture(t, { evidenceIncomplete: true });
  assert.equal(incomplete.verify().reason, 'evidence-store-unverified');
  assert.throws(() => selectDiagnosticSupervisorEpoch(incomplete.paths, incomplete.root, incomplete.pins, proofText, verificationNow));

  const wrongPlan = fixture(t, {
    evidencePlan: plan => ({ ...plan, planDigest: '1'.repeat(64) }),
  });
  const title = wrongPlan.verify();
  assert.equal(title.state, 'blocked');
  assert.equal(title.reason, 'evidence-mismatch');
  assert.throws(() => selectDiagnosticSupervisorEpoch(wrongPlan.paths, wrongPlan.root, wrongPlan.pins, proofText, verificationNow));

  const wrongEvidenceProvider = fixture(t, {
    evidenceProvider: { ...provider, installationId: '62' },
  });
  assert.equal(wrongEvidenceProvider.verify().reason, 'evidence-mismatch');
  assert.throws(() => selectDiagnosticSupervisorEpoch(
    wrongEvidenceProvider.paths, wrongEvidenceProvider.root, wrongEvidenceProvider.pins, proofText, verificationNow));

  const providerCases = fixture(t);
  assert.equal(providerCases.verify(null).reason, 'provider-evidence-required');
  let called = 0;
  const callbackLike = () => { called++; return proofText; };
  assert.equal(providerCases.verify(callbackLike).reason, 'provider-evidence-invalid');
  assert.equal(called, 0);
  let getterCalled = 0;
  const getterEvidence = { get mode() { getterCalled++; return 'declared-provider-mailbox-evidence'; } };
  assert.equal(providerCases.verify(getterEvidence).reason, 'provider-evidence-invalid');
  assert.equal(getterCalled, 0);
  let coercionCalled = 0;
  const coercibleEvidence = {
    toString() { coercionCalled++; return proofText; },
    valueOf() { coercionCalled++; return proofText; },
  };
  assert.equal(providerCases.verify(coercibleEvidence).reason, 'provider-evidence-invalid');
  assert.equal(coercionCalled, 0);
  let proxyTraps = 0;
  const proxyEvidence = new Proxy({}, {
    get() { proxyTraps++; return proofText; },
    getOwnPropertyDescriptor() { proxyTraps++; return undefined; },
    ownKeys() { proxyTraps++; return []; },
  });
  assert.equal(providerCases.verify(proxyEvidence).reason, 'provider-evidence-invalid');
  assert.equal(proxyTraps, 0);
  assert.equal(providerCases.verify(proofBuffer).reason, 'provider-evidence-invalid');
  assert.equal(providerCases.verify(51).reason, 'provider-evidence-invalid');
  assert.equal(providerCases.verify('{"torn":').reason, 'provider-evidence-invalid');
  assert.equal(providerCases.verify(proofText + ' '.repeat(4096)).reason, 'provider-evidence-invalid');
  assert.equal(providerCases.verify('{"schemaVersion":1,"schemaVersion":1}').reason, 'provider-evidence-invalid');
  assert.equal(providerCases.verify(bytes({ ...proof, repository: 'fixture/other' })).reason, 'provider-evidence-mismatch');
  assert.equal(providerCases.verify(bytes({ ...proof, mailboxId: 'MAILBOX-OTHER' })).reason, 'provider-evidence-mismatch');
  assert.equal(providerCases.verify(bytes({ ...proof, observedAt: stamp(500000) })).reason, 'provider-evidence-mismatch');
  assert.equal(providerCases.verify(bytes({ ...proof, observedAt: stamp(0) }), new Date(Date.parse(lastPostAt) + 121000)).reason, 'provider-evidence-mismatch');
  assert.throws(() => selectDiagnosticSupervisorEpoch(providerCases.paths, providerCases.root, providerCases.pins, bytes({ ...proof, pullRequestNumber: 99 }), verificationNow));
  assert.deepEqual(names(providerCases.supervisor), []);

  const declared = selectDiagnosticSupervisorEpoch(providerCases.paths, providerCases.root, providerCases.pins, proofText, verificationNow);
  assert.equal(declared.state, 'offline-ready');
  assert.equal(declared.providerVerified, false);
  assert.equal(declared.providerEvidenceGate, 'declared-unverified-data-matching');

  const changed = fixture(t);
  changed.writeConfig(changed.nextConfig, { ...changed.newConfig, privateKeyPath: join(changed.control, 'different.pem') });
  assert.notEqual(changed.verify().state, 'offline-ready');
  assert.equal(changed.verify().state, 'blocked');
});

test('V3 remains explicitly blocked/unverified, fixed in selection, never migrated or claimed by pins', t => {
  const f = fixture(t);
  const grantDir = join(f.control, 'grant-marker');
  mkdirSync(grantDir, { mode: 0o700 });
  writeFileSync(join(grantDir, 'marker'), 'untouched', { mode: 0o600 });
  const grantBefore = snap(grantDir);
  const oldGrant = {
    baseRef: 'develop', headRef: 'relay/private', grantId: '11111111-2222-4333-8444-555555555555',
    grantDigest: 'd'.repeat(64), stateDigest: stateDigestFor(f.prior),
  };
  const newGrant = { ...oldGrant, stateDigest: stateDigestFor(f.next) };
  for (const grant of [oldGrant, newGrant]) {
    const withGrant = { ...f.pins, agentObservationGrant: grant };
    const result = evaluateDiagnosticSupervisorEpoch(f.paths, f.root, withGrant, proofText, verificationNow);
    assert.equal(result.state, 'blocked');
    assert.equal(result.reason, 'v3-grant-unverified');
    assert.equal(result.v3Grant, 'blocked-unverified');
    assert.equal(result.pinsVerified, false);
    assert.throws(() => selectDiagnosticSupervisorEpoch(f.paths, f.root, withGrant, proofText, verificationNow));
    assert.deepEqual(names(f.supervisor), []);
    assert.deepEqual(snap(grantDir), grantBefore);
    assert.deepEqual(JSON.parse(JSON.stringify(withGrant.agentObservationGrant)), grant);
  }

  const selected = selectDiagnosticSupervisorEpoch(f.paths, f.root, f.pins, proofText, verificationNow);
  f.pins.lifecyclePin = selected.lifecyclePin;
  assert.equal(selected.v3Grant, 'not-configured');
  assert.equal(JSON.parse(readFileSync(join(f.supervisor, 'diagnostic-epoch-selection.json'), 'utf8')).v3GrantDigest, null);
  const omittedGrant = { ...f.pins, agentObservationGrant: newGrant };
  const omitted = evaluateDiagnosticSupervisorEpoch(f.paths, f.root, omittedGrant, proofText, verificationNow);
  assert.equal(omitted.state, 'blocked');
  assert.equal(omitted.reason, 'v3-grant-unverified');
  assert.equal(omitted.v3Grant, 'blocked-unverified');
  assert.equal(omitted.pinsVerified, false);
  assert.throws(() => recordDiagnosticSupervisorStart(f.paths, f.root, omittedGrant, proofText, new Date('2026-01-01T10:00:11.000Z')));
  const started = recordDiagnosticSupervisorStart(f.paths, f.root, f.pins, proofText, new Date('2026-01-01T10:00:11.000Z'));
  f.pins.lifecyclePin = started.lifecyclePin;
  assert.equal(started.v3Grant, 'not-configured');
  const stopped = recordDiagnosticSupervisorStop(f.paths, f.root, f.pins, new Date('2026-01-01T10:05:00.000Z'));
  f.pins.lifecyclePin = stopped.lifecyclePin;
  assert.equal(stopped.reason, 'stop-confirmed');
  assert.equal(f.verify().state, 'offline-ready');
  assert.deepEqual(snap(grantDir), grantBefore);
});

test('directory locks fail closed without touching foreign files or other processes', t => {
  const f = fixture(t);
  const held = acquireDirectoryLocks([f.next]);
  try {
    const before = snap(f.supervisor);
    assert.throws(() => selectDiagnosticSupervisorEpoch(f.paths, f.root, f.pins, proofText, verificationNow));
    assert.deepEqual(snap(f.supervisor), before);
    assert.equal(f.verify().state, 'blocked');
  } finally { held.releaseAll(); }
  const selected = selectDiagnosticSupervisorEpoch(f.paths, f.root, f.pins, proofText, verificationNow);
  f.pins.lifecyclePin = selected.lifecyclePin;
  const lock = acquireDirectoryLocks([f.next]);
  try {
    const before = snap(f.supervisor);
    assert.throws(() => recordDiagnosticSupervisorStart(f.paths, f.root, f.pins, proofText, verificationNow));
    assert.deepEqual(snap(f.supervisor), before);
  } finally { lock.releaseAll(); }

  const foreign = fixture(t);
  writeFileSync(join(foreign.supervisor, 'foreign.lock'), 'foreign-content', { mode: 0o600 });
  assert.equal(foreign.verify().reason, 'state-unverified');
  assert.throws(() => selectDiagnosticSupervisorEpoch(foreign.paths, foreign.root, foreign.pins, proofText, verificationNow));
  assert.equal(readFileSync(join(foreign.supervisor, 'foreign.lock'), 'utf8'), 'foreign-content');
});

test('external lifecycle head pin rejects absence, rollback, lost start and stop mismatch', t => {
  const f = fixture(t);
  const selected = selectDiagnosticSupervisorEpoch(f.paths, f.root, f.pins, proofText, verificationNow);
  const pin0 = selected.lifecyclePin;
  assert.equal(evaluateDiagnosticSupervisorEpoch(f.paths, f.root, { ...f.pins }, proofText, verificationNow).reason,
    'lifecycle-pin-required');
  const wrongSelectionPin = { ...pin0, selectionDigest: 'f'.repeat(64) };
  assert.equal(evaluateDiagnosticSupervisorEpoch(f.paths, f.root, { ...f.pins, lifecyclePin: wrongSelectionPin }, proofText, verificationNow).reason,
    'lifecycle-pin-mismatch');
  assert.equal(evaluateDiagnosticSupervisorEpoch(f.paths, f.root, { ...f.pins, lifecyclePin: { ...pin0, sequence: 1, head: 'f'.repeat(64) } }, proofText, verificationNow).reason,
    'lifecycle-pin-mismatch');
  f.pins.lifecyclePin = pin0;

  const start1 = recordDiagnosticSupervisorStart(f.paths, f.root, f.pins, proofText, new Date('2026-01-01T10:00:11.000Z'));
  f.pins.lifecyclePin = start1.lifecyclePin;
  const stop1 = recordDiagnosticSupervisorStop(f.paths, f.root, f.pins, new Date('2026-01-01T10:00:12.000Z'));
  const pin2 = stop1.lifecyclePin;
  f.pins.lifecyclePin = pin2;
  assert.equal(f.verify().sequence, 1);

  const start2 = recordDiagnosticSupervisorStart(f.paths, f.root, f.pins, proofText, new Date('2026-01-01T10:00:13.000Z'));
  const pin3 = start2.lifecyclePin;
  f.pins.lifecyclePin = pin3;
  assert.equal(f.verify().reason, 'crash-ambiguous');
  const stop2 = recordDiagnosticSupervisorStop(f.paths, f.root, f.pins, new Date('2026-01-01T10:00:14.000Z'));
  const pin4 = stop2.lifecyclePin;
  f.pins.lifecyclePin = pin4;
  assert.equal(f.verify().state, 'offline-ready');
  assert.equal(f.verify().sequence, 2);

  const start2Path = join(f.supervisor, 'start-0002.json');
  const stop2Path = join(f.supervisor, 'stop-0002.json');
  const start2Raw = readFileSync(start2Path), stop2Raw = readFileSync(stop2Path);
  rmSync(start2Path); rmSync(stop2Path);
  const lostStartStop = snap(f.supervisor);
  assert.equal(f.verify().reason, 'lifecycle-pin-mismatch');
  assert.throws(() => recordDiagnosticSupervisorStart(f.paths, f.root, f.pins, proofText, verificationNow));
  assert.throws(() => recordDiagnosticSupervisorStop(f.paths, f.root, f.pins, verificationNow));
  assert.deepEqual(snap(f.supervisor), lostStartStop);
  writeFileSync(start2Path, start2Raw, { mode: 0o600 });
  writeFileSync(stop2Path, stop2Raw, { mode: 0o600 });

  rmSync(start2Path);
  const lostLastStart = snap(f.supervisor);
  assert.equal(f.verify().reason, 'state-unverified');
  assert.throws(() => recordDiagnosticSupervisorStart(f.paths, f.root, f.pins, proofText, verificationNow));
  assert.deepEqual(snap(f.supervisor), lostLastStart);
  writeFileSync(start2Path, start2Raw, { mode: 0o600 });

  rmSync(stop2Path);
  const crashedAfterStart = snap(f.supervisor);
  assert.equal(f.verify().reason, 'lifecycle-pin-mismatch');
  assert.equal(evaluateDiagnosticSupervisorEpoch(f.paths, f.root, { ...f.pins, lifecyclePin: pin3 }, proofText, verificationNow).reason,
    'crash-ambiguous');
  assert.throws(() => recordDiagnosticSupervisorStart(f.paths, f.root, f.pins, proofText, verificationNow));
  assert.deepEqual(snap(f.supervisor), crashedAfterStart);
  writeFileSync(stop2Path, stop2Raw, { mode: 0o600 });

  for (const name of ['start-0001.json', 'stop-0001.json', 'start-0002.json', 'stop-0002.json']) {
    rmSync(join(f.supervisor, name));
  }
  const rolledBack = snap(f.supervisor);
  assert.equal(f.verify().reason, 'lifecycle-pin-mismatch');
  assert.throws(() => recordDiagnosticSupervisorStart(f.paths, f.root, f.pins, proofText, verificationNow));
  assert.deepEqual(snap(f.supervisor), rolledBack);
});

test('joint rollback of lifecycle records and external pin is an undetected documented limit', t => {
  const f = fixture(t);
  const selected = selectDiagnosticSupervisorEpoch(f.paths, f.root, f.pins, proofText, verificationNow);
  f.pins.lifecyclePin = selected.lifecyclePin;
  const start1 = recordDiagnosticSupervisorStart(f.paths, f.root, f.pins, proofText, new Date('2026-01-01T10:00:11.000Z'));
  f.pins.lifecyclePin = start1.lifecyclePin;
  const stop1 = recordDiagnosticSupervisorStop(f.paths, f.root, f.pins, new Date('2026-01-01T10:00:12.000Z'));
  const pin2 = stop1.lifecyclePin;
  f.pins.lifecyclePin = pin2;
  const start2 = recordDiagnosticSupervisorStart(f.paths, f.root, f.pins, proofText, new Date('2026-01-01T10:00:13.000Z'));
  f.pins.lifecyclePin = start2.lifecyclePin;
  const stop2 = recordDiagnosticSupervisorStop(f.paths, f.root, f.pins, new Date('2026-01-01T10:00:14.000Z'));
  f.pins.lifecyclePin = stop2.lifecyclePin;
  assert.equal(f.verify().sequence, 2);

  rmSync(join(f.supervisor, 'start-0002.json'));
  rmSync(join(f.supervisor, 'stop-0002.json'));
  // Joint rollback: files and the external pin both return to the stop1 prefix.
  // The module cannot detect this without an independent anti-rollback store;
  // this test intentionally records the limit, not a detected rejection.
  const jointRollback = evaluateDiagnosticSupervisorEpoch(
    f.paths, f.root, { ...f.pins, lifecyclePin: pin2 }, proofText, verificationNow);
  assert.equal(jointRollback.state, 'offline-ready');
  assert.equal(jointRollback.sequence, 1);
  assert.equal(jointRollback.workerLaunchPermitted, false);
  assert.equal(jointRollback.externalAntiRollbackPinStore, false);
  // With the current external pin, the same prefix loss is detected.
  const currentPin = evaluateDiagnosticSupervisorEpoch(f.paths, f.root, f.pins, proofText, verificationNow);
  assert.equal(currentPin.state, 'blocked');
  assert.equal(currentPin.reason, 'lifecycle-pin-mismatch');
});

test('worker launch requires confirmed prior pin persistence and fails closed on unverified evidence', t => {
  const f = fixture(t);
  const selected = selectDiagnosticSupervisorEpoch(f.paths, f.root, f.pins, proofText, verificationNow);
  f.pins.lifecyclePin = selected.lifecyclePin;
  const started = recordDiagnosticSupervisorStart(f.paths, f.root, f.pins, proofText, new Date('2026-01-01T10:00:11.000Z'));
  assert.equal(started.workerLaunchPermitted, false);
  f.pins.lifecyclePin = started.lifecyclePin;
  const snapshot = snap(f.supervisor);
  const journalBefore = readFileSync(join(f.next, JOURNAL));
  const launchTime = new Date('2026-01-01T10:00:12.000Z');
  const launch = (persistence: unknown) => evaluateDiagnosticSupervisorWorkerLaunch(
    f.paths, f.root, f.pins, proofText, persistence as string | null | undefined, launchTime);
  const persistence = (pin: unknown) => bytes({
    schemaVersion: 1, mode: 'declared-external-pin-persistence', pin,
    storeId: '22222222-3333-4444-8555-666666666666', persistedAt: stamp(5000), receiptDigest: 'f'.repeat(64),
  });

  const missing = launch(null);
  assert.equal(missing.state, 'blocked');
  assert.equal(missing.reason, 'pin-persistence-required');
  assert.equal(missing.workerLaunchPermitted, false);
  const invalid = launch('{"torn":');
  assert.equal(invalid.reason, 'pin-persistence-invalid');
  assert.equal(launch(Buffer.from(persistence(started.lifecyclePin))).reason, 'pin-persistence-invalid');
  let traps = 0;
  const proxyEvidence = new Proxy({}, {
    get() { traps++; return persistence(started.lifecyclePin); },
    ownKeys() { traps++; return []; },
  });
  assert.equal(launch(proxyEvidence).reason, 'pin-persistence-invalid');
  assert.equal(traps, 0);
  let persistenceCalls = 0;
  const callbackEvidence = () => { persistenceCalls++; return persistence(started.lifecyclePin); };
  assert.equal(launch(callbackEvidence).reason, 'pin-persistence-invalid');
  assert.equal(persistenceCalls, 0);
  let persistenceGetters = 0;
  const getterEvidence = { get mode() { persistenceGetters++; return 'declared-external-pin-persistence'; } };
  assert.equal(launch(getterEvidence).reason, 'pin-persistence-invalid');
  assert.equal(persistenceGetters, 0);
  assert.equal(launch(51).reason, 'pin-persistence-invalid');
  assert.equal(launch(persistence(started.lifecyclePin) + ' '.repeat(4096)).reason, 'pin-persistence-invalid');
  const mismatch = launch(persistence({ ...started.lifecyclePin, head: 'f'.repeat(64) }));
  assert.equal(mismatch.reason, 'pin-persistence-mismatch');
  const declared = launch(persistence(started.lifecyclePin));
  assert.equal(declared.state, 'blocked');
  assert.equal(declared.reason, 'external-pin-persistence-unverified');
  assert.equal(declared.workerLaunchPermitted, false);
  assert.equal(declared.externalAntiRollbackPinStore, false);
  assert.deepEqual(snap(f.supervisor), snapshot);
  assert.equal(readFileSync(join(f.next, JOURNAL)).compare(journalBefore), 0);
});

test('offline destination journal must be initial and match reconciled B.3 bytes despite permissive local activation', t => {
  const evolved = fixture(t);
  const initialJournal = JSON.parse(evolved.nextJournalRaw.toString('utf8'));
  const evolvedRaw = Buffer.from(JSON.stringify({ ...initialJournal, posts: 1, lastPostAt: stamp(6000) }));
  writeFileSync(join(evolved.next, JOURNAL), evolvedRaw, { mode: 0o600 });
  const localAccepted = verifyDiagnosticRuntimeActivation(
    evolved.next, bindingHash(nextBinding), evolvedRaw, JSON.parse(evolvedRaw.toString('utf8')));
  assert.equal(localAccepted.status, 'offline-epoch-marker-verified');
  const localBlocked = evaluateDiagnosticSupervisorEpoch(
    evolved.paths, evolved.root, evolved.pins, proofText, verificationNow);
  assert.equal(localBlocked.state, 'blocked');
  assert.equal(localBlocked.reason, 'activation-unverified');
  assert.equal(localBlocked.workerLaunchPermitted, false);
  assert.throws(() => selectDiagnosticSupervisorEpoch(
    evolved.paths, evolved.root, evolved.pins, proofText, verificationNow));
  assert.deepEqual(names(evolved.supervisor), []);

  const mismatched = fixture(t, {
    evidenceDestinationJournal: raw => JSON.stringify(JSON.parse(raw), null, 2),
  });
  const localSealed = verifyDiagnosticRuntimeActivation(
    mismatched.next, bindingHash(nextBinding), mismatched.nextJournalRaw,
    JSON.parse(mismatched.nextJournalRaw.toString('utf8')));
  assert.equal(localSealed.status, 'offline-epoch-marker-verified');
  const storeBlocked = evaluateDiagnosticSupervisorEpoch(
    mismatched.paths, mismatched.root, mismatched.pins, proofText, verificationNow);
  assert.equal(storeBlocked.state, 'blocked');
  assert.equal(storeBlocked.reason, 'evidence-mismatch');
  assert.equal(storeBlocked.executionAuthorized, false);
  assert.throws(() => selectDiagnosticSupervisorEpoch(
    mismatched.paths, mismatched.root, mismatched.pins, proofText, verificationNow));
  assert.deepEqual(names(mismatched.supervisor), []);
});

test('legacy pristine state remains unmanaged; total local restoration keeping lifecycle pin blocks; retired source requires selection and tampered selection blocks', t => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'di-rotation-supervisor-legacy-')));
  const root = join(parent, 'checkout'), state = join(parent, 'logs'), prior = join(parent, 'epoch-a');
  const next = join(parent, 'epoch-b'), control = join(parent, 'control'), evidence = join(parent, 'evidence'), supervisor = join(parent, 'supervisor');
  for (const dir of [root, state, prior, next, control, evidence, supervisor]) mkdirSync(dir, { mode: 0o700 });
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const priorConfig = join(control, 'prior.json'), nextConfig = join(control, 'next.json');
  const github = { schemaVersion: 1 as const, ...provider, binding: oldBinding };
  writeFileSync(priorConfig, JSON.stringify({ github, privateKeyPath: join(control, 'not-opened.pem') }), { mode: 0o600 });
  writeFileSync(nextConfig, JSON.stringify({ github: { ...github, binding: nextBinding }, privateKeyPath: join(control, 'not-opened.pem') }), { mode: 0o600 });
  writeFileSync(join(prior, JOURNAL), JSON.stringify({
    schemaVersion: 1, bindingDigest: bindingHash(oldBinding), lastFingerprint: 'a'.repeat(64),
    lastPostAt, posts: 1, requests: [{ id: retiredId, digest: 'b'.repeat(64) }],
  }), { mode: 0o600 });
  const paths = {
    supervisorDir: supervisor, stateDir: state, priorConfig, priorJournalDir: prior,
    nextConfig, nextJournalDir: next, evidenceDir: evidence,
  };
  const pins = {
    planDigest: 'f'.repeat(64), consentDigest, activationDigest: 'f'.repeat(64),
    transitionId: '123e4567-e89b-42d3-a456-426614174000',
    evidencePin: { schemaVersion: 1, storeId: '123e4567-e89b-42d3-a456-426614174000', genesisSha256: 'f'.repeat(64), sequence: 0, head: null },
  };
  const legacy = evaluateDiagnosticSupervisorEpoch(paths, root, pins, undefined, verificationNow);
  assert.equal(legacy.state, 'unmanaged-legacy');
  assert.equal(legacy.reason, 'pristine-no-rotation');
  assert.equal(legacy.selectedEpoch, null);
  assert.equal(legacy.realActivationBlocked, true);

  const f = fixture(t);
  const selected = selectDiagnosticSupervisorEpoch(f.paths, f.root, f.pins, proofText, verificationNow);
  f.pins.lifecyclePin = selected.lifecyclePin;
  const restoredWithPin = evaluateDiagnosticSupervisorEpoch(
    paths, root, { ...pins, lifecyclePin: selected.lifecyclePin }, undefined, verificationNow);
  assert.equal(restoredWithPin.state, 'blocked');
  assert.equal(restoredWithPin.reason, 'lifecycle-pin-without-selection');
  assert.equal(restoredWithPin.selectedEpoch, null);
  assert.equal(restoredWithPin.executionAuthorized, false);
  assert.equal(restoredWithPin.workerLaunchPermitted, false);
  assert.deepEqual(names(supervisor), []);
  const selectionPath = join(f.supervisor, 'diagnostic-epoch-selection.json');
  const original = readFileSync(selectionPath);
  const altered = JSON.parse(original.toString('utf8'));
  altered.epoch = 'prior';
  writeFileSync(selectionPath, JSON.stringify(altered), { mode: 0o600 });
  const blocked = f.verify();
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.reason, 'state-unverified');
  assert.throws(() => recordDiagnosticSupervisorStart(f.paths, f.root, f.pins, proofText, verificationNow));
  writeFileSync(selectionPath, original, { mode: 0o600 });
  assert.equal(f.verify().state, 'offline-ready');
  assert.equal(existsSync(join(f.prior, 'di-relay-diagnostic-retired.json')), true);
  assert.equal(existsSync(rotationPendingPath(f.priorConfig)), true);
  assert.equal(lstatSync(f.prior).mode & 0o777, 0o500);
});
