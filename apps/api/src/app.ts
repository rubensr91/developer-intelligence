import 'reflect-metadata';
import { BadRequestException, ConflictException, Controller, DynamicModule, Get, Header, HttpCode, Inject, Module, Post, Query, Req } from '@nestjs/common';
import { parseRadarQuery, RadarQueryError, type RadarFilters } from './radar-filters';
import { RadarService, type RadarServiceOptions } from './radar-service';
import { parseJobsQuery, JobsQueryError, type JobsFilters } from './jobs-filters';
import { JobsService, type JobsServiceOptions } from './jobs-service';
import { SkillsService } from './skills-service';
import { AppDatabasePool, resolveAppDatabasePool } from './db/app-pool';
import { APP_GUARD } from '@nestjs/core';
import { ApiSecurityGuard, securityConfig } from './security';
import { loadDeploymentConfig, type PublicConfig } from './deployment-config';
import type { IncomingMessage } from 'node:http';
import { AgentControl, ControlFixture } from './delivery/agent-control';
import { AgentInteraction, QuestionFixture, readAgentAction } from './delivery/agent-interaction';
import { AgentRegistry } from './delivery/agent-registry';
import { OpenCodeInterrupt } from './delivery/opencode-observer';
import { projectAgentAttention } from './delivery/agent-attention';
import { HISTORY_READER, RelayConversationHistoryModule, type RelayHistoryReader } from './delivery/relay-conversation-history-http';
import { AgentConsoleHealth } from './delivery/agent-console-health';
import { McpUsageEvidence } from './delivery/mcp-usage-evidence';
import { TaskUsageModule } from './metrics/task-usage-http';
import { TaskUsageLinkModule } from './metrics/task-usage-link-http';
import { CvStore } from './cv-store';
import { agentCliOverview } from './delivery/agent-cli-overview';
import { quotaDashboardView } from './delivery/quota-dashboard';
import { gatewayObservationView, linkedEvaluationView, nativeTapObservationExclusions, nativeTapObservationView } from './delivery/context-gateway-observation';
const PUBLIC_CONFIG = Symbol('public-config');
const AGENT_TITLE_LOCAL = Symbol('agent-title-local');
const GATEWAY_OBSERVATION = Symbol('gateway-observation');
const LINKED_EVALUATION = Symbol('linked-evaluation-observation');
const NATIVE_TAP_OBSERVATION = Symbol('native-tap-observation');
const QUOTA_OBSERVATION = Symbol('quota-observation');

