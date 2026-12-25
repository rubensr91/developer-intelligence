import {
  sanitizePlainText,
  sanitizePublicUrl,
} from './radar-metadata';
import {
  isValidLeverSite,
  LEVER_REGION_HOSTS,
  type LeverSourceDefinition,
} from './lever-sources';

export const JOBS_REQUEST_TIMEOUT_MS = 8000;
export const JOBS_MAX_RESPONSE_BYTES = 1024 * 1024;
export const JOBS_MAX_TOTAL_RESPONSE_BYTES = 3 * 1024 * 1024;
export const JOB_TITLE_MAX_LENGTH = 300;
export const JOB_REQUIREMENT_MAX_LENGTH = 300;
export const JOB_MAX_REQUIREMENTS = 10;
export const LEVER_REQUIREMENT_SECTIONS = [
  'requirements',
  'qualifications',
  'requisitos',
] as const;

export type JobWorkplaceType = 'on-site' | 'remote' | 'hybrid';

export type JobSalary = {
  currency: string;
  interval: string;
  min?: number;
  max?: number;
};

export type JobItem = {
  id: string;
  title: string;
  url: string;
  source: string;
  country?: string;
  workplaceType?: JobWorkplaceType;
  salary?: JobSalary;
  requirements?: string[];
  remoteEligibility?: { kind: 'worldwide' | 'countries' | 'eu' | 'restricted'; label: string; countries?: string[] };
};

export type JobsStatus = 'ok' | 'partial' | 'unavailable';

export type JobsSourceOutcome = {
  source: string;
  kind: 'lever' | 'tecnoempleo' | 'remotive';
  apiUrl: string;
  items: JobItem[];
  ok: boolean;
  error?: string;
};

export type JobsCollection = {
  items: JobItem[];
  status: JobsStatus;
  failedSources: string[];
  checkedAt: string;
  sources: JobsSourceOutcome[];
};

export type JobSourceCoverage = { source: string; label: string; checkedAt: string; ok: boolean; count: number; limit: number; error?: string };

export type JobsResponse = {
  coverage?: JobSourceCoverage[];
  items: JobItem[];
  status: JobsStatus;
  failedSources: string[];
  checkedAt: string;
};

export type JobsSourceState = {
  source: string;
  state: string;
  lastCheckedAt: string | null;
  lastSuccessAt: string | null;
};

export type StoredJobsResponse = JobsResponse & {
  sourceStatus: Record<string, 'ok' | 'failed'>;
  persisted: boolean;
  storage: 'postgres' | 'error';
  sources: JobsSourceState[];
};

export type JobsApiResponse = JobsResponse | StoredJobsResponse;

export type NotConfiguredJobsResponse = {
  items: [];
  status: 'not-configured';
};

export class JobsSourceError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'JobsSourceError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function compareJobItems(a: JobItem, b: JobItem): number {
  if (a.source !== b.source) return a.source < b.source ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  if (a.url !== b.url) return a.url < b.url ? -1 : 1;
  if (a.title !== b.title) return a.title < b.title ? -1 : 1;
  return 0;
}

export function dedupeJobItems(
  items: readonly JobItem[],
  limit?: number,
): JobItem[] {
  const unique = new Map<string, JobItem>();
  const identities = new Set<string>();
  for (const item of [...items].sort(compareJobItems)) {
    const identity = `${item.source}\u0000${item.id}`;
    if (unique.has(item.url) || identities.has(identity)) continue;
    unique.set(item.url, item);
    identities.add(identity);
  }
  const result = [...unique.values()];
  return limit === undefined ? result : result.slice(0, limit);
}

function normalizeCountry(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(normalized)) return undefined;
  return normalized;
}

function normalizeWorkplaceType(value: unknown): JobWorkplaceType | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (
    normalized === 'on-site' ||
    normalized === 'remote' ||
    normalized === 'hybrid'
  ) {
    return normalized;
  }
  return undefined;
}

