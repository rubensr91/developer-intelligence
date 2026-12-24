import type { Pool } from 'pg';
import { getDatabaseConfig } from './db/config';
import { createPool } from './db/pool';
import { RadarRepository } from './db/repositories';
import {
  collectRadar,
  collectRadarDetailed,
  type RadarApiResponse,
  type RadarStatus,
} from './radar';

export type RadarServiceOptions = {
  env?: NodeJS.ProcessEnv;
  fetcher?: typeof fetch;
  pool?: Pool | null;
};

export class RadarService {
  private readonly fetcher: typeof fetch;
  private readonly pool: Pool | null;
  private readonly repository: RadarRepository | null;
  private cache: { expires: number; value: RadarApiResponse } | undefined;
  private pending: Promise<RadarApiResponse> | undefined;
  private closed = false;

  constructor(options: RadarServiceOptions = {}) {
    this.fetcher = options.fetcher ?? fetch;
    if (Object.prototype.hasOwnProperty.call(options, 'pool')) {
      this.pool = options.pool ?? null;
    } else {
      const config = getDatabaseConfig(options.env ?? process.env);
      this.pool = config ? createPool(config.url, config.poolMax) : null;
    }
    this.repository = this.pool ? new RadarRepository(this.pool) : null;
  }

  async getRadar(): Promise<RadarApiResponse> {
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

  private cacheTtl(value: RadarApiResponse): number {
    if (value.status === 'ok') return 900000;
    if ('storage' in value && value.storage === 'error') return 0;
    return 60000;
  }

  private async load(): Promise<RadarApiResponse> {
    if (!this.repository) return collectRadar(this.fetcher);

    const detailed = await collectRadarDetailed(this.fetcher);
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
        status: 'unavailable' satisfies RadarStatus,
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
    if (this.closed || !this.pool) return;
    this.closed = true;
    await this.pool.end();
  }

  async onModuleDestroy(): Promise<void> {
    await this.close();
  }
}
