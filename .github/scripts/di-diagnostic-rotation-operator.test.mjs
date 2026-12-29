import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runOperator } from './di-diagnostic-rotation-operator.mjs';
import { previewDiagnosticRotationActivation } from '../../apps/api/src/delivery/diagnostic-rotation-activation.ts';
import {
  appendDiagnosticRotationStore, initializeDiagnosticRotationStore,
} from '../../apps/api/src/delivery/diagnostic-rotation-store.ts';
import { parseRelayBinding } from '../../apps/api/src/delivery/relay.ts';
import { createHandoffFixture } from './di-epoch-pointer-fixture.mjs';
import { verifyDiagnosticEpochPointer } from '../../apps/api/src/delivery/diagnostic-epoch-pointer.ts';
import { openDiagnosticJournal } from './di-diagnostic-relay.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const names = dir => readdirSync(dir).sort();
const snap = dir => Object.fromEntries(names(dir).map(name => [name, readFileSync(join(dir, name)).toString('base64')]));
const consentDigest = 'c'.repeat(64);
const fakeToken = ['synthetic', 'read', 'credential'].join('-');
const operatorScript = fileURLToPath(new URL('./di-diagnostic-rotation-operator.mjs', import.meta.url));
const JOURNAL = 'di-relay-diagnostic-journal.json';
const lastPostAt = '2026-01-01T10:00:00.000Z';
const oldBinding = {
  schemaVersion: 1, mailboxId: 'MAILBOX-OLD', sessionId: 'SESSION-TEST', taskId: 'TASK-TEST',
  runId: 'RUN-TEST', attempt: 1, repositoryId: '101', pullRequestNumber: 2,
  dotPrincipalId: '11', agentPrincipalId: '22',
};
const nextBinding = { ...oldBinding, mailboxId: 'MAILBOX-NEW', pullRequestNumber: 3 };
const oldId = 'MSG-OLD-RESERVED';
const provider = { repository: 'fixture/private', appId: '51', appSlug: 'fixture-app', installationId: '61' };

function makeParent(t, prefix, dirs = []) {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  const created = [...dirs];
  for (const dir of dirs) mkdirSync(join(parent, dir), { mode: 0o700 });
  t.after(() => {
    for (const dir of created) {
      try { chmodSync(join(parent, dir), 0o700); } catch { /* fixture cleanup best effort */ }
    }
    try { chmodSync(parent, 0o700); } catch { /* fixture cleanup best effort */ }
    rmSync(parent, { recursive: true, force: true });
  });
  return parent;
}

function rotationFixture(t) {
  const parent = makeParent(t, 'di-operator-rotation-', ['checkout', 'logs', 'epoch-a', 'epoch-b', 'control']);
  const root = join(parent, 'checkout');
  const state = join(parent, 'logs');
  const prior = join(parent, 'epoch-a');
  const next = join(parent, 'epoch-b');
  const control = join(parent, 'control');
  const priorConfig = join(control, 'prior.json');
  const nextConfig = join(control, 'next.json');
  const privateKeyPath = join(control, 'not-opened.pem');
  const github = { schemaVersion: 1, ...provider, binding: oldBinding };
  const oldConfig = { github, privateKeyPath };
  const newConfig = { github: { ...github, binding: nextBinding }, privateKeyPath };
  writeFileSync(priorConfig, JSON.stringify(oldConfig), { mode: 0o600 });
  writeFileSync(nextConfig, JSON.stringify(newConfig), { mode: 0o600 });
  const bindHash = binding => sha(JSON.stringify(parseRelayBinding(binding)));
  const priorJournal = {
    schemaVersion: 1, bindingDigest: bindHash(oldBinding), lastFingerprint: 'a'.repeat(64),
    lastPostAt, posts: 1, requests: [{ id: oldId, digest: 'b'.repeat(64) }],
  };
  const priorRaw = JSON.stringify(priorJournal);
  writeFileSync(join(prior, JOURNAL), priorRaw, { mode: 0o600 });
  const input = { stateDir: state, priorConfig, priorJournalDir: prior, nextConfig, nextJournalDir: next };
  const plan = previewDiagnosticRotationActivation(input, root);
  return {
    parent, root, state, prior, next, control, priorConfig, nextConfig, input, plan, priorRaw, bindHash,
  };
}

function rotationArgs(fixture) {
  return [
    '--state-dir', fixture.state,
    '--prior-config', fixture.priorConfig,
    '--prior-journal-dir', fixture.prior,
    '--next-config', fixture.nextConfig,
    '--next-journal-dir', fixture.next,
  ];
}

function assertNoLeak(value, secrets) {
  const text = JSON.stringify(value);
  for (const secret of secrets) {
    assert.equal(text.includes(secret), false, `output leaked ${secret}`);
  }
}

function preflightFixture(t) {
  const parent = makeParent(t, 'di-operator-preflight-', ['control']);
  const control = join(parent, 'control');
  const keyPath = join(control, 'key.pem');
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' });
  writeFileSync(keyPath, pem, { mode: 0o600 });
  const configPath = join(control, 'config.json');
  const binding = {
    schemaVersion: 1, mailboxId: 'MAILBOX-DESTINATION', repositoryId: '101',
    pullRequestNumber: 2, dotPrincipalId: '11', agentPrincipalId: '22',
    sessionId: 'SESSION-DESTINATION', taskId: 'TASK-DESTINATION', runId: 'RUN-DESTINATION', attempt: 1,
  };
  const github = {
    schemaVersion: 1, repository: 'fixture/private-destination',
    appId: '55', appSlug: 'fixture-agent', installationId: '77', binding,
  };
  writeFileSync(configPath, JSON.stringify({ github, privateKeyPath: keyPath }), { mode: 0o600 });
  return {
    parent, control, keyPath, configPath, pem, binding, github,
    refs: { baseRef: 'relay/base', headRef: 'relay/destination' },
  };
}

