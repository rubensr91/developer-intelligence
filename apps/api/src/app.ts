import 'reflect-metadata';
import { BadRequestException, Controller, DynamicModule, Get, Header, Inject, Module, Query } from '@nestjs/common';
import { parseRadarQuery, RadarQueryError, type RadarFilters } from './radar-filters';
import { RadarService, type RadarServiceOptions } from './radar-service';
import { parseJobsQuery, JobsQueryError, type JobsFilters } from './jobs-filters';
import { JobsService, type JobsServiceOptions } from './jobs-service';
import { SkillsService } from './skills-service';
import { AppDatabasePool, resolveAppDatabasePool } from './db/app-pool';
import { APP_GUARD } from '@nestjs/core';
import { ApiSecurityGuard, securityConfig } from './security';
import { loadDeploymentConfig, type PublicConfig } from './deployment-config';
import { AgentRegistry } from './delivery/agent-registry';
const PUBLIC_CONFIG = Symbol('public-config');

@Controller('api')
export class IntelligenceController {
  constructor(
    @Inject(RadarService) private readonly radarService: RadarService,
    @Inject(JobsService) private readonly jobsService: JobsService,
    @Inject(SkillsService) private readonly skillsService: SkillsService,
    @Inject(PUBLIC_CONFIG) private readonly publicConfig: PublicConfig,
    @Inject(AgentRegistry) private readonly agentRegistry: AgentRegistry,
  ) {}
  @Get('health') health() { return { status: 'ok' }; }
  @Get('agents')
  @Header('Cache-Control', 'no-store')
  agents() { return this.agentRegistry.snapshot(); }
  @Get('config') config() { return this.publicConfig; }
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
  @Get('skills')
  @Header('Cache-Control', 'no-store')
  skills(@Query() query: Record<string, unknown>) {
    let filters: JobsFilters;
    try {
      filters = parseJobsQuery(query, this.jobsService.sourceDefinitions);
    } catch (error) {
      if (error instanceof JobsQueryError) throw new BadRequestException(error.message);
      throw error;
    }
    return this.skillsService.getSkills(filters);
  }
}

@Module({})
export class AppModule {
  static register(
    options: RadarServiceOptions & JobsServiceOptions = {},
  ): DynamicModule {
    const deployment = loadDeploymentConfig(options.env ?? process.env);
    const env = deployment.env;
    const config = securityConfig(env);
    return {
      module: AppModule,
      controllers: [IntelligenceController],
      providers: [
        { provide: APP_GUARD, useValue: new ApiSecurityGuard(config) },
        { provide: PUBLIC_CONFIG, useValue: deployment.public },
        { provide: AgentRegistry, useFactory: () => new AgentRegistry(env.DI_AGENT_REGISTRY_DIR) },
        {
          provide: AppDatabasePool,
          useFactory: () => resolveAppDatabasePool({ ...options, env }),
        },
        {
          provide: RadarService,
          inject: [AppDatabasePool],
          useFactory: (databasePool: AppDatabasePool) =>
            new RadarService({
              ...options,
              env,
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
              env,
              pool: databasePool.pool,
              ownsPool: false,
            }),
        },
        {
          provide: SkillsService,
          inject: [JobsService],
          useFactory: (jobsService: JobsService) => new SkillsService(jobsService, env),
        },
      ],
    };
  }
}
