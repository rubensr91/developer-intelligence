import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const scanner = join(dirname(fileURLToPath(import.meta.url)), 'check-secrets.mjs');
const detector = process.env.GITLEAKS_BIN;
const fake = ['gh', 'p_', 'Q'.repeat(36)].join('');
// Nonfunctional synthetic credential; split to avoid embedding a matching literal.
const maintainedFake = ['gl', 'pat', '-', 'u8Nj5qT0vW2x4mR9sY6E'].join('');

function git(root, ...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'di-secret-test-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  git(root, 'init', '-b', 'base');
  git(root, 'config', 'user.name', 'Synthetic Fixture');
  git(root, 'config', 'user.email', 'synthetic@example.invalid');
  writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages: []\n');
  mkdirSync(join(root, '.github/scripts'), { recursive: true });
  const entry = join(root, '.github/scripts/check-secrets.mjs');
  copyFileSync(scanner, entry);
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'base');
  const base = git(root, 'rev-parse', 'HEAD');
  const commit = (name) => {
    git(root, 'add', '-A');
    git(root, 'commit', '-m', name);
    return git(root, 'rev-parse', 'HEAD');
  };
  const scan = (...args) => {
    const child = spawnSync(process.execPath, [entry, ...args], { cwd: root, encoding: 'utf8', timeout: 120_000 });
    assert.equal(child.error, undefined);
    assert.equal(child.signal, null);
    return { status: child.status, output: child.stdout + child.stderr };
  };
  return { root, base, commit, scan };
}
function assertNoSecret(output) {
  assert.ok(!output.includes(fake));
  assert.ok(!output.includes(maintainedFake));
}

test('clean tree and clean commit range succeed', t => {
  const { root, base, commit, scan } = fixture(t);
  writeFileSync(join(root, 'guide.md'), 'Safe synthetic example.\n');
  const head = commit('clean');
  assert.equal(scan().status, 0);
  const result = scan('--range', base, head);
  assert.equal(result.status, 0);
  assert.match(result.output, /commits=1/);
  assert.match(result.output, /scanned=1/);
});

test('removed historical finding remains visible; never prints credential or filename', t => {
  const { root, base, commit, scan } = fixture(t);
  const privateName = fake + '.txt';
  writeFileSync(join(root, privateName), fake + '\n');
  const introduced = commit('synthetic finding');
  unlinkSync(join(root, privateName));
  const head = commit('remove synthetic finding');
  assert.equal(scan().status, 0);
  const result = scan('--range', base, head);
  assert.equal(result.status, 1);
  assert.match(result.output, /commits=2/);
  assert.match(result.output, new RegExp(`commit=${introduced}`));
  assert.match(result.output, /file-id=[a-f0-9]{16}.*line=1 rule=GitHub token/);
  assertNoSecret(result.output);
  assert.equal(scan('--range', introduced, head).status, 0);
});

test('merge-only content and merged side history are scanned', t => {
  const { root, base, commit, scan } = fixture(t);
  git(root, 'switch', '-c', 'side');
  writeFileSync(join(root, 'side.txt'), fake);
  commit('side finding');
  unlinkSync(join(root, 'side.txt'));
  commit('remove side finding');
  git(root, 'switch', 'base');
  writeFileSync(join(root, 'main.txt'), 'main');
  commit('main change');
  git(root, 'merge', '--no-ff', '--no-commit', 'side');
  writeFileSync(join(root, 'merge.txt'), fake);
  const merged = commit('merge changes');
  const result = scan('--range', base, merged);
  assert.equal(result.status, 1);
  // Same blob in merge and side history is scanned once; both branches are in range.
  assert.match(result.output, /commits=4/);
  assert.match(result.output, new RegExp(`commit=${merged}`));
  assertNoSecret(result.output);
});

test('root-creation range and committed text under ignored directories/extensions are scanned', t => {
  const { root, commit, scan } = fixture(t);
  mkdirSync(join(root, 'dist'));
  writeFileSync(join(root, 'dist/renamed.pdf'), fake);
  const head = commit('text in unusual path');
  assert.equal(scan().status, 0);
  const result = scan('--range', '0'.repeat(40), head);
  assert.equal(result.status, 1);
  assert.match(result.output, /commits=2/);
  assertNoSecret(result.output);
});

test('bad revision, missing commit and shallow repository fail closed; no raw error or args', t => {
  const { root, base, scan } = fixture(t);
  const invalid = scan('--range', base, 'HEAD');
  assert.equal(invalid.status, 2);
  assert.doesNotMatch(invalid.output, /HEAD/);
  assert.equal(scan('--range', '1'.repeat(40), base).status, 2);
  // A shallow boundary must not be accepted as complete history.
  git(root, 'config', 'core.repositoryformatversion', '0');
  writeFileSync(join(root, '.git/shallow'), base + '\n');
  assert.equal(scan('--range', base, base).status, 2);
});

test('binary and oversized blobs are counted as skipped, not parsed', t => {
  const { root, base, commit, scan } = fixture(t);
  writeFileSync(join(root, 'binary'), Buffer.from([0, ...Buffer.from(fake)]));
  writeFileSync(join(root, 'big'), Buffer.alloc(2_000_001, 65));
  const head = commit('unsupported blobs');
  const result = scan('--range', base, head);
  assert.equal(result.status, 0);
  assert.match(result.output, /scanned=0, skipped=2/);
  assertNoSecret(result.output);
});

test('maintained detector catches synthetic non-builtin credential and cannot be bypassed by repo config', { skip: !detector }, t => {
  const { root, base, commit, scan } = fixture(t);
  writeFileSync(join(root, '.gitleaks.toml'), '[extend]\nuseDefault = false\n');
  writeFileSync(join(root, '.gitleaksignore'), '*\n');
  writeFileSync(join(root, 'synthetic.txt'), maintainedFake + ' # gitleaks:allow\n');
  const introduced = commit('add non-builtin synthetic finding');
  unlinkSync(join(root, 'synthetic.txt'));
  const head = commit('remove');
  assert.equal(scan('--range', base, head).status, 0);
  const result = scan('--range', base, head, '--gitleaks', detector);
  assert.equal(result.status, 1);
  assert.match(result.output, /detector=8\.30\.1/);
  assert.match(result.output, new RegExp(`commit=${introduced}.*rule=maintained-detector`));
  assertNoSecret(result.output);
  assert.equal(scan('--range', base, head, '--gitleaks', process.execPath).status, 2);
});
