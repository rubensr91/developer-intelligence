import type { Pool } from 'pg';
import { getDatabaseConfig } from './db/config';
import { createPool } from './db/pool';
import { JobRepository } from './db/repositories';
import {
  collectJobsDetailed,
  dedupeJobItems,
  type JobSourceCoverage,
  type JobsApiResponse,
  type JobsStatus,
  type NotConfiguredJobsResponse,
} from './jobs';
import { applyJobsFilters, hasJobsFilters, type JobsFilters } from './jobs-filters';
import { parseJobSources, PublicJobsCollector, type JobSourceDefinition } from './job-sources';

export type JobsServiceOptions = {
  env?: NodeJS.ProcessEnv;
  fetcher?: typeof fetch;
  pool?: Pool | null;
  ownsPool?: boolean;
};

export class JobsService {
  private readonly fetcher: typeof fetch;
  private readonly pool: Pool | null;
  private readonly ownsPool: boolean;
  private readonly repository: JobRepository | null;
  private readonly definitions: readonly JobSourceDefinition[];
  private readonly publicJobs: PublicJobsCollector;
  private cache: { expires: number; value: JobsApiResponse } | undefined;
  private pending: Promise<JobsApiResponse> | undefined;
  private closed = false;

  constructor(options: JobsServiceOptions = {}) {
    this.fetcher = options.fetcher ?? fetch;
    this.ownsPool = options.ownsPool ?? true;
    const env = options.env ?? process.env;
    this.definitions = parseJobSources(env);
    this.publicJobs = new PublicJobsCollector(this.fetcher);
    if (Object.prototype.hasOwnProperty.call(options, 'pool')) {
      this.pool = options.pool ?? null;
    } else {
      const config = getDatabaseConfig(env);
      this.pool = config ? createPool(config.url, config.poolMax) : null;
    }
    this.repository = this.pool ? new JobRepository(this.pool) : null;
  }

  get sourceDefinitions(): readonly JobSourceDefinition[] {
    return this.definitions;
  }

  async getJobs(
    filters: JobsFilters = {},
  ): Promise<JobsApiResponse | NotConfiguredJobsResponse> {
    if (this.definitions.length === 0) {
      return { items: [], status: 'not-configured' };
    }
    const base = await this.getBaseJobs();
    return hasJobsFilters(filters) ? applyJobsFilters(base, filters) : base;
  }

  private async getBaseJobs(): Promise<JobsApiResponse> {
    if (this.cache && this.cache.expires > Date.now()) return this.cache.value;
    if (!this.pending) {
      this.pending = this.load()
        .then((value) => {
          const ttl = this.cacheTtl(value);
          if (ttl > 0) this.cache = { expires: Date.now() + ttl, value };
          return value;
        })
        .finally(() => {
          this.pending = undefined;
        });
    }
    return this.pending;
  }

  private cacheTtl(value: JobsApiResponse): number {
    if (value.status === 'ok') return 900000;
    if ('storage' in value && value.storage === 'error') return 0;
    return 60000;
  }

  private async load(): Promise<JobsApiResponse> {
    const lever = this.definitions.filter(d => d.kind === 'lever');
    const external = this.definitions.filter(d => d.kind !== 'lever');
    const [leverCollection, publicObservations] = await Promise.all([
      collectJobsDetailed(this.fetcher, lever),
      Promise.all(external.map(d => this.publicJobs.collect(d))),
    ]);
    const results = [...leverCollection.sources, ...publicObservations.map(o => o.outcome)];
    const items = dedupeJobItems(results.flatMap(result => result.ok ? result.items : []));
    const status: JobsStatus = results.every(r => r.ok) ? 'ok' : results.some(r => r.ok) ? 'partial' : 'unavailable';
    const coverage: JobSourceCoverage[] = [
      ...leverCollection.sources.map(source => ({
        source: source.source, label: source.source.includes('leverdemo@') ? 'Demo Lever (no representa el mercado)' : 'Tablero Lever autorizado; ubicación según cada oferta',
        checkedAt: leverCollection.checkedAt, ok: source.ok, count: source.items.length, limit: 300, ...(source.error ? { error: source.error } : {}),
      })),
      ...publicObservations.map(o => o.coverage),
    ];
    const detailed = { items, status, failedSources: results.filter(r => !r.ok).map(r => r.source), checkedAt: leverCollection.checkedAt, sources: results };
    const response = { items, status, failedSources: detailed.failedSources, checkedAt: detailed.checkedAt, coverage };
    if (!this.repository) return response;

    const sourceStatus = Object.fromEntries(
      detailed.sources.map((source) => [source.source, source.ok ? 'ok' : 'failed']),
    ) as Record<string, 'ok' | 'failed'>;

    try {
      const sourceStates = lever.length ? await this.repository.persistCollection(leverCollection) : [];
      return {
        ...response,
        sourceStatus,
        failedSources: detailed.failedSources,
        checkedAt: detailed.checkedAt,
        persisted: lever.length > 0,
        storage: 'postgres',
        sources: [...sourceStates, ...publicObservations.map(({ coverage: c }) => ({ source: c.source, state: c.ok ? 'ok' : 'failed', lastCheckedAt: c.checkedAt, lastSuccessAt: c.ok ? c.checkedAt : null }))],
      };
    } catch {
      return {
        items: [],
        status: 'unavailable' satisfies JobsStatus,
        sourceStatus,
        failedSources: detailed.failedSources,
        checkedAt: detailed.checkedAt,
        persisted: false,
        storage: 'error',
        sources: [],
        coverage,
      };
    }
  }

  async close(): Promise<void> {
    if (this.closed || !this.pool || !this.ownsPool) return;
    this.closed = true;
    await this.pool.end();
  }

  async onModuleDestroy(): Promise<void> {
    await this.close();
  }
}