function wireHarness(fixture, overrides = {}) {
  const now = '2026-01-03T10:00:00.000Z';
  const expires = '2026-01-03T11:00:00.000Z';
  const repo = 'repo' in overrides ? overrides.repo : {
    id: 101, private: true, visibility: 'private', full_name: fixture.github.repository,
  };
  const bot = 'bot' in overrides ? overrides.bot : { id: 22, login: 'fixture-agent[bot]', type: 'Bot' };
  const pr = 'pr' in overrides ? overrides.pr : {
    number: 2, state: 'open', merged: false, draft: true,
    base: { repo, ref: fixture.refs.baseRef }, head: { repo, ref: fixture.refs.headRef },
  };
  const calls = [];
  const wire = async req => {
    calls.push({ method: req.method, path: req.path, ...(req.body === undefined ? {} : { body: req.body }) });
    let response;
    if (req.path === '/app') response = overrides.app ?? { id: 55, slug: 'fixture-agent' };
    else if (req.path === '/app/installations/77/access_tokens') {
      response = overrides.token ?? {
        token: fakeToken,
        expires_at: expires,
        permissions: { pull_requests: 'read', metadata: 'read' },
      };
    } else if (req.path === '/installation/repositories?per_page=100&page=1') {
      response = overrides.repositories ?? { total_count: 1, repositories: [repo] };
    } else if (req.path === '/users/fixture-agent%5Bbot%5D') response = bot;
    else if (req.path === '/repos/fixture/private-destination') {
      return { body: repo, hasMore: overrides.rootHasMore === true };
    } else if (req.path === '/repos/fixture/private-destination/pulls/2') response = pr;
    else if (req.path === '/repos/fixture/private-destination/issues/2/comments?per_page=100&page=1') {
      return { body: overrides.comments ?? [], hasMore: overrides.commentsHasMore === true };
    } else throw new Error('unexpected fixture request');
    return { body: response, hasMore: false };
  };
  return { calls, wire, clock: () => new Date(now) };
}

test('help and strict command arguments reject unknown, duplicate or missing flags without echoing secrets', async () => {
  const help = await runOperator(['--help']);
  assert.equal(help.mode, 'preview');
  assert.equal(help.executionAuthorized, false);
  assert.equal(help.externalNetworkUsed, false);
  assert(Array.isArray(help.commands));
  const empty = await runOperator([]);
  assert.equal(empty.mode, 'preview');
  const secretPath = '/tmp/SECRET-ARGUMENT-PATH-7f9a/private.json';
  const invalidCases = [
    ['preflight', '--config', secretPath, '--base-ref', 'relay/base', '--head-ref', 'relay/destination', '--verbose'],
    ['preflight', '--config', secretPath, '--config', secretPath, '--base-ref', 'relay/base', '--head-ref', 'relay/destination'],
    ['preflight', '--config', '--execute', '--base-ref', 'relay/base', '--head-ref', 'relay/destination'],
    ['preflight', '--config', secretPath, '--base-ref', 'relay/base'],
    ['preflight', '--config', secretPath, '--base-ref', 'relay/base', '--head-ref', 'relay/destination', '--execute', '--execute'],
    ['activate', '--state-dir', secretPath, '--plan-digest', 'a'.repeat(64)],
    ['reconcile', '--state-dir', secretPath, '--plan-digest', 'G'.repeat(64), '--consent-digest', consentDigest],
    ['evidence-init', '--evidence-dir', secretPath, 'extra-positional'],
    ['evidence-append', '--evidence-dir', secretPath, '--pin-file', secretPath],
    ['select-epoch', '--supervisor-dir', secretPath],
  ];
  for (const args of invalidCases) {
    await assert.rejects(runOperator(args), error => {
      assert.equal(error.message, 'DI diagnostic rotation operator blocked');
      assert.equal(error.message.includes(secretPath), false);
      return true;
    });
  }
  const cliHelp = spawnSync(process.execPath, ['--import', 'tsx', operatorScript, '--help'], {
    encoding: 'utf8', timeout: 12000,
  });
  assert.equal(cliHelp.status, 0, cliHelp.stderr);
  assert.equal(cliHelp.stdout.trim().split('\n').length, 1);
  assert.equal(JSON.parse(cliHelp.stdout).mode, 'preview');
  const cliInvalid = spawnSync(process.execPath, [
    '--import', 'tsx', operatorScript, 'preflight', '--config', secretPath, '--verbose',
  ], { encoding: 'utf8', timeout: 12000 });
  assert.equal(cliInvalid.status, 1);
  assert.equal(cliInvalid.stdout, '');
  assert.equal(cliInvalid.stderr.includes(secretPath), false);
  assert.match(cliInvalid.stderr, /operator blocked/);
  assert.match(cliInvalid.stderr, /Do not assume pristine state/);
  assert.equal(cliInvalid.stderr.includes('No mutation or activation performed'), false);
});

test('preflight preview validates config and refs without network, effects or secret leakage', async t => {
  const f = preflightFixture(t);
  let networkCalls = 0;
  const preview = await runOperator([
    'preflight', '--config', f.configPath,
    '--base-ref', f.refs.baseRef, '--head-ref', f.refs.headRef,
  ], { root: f.parent, wire: () => { networkCalls++; throw new Error('must not run'); } });
  assert.equal(networkCalls, 0);
  assert.equal(preview.command, 'preflight');
  assert.equal(preview.execute, false);
  assert.equal(preview.preview, true);
  assert.equal(preview.state, 'preview');
  assert.equal(preview.identity, null);
  assert.equal(preview.capacity, null);
  assert.equal(preview.readOnly, true);
  assert.equal(preview.executionAuthorized, false);
  assert.equal(preview.externalNetworkUsed, false);
  assertNoLeak(preview, [
    f.configPath, f.keyPath, f.parent, 'fixture/private-destination', 'MAILBOX-DESTINATION',
    'SESSION-DESTINATION', 'fixture-agent', 'BEGIN PRIVATE KEY', f.refs.baseRef, f.refs.headRef,
  ]);
  await assert.rejects(runOperator([
    'preflight', '--config', f.configPath, '--base-ref', 'relay/base', '--head-ref', 'relay/base',
  ], { root: f.parent }), /blocked/);
  const cliPreview = spawnSync(process.execPath, [
    '--import', 'tsx', operatorScript, 'preflight', '--config', f.configPath,
    '--base-ref', f.refs.baseRef, '--head-ref', f.refs.headRef,
  ], { encoding: 'utf8', timeout: 12000 });
  assert.equal(cliPreview.status, 0, cliPreview.stderr);
  assert.equal(cliPreview.stdout.trim().split('\n').length, 1);
  const parsed = JSON.parse(cliPreview.stdout);
  assert.equal(parsed.state, 'preview');
  assertNoLeak(parsed, [f.configPath, f.keyPath, f.parent, f.github.repository, f.binding.mailboxId]);
  assert.equal(cliPreview.stdout.includes('BEGIN PRIVATE KEY'), false);
});

