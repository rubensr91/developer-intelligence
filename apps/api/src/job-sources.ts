import { createHash } from 'node:crypto';
import { SAXParser } from 'sax';
import { sanitizePlainText, sanitizePublicUrl } from './radar-metadata';
import { dedupeJobItems, JOBS_REQUEST_TIMEOUT_MS, JOBS_MAX_TOTAL_RESPONSE_BYTES, JobsSourceError, readLimitedText, type JobItem, type JobSourceCoverage, type JobsSourceOutcome } from './jobs';
import { parseLeverSourceSelection, type LeverSourceDefinition } from './lever-sources';

const REMOTIVE = { id: 'remotive-software', kind: 'remotive', source: 'Remotive', apiUrl: 'https://remotive.com/api/remote-jobs?category=software-dev&limit=100', coverage: 'Desarrollo de software remoto; restricciones por oferta', maxItems: 100 } as const;
function province(id: string, label: string, code: number) {
  return { id: 'tecnoempleo-' + id, kind: 'tecnoempleo' as const, source: 'Tecnoempleo · ' + label, apiUrl: 'https://www.tecnoempleo.com/alertas-empleo-rss.php?pr=' + code, coverage: 'España · ' + label + ' (filtro del feed, no país confirmado de cada oferta)', maxItems: 100 };
}
export const PUBLIC_JOB_SOURCES = Object.freeze([
  REMOTIVE, province('sevilla', 'Sevilla', 274), province('madrid', 'Madrid', 263),
  province('barcelona', 'Barcelona', 240), province('malaga', 'Málaga', 264), province('valencia', 'Valencia', 279),
].map(value => Object.freeze(value)));
export type PublicJobSource = typeof PUBLIC_JOB_SOURCES[number];
export type JobSourceDefinition = LeverSourceDefinition | PublicJobSource;
const COOLDOWN_MS = 6 * 60 * 60 * 1000;

export function parsePublicJobSources(raw: string | undefined): PublicJobSource[] {
  if (!raw?.trim() || raw.trim() === 'none') return [];
  const ids = raw.split(',').map(value => value.trim());
  if (ids.length > PUBLIC_JOB_SOURCES.length || new Set(ids).size !== ids.length) throw new Error('Invalid JOBS_PUBLIC_SOURCES');
  return ids.map(id => {
    const source = PUBLIC_JOB_SOURCES.find(value => value.id === id);
    if (!source) throw new Error('Invalid JOBS_PUBLIC_SOURCES');
    return source;
  });
}
export function parseJobSources(env: NodeJS.ProcessEnv): JobSourceDefinition[] {
  return [...parseLeverSourceSelection(env.JOBS_LEVER_SOURCES), ...parsePublicJobSources(env.JOBS_PUBLIC_SOURCES)];
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}
function eligibility(value: unknown): JobItem['remoteEligibility'] {
  const label = sanitizePlainText(value, 160);
  if (!label) return undefined;
  switch (label.toLowerCase()) {
    case 'worldwide': return { kind: 'worldwide', label };
    case 'spain': case 'españa': return { kind: 'countries', label, countries: ['ES'] };
    case 'portugal': return { kind: 'countries', label, countries: ['PT'] };
    case 'germany': return { kind: 'countries', label, countries: ['DE'] };
    case 'france': return { kind: 'countries', label, countries: ['FR'] };
    case 'european union': case 'eu': return { kind: 'eu', label };
    default: return { kind: 'restricted', label };
  }
}

export function parseRemotive(data: unknown, definition: PublicJobSource): JobItem[] {
  if (!record(data) || !Array.isArray(data.jobs) || data.jobs.length > definition.maxItems) throw new JobsSourceError('invalid_response');
  const results: JobItem[] = [];
  for (const raw of data.jobs) {
    if (!record(raw) || !Number.isSafeInteger(raw.id) || Number(raw.id) <= 0) continue;
    const url = sanitizePublicUrl(raw.url, ['remotive.com']);
    const title = sanitizePlainText(raw.title, 300);
    if (!url || !new URL(url).pathname.startsWith('/remote-jobs/') || !title) continue;
    const remoteEligibility = eligibility(raw.candidate_required_location);
    // Remote status is the provider's documented board scope. Candidate location is NOT posting country.
    results.push({ id: String(raw.id), title, url, source: definition.source, workplaceType: 'remote', ...(remoteEligibility ? { remoteEligibility } : {}) });
  }
  if (data.jobs.length && !results.length) throw new JobsSourceError('invalid_response');
  return dedupeJobItems(results, definition.maxItems);
}

