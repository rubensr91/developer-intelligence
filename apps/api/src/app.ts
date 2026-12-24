import 'reflect-metadata';
import { BadRequestException, Controller, DynamicModule, Get, Inject, Module, Query } from '@nestjs/common';
import { parseRadarQuery, RadarQueryError, type RadarFilters } from './radar-filters';
import { RadarService, type RadarServiceOptions } from './radar-service';
import { parseJobsQuery, JobsQueryError, type JobsFilters } from './jobs-filters';
import { JobsService, type JobsServiceOptions } from './jobs-service';
import { AppDatabasePool, resolveAppDatabasePool } from './db/app-pool';

@Controller('api')
export class IntelligenceController {
  constructor(
    @Inject(RadarService) private readonly radarService: RadarService,
    @Inject(JobsService) private readonly jobsService: JobsService,
  ) {}
  @Get('health') health() { return { status: 'ok' }; }
  @Get('radar') radar(@Query() query: Record<string, unknown>) {
    let filters: RadarFilters;
    try {
      filters = parseRadarQuery(query);
    } catch (error) {
      if (error instanceof RadarQueryError) throw new BadRequestException(error.message);
      throw error;
    }
    return this.radarService.getRadar(filters);
  }
  @Get('jobs') jobs(@Query() query: Record<string, unknown>) {
    let filters: JobsFilters;
    try {
      filters = parseJobsQuery(query, this.jobsService.sourceDefinitions);
    } catch (error) {
      if (error instanceof JobsQueryError) throw new BadRequestException(error.message);
      throw error;
    }
    return this.jobsService.getJobs(filters);
  }
  @Get('skills') skills() { return { items: [], status: 'not-configured' }; }
}

@Module({})
export class AppModule {
  static register(
    options: RadarServiceOptions & JobsServiceOptions = {},
  ): DynamicModule {
    return {
      module: AppModule,
      controllers: [IntelligenceController],
      providers: [
        {
          provide: AppDatabasePool,
          useFactory: () => resolveAppDatabasePool(options),
        },
        {
          provide: RadarService,
          inject: [AppDatabasePool],
          useFactory: (databasePool: AppDatabasePool) =>
            new RadarService({
              ...options,
              pool: databasePool.pool,
              ownsPool: false,
            }),
        },
        {
          provide: JobsService,
          inject: [AppDatabasePool],
          useFactory: (databasePool: AppDatabasePool) =>
            new JobsService({
              ...options,
              pool: databasePool.pool,
              ownsPool: false,
            }),
        },
      ],
    };
  }
}