test('preflight --execute uses synthetic HTTP fixture and rejects all non-empty or over-scoped destinations', async t => {
  const f = preflightFixture(t);
  const good = wireHarness(f);
  const args = [
    'preflight', '--config', f.configPath,
    '--base-ref', f.refs.baseRef, '--head-ref', f.refs.headRef, '--execute',
  ];
  const result = await runOperator(args, { root: f.parent, wire: good.wire, clock: good.clock });
  assert.equal(result.execute, true);
  assert.equal(result.state, 'observed');
  assert.equal(result.resultKind, 'relay-destination-preflight');
  assert.equal(result.reportedSource, 'synthetic-http-fixture');
  assert.deepEqual(result.identity, {
    app: true, installation: true, repository: true, privateRepository: true,
    pullRequest: true, draft: true, refs: true,
  });
  assert.deepEqual(result.capacity, {
    limit: 100, used: 0, remaining: 100, fullCapacity: true, completePagination: true,
  });
  assert.equal(result.readOnly, true);
  assert.equal(result.executionAuthorized, false);
  assert.equal(result.automaticActivation, false);
  assert.equal(result.writeCapabilityVerified, false);
  assert.equal(result.providerVerified, false);
  assert.equal(result.externalNetworkUsed, false);
  assertNoLeak(result, [
    f.configPath, f.keyPath, f.parent, f.github.repository, f.binding.mailboxId, f.binding.sessionId,
    f.binding.taskId, f.binding.runId, fakeToken, 'BEGIN PRIVATE KEY', f.refs.baseRef,
  ]);
  assert(good.calls.every(call => call.method !== 'POST' || /^\/app\/installations\/[0-9]+\/access_tokens$/.test(call.path)));
  assert(!good.calls.some(call => call.method === 'POST' && call.path.startsWith('/repos/')));

  const repo = { id: 101, private: true, visibility: 'private', full_name: f.github.repository };
  const basePr = {
    number: 2, state: 'open', merged: false, draft: true,
    base: { repo, ref: f.refs.baseRef }, head: { repo, ref: f.refs.headRef },
  };
  const cases = [
    { pr: { ...basePr, draft: false } },
    { repo: { ...repo, private: false, visibility: 'public' } },
    { pr: { ...basePr, base: { repo: { ...repo, private: false, visibility: 'public' }, ref: f.refs.baseRef } } },
    { comments: [null] },
    { commentsHasMore: true },
    { rootHasMore: true },
    { token: { token: fakeToken, expires_at: '2026-01-03T11:00:00.000Z', permissions: { pull_requests: 'read', contents: 'write' } } },
    { token: { expires_at: '2026-01-03T11:00:00.000Z', permissions: { pull_requests: 'read' } } },
  ];
  for (const overrides of cases) {
    const h = wireHarness(f, overrides);
    await assert.rejects(runOperator(args, { root: f.parent, wire: h.wire, clock: h.clock }), error => {
      assert.equal(error.message, 'DI diagnostic rotation operator blocked');
      for (const secret of [f.configPath, f.keyPath, f.github.repository, f.binding.mailboxId, fakeToken]) {
        assert.equal(error.message.includes(secret), false);
      }
      return true;
    });
    assert(h.calls.every(call => call.method !== 'POST' || /^\/app\/installations\/[0-9]+\/access_tokens$/.test(call.path)));
    assert(!h.calls.some(call => call.method === 'POST' && call.path.startsWith('/repos/')));
  }
});

test('activate previews without effects and requires explicit digests; execute mutates once and sanitizes output', async t => {
  const f = rotationFixture(t);
  const baseArgs = [...rotationArgs(f), '--plan-digest', f.plan.planDigest, '--consent-digest', consentDigest];
  const before = {
    state: snap(f.state), prior: snap(f.prior), next: snap(f.next), control: snap(f.control),
  };
  const preview = await runOperator(['activate', ...baseArgs], { root: f.root });
  assert.equal(preview.command, 'activate');
  assert.equal(preview.execute, false);
  assert.equal(preview.preview, true);
  assert.equal(preview.status, 'preview');
  assert.equal(preview.planDigest, f.plan.planDigest);
  assert.equal(preview.providerVerified, false);
  assert.equal(preview.executionAuthorized, false);
  assert.equal(preview.externalNetworkUsed, false);
  assertNoLeak(preview, [
    consentDigest, f.parent, f.state, f.prior, f.next, f.control, f.priorConfig, f.nextConfig,
    oldId, provider.repository, oldBinding.mailboxId, nextBinding.mailboxId,
  ]);
  assert.deepEqual(snap(f.state), before.state);
  assert.deepEqual(snap(f.prior), before.prior);
  assert.deepEqual(snap(f.next), before.next);
  assert.deepEqual(snap(f.control), before.control);

  await assert.rejects(runOperator(['activate', ...rotationArgs(f), '--plan-digest', f.plan.planDigest], { root: f.root }), /blocked/);
  await assert.rejects(runOperator(['activate', ...rotationArgs(f), '--consent-digest', consentDigest], { root: f.root }), /blocked/);
  await assert.rejects(runOperator(['activate', ...rotationArgs(f), '--plan-digest', 'f'.repeat(64), '--consent-digest', consentDigest], { root: f.root }), /blocked/);
  await assert.rejects(runOperator(['activate', ...rotationArgs(f), '--plan-digest', f.plan.planDigest, '--consent-digest', 'not-a-digest'], { root: f.root }), /blocked/);
  await assert.rejects(runOperator(['activate', ...baseArgs, '--plan-digest', f.plan.planDigest], { root: f.root }), /blocked/);
  assert.deepEqual(snap(f.state), before.state);
  assert.deepEqual(snap(f.prior), before.prior);
  assert.deepEqual(snap(f.next), before.next);
  assert.deepEqual(snap(f.control), before.control);

  const activated = await runOperator(['activate', ...baseArgs, '--execute'], { root: f.root });
  assert.equal(activated.execute, true);
  assert.equal(activated.status, 'activated');
  assert.equal(activated.planDigest, f.plan.planDigest);
  assert.equal(activated.ancestors, 1);
  assert.equal(activated.sourceRetirementLockRetained, true);
  assert.equal(activated.sourceSendLockRetained, true);
  assert.equal(activated.providerVerified, false);
  assert.equal(activated.executionAuthorized, false);
  assert.equal(activated.automaticReplay, false);
  assertNoLeak(activated, [
    consentDigest, f.parent, f.state, f.prior, f.next, f.control, f.priorConfig, f.nextConfig,
    oldId, provider.repository, oldBinding.mailboxId, nextBinding.mailboxId,
  ]);
  assert.deepEqual(names(f.next), ['di-relay-diagnostic-epoch.json', JOURNAL, 'di-relay-diagnostic-transition.json'].sort());
  assert.equal(existsSync(f.nextConfig + '.rotation-completed.json'), true);
  assert.equal(JSON.parse(readFileSync(join(f.next, JOURNAL), 'utf8')).posts, 0);

  const afterActivation = {
    state: snap(f.state), prior: snap(f.prior), next: snap(f.next), control: snap(f.control),
  };
  await assert.rejects(runOperator(['activate', ...baseArgs, '--execute'], { root: f.root }), /blocked/);
  assert.deepEqual(snap(f.state), afterActivation.state);
  assert.deepEqual(snap(f.prior), afterActivation.prior);
  assert.deepEqual(snap(f.next), afterActivation.next);
  assert.deepEqual(snap(f.control), afterActivation.control);
});