function normalizeSalary(value: unknown): JobSalary | undefined {
  if (!isRecord(value)) return undefined;
  const { currency, interval, min, max } = value;
  if (typeof currency !== 'string' || typeof interval !== 'string') return undefined;
  const normalizedCurrency = currency.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(normalizedCurrency)) return undefined;
  const normalizedInterval = interval.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(normalizedInterval)) return undefined;
  const safeMin =
    typeof min === 'number' && Number.isFinite(min) && min >= 0 ? min : undefined;
  const safeMax =
    typeof max === 'number' && Number.isFinite(max) && max >= 0 ? max : undefined;
  if (safeMin === undefined && safeMax === undefined) return undefined;
  if (safeMin !== undefined && safeMax !== undefined && safeMin > safeMax) {
    return undefined;
  }
  const salary: JobSalary = {
    currency: normalizedCurrency,
    interval: normalizedInterval,
  };
  if (safeMin !== undefined) salary.min = safeMin;
  if (safeMax !== undefined) salary.max = safeMax;
  return salary;
}

function extractSafeListItems(content: unknown): string[] {
  if (typeof content !== 'string' || !content.trim()) return [];
  const bounded = content.slice(0, 20000);
  const normalizedMarkup = bounded
    .replace(/<\/(?:li|p|div)>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n');
  const result: string[] = [];
  for (const chunk of normalizedMarkup.split(/\n+/)) {
    const text = sanitizePlainText(chunk, JOB_REQUIREMENT_MAX_LENGTH);
    if (!text || result.includes(text)) continue;
    result.push(text);
    if (result.length >= JOB_MAX_REQUIREMENTS) break;
  }
  return result;
}

function normalizeRequirements(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const requirements: string[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    if (typeof entry.text !== 'string') continue;
    const sectionName = sanitizePlainText(entry.text, 80).toLowerCase();
    if (
      !sectionName ||
      !(LEVER_REQUIREMENT_SECTIONS as readonly string[]).includes(sectionName)
    ) {
      continue;
    }
    for (const text of extractSafeListItems(entry.content)) {
      if (!requirements.includes(text)) requirements.push(text);
      if (requirements.length >= JOB_MAX_REQUIREMENTS) break;
    }
    if (requirements.length >= JOB_MAX_REQUIREMENTS) break;
  }
  return requirements.length > 0 ? requirements : undefined;
}

export function normalizeLeverPosting(
  definition: LeverSourceDefinition,
  raw: unknown,
): JobItem | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== 'string') return null;
  const id = raw.id.trim();
  if (!id || id.length > 128 || !/^[A-Za-z0-9_-]+$/.test(id)) return null;
  const title = sanitizePlainText(raw.text, JOB_TITLE_MAX_LENGTH);
  if (!title) return null;
  const url = sanitizePublicUrl(raw.hostedUrl, [definition.hostedHost]);
  if (!url) return null;
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return null;
  }
  if (!parsedUrl.pathname.startsWith(`/${definition.site}/`)) return null;

  const item: JobItem = {
    id,
    title,
    url,
    source: definition.source,
  };
  const country = normalizeCountry(raw.country);
  if (country) item.country = country;
  const workplaceType = normalizeWorkplaceType(raw.workplaceType);
  if (workplaceType) item.workplaceType = workplaceType;
  const salary = normalizeSalary(raw.salaryRange);
  if (salary) item.salary = salary;
  const requirements = normalizeRequirements(raw.lists);
  if (requirements) item.requirements = requirements;
  return item;
}

export function normalizeLeverPostings(
  definition: LeverSourceDefinition,
  data: unknown,
): JobItem[] {
  if (!Array.isArray(data)) throw new JobsSourceError('invalid_response');
  const items: JobItem[] = [];
  for (const entry of data) {
    const item = normalizeLeverPosting(definition, entry);
    if (item) items.push(item);
  }
  return dedupeJobItems(items, definition.maxItems);
}

function safeErrorCode(error: unknown): string {
  if (error instanceof JobsSourceError) return error.code;
  if (error instanceof Error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') return 'timeout';
  }
  return 'request_failed';
}

