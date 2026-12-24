import {
  normalizePublishedAt,
  RadarSourceError,
  sanitizePlainText,
  sanitizePublicUrl,
} from './radar-metadata';
import { parseRssFeed } from './radar-rss';
import { RADAR_SOURCE_CATALOG, sources, sourceFeedUrl } from './radar-sources';
import type { RadarSourceDefinition, RadarSourceKind } from './radar-sources';

export { sources, sourceFeedUrl };
export type { RadarSourceDefinition, RadarSourceKind };

export const RADAR_REQUEST_TIMEOUT_MS = 8000;
export const RADAR_MAX_RESPONSE_BYTES = 1024 * 1024;

export type RadarItem = {
  title: string;
  url: string;
  publishedAt: string;
  source: string;
  categories: string[];
};

export type RadarStatus = 'ok' | 'partial' | 'unavailable';

export type RadarSourceOutcome = {
  source: string;
  kind: RadarSourceKind;
  feedUrl: string;
  items: RadarItem[];
  ok: boolean;
  error?: string;
};

export type RadarCollection = {
  items: RadarItem[];
  status: RadarStatus;
  failedSources: string[];
  checkedAt: string;
  sources: RadarSourceOutcome[];
};

export type RadarResponse = {
  items: RadarItem[];
  status: RadarStatus;
  failedSources: string[];
  checkedAt: string;
};

export type RadarSourceState = {
  source: string;
  state: string;
  lastCheckedAt: string | null;
  lastSuccessAt: string | null;
};

export type StoredRadarResponse = RadarResponse & {
  sourceStatus: Record<string, 'ok' | 'failed'>;
  persisted: boolean;
  storage: 'postgres' | 'error';
  sources: RadarSourceState[];
};

export type RadarApiResponse = RadarResponse | StoredRadarResponse;

function compareRadarItems(a: RadarItem, b: RadarItem): number {
  const dateDifference = Date.parse(b.publishedAt) - Date.parse(a.publishedAt);
  if (dateDifference !== 0) return dateDifference;
  if (a.url !== b.url) return a.url < b.url ? -1 : 1;
  if (a.source !== b.source) return a.source < b.source ? -1 : 1;
  return 0;
}

export function dedupeRadarItems(
  items: readonly RadarItem[],
  limit?: number,
): RadarItem[] {
  const unique = new Map<string, RadarItem>();
  for (const item of [...items].sort(compareRadarItems)) {
    if (!unique.has(item.url)) unique.set(item.url, item);
  }
  const result = [...unique.values()];
  return limit === undefined ? result : result.slice(0, limit);
}

export function normalizeReleases(
  source: string,
  data: unknown,
  maxItems = 5,
): RadarItem[] {
  if (!Array.isArray(data)) throw new RadarSourceError('invalid_feed');
  const items = new Map<string, RadarItem>();
  for (const entry of data) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    if (record.draft !== false || record.prerelease !== false) continue;
    const { html_url: rawUrl, published_at: rawPublishedAt, tag_name: tag, name } = record;
    if (typeof rawUrl !== 'string' || typeof rawPublishedAt !== 'string' || typeof tag !== 'string') {
      continue;
    }
    const url = sanitizePublicUrl(rawUrl, ['github.com']);
    if (!url) continue;
    const pathname = new URL(url).pathname;
    if (!pathname.startsWith('/' + source + '/releases/tag/')) continue;
    const publishedAt = normalizePublishedAt(rawPublishedAt);
    if (!publishedAt) continue;
    const rawTitle = typeof name === 'string' && name.trim() ? name : tag;
    const title = sanitizePlainText(rawTitle, 300);
    if (!title) continue;
    if (!items.has(url)) {
      items.set(url, { title, url, publishedAt, source, categories: [] });
    }
  }
  return dedupeRadarItems([...items.values()], maxItems);
}

function safeErrorCode(error: unknown): string {
  if (error instanceof RadarSourceError) return error.code;
  if (error instanceof Error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') return 'timeout';
  }
  return 'request_failed';
}