test('reconcile previews read-only, reconciles exact crash prefix and rejects wrong consent without mutation', async t => {
  const pristine = rotationFixture(t);
  const args = [...rotationArgs(pristine), '--plan-digest', pristine.plan.planDigest, '--consent-digest', consentDigest];
  const pristineBefore = {
    state: snap(pristine.state), prior: snap(pristine.prior), next: snap(pristine.next), control: snap(pristine.control),
  };
  const preview = await runOperator(['reconcile', ...args], { root: pristine.root });
  assert.equal(preview.execute, false);
  assert.equal(preview.state, 'pristine');
  assert.equal(preview.transitionId, null);
  assertNoLeak(preview, [consentDigest, pristine.parent, oldId, provider.repository, oldBinding.mailboxId]);
  assert.deepEqual(snap(pristine.state), pristineBefore.state);
  assert.deepEqual(snap(pristine.prior), pristineBefore.prior);
  assert.deepEqual(snap(pristine.next), pristineBefore.next);
  assert.deepEqual(snap(pristine.control), pristineBefore.control);
  const pristineResult = await runOperator(['reconcile', ...args, '--execute'], { root: pristine.root });
  assert.equal(pristineResult.status, 'pristine-not-activated');
  assert.equal(pristineResult.execute, true);

  const f = rotationFixture(t);
  const moduleUrl = new URL('../../apps/api/src/delivery/diagnostic-rotation-activation.ts', import.meta.url).href;
  const childScript = `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
if (input.fault === 'crash-after-retired') {
  const chmod = fs.chmodSync;
  fs.chmodSync = (path, mode, ...rest) => {
    if (mode === 0o500) process.exit(77);
    return chmod(path, mode, ...rest);
  };
}
if (input.fault === 'partial-journal') {
  const write = fs.writeFileSync;
  fs.writeFileSync = (target, data, ...rest) => {
    if (Buffer.isBuffer(data) && data.toString('utf8').includes('"lastFingerprint"')) {
      write(target, data.subarray(0, Math.floor(data.length / 2)), ...rest);
      process.exit(77);
    }
    return write(target, data, ...rest);
  };
}
syncBuiltinESMExports();
const m = await import(${JSON.stringify(moduleUrl)});
const result = m.activateDiagnosticRotation(input.input, input.root, input.options);
console.log(JSON.stringify(result));
`;
  const crash = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', childScript], {
    input: JSON.stringify({
      input: f.input, root: f.root,
      options: { planDigest: f.plan.planDigest, consentDigest },
      fault: 'crash-after-retired',
    }),
    encoding: 'utf8', timeout: 12000,
  });
  assert.equal(crash.status, 77, crash.stderr);
  assert.deepEqual(names(f.next), ['di-relay-diagnostic-transition.json']);
  const prefixBefore = {
    state: snap(f.state), prior: snap(f.prior), next: snap(f.next), control: snap(f.control),
  };
  const prefixArgs = [...rotationArgs(f), '--plan-digest', f.plan.planDigest, '--consent-digest', consentDigest];
  const prefixPreview = await runOperator(['reconcile', ...prefixArgs], { root: f.root });
  assert.equal(prefixPreview.state, 'retirement-observed');
  assert.equal(prefixPreview.reconciliationMayBeRequired, true);
  assertNoLeak(prefixPreview, [consentDigest, f.parent, oldId, provider.repository, oldBinding.mailboxId]);
  assert.deepEqual(snap(f.state), prefixBefore.state);
  assert.deepEqual(snap(f.prior), prefixBefore.prior);
  assert.deepEqual(snap(f.next), prefixBefore.next);
  assert.deepEqual(snap(f.control), prefixBefore.control);
  await assert.rejects(runOperator([
    'reconcile', ...rotationArgs(f), '--plan-digest', f.plan.planDigest, '--consent-digest', 'd'.repeat(64), '--execute',
  ], { root: f.root }), /blocked/);
  assert.deepEqual(snap(f.state), prefixBefore.state);
  assert.deepEqual(snap(f.prior), prefixBefore.prior);
  assert.deepEqual(snap(f.next), prefixBefore.next);
  assert.deepEqual(snap(f.control), prefixBefore.control);
  const reconciled = await runOperator(['reconcile', ...prefixArgs, '--execute'], { root: f.root });
  assert.equal(reconciled.status, 'reconciled-activated');
  assert.equal(reconciled.execute, true);
  assert.equal(reconciled.providerVerified, false);
  assert.equal(reconciled.executionAuthorized, false);
  assertNoLeak(reconciled, [consentDigest, f.parent, f.state, f.prior, f.next, oldId, provider.repository]);
  assert.deepEqual(names(f.next), ['di-relay-diagnostic-epoch.json', JOURNAL, 'di-relay-diagnostic-transition.json'].sort());
  assert.equal(existsSync(f.nextConfig + '.rotation-completed.json'), true);
  const already = await runOperator(['reconcile', ...prefixArgs, '--execute'], { root: f.root });
  assert.equal(already.status, 'already-activated');
  const afterComplete = {
    next: snap(f.next), control: snap(f.control),
  };
  const alreadyAgain = await runOperator(['reconcile', ...prefixArgs, '--execute'], { root: f.root });
  assert.equal(alreadyAgain.status, 'already-activated');
  assert.deepEqual(snap(f.next), afterComplete.next);
  assert.deepEqual(snap(f.control), afterComplete.control);
  const previewComplete = await runOperator(['reconcile', ...prefixArgs], { root: f.root });
  assert.equal(previewComplete.state, 'activated-marker-observed');
  assert.deepEqual(snap(f.next), afterComplete.next);
  assert.deepEqual(snap(f.control), afterComplete.control);

  const partial = rotationFixture(t);
  const partialCrash = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', childScript], {
    input: JSON.stringify({
      input: partial.input, root: partial.root,
      options: { planDigest: partial.plan.planDigest, consentDigest },
      fault: 'partial-journal',
    }),
    encoding: 'utf8', timeout: 12000,
  });
  assert.equal(partialCrash.status, 77, partialCrash.stderr);
  const partialBefore = {
    state: snap(partial.state), prior: snap(partial.prior), next: snap(partial.next), control: snap(partial.control),
  };
  await assert.rejects(runOperator([
    'reconcile', ...rotationArgs(partial), '--plan-digest', partial.plan.planDigest,
    '--consent-digest', consentDigest, '--execute',
  ], { root: partial.root }), /blocked/);
  assert.deepEqual(snap(partial.state), partialBefore.state);
  assert.deepEqual(snap(partial.prior), partialBefore.prior);
  assert.deepEqual(snap(partial.next), partialBefore.next);
  assert.deepEqual(snap(partial.control), partialBefore.control);
});

