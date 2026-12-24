import type { Pool } from 'pg';
import { getDatabaseConfig } from './db/config';
import { createPool } from './db/pool';
import { JobRepository } from './db/repositories';
import {
  collectJobs,
  collectJobsDetailed,
  type JobsApiResponse,
  type JobsStatus,
  type NotConfiguredJobsResponse,
} from './jobs';
import { applyJobsFilters, hasJobsFilters, type JobsFilters } from './jobs-filters';
import {
  parseLeverSourceSelection,
  type LeverSourceDefinition,
} from './lever-sources';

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
  private readonly definitions: readonly LeverSourceDefinition[];
  private cache: { expires: number; value: JobsApiResponse } | undefined;
  private pending: Promise<JobsApiResponse> | undefined;
  private closed = false;

  constructor(options: JobsServiceOptions = {}) {
    this.fetcher = options.fetcher ?? fetch;
    this.ownsPool = options.ownsPool ?? true;
    const env = options.env ?? process.env;
    this.definitions = parseLeverSourceSelection(env.JOBS_LEVER_SOURCES);
    if (Object.prototype.hasOwnProperty.call(options, 'pool')) {
      this.pool = options.pool ?? null;
    } else {
      const config = getDatabaseConfig(env);
      this.pool = config ? createPool(config.url, config.poolMax) : null;
    }
    this.repository = this.pool ? new JobRepository(this.pool) : null;
  }

  get sourceDefinitions(): readonly LeverSourceDefinition[] {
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
    if (!this.repository) return collectJobs(this.fetcher, this.definitions);

    const detailed = await collectJobsDetailed(this.fetcher, this.definitions);
    const sourceStatus = Object.fromEntries(
      detailed.sources.map((source) => [source.source, source.ok ? 'ok' : 'failed']),
    ) as Record<string, 'ok' | 'failed'>;

    try {
      const sourceStates = await this.repository.persistCollection(detailed);
      return {
        items: detailed.items,
        status: detailed.status,
        sourceStatus,
        failedSources: detailed.failedSources,
        checkedAt: detailed.checkedAt,
        persisted: true,
        storage: 'postgres',
        sources: sourceStates,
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
