import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseLocalReleaseConfig, verifyLocalHeadRepo } from './di-release-local.mjs';
import { openStageJournal, openSupervisorJournal } from './di-release-state.mjs';
import { localStageCommandPlan, prepareLocalRelease } from './di-release-stage.mjs';
import { parseSupervisorArgs, validateObservationDirs } from './di-release-supervisor.mjs';
import { releaseStatusFromEvent, settings } from './di-up.mjs';

const root = new URL('../..', import.meta.url).pathname;
const sha = 'a'.repeat(40), tree = 'b'.repeat(40), now = '2026-01-01T10:00:00.000Z';
const config = { schemaVersion: 1, repository: 'fixture/di', repositoryId: '101', origin: 'https://github.com/fixture/di.git', branch: 'develop', workflowId: '200' };
const temp = (prefix = 'di-local-') => mkdtempSync(join(realpathSync(tmpdir()), prefix));
const git = (repo, ...args) => execFileSync('/usr/bin/git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], {
  cwd: repo, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' }, stdio: ['ignore', 'pipe', 'pipe']
}).trim();
function repoFixture(t) {
  const dir = temp('di-local-repo-');
  git(dir, 'init', '--object-format=sha1', '-q');
  writeFileSync(join(dir, 'tracked.txt'), 'fixture\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'base');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, sha: git(dir, 'rev-parse', 'HEAD'), tree: git(dir, 'rev-parse', 'HEAD^{tree}') };
}

test('local release descriptor is strict and does not accept attested or relative repos', () => {
  const value = { schemaVersion: 1, mode: 'local-head', repo: '/tmp/example/repo' };
  assert.deepEqual(parseLocalReleaseConfig(value), value);
  for (const bad of [null, [], {}, { ...value, schemaVersion: 2 }, { ...value, mode: 'develop' }, { ...value, repo: 'relative/repo' },
    { ...value, repo: '/tmp/example/../repo' }, { ...value, extra: true }]) {
    assert.throws(() => parseLocalReleaseConfig(bad));
  }
});

test('local head verifier returns exact committed sha/tree and rejects unsafe or overlapping paths', t => {
  const { dir, sha: expected, tree: expectedTree } = repoFixture(t);
  const head = verifyLocalHeadRepo(dir);
  assert.equal(head.sha, expected); assert.equal(head.tree, expectedTree); assert.equal(head.mode, 'local-head');
  assert.equal(head.repo, dir);
  const outside = temp('di-local-protected-');
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  assert.equal(verifyLocalHeadRepo(dir, [outside]).sha, expected);
  assert.throws(() => verifyLocalHeadRepo(dir, [join(dir, '.git')]), /blocked/);
  assert.throws(() => verifyLocalHeadRepo(dir, [join(dir, 'protected')]), /blocked/);
  const nested = join(dir, 'nested'); mkdirSync(nested, { mode: 0o700 });
  assert.throws(() => verifyLocalHeadRepo(nested), /blocked/);
  const alias = join(dir, '..', 'alias-' + Date.now());
  symlinkSync(dir, alias);
  t.after(() => rmSync(alias, { force: true }));
  assert.throws(() => verifyLocalHeadRepo(alias), /blocked/);
  chmodSync(dir, 0o703);
  try { assert.throws(() => verifyLocalHeadRepo(dir), /blocked/); }
  finally { chmodSync(dir, 0o700); }
  chmodSync(dir, 0o775);
  assert.equal(verifyLocalHeadRepo(dir).sha, expected);
  chmodSync(dir, 0o700);
  assert.throws(() => verifyLocalHeadRepo(join(dir, 'missing')), /blocked/);
  const plain = temp('di-local-plain-');
  t.after(() => rmSync(plain, { recursive: true, force: true }));
  assert.throws(() => verifyLocalHeadRepo(plain), /blocked/);
});

test('local journal binding and record shape are separate from attested CLI/CI provenance', t => {
  const stateDir = temp('di-local-state-'), rootDir = temp('di-local-root-');
  t.after(() => { rmSync(stateDir, { recursive: true, force: true }); rmSync(rootDir, { recursive: true, force: true }); });
  const local = { schemaVersion: 1, mode: 'local-head', repo: '/tmp/example/local-repo' };
  const journal = openStageJournal(stateDir, rootDir, local);
  const base = { sha, previous: null, source: 'local-head', updatedAt: now, state: 'preparing', reason: 'reserved', tree: null, lockDigest: null };
  journal.reserve(base);
  assert.throws(() => journal.finish(sha, { ...base, source: 'cli', state: 'failed', reason: 'checkout' }));
  journal.finish(sha, { ...base, state: 'ready', reason: 'ready', tree, lockDigest: 'c'.repeat(64) });
  assert.equal(openStageJournal(stateDir, rootDir, local).read().records[0].source, 'local-head');
  assert.throws(() => journal.reserve({ ...base, previous: null, runId: '300' }));
  const supervisor = openSupervisorJournal(stateDir, rootDir, local);
  supervisor.set('starting', 'starting', { candidate: sha });
  supervisor.set('running', 'verified', { active: sha, candidate: null });
  assert.equal(openSupervisorJournal(stateDir, rootDir, local).read().active, sha);
  assert.throws(() => openSupervisorJournal(stateDir, rootDir, config));
  assert.throws(() => openStageJournal(stateDir, rootDir, config));
});

test('local stage plan isolates the clone from the checkout and keeps build policy fixed', t => {
  const { dir } = repoFixture(t);
  const plan = localStageCommandPlan({ schemaVersion: 1, mode: 'local-head', repo: dir, sha }, { release: '/private/release', repo: '/private/release/repo', home: '/private/release/home', store: '/private/release/store' }, '/trusted/pnpm');
  assert.ok(plan.clone.args.includes(dir)); assert.ok(plan.clone.args.includes('--no-local')); assert.ok(plan.clone.args.includes('--no-hardlinks')); assert.ok(plan.clone.args.includes('--no-checkout'));
  assert.ok(!plan.clone.args.some(arg => arg.startsWith('https://')));
  assert.equal(plan.environment.GIT_ALLOW_PROTOCOL, 'file'); assert.equal(plan.environment.HOME, '/private/release/home');
  assert.ok(plan.install.args.includes('--frozen-lockfile')); assert.ok(plan.install.args.includes('--ignore-scripts')); assert.ok(plan.install.args.includes('--ignore-pnpmfile'));
  assert.equal(plan.provenance, 'local-head');
  assert.throws(() => localStageCommandPlan({ schemaVersion: 1, mode: 'local-head', repo: 'relative', sha }, { release: '/r', repo: '/r/repo', home: '/r/home', store: '/r/store' }, '/trusted/pnpm'));
});

test('local stage rejects unsafe source before reserving a release record', async t => {
  const stateDir = temp('di-local-stage-'), plain = temp('di-local-plain-');
  t.after(() => { rmSync(stateDir, { recursive: true, force: true }); rmSync(plain, { recursive: true, force: true }); });
  const pnpm = join(plain, 'pnpm'); writeFileSync(pnpm, 'fixture', { mode: 0o755 });
  await assert.rejects(prepareLocalRelease({ localRepo: plain, stateDir, pnpmPath: pnpm, execute: true, allowNetworkInstall: true }), error => error?.reason === 'checkout');
  assert.deepEqual(openStageJournal(stateDir, root, { schemaVersion: 1, mode: 'local-head', repo: plain }).read().records, []);
  await assert.rejects(prepareLocalRelease({ localRepo: plain, stateDir, pnpmPath: pnpm, execute: false, allowNetworkInstall: true }));
});

test('supervisor local flag is explicit, mutually exclusive with opaque release config and reserves repo path', t => {
  const repo = temp('di-local-supervisor-'), state = temp('di-local-supervisor-state-'), diag = temp('di-local-supervisor-diag-');
  t.after(() => { rmSync(repo, { recursive: true, force: true }); rmSync(state, { recursive: true, force: true }); rmSync(diag, { recursive: true, force: true }); });
  const base = ['--state-dir', state, '--diagnostic-dir', diag, '--pnpm', '/bin/pnpm',
    '--relay-config', '/private/relay.json', '--control-dir', '/private/control', '--rotation-anchor', '/private/anchor',
    '--allow-network-install', '--allow-start', '--execute'];
  const explicit = parseSupervisorArgs(['--local-head-repo', repo, ...base]);
  assert.equal(explicit.localHeadRepo, repo); assert.equal(explicit.configPath, undefined);
  assert.throws(() => parseSupervisorArgs(['--local-head-repo', repo, '--config', '/private/release.json', ...base]));
  assert.throws(() => parseSupervisorArgs(base));
  validateObservationDirs({ localHeadRepo: repo, stateDir: state, diagnosticDir: diag }, root);
  assert.throws(() => validateObservationDirs({ localHeadRepo: repo, stateDir: state, diagnosticDir: diag, historyDir: repo }, root));
});

test('di-up private setting selects local-head explicitly and event provenance is preserved', t => {
  const control = temp('di-local-settings-');
  t.after(() => rmSync(control, { recursive: true, force: true }));
  const file = join(control, 'settings.json');
  writeFileSync(file, JSON.stringify({ releaseMode: 'local-head' }), { mode: 0o600 });
  assert.equal(settings({ control }).releaseMode, 'local-head');
  writeFileSync(file, JSON.stringify({ releaseMode: 'attested' }), { mode: 0o600 });
  assert.equal(settings({ control }).releaseMode, 'attested');
  writeFileSync(file, JSON.stringify({ releaseMode: 'remote' }), { mode: 0o600 });
  assert.throws(() => settings({ control }), /settings-invalid/);
  assert.deepEqual(releaseStatusFromEvent({ state: 'running', sha, provenance: 'local-head' }, sha),
    { state: 'healthy', reason: 'running', provenance: 'local-head' });
  assert.deepEqual(releaseStatusFromEvent({ state: 'update-unverified', reason: 'checkout', provenance: 'local-head' }, sha),
    { state: 'degraded', reason: 'checkout', provenance: 'local-head' });
});