test('evidence init and append reuse B.3 store with previews, pins and sanitized recovery', async t => {
  const f = rotationFixture(t);
  const evidenceDir = join(f.parent, 'evidence');
  mkdirSync(evidenceDir, { mode: 0o700 });
  t.after(() => { try { chmodSync(evidenceDir, 0o700); } catch { /* fixture cleanup best effort */ } });
  const initArgs = ['evidence-init', '--evidence-dir', evidenceDir];
  const preview = await runOperator(initArgs, { root: f.root });
  assert.equal(preview.execute, false);
  assert.equal(preview.status, 'preview');
  assert.equal(preview.directoryValidated, true);
  assertNoLeak(preview, [f.parent, evidenceDir, provider.repository]);
  assert.deepEqual(names(evidenceDir), []);
  const initialized = await runOperator([...initArgs, '--execute'], { root: f.root });
  assert.equal(initialized.status, 'initialized');
  assert.equal(initialized.pin.sequence, 0);
  assert.equal(initialized.pin.head, null);
  assert.equal(initialized.recovery.state, 'empty');
  assert.equal(initialized.recovery.providerVerified, false);
  assert.equal(initialized.executionAuthorized, false);
  assertNoLeak(initialized, [f.parent, evidenceDir, provider.repository, consentDigest]);
  assert.deepEqual(names(evidenceDir), ['genesis.json']);
  await assert.rejects(runOperator([...initArgs, '--execute'], { root: f.root }), /blocked/);
  assert.deepEqual(names(evidenceDir), ['genesis.json']);

  const pinFile = join(f.control, 'pin.json');
  const eventFile = join(f.control, 'event.json');
  writeFileSync(pinFile, JSON.stringify(initialized.pin), { mode: 0o600 });
  const intent = {
    kind: 'intent', observedAt: '2026-01-01T10:00:01.000Z', operatorConsentDigest: consentDigest,
    provider, plan: JSON.parse(JSON.stringify(f.plan)), priorBinding: oldBinding,
    nextBinding, priorJournalRaw: f.priorRaw,
  };
  writeFileSync(eventFile, JSON.stringify(intent), { mode: 0o600 });
  const appendArgs = ['evidence-append', '--evidence-dir', evidenceDir, '--pin-file', pinFile, '--event-file', eventFile];
  const appendPreview = await runOperator(appendArgs, { root: f.root });
  assert.equal(appendPreview.execute, false);
  assert.equal(appendPreview.status, 'preview');
  assert.equal(appendPreview.eventLoaded, true);
  assert.equal(appendPreview.eventValidated, false);
  assert.equal(appendPreview.pin.sequence, 0);
  assert.equal(appendPreview.recovery.state, 'empty');
  assertNoLeak(appendPreview, [
    f.parent, evidenceDir, pinFile, eventFile, provider.repository, consentDigest,
    oldId, oldBinding.mailboxId, nextBinding.mailboxId, f.priorRaw,
  ]);
  assert.deepEqual(names(evidenceDir), ['genesis.json']);
  const appended = await runOperator([...appendArgs, '--execute'], { root: f.root });
  assert.equal(appended.status, 'appended');
  assert.equal(appended.pin.sequence, 1);
  assert.match(appended.pin.head, /^[a-f0-9]{64}$/);
  assert.equal(appended.recovery.state, 'intent-recorded');
  assert.equal(appended.recovery.retainedRequests, 1);
  assert.equal(appended.recovery.requiredReview, 'verify-source-retirement');
  assert.equal(appended.recovery.providerVerified, false);
  assert.equal(appended.recovery.retirementVerified, false);
  assert.equal(appended.recovery.executionAuthorized, false);
  assertNoLeak(appended, [
    f.parent, evidenceDir, pinFile, eventFile, provider.repository, consentDigest,
    oldId, oldBinding.mailboxId, nextBinding.mailboxId, f.priorRaw,
  ]);
  assert.deepEqual(names(evidenceDir), ['genesis.json', 'record-0001.json']);
  await assert.rejects(runOperator([...appendArgs, '--execute'], { root: f.root }), /blocked/);
  assert.deepEqual(names(evidenceDir), ['genesis.json', 'record-0001.json']);
});

