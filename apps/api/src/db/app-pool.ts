import type { OnModuleDestroy } from '@nestjs/common';
import type { Pool } from 'pg';
import { getDatabaseConfig } from './config';
import { createPool } from './pool';

export type AppDatabasePoolOptions = {
  env?: NodeJS.ProcessEnv;
  pool?: Pool | null;
};

export class AppDatabasePool implements OnModuleDestroy {
  private closed = false;

  constructor(
    readonly pool: Pool | null,
    readonly ownsPool: boolean,
  ) {}

  async onModuleDestroy(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (!this.ownsPool || !this.pool) return;
    await this.pool.end();
  }
}

export function resolveAppDatabasePool(
  options: AppDatabasePoolOptions,
  create: (url: string, poolMax: number) => Pool = createPool,
): AppDatabasePool {
  if (Object.prototype.hasOwnProperty.call(options, 'pool')) {
    return new AppDatabasePool(options.pool ?? null, false);
  }
  const config = getDatabaseConfig(options.env ?? process.env);
  if (!config) return new AppDatabasePool(null, false);
  return new AppDatabasePool(create(config.url, config.poolMax), true);
}
