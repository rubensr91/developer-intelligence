import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadAiConfig, estimateCostMicros, type AiConfig } from './ai/config';
import { createProvider, type ModelProvider, type ModelResponse, type Usage } from './ai/providers';
import { makeEvidence, validateReport, reportInput, INSTRUCTIONS } from './ai/report';
import { analyzeRadar } from './ai/service';
import { runAiRadar } from './ai/runner';
import type { RadarResponse } from './radar';

const env = {
  AI_PROVIDER: 'openai', AI_MODEL: 'example-model', OPENAI_API_KEY: 'example-credential',
  ANTHROPIC_API_KEY: 'example-credential', AI_RADAR_SOURCES: 'angular-releases',
  AI_MAX_INPUT_TOKENS: '1024', AI_MAX_OUTPUT_TOKENS: '256', AI_MAX_COST_USD: '0.01',
  AI_INPUT_USD_PER_MILLION: '2', AI_OUTPUT_USD_PER_MILLION: '5',
};
const config = loadAiConfig(env)!;
const item = { title: 'Release de ejemplo', url: 'https://github.com/angular/angular/releases/tag/example', source: 'angular/angular', publishedAt: '2026-01-01T00:00:00Z', categories: ['frontend'] };
const radar: RadarResponse = { status: 'ok', items: [item], failedSources: [], checkedAt: '2026-01-01T00:00:00Z' };
const insight = { evidenceId: 'e1', summary: 'Nueva versión anunciada; faltan detalles.', priority: 'medium', nextStep: 'Revisar la fuente oficial.' };
const good = JSON.stringify({ items: [insight] });
const usage: Usage = { inputTokens: 200, outputTokens: 50, cachedInputTokens: null, cacheWriteTokens: null };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function fake(count = 200, response: ModelResponse = { state: 'ok', text: good, usage }): ModelProvider & { calls: number } {
  return { calls: 0, async countInput() { return count; }, async generate() { this.calls++; return response; } };
}

test('AI configuration defaults off and requires explicit source, credential, positive rates and bounded limits', () => {
  assert.equal(loadAiConfig({}), null);
  assert.equal(loadAiConfig({ AI_PROVIDER: 'none' }), null);
  assert.equal(config.maxCostMicros, 10_000);
  assert.equal(estimateCostMicros(200, 50, config), 650);
  assert.equal(estimateCostMicros(1, 0, { inputRateMicros: 1, outputRateMicros: 1 }), 1);
  const invalid = [
    { AI_PROVIDER: 'arbitrary' }, { AI_MODEL: 'https://evil.example' }, { OPENAI_API_KEY: '' },
    { OPENAI_API_KEY: 'private\nheader' }, { AI_RADAR_SOURCES: '' }, { AI_RADAR_SOURCES: 'none' },
    { AI_RADAR_SOURCES: 'https://evil.example' }, { AI_RADAR_SOURCES: 'angular-releases,angular-releases' },
    { AI_INPUT_USD_PER_MILLION: '0' }, { AI_OUTPUT_USD_PER_MILLION: 'NaN' }, { AI_MAX_COST_USD: '1e-3' },
    { AI_MAX_INPUT_TOKENS: '100001' }, { AI_MAX_OUTPUT_TOKENS: '0' },
  ];
  for (const change of invalid) assert.throws(() => loadAiConfig({ ...env, ...change }), /Invalid|Missing/);
});

test('evaluation: good grounded output passes; hallucinated or duplicate evidence, malformed schema and unsafe display text fail', () => {
  const evidence = makeEvidence([item]);
  assert.deepEqual(validateReport(good, evidence), { items: [insight] });
  const cases: unknown[] = [
    { items: [{ ...insight, evidenceId: 'e999' }] }, { items: [insight, insight] }, { items: [] },
    { items: [{ ...insight, summary: 'x'.repeat(241) }] }, { items: [{ ...insight, priority: 'urgent' }] },
    { items: [{ ...insight, nextStep: '<script>alert(1)</script>' }] },
    { items: [{ ...insight, nextStep: 'Open https://evil.example' }] },
    { items: [{ ...insight, summary: 'foo\nbar' }] }, { items: [{ ...insight, unexpected: 'x' }] },
    { items: [insight], extra: true }, { items: null }, null,
  ];
  for (const value of cases) assert.equal(validateReport(JSON.stringify(value), evidence), null);
  assert.equal(validateReport('not-json', evidence), null);
  assert.equal(makeEvidence(Array(10).fill(item)).length, 5);
  assert.equal(reportInput(evidence).includes(item.url), false);
});