export function parseTecnoempleo(xml: string, definition: PublicJobSource): JobItem[] {
  if (!xml.trim() || /<!\s*(DOCTYPE|ENTITY)\b/i.test(xml)) throw new JobsSourceError('invalid_response');
  const parser = new SAXParser(true, { strictEntities: true, maxTagDepth: 32, position: false });
  const stack: string[] = [];
  const results: JobItem[] = [];
  let roots = 0, channels = 0, itemCount = 0, invalid = false;
  let fields: Record<string, string> | undefined;
  let field = '';
  parser.onopentag = tag => {
    stack.push(tag.name);
    if (stack.length === 1) { roots++; if (tag.name !== 'rss') invalid = true; }
    if (stack.join('/') === 'rss/channel') channels++;
    if (stack.join('/') === 'rss/channel/item') {
      fields = {};
      itemCount++;
    }
    if (fields && stack.length === 4 && ['title','link','category'].includes(tag.name)) {
      field = tag.name;
      if (Object.hasOwn(fields, field)) {
        if (field !== 'category') invalid = true;
        // Multiple categories are not a single explicit country field.
        else fields.category += ' | ';
      }
      fields[field] ??= '';
    }
  };
  const append = (value: string) => {
    if (!fields || !field || stack.length !== 4) return;
    if (fields[field].length + value.length > 4096) { invalid = true; return; }
    fields[field] += value;
  };
  parser.ontext = append;
  parser.oncdata = append;
  parser.onclosetag = () => {
    if (stack.length === 4) field = '';
    if (stack.join('/') === 'rss/channel/item' && fields) {
      const title = sanitizePlainText(fields.title, 300);
      const url = sanitizePublicUrl(fields.link, ['www.tecnoempleo.com','tecnoempleo.com']);
      if (url && title && new URL(url).pathname !== '/' && results.length < definition.maxItems) {
        const category = sanitizePlainText(fields.category, 160).toLowerCase();
        const country = ['es','españa','spain'].includes(category) ? 'ES' : undefined;
        results.push({ id: createHash('sha256').update(url).digest('hex'), title, url, source: definition.source, ...(country ? { country } : {}) });
      }
      fields = undefined;
    }
    stack.pop();
  };
  parser.ondoctype = () => { invalid = true; };
  parser.onerror = () => { invalid = true; };
  try { parser.write(xml).close(); } catch { invalid = true; }
  if (invalid || roots !== 1 || channels !== 1 || stack.length || (itemCount && !results.length)) throw new JobsSourceError('invalid_response');
  return dedupeJobItems(results, definition.maxItems);
}

type PublicObservation = { outcome: JobsSourceOutcome; coverage: JobSourceCoverage };
/** Per-process bounded cooldown even on errors. No retries, arbitrary URL, CV, cookies or persistence. */
export class PublicJobsCollector {
  private cache = new Map<string, { next: number; pending: Promise<PublicObservation> }>();
  constructor(private readonly fetcher: typeof fetch, private readonly now = Date.now) {}
  async collect(definition: PublicJobSource): Promise<PublicObservation> {
    const canonical = PUBLIC_JOB_SOURCES.find(value => value.id === definition.id);
    // Use only canonical catalog objects, not caller-provided endpoints or limits.
    if (!canonical) throw new JobsSourceError('invalid_source');
    const entry = this.cache.get(canonical.id);
    if (entry && entry.next > this.now()) return entry.pending;
    const pending = this.fetch(canonical);
    this.cache.set(canonical.id, { next: this.now() + COOLDOWN_MS, pending });
    return pending;
  }
  private async fetch(definition: PublicJobSource): Promise<PublicObservation> {
    const base = { source: definition.source, kind: definition.kind, apiUrl: definition.apiUrl };
    let outcome: JobsSourceOutcome;
    try {
      const response = await this.fetcher(definition.apiUrl, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(JOBS_REQUEST_TIMEOUT_MS), headers: { Accept: definition.kind === 'remotive' ? 'application/json' : 'application/rss+xml, application/xml, text/xml' } });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new JobsSourceError('HTTP ' + response.status);
      }
      const text = await readLimitedText(response, JOBS_MAX_TOTAL_RESPONSE_BYTES);
      const items = definition.kind === 'remotive' ? parseRemotive(JSON.parse(text), definition) : parseTecnoempleo(text, definition);
      outcome = { ...base, items, ok: true };
    } catch (error) {
      const code = error instanceof JobsSourceError ? error.code : error instanceof SyntaxError ? 'invalid_response' : error instanceof Error && ['AbortError','TimeoutError'].includes(error.name) ? 'timeout' : 'request_failed';
      outcome = { ...base, items: [], ok: false, error: code };
    }
    return { outcome, coverage: { source: definition.source, label: definition.coverage, checkedAt: new Date(this.now()).toISOString(), ok: outcome.ok, count: outcome.items.length, limit: definition.maxItems, ...(outcome.error ? { error: outcome.error } : {}) } };
  }
}