test('select-epoch previews read-only and seals one explicit offline selection without leaking identifiers', async t => {
  const f = rotationFixture(t);
  const activated = await runOperator([
    'activate', ...rotationArgs(f), '--plan-digest', f.plan.planDigest,
    '--consent-digest', consentDigest, '--execute',
  ], { root: f.root });
  assert.equal(activated.status, 'activated');
  const evidenceDir = join(f.parent, 'evidence');
  const supervisorDir = join(f.parent, 'supervisor');
  mkdirSync(evidenceDir, { mode: 0o700 });
  mkdirSync(supervisorDir, { mode: 0o700 });
  t.after(() => {
    for (const dir of [evidenceDir, supervisorDir]) {
      try { chmodSync(dir, 0o700); } catch { /* fixture cleanup best effort */ }
    }
  });
  const nextJournalRaw = readFileSync(join(f.next, JOURNAL));
  const init = initializeDiagnosticRotationStore(evidenceDir, f.root);
  const intent = appendDiagnosticRotationStore(evidenceDir, f.root, init.pin, {
    kind: 'intent', observedAt: '2026-01-01T10:00:01.000Z', operatorConsentDigest: consentDigest,
    provider, plan: JSON.parse(JSON.stringify(f.plan)), priorBinding: oldBinding,
    nextBinding, priorJournalRaw: f.priorRaw,
  });
  const retirement = appendDiagnosticRotationStore(evidenceDir, f.root, intent.pin, {
    kind: 'retirement-evidence', observedAt: '2026-01-01T10:00:02.000Z',
    intentDigest: intent.pin.head, evidenceDigest: sha('retirement'),
    priorJournalSha256: f.plan.priorJournalSha256,
    declaration: 'operator-reported-source-retired-and-restart-blocked',
  });
  const destination = appendDiagnosticRotationStore(evidenceDir, f.root, retirement.pin, {
    kind: 'destination-evidence', observedAt: '2026-01-01T10:00:03.000Z',
    intentDigest: intent.pin.head, evidenceDigest: sha('destination'),
    priorJournalSha256: f.plan.priorJournalSha256, nextConfigSha256: f.plan.nextConfigSha256,
    nextJournalRaw: nextJournalRaw.toString('utf8'),
    declaration: 'operator-reported-target-staged-not-started',
  });
  const reconciled = appendDiagnosticRotationStore(evidenceDir, f.root, destination.pin, {
    kind: 'reconciliation-evidence', observedAt: '2026-01-01T10:00:04.000Z',
    intentDigest: intent.pin.head, evidenceDigest: sha('reconciliation'),
    priorJournalSha256: f.plan.priorJournalSha256, nextConfigSha256: f.plan.nextConfigSha256,
    nextJournalSha256: sha(nextJournalRaw.toString('utf8')),
    declaration: 'operator-reported-retention-and-target-review',
  });
  const proof = {
    schemaVersion: 1, mode: 'declared-provider-mailbox-evidence', ...provider,
    mailboxId: nextBinding.mailboxId, pullRequestNumber: nextBinding.pullRequestNumber,
    observedAt: '2026-01-01T10:00:05.000Z', evidenceDigest: 'e'.repeat(64),
  };
  const pinsFile = join(f.control, 'supervisor-pins.json');
  const proofFile = join(f.control, 'provider-proof.json');
  writeFileSync(pinsFile, JSON.stringify({
    planDigest: f.plan.planDigest, consentDigest,
    activationDigest: activated.activationDigest, transitionId: activated.transitionId,
    evidencePin: reconciled.pin, agentObservationGrant: null,
  }), { mode: 0o600 });
  writeFileSync(proofFile, JSON.stringify(proof), { mode: 0o600 });
  const args = [
    'select-epoch', '--supervisor-dir', supervisorDir, ...rotationArgs(f),
    '--evidence-dir', evidenceDir, '--pins-file', pinsFile, '--provider-evidence-file', proofFile,
  ];
  const now = new Date('2026-01-01T10:00:10.000Z');
  const preview = await runOperator(args, { root: f.root, now });
  assert.equal(preview.execute, false);
  assert.equal(preview.preview, true);
  assert.equal(preview.state, 'blocked');
  assert.equal(preview.reason, 'retired-source-without-selection');
  assert.equal(preview.executionAuthorized, false);
  assert.equal(preview.providerVerified, false);
  assert.equal(preview.workerLaunchPermitted, false);
  assert.equal(preview.externalNetworkUsed, false);
  assertNoLeak(preview, [
    f.parent, evidenceDir, supervisorDir, pinsFile, proofFile, provider.repository,
    consentDigest, oldBinding.mailboxId, nextBinding.mailboxId, oldId,
  ]);
  assert.deepEqual(names(supervisorDir), []);
  const stalePreview = await runOperator(args, { root: f.root, now: new Date('2026-01-01T10:05:00.000Z') });
  assert.equal(stalePreview.state, 'blocked');
  assert.equal(stalePreview.reason, 'provider-evidence-mismatch');
  assert.deepEqual(names(supervisorDir), []);
  const selected = await runOperator([...args, '--execute'], { root: f.root, now });
  assert.equal(selected.execute, true);
  assert.equal(selected.state, 'offline-ready');
  assert.equal(selected.reason, 'selection-recorded');
  assert.equal(selected.selectionStatus, 'sealed');
  assert.equal(selected.selectedEpoch, 'next');
  assert.equal(selected.lifecycle, 'selected-not-started');
  assert.equal(selected.handoffVerified, true);
  assert.equal(selected.pinsVerified, true);
  assert.equal(selected.evidenceStoreVerified, true);
  assert.equal(selected.providerEvidenceGate, 'declared-unverified-data-matching');
  assert.equal(selected.executionAuthorized, false);
  assert.equal(selected.providerVerified, false);
  assert.equal(selected.workerLaunchPermitted, false);
  assert.equal(selected.externalNetworkUsed, false);
  assert.equal(selected.automaticReplay, false);
  assert.equal(selected.lifecyclePin.sequence, 0);
  assert.equal(selected.lifecyclePin.head, null);
  assertNoLeak(selected, [
    f.parent, evidenceDir, supervisorDir, pinsFile, proofFile, provider.repository,
    consentDigest, oldBinding.mailboxId, nextBinding.mailboxId, oldId,
  ]);
  assert.deepEqual(names(supervisorDir), ['diagnostic-epoch-selection.json']);
  const selectionBefore = snap(supervisorDir);
  await assert.rejects(runOperator([...args, '--execute'], { root: f.root, now }), /blocked/);
  assert.deepEqual(snap(supervisorDir), selectionBefore);
});

test('execute failure after partial publication reports conservative state without leaking paths or secrets', async t => {
  const f = rotationFixture(t);
  const evidenceDir = join(f.parent, 'evidence');
  mkdirSync(evidenceDir, { mode: 0o700 });
  t.after(() => { try { chmodSync(evidenceDir, 0o700); } catch { /* fixture cleanup best effort */ } });
  const initialized = await runOperator(['evidence-init', '--evidence-dir', evidenceDir, '--execute'], { root: f.root });
  const pinFile = join(f.control, 'pin.json');
  const eventFile = join(f.control, 'event.json');
  const preloadFile = join(f.control, 'inject-unlink.mjs');
  writeFileSync(pinFile, JSON.stringify(initialized.pin), { mode: 0o600 });
  writeFileSync(eventFile, JSON.stringify({
    kind: 'intent', observedAt: '2026-01-01T10:00:01.000Z', operatorConsentDigest: consentDigest,
    provider, plan: JSON.parse(JSON.stringify(f.plan)), priorBinding: oldBinding,
    nextBinding, priorJournalRaw: f.priorRaw,
  }), { mode: 0o600 });
  writeFileSync(preloadFile, [
    "import fs from 'node:fs';",
    "import { syncBuiltinESMExports } from 'node:module';",
    "fs.unlinkSync = () => { throw new Error('injected failure after publication'); };",
    'syncBuiltinESMExports();',
    '',
  ].join('\n'), { mode: 0o600 });
  const failed = spawnSync(process.execPath, [
    '--import', 'tsx', '--import', pathToFileURL(preloadFile).href, operatorScript,
    'evidence-append', '--evidence-dir', evidenceDir,
    '--pin-file', pinFile, '--event-file', eventFile, '--execute',
  ], { encoding: 'utf8', timeout: 12000 });
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, '');
  assert.match(failed.stderr, /operator blocked/);
  assert.match(failed.stderr, /Do not assume pristine state; inspect\/reconcile private state before retry/);
  assert.equal(failed.stderr.includes('No mutation or activation performed'), false);
  for (const secret of [
    f.parent, evidenceDir, pinFile, eventFile, preloadFile, provider.repository,
    consentDigest, oldId, oldBinding.mailboxId, nextBinding.mailboxId, f.priorRaw,
  ]) {
    assert.equal(failed.stderr.includes(secret), false);
  }
  assert.deepEqual(names(evidenceDir).includes('genesis.json'), true);
  assert.deepEqual(names(evidenceDir).includes('record-0001.json'), true);
  assert.deepEqual(names(evidenceDir).includes('writer.lock'), true);
  assert(names(evidenceDir).some(name => name.startsWith('.pending-')));
});