test('provider adapters use fixed endpoints, count and generation have identical context and schema', async () => {
  for (const providerName of ['openai', 'anthropic'] as const) {
    const cfg = loadAiConfig({ ...env, AI_PROVIDER: providerName })!;
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const provider = createProvider(cfg, async (input, init) => {
      const url = String(input); const body = JSON.parse(String(init?.body));
      requests.push({ url, body });
      assert.equal(init?.method, 'POST'); assert.equal(init?.redirect, 'error'); assert.ok(init?.signal);
      const headers = new Headers(init?.headers);
      assert.equal(headers.get(providerName === 'openai' ? 'authorization' : 'x-api-key'), providerName === 'openai' ? 'Bearer example-credential' : 'example-credential');
      assert.equal(JSON.stringify(body).includes('example-credential'), false);
      if (requests.length === 1) return json({ input_tokens: 200 });
      return providerName === 'openai' ? json({ status: 'completed', output: [{ type: 'reasoning' }, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: good }] }], usage: { input_tokens: 200, output_tokens: 50, input_tokens_details: { cached_tokens: 80 }, output_tokens_details: { reasoning_tokens: 10 } } }) : json({ stop_reason: 'end_turn', content: [{ type: 'text', text: good }], usage: { input_tokens: 100, cache_read_input_tokens: 100, cache_creation_input_tokens: 0, output_tokens: 50 } });
    });
    const input = reportInput(makeEvidence([item]));
    assert.equal(await provider.countInput(input), 200);
    const result = await provider.generate(input);
    assert.equal(result.state, 'ok'); assert.equal(result.usage?.inputTokens, 200); assert.equal(result.usage?.outputTokens, 50);
    assert.equal(result.text, good);
    if (providerName === 'openai') {
      assert.deepEqual(requests.map(r => r.url), ['https://api.openai.com/v1/responses/input_tokens', 'https://api.openai.com/v1/responses']);
      const { max_output_tokens, store, truncation, service_tier, ...context } = requests[1].body;
      assert.equal(max_output_tokens, 256); assert.equal(store, false); assert.equal(truncation, 'disabled'); assert.equal(service_tier, 'default');
      assert.deepEqual(context, requests[0].body);
      assert.equal(context.instructions, INSTRUCTIONS);
    } else {
      assert.deepEqual(requests.map(r => r.url), ['https://api.anthropic.com/v1/messages/count_tokens', 'https://api.anthropic.com/v1/messages']);
      const { max_tokens, ...context } = requests[1].body;
      assert.equal(max_tokens, 256); assert.deepEqual(context, requests[0].body);
      assert.equal(context.system, INSTRUCTIONS);
    }
  }
});

test('provider adapters reject HTTP errors, malformed token counts and oversized responses without leaking raw errors', async () => {
  for (const response of [json({ error: 'private-value' }, 429), json({ input_tokens: 'private-value' }), new Response('x'.repeat(262145))]) {
    const provider = createProvider(config, async () => response);
    await assert.rejects(() => provider.countInput('fixture'), (error: Error) => !error.message.includes('private-value') && !error.message.includes('example-credential'));
  }
  const redirect = createProvider(config, async () => { throw new Error('private-value'); });
  await assert.rejects(() => redirect.generate('fixture'), /Provider request failed/);
});

test('provider adapters preserve refusals and incomplete outputs even when usage is available', async () => {
  const openAi = createProvider(config, async () => json({ status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'private text' }] }], usage: { input_tokens: 200, output_tokens: 5 } }));
  const refusal = await openAi.generate('fixture');
  assert.equal(refusal.state, 'refused'); assert.equal(refusal.text, null); assert.equal(refusal.usage?.outputTokens, 5);
  const anthropic = createProvider(loadAiConfig({ ...env, AI_PROVIDER: 'anthropic' })!, async () => json({ stop_reason: 'max_tokens', content: [{ type: 'text', text: 'incomplete' }], usage: { input_tokens: 10, output_tokens: 256 } }));
  const incomplete = await anthropic.generate('fixture');
  assert.equal(incomplete.state, 'incomplete'); assert.equal(incomplete.text, null);
});

