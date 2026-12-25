import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { loadDeploymentConfig, parseDeploymentFile } from './deployment-config';
import { setupCheck } from './setup-check';
import { AppModule } from './app';
import { runAiRadar } from './ai/runner';
import { runReportTick } from './report-scheduler';

const fixture = {
  version: 1,
  preferences: { role: 'backend', technologies: ['Go', 'PostgreSQL', 'C#'], languages: ['en', 'pt'], regions: ['DE','EU','US'] },
  radarSources: ['python-blog'],
  leverSources: [],
  reportSources: ['cloudflare-blog'],
  ai: { provider: 'openai', model: 'example-model', sources: ['python-blog'],
    maxInputTokens: 1024, maxOutputTokens: 256, maxCostUsd: '0.01', inputUsdPerMillion: '2', outputUsdPerMillion: '5' },
};
async function withConfig(fn: (path: string, dir: string) => Promise<void>, value: unknown = fixture) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'di-onboard-test-'));
  const path = join(dir, 'config.json');
  await writeFile(path, JSON.stringify(value), { mode: 0o600 });
  try { await fn(path, dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

test('versioned schema rejects unknown/secret fields, bad IDs, labels, provider and budget', () => {
  const parsed = parseDeploymentFile(fixture);
  assert.deepEqual(parsed.preferences, fixture.preferences);
  assert.equal(parseDeploymentFile({...fixture,preferences:{...fixture.preferences,role:'ai-engineering'}}).preferences.role,'ai-engineering');
  assert.equal(parsed.env.RADAR_SOURCES, 'python-blog');
  assert.equal(parsed.env.JOBS_LEVER_SOURCES, 'none');
  assert.equal(parsed.env.AI_PROVIDER, 'openai');
  assert.equal(parsed.env.AI_MAX_COST_USD, '0.01');
  assert.equal(parsed.env.REPORT_RADAR_SOURCES, 'cloudflare-blog');
  for (const bad of [
    { ...fixture, version: 2 }, { ...fixture, secret: 'example' }, { ...fixture, radarSources: null },
    { ...fixture, radarSources: ['https://outside.example'] }, { ...fixture, radarSources: ['python-blog','python-blog'] },
    { ...fixture, leverSources: ['https://outside.example'] }, { ...fixture, preferences: { ...fixture.preferences, role: 'unknown' } },
    { ...fixture, preferences: { ...fixture.preferences, regions: ['https://outside.example'] } },
    { ...fixture, preferences: { ...fixture.preferences, languages: ['english'] } },
    { ...fixture, preferences: { ...fixture.preferences, technologies: ['<script>bad</script>'] } },
    { ...fixture, preferences: { ...fixture.preferences, name: 'example-private-name' } },
    { ...fixture, ai: { ...fixture.ai, key: 'example-key' } }, { ...fixture, ai: { ...fixture.ai, maxCostUsd: 1 } },
    { ...fixture, ai: { ...fixture.ai, maxOutputTokens: 99999 } },
    { ...fixture, ai: { provider: 'unknown' } }, { ...fixture, ai: { provider: 'none', model: 'example' } },
  ]) assert.throws(() => parseDeploymentFile(bad), /Invalid/);
});

test('legacy environment remains compatible; file defaults safe and explicit env overrides without mutating input', async () => {
  const legacy = loadDeploymentConfig({});
  assert.equal(legacy.configured, false);
  assert.equal(legacy.public.radarSourceIds.length, 6);
  await withConfig(async path => {
    const input = { DI_CONFIG_PATH: path, RADAR_SOURCES: 'mcp-releases', OPENAI_API_KEY: 'example-credential' };
    const deployment = loadDeploymentConfig(input);
    assert.deepEqual(deployment.public.radarSourceIds, ['mcp-releases']);
    assert.equal(deployment.env.AI_MODEL, 'example-model');
    assert.equal(deployment.env.OPENAI_API_KEY, 'example-credential');
    assert.equal(Object.keys(input).length, 3);
    assert.doesNotMatch(JSON.stringify(deployment.public), /example-model|example-credential|DI_CONFIG_PATH|JOBS_LEVER_SOURCES/);
    assert.throws(() => loadDeploymentConfig({ DI_CONFIG_PATH: path, RADAR_SOURCES: '' }), /Invalid/);
  });
  await withConfig(async path => {
    const config = loadDeploymentConfig({ DI_CONFIG_PATH: path });
    assert.deepEqual(config.public.radarSourceIds, []);
    assert.equal(config.env.RADAR_SOURCES, 'none');
    assert.equal(config.env.JOBS_LEVER_SOURCES, 'none');
    assert.equal(config.env.AI_PROVIDER, 'none');
  }, { version: 1 });
});

test('config loader bounds reads and rejects noncanonical paths and insecure mode without leaking contents or path', async () => {
  await withConfig(async (path, dir) => {
    const alias = join(dir, 'alias.json');
    await symlink(path, alias);
    assert.throws(() => loadDeploymentConfig({ DI_CONFIG_PATH: alias }), /Invalid DI_CONFIG_PATH/);
    assert.throws(() => loadDeploymentConfig({ DI_CONFIG_PATH: 'relative.json' }), /Invalid DI_CONFIG_PATH/);
    await chmod(path, 0o644);
    assert.throws(() => loadDeploymentConfig({ DI_CONFIG_PATH: path }), /Invalid DI_CONFIG_PATH/);
    await chmod(path, 0o600);
    await writeFile(path, 'example-private-value' + 'x'.repeat(32768));
    assert.throws(() => loadDeploymentConfig({ DI_CONFIG_PATH: path }), (e: Error) => !e.message.includes(path) && !e.message.includes('example-private-value'));
  });
});

test('authenticated public config only exposes preferences and enabled catalog IDs; API honors file sources', async () => {
  await withConfig(async path => {
    let calls = 0;
    const exampleCredential = createHash('sha256').update('synthetic onboarding operator').digest('hex');
    const auth = 'Basic ' + Buffer.from('operator:' + exampleCredential).toString('base64');
    let app: INestApplication | undefined;
    try {
      app = await NestFactory.create(AppModule.register({
        env: { DI_CONFIG_PATH: path, DI_AUTH_MODE: 'single-user', DI_AUTH_PASSWORD: exampleCredential, OPENAI_API_KEY: 'example-credential' },
        pool: null,
        fetcher: async input => {
          calls++;
          assert.equal(String(input), 'https://blog.python.org/rss.xml');
          return new Response('<rss version="2.0"><channel><title>Example</title><item><title>Example Python</title><link>https://blog.python.org/example</link><pubDate>Thu, 01 Jan 2026 00:00:00 GMT</pubDate></item></channel></rss>');
        },
      }), { logger: false, abortOnError: false });
      await app.listen(0, '127.0.0.1');
      const address = app.getHttpServer().address();
      assert.ok(address && typeof address === 'object');
      const base = `http://127.0.0.1:${address.port}`;
      assert.equal((await fetch(base + '/api/config')).status, 401);
      const response = await fetch(base + '/api/config', { headers: { Authorization: auth } });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('Cache-Control'), 'no-store');
      const data = await response.json();
      assert.deepEqual(data, { version: 1, preferences: fixture.preferences, radarSourceIds: ['python-blog'] });
      assert.doesNotMatch(JSON.stringify(data), /example-model|example-credential|DI_CONFIG_PATH|profile|password|leverSources|AI_/);
      assert.equal(calls, 0);
      const radar = await fetch(base + '/api/radar', { headers: { Authorization: auth } });
      assert.equal(radar.status, 200);
      const body = await radar.json() as { status: string; items: {source: string}[] };
      assert.equal(body.status,'ok'); assert.deepEqual(body.items.map(item => item.source), ['blog.python.org']);
      assert.equal(calls, 1);
    } finally { if (app) await app.close(); }
  });
});

test('AI and scheduler load file settings without implicit execution or credential exposure', async () => {
  await withConfig(async (path, dir) => {
    let calls = 0;
    const fetcher: typeof fetch = async () => { calls++; throw new Error('unexpected network'); };
    const env = { DI_CONFIG_PATH: path, OPENAI_API_KEY: 'example-credential', REPORT_SCHEDULER_ENABLED: 'true', REPORT_STATE_DIR: dir };
    const ai = await runAiRadar([], env, fetcher);
    assert.equal(ai.status, 'preview');
    assert.equal(ai.provider, 'openai');
    assert.equal(ai.maxOutputTokens, 256);
    assert.deepEqual(await runReportTick([], env, { fetcher }), { status: 'preview' });
    assert.equal(calls, 0);
    assert.deepEqual(await readdir(dir), ['config.json']);
  });
});

test('setup diagnostic validates optional components, never mutates files and omits actual data/keys', async () => {
  await withConfig(async (path, dir) => {
    const profile = join(dir, 'profile.json');
    const vault = join(dir, 'vault');
    await mkdir(vault, { mode: 0o700 });
    await writeFile(profile, '{"skills":["Go"]}', { mode: 0o600 });
    const input = { DI_CONFIG_PATH: path, OPENAI_API_KEY: 'example-credential', SKILLS_PROFILE_PATH: profile, OBSIDIAN_VAULT_PATH: vault, REPORT_SCHEDULER_ENABLED: 'true', REPORT_STATE_DIR: dir };
    const diagnostic = setupCheck(input);
    assert.equal(diagnostic.status, 'ready');
    assert.equal(diagnostic.configuration, 'file');
    assert.deepEqual(diagnostic.checks.radar, { status: 'ready', count: 1 });
    assert.equal(diagnostic.checks.ai.status, 'ready');
    assert.equal(diagnostic.checks.profile.status, 'ready');
    assert.equal(diagnostic.checks.scheduler.status, 'ready');
    assert.equal(diagnostic.checks.obsidian.status, 'ready');
    assert.equal(diagnostic.checks.database.status, 'disabled');
    assert.doesNotMatch(JSON.stringify(diagnostic), /example-credential|example-model|PostgreSQL|Go|di-onboard-test-/);
    const invalid = setupCheck({ ...input, OPENAI_API_KEY: '', SKILLS_PROFILE_PATH: 'relative', DI_AUTH_MODE: 'shared' });
    assert.equal(invalid.status, 'invalid');
    assert.equal(invalid.checks.ai.status, 'invalid');
    assert.equal(invalid.checks.profile.status, 'invalid');
    assert.equal(invalid.checks.access.status, 'invalid');
    assert.deepEqual((await readdir(dir)).sort(), ['config.json','profile.json','vault']);
    assert.deepEqual(await readdir(vault), []);
  });
});

test('portable templates are safe offline starter; real setup CLI uses local files without outputting values', async () => {
  const template = JSON.parse(await readFile(join(__dirname, '../../../templates/config/developer-intelligence.example.json'), 'utf8'));
  const profileTemplate = JSON.parse(await readFile(join(__dirname, '../../../templates/config/profile.example.json'), 'utf8'));
  await withConfig(async (path, dir) => {
    const profile = join(dir, 'profile.json');
    await writeFile(profile, JSON.stringify(profileTemplate), { mode: 0o600 });
    const env: NodeJS.ProcessEnv = { ...process.env, DI_CONFIG_PATH: path, SKILLS_PROFILE_PATH: profile, RADAR_SOURCES: 'none', JOBS_LEVER_SOURCES: 'none', AI_PROVIDER: 'none', REPORT_SCHEDULER_ENABLED: 'false', DI_AUTH_MODE: 'local', DATABASE_URL: '', OBSIDIAN_VAULT_PATH: '' };
    delete env.DI_AUTH_PASSWORD; delete env.DI_HTTPS_ORIGIN;
    const cli = spawnSync(process.execPath, ['--import','tsx','src/setup-cli.ts'], { cwd: join(__dirname, '..'), env, encoding: 'utf8' });
    assert.equal(cli.status, 0, cli.stderr);
    const result = JSON.parse(cli.stdout);
    assert.equal(result.status, 'ready');
    assert.equal(result.checks.radar.status, 'disabled');
    assert.equal(result.checks.profile.status, 'ready');
    assert.doesNotMatch(cli.stdout, /di-onboard-test-/);
  }, template);
});
