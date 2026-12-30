import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { classifyCiPaths, selectCiProfile } from './di-ci-profile.mjs';

const scope = '.github/di-change-scope.json';
const base = '1'.repeat(40), candidate = '2'.repeat(40);
const fixture = { event: 'pull_request', runtime: '22.22.3', sameRepo: 'true', base, candidate,
  readPaths: () => [scope, 'apps/web/src/app.component.ts'] };

test('ordinary PR only: primary and every push are full, including unknown runtimes', () => {
  assert.equal(selectCiProfile(fixture), 'compatibility');
  assert.equal(selectCiProfile({ ...fixture, runtime: '24.24.0' }), 'compatibility');
  for (const extra of [{ event: 'push' }, { runtime: '26.15.1' }, { runtime: '27.0.0' }, { sameRepo: 'false' }, { sameRepo: undefined }, { base: 'HEAD' }, { candidate: '' }]) {
    assert.equal(selectCiProfile({ ...fixture, ...extra, readPaths: () => { throw new Error('must not inspect'); } }), 'full');
  }
});
test('conservative allowlist excludes runtime, dependency, execution, security and unknown changes', () => {
  for (const path of ['docs/agent-console.md', 'apps/web/src/app.component.ts', 'apps/api/src/jobs-service.ts']) {
    assert.equal(classifyCiPaths([scope, path]), 'compatibility');
  }
  for (const path of ['.github/workflows/ci.yml', '.github/scripts/di-up.mjs', 'pnpm-lock.yaml', 'package.json', 'apps/web/package.json', 'apps/web/tsconfig.json', 'apps/web/e2e/agent-console.spec.ts', 'apps/web/src/agent-control-panel.component.ts', 'apps/web/src/relay-history.component.ts', 'apps/web/src/main.ts', 'apps/api/src/delivery/context-pack.ts', 'apps/api/src/mcp/server.ts', 'apps/api/src/security.ts', 'apps/api/src/app.ts', 'apps/api/src/db/migrate.ts', 'unknown.ts', 'docs/../package.json', 'docs/with\nnewline.md']) {
    assert.equal(classifyCiPaths([scope, 'apps/web/src/app.component.ts', path]), 'full', path);
  }
  assert.equal(classifyCiPaths([scope]), 'full');
  assert.equal(classifyCiPaths([]), 'full');
  assert.equal(selectCiProfile({ ...fixture, readPaths: () => { throw new Error('unavailable'); } }), 'full');
});
test('renamed sensitive paths and unverified diff never reduce the profile', () => {
  assert.equal(classifyCiPaths(['.github/scripts/old.mjs', 'docs/new.md']), 'full');
  assert.equal(selectCiProfile({ ...fixture, readPaths: () => ['docs/foo.md', 'apps/api/src/security.ts'] }), 'full');
  assert.equal(selectCiProfile({ ...fixture, readPaths: () => null }), 'full');
});
test('workflow keeps exact push gate names, installation, build and smoke, and reports skipped checks honestly', () => {
  const workflow = readFileSync(new URL('../workflows/ci.yml', import.meta.url), 'utf8');
  for (const name of ['Verify runtime versions', 'Install dependencies', 'Build', 'Smoke API and web']) {
    const step = workflow.split(`      - name: ${name}\n`)[1]?.split('      - name: ')[0];
    assert.ok(step && !/^ {8}if:/m.test(step), name);
  }
  for (const name of ['Secret scan tree and commit range', 'DI self-check on exact materialized revision', 'Lint', 'Test', 'Validate Compose PostgreSQL and run database tests', 'Web E2E tests']) {
    const step = workflow.split(`      - name: ${name}\n`)[1]?.split('      - name: ')[0];
    assert.ok(step?.includes("if: steps.profile.outputs.mode == 'full'"), name);
  }
  assert.match(workflow, /DI_CI_EVENT: \$\{\{ github.event_name \}\}/);
  assert.match(workflow, /DI_CHECK_BROWSER: \$\{\{ steps.browser.outcome \}\}/);
});


test('real materialized Git candidate, rename and HEAD mismatch', () => {
  const dir = mkdtempSync(join(tmpdir(), 'di-ci-profile-'));
  try {
    const git = (...args) => {
      const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
      assert.equal(result.status, 0, 'fixture Git operation failed');
      return result.stdout.trim();
    };
    git('init', '-q'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid');
    mkdirSync(join(dir, '.github')); writeFileSync(join(dir, '.github', 'sensitive.md'), 'guard');
    git('add', '.'); git('commit', '-qm', 'base'); const from = git('rev-parse', 'HEAD');
    mkdirSync(join(dir, 'docs')); writeFileSync(join(dir, 'docs', 'guide.md'), 'ordinary');
    git('add', '.'); git('commit', '-qm', 'ordinary'); const ordinaryHead = git('rev-parse', 'HEAD');
    const profile = (head) => {
      const result = spawnSync(process.execPath, [fileURLToPath(new URL('./di-ci-profile.mjs', import.meta.url))], { cwd: dir, encoding: 'utf8', env: { ...process.env, DI_CI_EVENT: 'pull_request', EXPECTED_NODE: '22.22.3', DI_CI_SAME_REPO: 'true', DI_CI_BASE: from, DI_CI_CANDIDATE: head } });
      assert.equal(result.status, 0); return result.stdout.trim();
    };
    assert.equal(profile(ordinaryHead), 'compatibility');
    assert.equal(profile(from), 'full');
    renameSync(join(dir, '.github', 'sensitive.md'), join(dir, 'docs', 'renamed.md'));
    git('add', '-A'); git('commit', '-qm', 'rename'); const movedHead = git('rev-parse', 'HEAD');
    assert.equal(profile(movedHead), 'full');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