@Controller('api')
export class IntelligenceController {
  constructor(
    @Inject(RadarService) private readonly radarService: RadarService,
    @Inject(JobsService) private readonly jobsService: JobsService,
    @Inject(SkillsService) private readonly skillsService: SkillsService,
    @Inject(PUBLIC_CONFIG) private readonly publicConfig: PublicConfig,
    @Inject(AgentRegistry) private readonly agentRegistry: AgentRegistry,
    @Inject(AgentConsoleHealth) private readonly agentConsoleHealth: AgentConsoleHealth,
    @Inject(AgentInteraction) private readonly agentInteraction: AgentInteraction,
    @Inject(AgentControl) private readonly agentControl: AgentControl,
    @Inject(OpenCodeInterrupt) private readonly openCodeInterrupt: OpenCodeInterrupt,
    @Inject(CvStore) private readonly cvStore: CvStore,
    @Inject(AGENT_TITLE_LOCAL) private readonly agentTitleLocal: boolean,
    @Inject(McpUsageEvidence) private readonly mcpUsageEvidence: McpUsageEvidence,
    @Inject(GATEWAY_OBSERVATION) private readonly gatewayObservation: () => ReturnType<typeof gatewayObservationView>,
    @Inject(NATIVE_TAP_OBSERVATION) private readonly nativeTapObservation: () => ReturnType<typeof nativeTapObservationView>,
    @Inject(LINKED_EVALUATION) private readonly linkedEvaluation: () => ReturnType<typeof linkedEvaluationView>,
    @Inject(QUOTA_OBSERVATION) private readonly quotaObservation: () => ReturnType<typeof quotaDashboardView>,
  ) {}
  @Get('health') health() { return { status: 'ok' }; }
  @Get('agents')
  @Header('Cache-Control', 'no-store')
  async agents() {
    const snapshot = this.agentRegistry.snapshot();
    const usage = this.mcpUsageEvidence.fresh();
    const usageInstance = usage && snapshot.sources.some(source => source.instanceId === usage.instanceId &&
      source.mode === 'external' && source.adapter === 'opencode' &&
      (source as { retention?: string }).retention === 'live') ? usage.instanceId : null;
    const sessions = snapshot.sessions.map(row => {
      const copy = {...row} as typeof row & { mcpUsageObserved?: boolean };
      if (!this.agentTitleLocal) {
        delete copy.observedTitle;
        delete copy.observedWorkspace;
      }
      if (usageInstance && copy.mode === 'external' && copy.adapter === 'opencode' && copy.instanceId === usageInstance) {
        copy.mcpUsageObserved = usage!.sessionIds.has(copy.sessionId);
      }
      return copy;
    });
    return {...snapshot, sessions, attention:projectAgentAttention(snapshot),
      contextGatewayObservation:this.gatewayObservation(),nativeTapObservation:this.nativeTapObservation(),linkedEvaluation:this.linkedEvaluation(),quotaObservation:await this.quotaObservation(),
      interruptible:this.openCodeInterrupt.available(snapshot.sessions)};
  }
  @Get('agents/health')
  @Header('Cache-Control', 'no-store')
  agentsHealth() { return this.agentConsoleHealth.snapshot(); }
  @Get('agents/quota')
  @Header('Cache-Control', 'no-store')
  agentsQuota() { return this.quotaObservation(); }
  @Get('agents/overview')
  @Header('Cache-Control', 'no-store')
  agentsOverview() { return agentCliOverview(this.agentRegistry,this.agentTitleLocal); }
  @Post('agents/opencode/interrupt')
  @HttpCode(200)
  async interruptOpenCode(@Req() req:IncomingMessage) {
    let value:unknown;try{value=await readAgentAction(req);}catch{throw new BadRequestException('Invalid operator action');}
    try{return await this.openCodeInterrupt.interrupt(value,this.agentRegistry);}catch{throw new ConflictException('OpenCode interruption rejected');}
  }
  @Get('agents/questions')
  questions() { return this.agentInteraction.snapshot(); }
  @Post('agents/questions/respond')
  @HttpCode(200)
  async respond(@Req() req:IncomingMessage) {
    let value:unknown;try{value=await readAgentAction(req);}catch{throw new BadRequestException('Invalid operator action');}
    try{return this.agentInteraction.respond(value);}catch{throw new ConflictException('Question action rejected');}
  }
  @Get('agents/control')
  control() { return this.agentControl.snapshot(); }
  @Post('agents/control/request')
  @HttpCode(200)
  async requestControl(@Req() req:IncomingMessage) {
    let value:unknown;try{value=await readAgentAction(req);}catch{throw new BadRequestException('Invalid operator action');}
    try{return this.agentControl.request(value);}catch{throw new ConflictException('Agent control action rejected');}
  }
  @Get('profile') profile() { return this.cvStore.snapshot(); }
  @Post('profile')
  @HttpCode(200)
  async updateProfile(@Req() req: IncomingMessage) {
    let value: unknown;
    try { value = await readAgentAction(req); } catch { throw new BadRequestException('Invalid profile action'); }
    try { return this.cvStore.apply(value); } catch { throw new ConflictException('Profile action rejected'); }
  }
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
    const questionFixture=env.DI_AGENT_INTERACTION_FIXTURE==='1';
    const controlFixture=env.DI_AGENT_CONTROL_FIXTURE==='1';
    const authenticated=config.mode==='single-user'&&config.origin===null;
    const writable=questionFixture&&authenticated, controlWritable=controlFixture&&authenticated;
    const profileEnabled=authenticated&&!!env.DI_CV_PROFILE_DIR;
    const taskLinkEnabled=authenticated&&!!env.DI_TASK_USAGE_LINK_DIR;
    const interruptTransport = new OpenCodeInterrupt(authenticated ? env.DI_AGENT_REGISTRY_DIR : undefined,
      Number(env.DI_OPENCODE_INTERRUPT_PORT),env.OPENCODE_SERVER_PASSWORD);
    const agentLocal = config.mode === 'local' || config.origin === null;
    return {
      module: AppModule,
      imports: [RelayConversationHistoryModule.register(env),TaskUsageModule.register(env),TaskUsageLinkModule.register(env)],
      controllers: [IntelligenceController],
      providers: [
        { provide: APP_GUARD, useValue: new ApiSecurityGuard(config,Date.now,{questions:writable,control:controlWritable,profile:profileEnabled,interrupt:interruptTransport.enabled,taskLink:taskLinkEnabled}) },
        { provide: PUBLIC_CONFIG, useValue: deployment.public },
        { provide: AGENT_TITLE_LOCAL, useValue: agentLocal },
        { provide: QUOTA_OBSERVATION, useValue: () => quotaDashboardView(env.DI_QUOTA_CACHE_DIR, agentLocal) },
        { provide: GATEWAY_OBSERVATION, useValue: () => gatewayObservationView(env.DI_MCP_GATEWAY_OBSERVATION_DIR, agentLocal) },
        { provide: LINKED_EVALUATION, useValue: () => linkedEvaluationView(env.DI_NATIVE_TAP_OBSERVATION_DIR, agentLocal, nativeTapObservationExclusions(env)) },
        { provide: NATIVE_TAP_OBSERVATION, useValue: () => nativeTapObservationView(env.DI_NATIVE_TAP_OBSERVATION_DIR, agentLocal, nativeTapObservationExclusions(env)) },
        { provide: McpUsageEvidence, useFactory: () => new McpUsageEvidence(
          agentLocal ? env.DI_MCP_USAGE_EVIDENCE_DIR : undefined, Date.now, agentLocal ? env.DI_AGENT_REGISTRY_DIR : undefined) },
        { provide: CvStore, useFactory: () => new CvStore(env.DI_CV_PROFILE_DIR,profileEnabled) },
        { provide: AgentRegistry, useFactory: () => new AgentRegistry(env.DI_AGENT_REGISTRY_DIR) },
        { provide: AgentConsoleHealth, inject:[AgentRegistry,HISTORY_READER], useFactory:(registry:AgentRegistry,history:RelayHistoryReader)=>
          new AgentConsoleHealth(registry,history,agentLocal) },
        { provide: AgentInteraction, inject:[AgentRegistry], useFactory:(registry:AgentRegistry)=>new AgentInteraction(registry,questionFixture?new QuestionFixture():null,writable) },
        { provide: AgentControl, useFactory:()=>new AgentControl(controlFixture?new ControlFixture():null,controlWritable) },
        { provide: OpenCodeInterrupt, useValue:interruptTransport },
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
