import type { AiConfig } from './config';
import { INSTRUCTIONS, REPORT_SCHEMA, record } from './report';

export type Usage = { inputTokens: number; outputTokens: number; cachedInputTokens: number | null; cacheWriteTokens: number | null };
export type ModelResponse = { state: 'ok' | 'refused' | 'incomplete' | 'invalid'; text: string | null; usage: Usage | null };
export interface ModelProvider {
  countInput(input: string): Promise<number>;
  generate(input: string): Promise<ModelResponse>;
}
const MAX_BODY_BYTES = 256 * 1024;
const TIMEOUT_MS = 30_000;

function tokens(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

// Fixed endpoints, no redirects and no provider error bodies or credential values in exceptions.
async function post(fetcher: typeof fetch, url: string, headers: Record<string, string>, body: object): Promise<Record<string, unknown>> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  try {
    const response = await fetcher(url, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body), redirect: 'error', signal });
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error();
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_BODY_BYTES) throw new Error();
        chunks.push(value);
      }
    } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
    const parsed = record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))));
    if (!parsed) throw new Error();
    return parsed;
  } catch { throw new Error('Provider request failed'); }
}

function openAiUsage(value: unknown): Usage | null {
  const usage = record(value);
  const input = tokens(usage?.input_tokens), output = tokens(usage?.output_tokens);
  if (input === null || output === null) return null;
  const details = record(usage?.input_tokens_details);
  const cached = tokens(details?.cached_tokens);
  if (cached !== null && cached > input) return null;
  return { inputTokens: input, outputTokens: output, cachedInputTokens: cached, cacheWriteTokens: null };
}
function anthropicUsage(value: unknown): Usage | null {
  const usage = record(value);
  const input = tokens(usage?.input_tokens), output = tokens(usage?.output_tokens);
  if (input === null || output === null) return null;
  const cached = usage?.cache_read_input_tokens === undefined ? 0 : tokens(usage.cache_read_input_tokens);
  const write = usage?.cache_creation_input_tokens === undefined ? 0 : tokens(usage.cache_creation_input_tokens);
  if (cached === null || write === null || !Number.isSafeInteger(input + cached + write)) return null;
  return { inputTokens: input + cached + write, outputTokens: output, cachedInputTokens: cached, cacheWriteTokens: write };
}

function extractOpenAi(body: Record<string, unknown>): ModelResponse {
  const usage = openAiUsage(body.usage);
  const fail = (state: ModelResponse['state']): ModelResponse => ({ state, text: null, usage });
  if (body.status !== 'completed') return fail('incomplete');
  if (!Array.isArray(body.output)) return fail('invalid');
  const texts: string[] = [];
  for (const raw of body.output) {
    const item = record(raw);
    if (item?.type === 'reasoning') continue;
    if (item?.type !== 'message' || item.role !== 'assistant' || !Array.isArray(item.content)) return fail('invalid');
    for (const part of item.content) {
      const content = record(part);
      if (content?.type === 'refusal') return fail('refused');
      if (content?.type !== 'output_text' || typeof content.text !== 'string') return fail('invalid');
      texts.push(content.text);
    }
  }
  return texts.length === 1 ? { state: 'ok', text: texts[0], usage } : fail('invalid');
}
function extractAnthropic(body: Record<string, unknown>): ModelResponse {
  const usage = anthropicUsage(body.usage);
  const fail = (state: ModelResponse['state']): ModelResponse => ({ state, text: null, usage });
  if (body.stop_reason === 'refusal') return fail('refused');
  if (body.stop_reason !== 'end_turn') return fail('incomplete');
  if (!Array.isArray(body.content) || body.content.length !== 1) return fail('invalid');
  const content = record(body.content[0]);
  return content?.type === 'text' && typeof content.text === 'string' ? { state: 'ok', text: content.text, usage } : fail('invalid');
}

export function createProvider(config: AiConfig, fetcher: typeof fetch = fetch): ModelProvider {
  if (config.provider === 'openai') {
    const headers = { authorization: `Bearer ${config.credential}` };
    const base = (input: string) => ({ model: config.model, instructions: INSTRUCTIONS, input, text: { format: { type: 'json_schema', name: 'radar_insights', strict: true, schema: REPORT_SCHEMA } } });
    return {
      async countInput(input) {
        const body = await post(fetcher, 'https://api.openai.com/v1/responses/input_tokens', headers, base(input));
        const count = tokens(body.input_tokens);
        if (count === null || count === 0) throw new Error('Invalid token count');
        return count;
      },
      async generate(input) {
        return extractOpenAi(await post(fetcher, 'https://api.openai.com/v1/responses', headers, { ...base(input), max_output_tokens: config.maxOutputTokens, store: false, truncation: 'disabled', service_tier: 'default' }));
      },
    };
  }
  const headers = { 'x-api-key': config.credential, 'anthropic-version': '2023-06-01' };
  const base = (input: string) => ({ model: config.model, system: INSTRUCTIONS, messages: [{ role: 'user', content: input }], output_config: { format: { type: 'json_schema', schema: REPORT_SCHEMA } } });
  return {
    async countInput(input) {
      const body = await post(fetcher, 'https://api.anthropic.com/v1/messages/count_tokens', headers, base(input));
      const count = tokens(body.input_tokens);
      if (count === null || count === 0) throw new Error('Invalid token count');
      return count;
    },
    async generate(input) {
      return extractAnthropic(await post(fetcher, 'https://api.anthropic.com/v1/messages', headers, { ...base(input), max_tokens: config.maxOutputTokens }));
    },
  };
}
