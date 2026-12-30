import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { commitModelInstructions, formatCommitModelTrailers } from './mcp/commit-model';

const cli = join(__dirname, 'mcp-cli.ts');

test('commit model formatter emits only distinct declared model names, unknown remains absent', () => {
  assert.equal(formatCommitModelTrailers({ models: [] }), '');
  assert.equal(formatCommitModelTrailers({ models: ['Example-Model', 'Example Model 2.1', 'Example-Model'] }),
    'AI-Model: Example-Model\nAI-Model: Example Model 2.1\n');
  // Selected model, fallback and other metadata are not accepted as a claim.
  for (const bad of [undefined, null, {}, { models: [null] }, { models: ['Example-Model'], selectedModel: 'Another-Model' },
    { models: ['Example-Model\n'] }, { models: ['Example-Model\r\nOther: value'] }, { models: ['\tExample-Model'] },
    { models: ['Example-Model\u202e'] }, { models: ['Example-Model '] }, { models: ['Example  Model'] },
    { models: ['provider/Example-Model'] }, { models: ['https://example.invalid/model'] }, { models: ['a'.repeat(81)] },
    { models: new Array(9).fill('Example-Model') }, { models: [''] }, { models: ['unknown'] }, { models: ['Default'] }, { models: ['sk-' + 'synthetic'] }]) {
    assert.throws(() => formatCommitModelTrailers(bad), /^Error: Invalid declared model names$/);
  }
});

test('offline MCP CLI returns names only, rejects malformed input without echo', () => {
  const run = (input: string) => spawnSync(process.execPath, ['--import', 'tsx', cli, '--prepare-commit-model'],
    { input, encoding: 'utf8', env: { PATH: process.env.PATH }, timeout: 10000 });
  const result = run(JSON.stringify({ models: ['Example-Model'] }));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'AI-Model: Example-Model\n');
  const empty = run('{"models":[]}'); assert.equal(empty.status, 0); assert.equal(empty.stdout, '');
  const invalid = run(JSON.stringify({ models: ['Example\nprivate-marker'] }));
  assert.equal(invalid.status, 1); assert.equal(invalid.stdout, ''); assert.doesNotMatch(invalid.stderr, /private-marker/);
});

test('Git stores model trailers on new fixture commits only; human author and previous commit remain unchanged', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'di-commit-model-'));
  const git = (...args: string[]) => {
    const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], {
      cwd: root, encoding: 'utf8', timeout: 10000,
      env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_AUTHOR_NAME: 'Fixture Author', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
        GIT_COMMITTER_NAME: 'Fixture Author', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' },
    });
    assert.equal(result.status, 0, result.stderr); return result.stdout.trim();
  };
  try {
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'Human fixture');
    const first = git('rev-parse', 'HEAD');
    const format = '--format=%(trailers:key=AI-Model,valueonly=true,separator=%x0a)';
    assert.equal(git('show', '-s', format, first), '');
    const trailers = formatCommitModelTrailers({ models: ['Example-Model', 'Example-Model', 'Example Model 2'] }).trimEnd().split('\n');
    git('commit', '-q', '--allow-empty', '-m', 'AI fixture', ...trailers.map(trailer => `--trailer=${trailer}`));
    assert.equal(git('show', '-s', format, 'HEAD'), 'Example-Model\nExample Model 2');
    assert.equal(git('show', '-s', '--format=%an', 'HEAD'), 'Fixture Author');
    assert.equal(git('rev-parse', 'HEAD^'), first);
    assert.equal(git('show', '-s', format, first), '');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('real stdio MCP initialize advertises commit convention without extra tools or grants', { timeout: 20000 }, async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'di-commit-model-mcp-'));
  const plan = join(root, 'plan'); await mkdir(plan, { mode: 0o700 });
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', 'tsx', cli, '--serve'],
    env: { DI_MCP_ENABLED: 'true', DI_MCP_PLAN_DIR: plan }, stderr: 'pipe' });
  const client = new Client({ name: 'commit-convention-fixture', version: '1.0.0' });
  try {
    await client.connect(transport, { timeout: 10000 });
    assert.ok(client.getInstructions()?.includes(commitModelInstructions));
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['learning_plan']);
  } finally { await client.close().catch(() => undefined); await transport.close(); await rm(root, { recursive: true, force: true }); }
});