test('preflight denies generation for token cap, budget, missing evidence and count failures', async () => {
  for (const [cfg, provider] of [[config, fake(1000)], [{ ...config, maxCostMicros: 100 }, fake()], [config, fake(0)]] as Array<[AiConfig, ReturnType<typeof fake>]>) {
    const result = await analyzeRadar(cfg, provider, radar);
    assert.equal(result.status, 'budget-exceeded'); assert.equal(provider.calls, 0); assert.equal(result.report, null);
  }
  const provider = fake();
  const empty = await analyzeRadar(config, provider, { ...radar, items: [], status: 'unavailable' });
  assert.equal(empty.status, 'no-evidence'); assert.equal(provider.calls, 0);
  const unapproved = await analyzeRadar(config, provider, { ...radar, items: [{ ...item, source: 'private' }] });
  assert.equal(unapproved.status, 'no-evidence'); assert.equal(provider.calls, 0);
  const unavailable = await analyzeRadar(config, { countInput: async () => { throw new Error('private'); }, generate: async () => { throw new Error('must not call'); } }, radar);
  assert.equal(unavailable.status, 'provider-error'); assert.equal(unavailable.estimatedCostUsd, null);
});

test('generation cost is an estimate based on usage; never retry and fail closed on unknown usage, overrun or ungrounded output', async () => {
  const provider = fake();
  const result = await analyzeRadar(config, provider, { ...radar, status: 'partial', failedSources: ['blog.python.org'] });
  assert.equal(result.status, 'ok'); assert.equal(result.estimatedCostUsd, 0.00065); assert.equal(result.radarStatus, 'partial'); assert.equal(result.estimatedMaxCostUsd, 0.001936);
  assert.equal(result.evidence[0].url, item.url); assert.equal(provider.calls, 1);
  const cases: Array<[ModelResponse, string, number | null]> = [
    [{ state: 'ok', text: good, usage: null }, 'usage-unknown', null],
    [{ state: 'ok', text: good, usage: { ...usage, cacheWriteTokens: 2 } }, 'usage-unknown', null],
    [{ state: 'ok', text: good, usage: { ...usage, outputTokens: 300 } }, 'budget-exceeded', 0.0019],
    [{ state: 'ok', text: JSON.stringify({ items: [{ ...insight, evidenceId: 'e999' }] }), usage }, 'invalid-output', 0.00065],
    [{ state: 'refused', text: null, usage }, 'refused', 0.00065],
  ];
  for (const [response, status, expectedCost] of cases) {
    const model = fake(200, response); const actual = await analyzeRadar(config, model, radar);
    assert.equal(actual.status, status); assert.equal(actual.estimatedCostUsd, expectedCost); assert.equal(actual.report, null); assert.equal(model.calls, 1);
  }
});

test('CLI runner is opt-in: zero fetches without explicit execution; only approved source and provider on synthetic execution', async () => {
  let calls = 0;
  const fetcher: typeof fetch = async (input, init) => {
    calls++;
    const url = String(input);
    if (url.startsWith('https://api.github.com/repos/angular/angular/releases')) {
      assert.equal(new Headers(init?.headers).get('authorization'), null);
      return json([{ draft: false, prerelease: false, html_url: item.url, published_at: item.publishedAt, tag_name: 'example', name: item.title }]);
    }
    if (url === 'https://api.openai.com/v1/responses/input_tokens') {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.input.includes(item.url), false); assert.equal(body.input.includes('example-credential'), false);
      return json({ input_tokens: 200 });
    }
    if (url === 'https://api.openai.com/v1/responses') return json({ status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: good }] }], usage: { input_tokens: 200, output_tokens: 50 } });
    throw new Error(`Unexpected synthetic URL ${url}`);
  };
  assert.equal((await runAiRadar(['--execute'], {}, fetcher)).status, 'not-configured');
  assert.equal((await runAiRadar([], env, fetcher)).status, 'preview');
  await assert.rejects(() => runAiRadar(['--bad'], env, fetcher));
  assert.equal(calls, 0);
  const result = await runAiRadar(['--execute'], { ...env, SKILLS_PROFILE_PATH: '/private/fixture/profile.local.json', DATABASE_URL: 'private' }, fetcher);
  assert.equal(result.status, 'ok'); assert.equal(calls, 3);
  assert.equal(JSON.stringify(result).includes('example-credential'), false);
});