test('evidence inputs require private regular files and reject without echoing paths', async t => {
  const f = rotationFixture(t);
  const evidenceDir = join(f.parent, 'evidence');
  mkdirSync(evidenceDir, { mode: 0o700 });
  t.after(() => { try { chmodSync(evidenceDir, 0o700); } catch { /* fixture cleanup best effort */ } });
  const initialized = await runOperator(['evidence-init', '--evidence-dir', evidenceDir, '--execute'], { root: f.root });
  const pinFile = join(f.control, 'pin.json');
  const eventFile = join(f.control, 'event.json');
  writeFileSync(pinFile, JSON.stringify(initialized.pin), { mode: 0o644 });
  writeFileSync(eventFile, JSON.stringify({ kind: 'invalid' }), { mode: 0o600 });
  await assert.rejects(runOperator([
    'evidence-append', '--evidence-dir', evidenceDir, '--pin-file', pinFile, '--event-file', eventFile, '--execute',
  ], { root: f.root }), error => {
    assert.equal(error.message, 'DI diagnostic rotation operator blocked');
    assert.equal(error.message.includes(pinFile), false);
    assert.equal(error.message.includes(evidenceDir), false);
    return true;
  });
});

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const EPOCH_PROVIDER = {
  repository: 'fixture/private', appId: '51', appSlug: 'fixture-app', installationId: '61',
};

function epochFixture(t, options = {}) {
  return createHandoffFixture(t, { trustedRoot: REPO_ROOT, ...options });
}
function epochPinsPath(f) {
  const path = join(f.parent, 'epoch-pins.json');
  writeFileSync(path, JSON.stringify({
    planDigest: f.planDigest, consentDigest: f.consentDigest,
    activationDigest: f.activationDigest, transitionId: f.transitionId,
    evidencePin: f.evidencePin, selectionDigest: f.selectionDigest,
    lifecyclePin: f.lifecyclePin, agentObservationGrant: null,
  }), { mode: 0o600 });
  return path;
}
function epochPointerWriteArgs(f, pinsFile, pointerPath = f.pointerPath) {
  return [
    'epoch-pointer', 'write',
    '--epoch-pointer', pointerPath,
    '--source-config', f.sourceConfig,
    '--source-state-dir', f.state,
    '--source-journal-dir', f.prior,
    '--destination-config', f.destinationConfig,
    '--destination-state-dir', f.next,
    '--evidence-dir', f.evidence,
    '--supervisor-dir', f.supervisor,
    '--pins-file', pinsFile,
    '--plan-digest', f.planDigest,
    '--consent-digest', f.consentDigest,
  ];
}
function epochLeakValues(f, extra = []) {
  let pointer = f.pointer;
  try { pointer = JSON.parse(readFileSync(f.pointerPath, 'utf8')); } catch { /* absent */ }
  return [
    f.parent, f.base, f.state, f.prior, f.next, f.control, f.evidence, f.supervisor,
    f.sourceConfig, f.destinationConfig, f.pointerPath, f.planDigest, f.consentDigest,
    f.selectionDigest, f.activationDigest, f.transitionId,
    pointer.evidencePin.head, ...(pointer.lifecyclePin.head ? [pointer.lifecyclePin.head] : []),
    EPOCH_PROVIDER.repository, 'MAILBOX-OLD', 'MAILBOX-NEW', 'SESSION-TEST',
    'not-opened.pem', 'fixture-private-key-material', ...extra,
  ];
}

test('epoch-pointer preview/verify are read-only and executable write is retired before effects', async t => {
  const f = epochFixture(t);
  const pinsFile = epochPinsPath(f);
  const args = epochPointerWriteArgs(f, pinsFile);
  const pointerBefore = readFileSync(f.pointerPath);
  const controlBefore = snap(f.control);
  const supervisorBefore = snap(f.supervisor);
  const journalBefore = snap(f.next);

  const verify = await runOperator(['epoch-pointer', 'verify', '--epoch-pointer', f.pointerPath], { root: f.root });
  assert.equal(verify.status, 'verified');
  assert.equal(verify.handoffVerified, true);
  assert.equal(verify.lifecycleOpen, false);
  assert.equal(verify.writeExecutionAvailable, false);
  assertNoLeak(verify, epochLeakValues(f));
  await assert.rejects(runOperator([
    'epoch-pointer', 'verify', '--epoch-pointer', f.pointerPath, '--execute',
  ], { root: f.root }), /blocked/);

  const preview = await runOperator(args, { root: f.root });
  assert.equal(preview.command, 'epoch-pointer');
  assert.equal(preview.action, 'write');
  assert.equal(preview.preview, true);
  assert.equal(preview.execute, false);
  assert.equal(preview.status, 'preview');
  assert.equal(preview.writeExecutionAvailable, false);
  assert.equal(preview.lifecycleOpen, false);
  assert.equal(preview.lifecycleSequence, 0);
  assert.equal(preview.externalNetworkUsed, false);
  assertNoLeak(preview, epochLeakValues(f));
  assert.deepEqual(readFileSync(f.pointerPath), pointerBefore);
  assert.deepEqual(snap(f.control), controlBefore);
  assert.deepEqual(snap(f.supervisor), supervisorBefore);
  assert.deepEqual(snap(f.next), journalBefore);

  await assert.rejects(runOperator([...args, '--execute'], { root: f.root }), /blocked/);
  assert.deepEqual(readFileSync(f.pointerPath), pointerBefore);
  assert.deepEqual(snap(f.control), controlBefore);
  assert.deepEqual(snap(f.supervisor), supervisorBefore);
  assert.deepEqual(snap(f.next), journalBefore);
  const cli = spawnSync(process.execPath, [
    '--import', 'tsx', operatorScript, ...args, '--execute',
  ], { encoding: 'utf8', timeout: 12000 });
  assert.equal(cli.status, 1);
  assert.equal(cli.stdout, '');
  assert.match(cli.stderr, /operator blocked/);
  assert.deepEqual(snap(f.control), controlBefore);
  assert.deepEqual(snap(f.supervisor), supervisorBefore);
  assert.deepEqual(snap(f.next), journalBefore);

  await assert.rejects(runOperator([
    ...args.slice(0, -4), '--plan-digest', 'f'.repeat(64), '--consent-digest', f.consentDigest,
  ], { root: f.root }), /blocked/);
  await assert.rejects(runOperator(['epoch-pointer', 'write', '--epoch-pointer', f.pointerPath],
    { root: f.root }), /blocked/);
  assert.deepEqual(readFileSync(f.pointerPath), pointerBefore);
});