function assertLeverSourceDefinition(definition: LeverSourceDefinition): void {
  if (!isValidLeverSite(definition.site)) {
    throw new JobsSourceError('invalid_source');
  }
  const hosts = LEVER_REGION_HOSTS[definition.region];
  if (
    !hosts ||
    definition.apiHost !== hosts.apiHost ||
    definition.hostedHost !== hosts.hostedHost
  ) {
    throw new JobsSourceError('invalid_source');
  }
  let apiUrl: URL;
  try {
    apiUrl = new URL(definition.apiUrl);
  } catch {
    throw new JobsSourceError('invalid_source');
  }
  if (
    apiUrl.protocol !== 'https:' ||
    apiUrl.username ||
    apiUrl.password ||
    (apiUrl.port && apiUrl.port !== '443') ||
    apiUrl.hostname.toLowerCase() !== hosts.apiHost ||
    apiUrl.pathname !== `/v0/postings/${definition.site}` ||
    apiUrl.search ||
    apiUrl.hash
  ) {
    throw new JobsSourceError('invalid_source');
  }
}

export async function readLimitedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new JobsSourceError('response_too_large');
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
        throw new JobsSourceError('response_too_large');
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
  definition: LeverSourceDefinition,
  fetcher: typeof fetch,
): Promise<JobsSourceOutcome> {
  const base = {
    source: definition.source,
    kind: definition.kind,
    apiUrl: definition.apiUrl,
  };
  try {
    assertLeverSourceDefinition(definition);
    const items: JobItem[] = [];
    let totalBytes = 0;
    let skip = 0;
    for (let page = 0; page < definition.maxPages; page += 1) {
      const pageUrl = new URL(definition.apiUrl);
      pageUrl.searchParams.set('mode', 'json');
      pageUrl.searchParams.set('limit', String(definition.pageSize));
      pageUrl.searchParams.set('skip', String(skip));
      const response = await fetcher(pageUrl.toString(), {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(JOBS_REQUEST_TIMEOUT_MS),
        redirect: 'error',
      });
      if (!response.ok) {
        if (response.body) {
          await response.body.cancel().catch(() => undefined);
        }
        throw new JobsSourceError('HTTP ' + response.status);
      }
      const text = await readLimitedText(response, JOBS_MAX_RESPONSE_BYTES);
      totalBytes += Buffer.byteLength(text, 'utf8');
      if (totalBytes > JOBS_MAX_TOTAL_RESPONSE_BYTES) {
        throw new JobsSourceError('response_too_large');
      }
      let data: unknown;
      try {
        data = JSON.parse(text);
      } catch {
        throw new JobsSourceError('invalid_response');
      }
      if (!Array.isArray(data)) throw new JobsSourceError('invalid_response');
      items.push(...normalizeLeverPostings(definition, data));
      if (data.length < definition.pageSize) break;
      skip += definition.pageSize;
    }
    return {
      ...base,
      items: dedupeJobItems(items, definition.maxItems),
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

export async function collectJobsDetailed(
  fetcher: typeof fetch = fetch,
  definitions: readonly LeverSourceDefinition[] = [],
): Promise<JobsCollection> {
  const results = await Promise.all(
    definitions.map((definition) => collectSource(definition, fetcher)),
  );
  const checkedAt = new Date().toISOString();
  const status: JobsStatus =
    results.length === 0
      ? 'unavailable'
      : results.every((result) => result.ok)
        ? 'ok'
        : results.some((result) => result.ok)
          ? 'partial'
          : 'unavailable';
  return {
    items: dedupeJobItems(
      results.flatMap((result) => (result.ok ? result.items : [])),
    ),
    status,
    failedSources: results
      .filter((result) => !result.ok)
      .map((result) => result.source),
    checkedAt,
    sources: results,
  };
}

export async function collectJobs(
  fetcher: typeof fetch = fetch,
  definitions: readonly LeverSourceDefinition[] = [],
): Promise<JobsResponse> {
  const detailed = await collectJobsDetailed(fetcher, definitions);
  return {
    items: detailed.items,
    status: detailed.status,
    failedSources: detailed.failedSources,
    checkedAt: detailed.checkedAt,
  };
}