function assertSourceDefinition(definition: RadarSourceDefinition): void {
  const catalog = RADAR_SOURCE_CATALOG.find(source => source.id === definition.id);
  if (!catalog || catalog.kind !== definition.kind || catalog.source !== definition.source ||
      catalog.feedUrl !== definition.feedUrl || catalog.maxItems !== definition.maxItems ||
      catalog.feedHosts.join(',') !== definition.feedHosts.join(',') ||
      catalog.publicationHosts.join(',') !== definition.publicationHosts.join(',')) {
    throw new RadarSourceError('invalid_source');
  }
  let feedUrl: URL;
  try {
    feedUrl = new URL(definition.feedUrl);
  } catch {
    throw new RadarSourceError('invalid_source');
  }
  if (feedUrl.protocol !== 'https:' || feedUrl.username || feedUrl.password) {
    throw new RadarSourceError('invalid_source');
  }
  if (feedUrl.port && feedUrl.port !== '443') {
    throw new RadarSourceError('invalid_source');
  }
  const hostname = feedUrl.hostname.toLowerCase();
  if (!definition.feedHosts.some((host) => host.toLowerCase() === hostname)) {
    throw new RadarSourceError('invalid_source');
  }
}

async function readLimitedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new RadarSourceError('response_too_large');
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (!chunk.value) continue;
      totalBytes += chunk.value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new RadarSourceError('response_too_large');
      }
      chunks.push(chunk.value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // The reader may already be cancelled or released.
    }
  }
  return Buffer.concat(chunks, totalBytes).toString('utf8');
}

async function collectSource(
  definition: RadarSourceDefinition,
  fetcher: typeof fetch,
): Promise<RadarSourceOutcome> {
  const base = {
    source: definition.source,
    kind: definition.kind,
    feedUrl: definition.feedUrl,
  };
  try {
    assertSourceDefinition(definition);
    const headers =
      definition.kind === 'github'
        ? { Accept: 'application/vnd.github+json' }
        : { Accept: 'application/rss+xml, application/xml;q=0.9, text/xml;q=0.8' };
    const response = await fetcher(definition.feedUrl, {
      headers,
      signal: AbortSignal.timeout(RADAR_REQUEST_TIMEOUT_MS),
      redirect: 'error',
    });
    if (!response.ok) {
      if (response.body) {
        await response.body.cancel().catch(() => undefined);
      }
      throw new RadarSourceError('HTTP ' + response.status);
    }
    const text = await readLimitedText(response, RADAR_MAX_RESPONSE_BYTES);
    if (definition.kind === 'github') {
      let data: unknown;
      try {
        data = JSON.parse(text);
      } catch {
        throw new RadarSourceError('invalid_feed');
      }
      return {
        ...base,
        items: normalizeReleases(definition.source, data, definition.maxItems),
        ok: true,
      };
    }
    return {
      ...base,
      items: parseRssFeed(text, definition),
      ok: true,
    };
  } catch (error) {
    return {
      ...base,
      items: [],
      ok: false,
      error: safeErrorCode(error),
    };
  }
}

export async function collectRadarDetailed(
  fetcher: typeof fetch = fetch,
  definitions: readonly RadarSourceDefinition[] = RADAR_SOURCE_CATALOG,
): Promise<RadarCollection> {
  const results = await Promise.all(
    definitions.map((definition) => collectSource(definition, fetcher)),
  );
  const checkedAt = new Date().toISOString();
  const status: RadarStatus =
    results.length === 0
      ? 'unavailable'
      : results.every((result) => result.ok)
        ? 'ok'
        : results.some((result) => result.ok)
          ? 'partial'
          : 'unavailable';
  return {
    items: dedupeRadarItems(
      results.flatMap((result) => (result.ok ? result.items : [])),
    ),
    status,
    failedSources: results.filter((result) => !result.ok).map((result) => result.source),
    checkedAt,
    sources: results,
  };
}

export async function collectRadar(
  fetcher: typeof fetch = fetch,
  definitions: readonly RadarSourceDefinition[] = RADAR_SOURCE_CATALOG,
): Promise<RadarResponse> {
  const detailed = await collectRadarDetailed(fetcher, definitions);
  return {
    items: detailed.items,
    status: detailed.status,
    failedSources: detailed.failedSources,
    checkedAt: detailed.checkedAt,
  };
}

let cache: { expires: number; value: RadarResponse } | undefined;
let pending: Promise<RadarResponse> | undefined;
export async function getRadar(fetcher: typeof fetch = fetch): Promise<RadarResponse> {
  if (cache && cache.expires > Date.now()) return cache.value;
  if (!pending) {
    pending = collectRadar(fetcher)
      .then((value) => {
        cache = { expires: Date.now() + (value.status === 'ok' ? 900000 : 60000), value };
        return value;
      })
      .finally(() => {
        pending = undefined;
      });
  }
  return pending;
}