test('public worker/owner execution surface is absent and rejects before effects or spawn', async t => {
  const f = epochFixture(t);
  const marker = join(f.parent, 'worker-marker.json');
  writeFileSync(marker, JSON.stringify({ sentinel: true }), { mode: 0o600 });
  const before = {
    pointer: readFileSync(f.pointerPath), control: snap(f.control), supervisor: snap(f.supervisor),
    marker: readFileSync(marker),
  };
  for (const args of [
    ['worker', 'start', '--epoch-pointer', f.pointerPath, '--execute'],
    ['worker', 'stop', '--epoch-pointer', f.pointerPath, '--execute'],
    ['worker', 'status', '--epoch-pointer', f.pointerPath, '--execute'],
    ['reconcile-unknown-stop', '--epoch-pointer', f.pointerPath, '--execute'],
  ]) {
    await assert.rejects(runOperator(args, { root: f.root }), /blocked/);
  }
  const cli = spawnSync(process.execPath, [
    '--import', 'tsx', operatorScript, 'worker', 'start',
    '--epoch-pointer', f.pointerPath, '--provider-evidence-file', marker,
    '--worker-command', '/bin/true', '--worker-script', marker, '--execute',
  ], { encoding: 'utf8', timeout: 12000 });
  assert.equal(cli.status, 1);
  assert.equal(cli.stdout, '');
  assert.match(cli.stderr, /operator blocked/);
  assert.deepEqual(readFileSync(f.pointerPath), before.pointer);
  assert.deepEqual(snap(f.control), before.control);
  assert.deepEqual(snap(f.supervisor), before.supervisor);
  assert.deepEqual(readFileSync(marker), before.marker);
  assert.equal(readdirSync(f.control).some(name =>
    ['epoch-owner.lock', 'epoch-owner.sock', 'epoch-owner.token'].includes(name)), false);
  assert.equal(readdirSync(f.supervisor).some(name => /^(start|stop)-/.test(name)), false);
  const ownerModule = fileURLToPath(new URL('./di-diagnostic-epoch-owner.mjs', import.meta.url));
  assert.equal(existsSync(ownerModule), false);
  const help = await runOperator(['--help']);
  assert.equal(help.commands.includes('worker'), false);
  assert.equal(help.commands.includes('reconcile-unknown-stop'), false);
});

test('first durable reservation keeps epoch-pointer verification read-only while pointer write execution remains retired', async t => {
  const f = epochFixture(t);
  assert.equal(verifyDiagnosticEpochPointer(f.pointerPath, f.root).status, 'verified');
  const destinationConfig = JSON.parse(readFileSync(f.destinationConfig, 'utf8'));
  const binding = destinationConfig.github.binding;
  const journal = openDiagnosticJournal(f.next, f.root, binding);
  const current = journal.read();
  assert.equal(current.posts, 0);
  assert.equal(current.requests.length, 0);
  journal.reserve({
    ...current, posts: 1, lastPostAt: '2026-01-01T10:00:07.000Z',
    lastFingerprint: 'd'.repeat(64),
    requests: [{ id: 'MSG-NEW-RESERVED', digest: 'e'.repeat(64) }],
  });
  const journalPath = join(f.next, 'di-relay-diagnostic-journal.json');
  const reservedRaw = readFileSync(journalPath);
  const pointerBefore = readFileSync(f.pointerPath);
  const controlBefore = snap(f.control);
  const supervisorBefore = snap(f.supervisor);
  const nextBefore = snap(f.next);

  const verified = verifyDiagnosticEpochPointer(f.pointerPath, f.root);
  assert.equal(verified.status, 'verified');
  assert.equal(verified.handoffVerified, true);
  assert.equal(verified.ancestorsCount, 1);
  assert.equal(verified.priorPosts, 1);
  const cliVerify = await runOperator([
    'epoch-pointer', 'verify', '--epoch-pointer', f.pointerPath,
  ], { root: f.root });
  assert.equal(cliVerify.status, 'verified');
  assert.equal(cliVerify.handoffVerified, true);
  assert.equal(cliVerify.writeExecutionAvailable, false);
  assert.equal(cliVerify.executionAuthorized, false);
  assertNoLeak(cliVerify, epochLeakValues(f, ['MSG-NEW-RESERVED']));

  const pinsFile = epochPinsPath(f);
  const preview = await runOperator(epochPointerWriteArgs(f, pinsFile), { root: f.root });
  assert.equal(preview.action, 'write');
  assert.equal(preview.preview, true);
  assert.equal(preview.execute, false);
  assert.equal(preview.status, 'preview');
  assert.equal(preview.handoffVerified, true);
  assert.equal(preview.pointerVerified, true);
  assert.equal(preview.writeExecutionAvailable, false);
  assert.equal(preview.executionAuthorized, false);
  assertNoLeak(preview, epochLeakValues(f, ['MSG-NEW-RESERVED']));
  await assert.rejects(runOperator([...epochPointerWriteArgs(f, pinsFile), '--execute'],
    { root: f.root }), /blocked/);
  assert.deepEqual(readFileSync(journalPath), reservedRaw);
  assert.deepEqual(readFileSync(f.pointerPath), pointerBefore);
  assert.deepEqual(snap(f.control), controlBefore);
  assert.deepEqual(snap(f.supervisor), supervisorBefore);
  assert.deepEqual(snap(f.next), nextBefore);
  assert.equal(existsSync(join(f.supervisor, 'stop-0001.json')), false);
  assert.equal(existsSync(join(f.supervisor, 'start-0001.json')), false);

  const divergent = { ...JSON.parse(reservedRaw.toString('utf8')), lastPostAt: lastPostAt };
  writeFileSync(journalPath, JSON.stringify(divergent), { mode: 0o600 });
  const divergentRaw = readFileSync(journalPath);
  await assert.rejects(runOperator([
    'epoch-pointer', 'verify', '--epoch-pointer', f.pointerPath,
  ], { root: f.root }), /blocked/);
  assert.deepEqual(readFileSync(journalPath), divergentRaw);
});
