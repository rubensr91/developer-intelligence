import type { CvStoreState } from '../../../api/src/cv-profile';
import type { Page, Route } from '@playwright/test';
import type { ControlAction, ControlFeed, ControlReceipt } from '../../src/agent-control-panel.component';
import type { QuestionAction, QuestionFeed, QuestionReceipt } from '../../src/agent-question-inbox.component';
import type { AgentFeed } from '../../src/agent-console.component';
import { defaultPublicConfig, type PublicConfig } from '../../src/deployment-preferences';

export const CHECKED_AT = '2026-12-24T12:00:00.000Z';
export const DEMO_SOURCE = 'lever:demo-site@eu';

export type JobWorkplaceType = 'on-site' | 'remote' | 'hybrid';

export type JobSalaryFixture = {
  currency: string;
  interval: string;
  min?: number;
  max?: number;
};

export type JobFixture = {
  id: string;
  title: string;
  url: string;
  source: string;
  country?: string;
  workplaceType?: JobWorkplaceType;
  salary?: JobSalaryFixture;
  requirements?: string[];
  remoteEligibility?: { kind: string; label: string };
};

export type JobsStatus = 'not-configured' | 'ok' | 'partial' | 'unavailable';

export type JobsResponseFixture = {
  items: JobFixture[];
  status: JobsStatus;
  failedSources?: string[];
  checkedAt?: string;
  coverage?: Array<{ source: string; label: string; checkedAt: string; ok: boolean; count: number; limit: number; error?: string }>;
};

export type RadarItemFixture = {
  title: string;
  url: string;
  source: string;
  publishedAt?: string;
  categories?: string[];
};

export type RadarResponseFixture = { items: RadarItemFixture[]; status: 'ok' | 'partial' | 'unavailable'; failedSources: string[]; checkedAt: string };
export type SkillFixture = { id: string; label: string; inProfile: boolean; jobCount: number; frequency: number; recommendation: 'review' | 'maintain'; evidence: Array<{ id: string; title: string; source: string; url: string }> };
export type SkillsResponseFixture = { status: 'not-configured'; items: [] } | { status: 'ok' | 'partial' | 'unavailable'; items: SkillFixture[]; failedSources: string[]; checkedAt: string; taxonomyVersion: number; totalJobs: number; jobsWithRequirements: number; jobsWithRecognizedSkills: number };
export type ApiMockResult<T> = T | { httpStatus: number; body?: unknown };
export type ApiResponseMock<T> = T | ((url: URL, requestNumber: number) => ApiMockResult<T> | Promise<ApiMockResult<T>>);

export type JobsMockResult = JobsResponseFixture | { httpStatus: number; body?: unknown };

export type JobsMock =
  | JobsResponseFixture
  | ((url: URL, requestNumber: number) => JobsMockResult | Promise<JobsMockResult>);

export type ApiMock = {
  jobsRequests: URL[];
  healthRequests: URL[];
  configRequests: URL[];
  radarRequests: URL[];
  skillsRequests: URL[];
  agentsRequests: URL[];
  historyRequests: URL[];
  questionRequests: URL[];
  questionActions: QuestionAction[];
  controlRequests: URL[];
  controlActions: ControlAction[];
  unexpectedApiRequests: URL[];
  externalRequests: string[];
  profileRequests: URL[];
  profileActions: unknown[];
};

export function demoJob(overrides: Partial<JobFixture> = {}): JobFixture {
  return {
    id: 'job-1',
    title: 'Desarrolladora Frontend Angular',
    url: 'https://jobs.eu.lever.co/demo-site/123',
    source: DEMO_SOURCE,
    country: 'ES',
    workplaceType: 'remote',
    salary: { currency: 'EUR', interval: 'yearly', min: 42000, max: 58000 },
    requirements: ['Experiencia con Angular y TypeScript', 'Pruebas automatizadas'],
    ...overrides,
  };
}

export function jobsResponse(
  items: JobFixture[],
  overrides: Partial<Omit<JobsResponseFixture, 'items'>> = {},
): JobsResponseFixture {
  return {
    items,
    status: 'ok',
    failedSources: [],
    checkedAt: CHECKED_AT,
    ...overrides,
  };
}

async function fulfillJson(route: Route, status: number, body: unknown): Promise<void> {
  await route.fulfill({
    status,
    contentType: 'application/json',
    headers: { 'cache-control': 'no-store' },
    body: JSON.stringify(body),
  });
}

export async function installApiMocks(
  page: Page,
  options: { configuration?: ApiResponseMock<PublicConfig>; health?: ApiResponseMock<{ status: string }>; jobs?: JobsMock; radarItems?: RadarItemFixture[]; radar?: ApiResponseMock<RadarResponseFixture>; skills?: ApiResponseMock<SkillsResponseFixture>; agents?: ApiResponseMock<AgentFeed>; taskUsage?: ApiResponseMock<Record<string,unknown>>; history?: ApiResponseMock<Record<string,unknown>>; questions?: ApiResponseMock<QuestionFeed>; respond?: (request:QuestionAction)=>ApiMockResult<QuestionReceipt>; control?: ApiResponseMock<ControlFeed>; controlAction?: (request:ControlAction)=>ApiMockResult<ControlReceipt>; profile?: ApiResponseMock<CvStoreState>; profileAction?: (request:unknown)=>ApiMockResult<CvStoreState> } = {},
): Promise<ApiMock> {
  const state: ApiMock = {
    jobsRequests: [],
    healthRequests: [],
    configRequests: [],
    radarRequests: [],
    skillsRequests: [],
    agentsRequests: [],
    historyRequests: [],
    questionRequests: [],
    questionActions: [],
    controlRequests: [],
    controlActions: [],
    unexpectedApiRequests: [],
    externalRequests: [],
    profileRequests: [],
    profileActions: [],
  };

  const jobsMock: JobsMock =
    options.jobs ?? jobsResponse([]);
  const radarMock = options.radar ?? { items: options.radarItems ?? [], status: 'ok', failedSources: [], checkedAt: CHECKED_AT };
  const skillsMock = options.skills ?? { items: [], status: 'not-configured' };

  async function respond<T extends object>(route: Route, mock: ApiResponseMock<T>, url: URL, requestNumber: number) {
    const result = typeof mock === 'function' ? await (mock as (url: URL, requestNumber: number) => ApiMockResult<T> | Promise<ApiMockResult<T>>)(url, requestNumber) : mock;
    if ('httpStatus' in result) {
      await fulfillJson(route, result.httpStatus as number, result.body ?? { error: 'synthetic error' });
    } else await fulfillJson(route, 200, result);
  }

  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());

    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      await route.continue();
      return;
    }

    if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') {
      state.externalRequests.push(request.url());
      await route.abort('blockedbyclient');
      return;
    }

    if (url.pathname === '/api/health') {
      state.healthRequests.push(url);
      await respond(route, options.health ?? { status: 'ok' }, url, state.healthRequests.length);
      return;
    }

    if (url.pathname === '/api/config') {
      state.configRequests.push(url);
      await respond(route, options.configuration ?? defaultPublicConfig(), url, state.configRequests.length);
      return;
    }

    if (url.pathname === '/api/radar') {
      state.radarRequests.push(url);
      await respond(route, radarMock, url, state.radarRequests.length);
      return;
    }

    if (url.pathname === '/api/skills') {
      state.skillsRequests.push(url);
      await respond(route, skillsMock, url, state.skillsRequests.length);
      return;
    }

    if (url.pathname === '/api/agents/task-usage' && request.method()==='GET' && !url.search) {
      await respond(route, options.taskUsage ?? {schemaVersion:1,checkedAt:CHECKED_AT,readAt:null,cached:false,status:'not-configured',snapshot:null,readOnly:true,executionAuthorized:false,ledgerEnforced:false,attribution:'source-task-only',crossStreamTotal:null,sourceFreshness:'not-observed',linkDeclarations:{status:'not-configured',sourceInstanceVerified:false,matchScope:'observation-digest-only',bindingApplied:false,attribution:'none'}}, url, 1);
      return;
    }
    if (url.pathname === '/api/agents/relay-history') {
      state.historyRequests.push(url);
      await respond(route, options.history ?? {schemaVersion:1,checkedAt:CHECKED_AT,status:'not-configured',snapshot:null,readOnly:true,executionAuthorized:false},url,state.historyRequests.length);
      return;
    }

    if (url.pathname === '/api/agents/control') {
      state.controlRequests.push(url);
      await respond(route, options.control ?? {schemaVersion:1,checkedAt:CHECKED_AT,mode:'not-configured',session:null,executionAuthorized:false},url,state.controlRequests.length);
      return;
    }
    if (url.pathname === '/api/agents/control/request') {
      const action=request.postDataJSON() as ControlAction;state.controlActions.push(action);
      await respond(route, options.controlAction?.(action) ?? {httpStatus:403},url,state.controlActions.length);return;
    }
    if (url.pathname === '/api/agents/questions') {
      state.questionRequests.push(url);
      await respond(route, options.questions ?? {schemaVersion:1,checkedAt:CHECKED_AT,mode:'not-configured',questions:[],executionAuthorized:false}, url, state.questionRequests.length);
      return;
    }
    if (url.pathname === '/api/agents/questions/respond') {
      const action=request.postDataJSON() as QuestionAction;
      state.questionActions.push(action);
      await respond(route, options.respond?.(action) ?? {httpStatus:403},url,state.questionActions.length);
      return;
    }
    if (url.pathname === '/api/agents') {
      state.agentsRequests.push(url);
      await respond(route, options.agents ?? {schemaVersion:1,checkedAt:CHECKED_AT,status:'not-configured',sources:[],sessions:[],readOnly:true}, url, state.agentsRequests.length);
      return;
    }

    if (url.pathname === '/api/profile') {
      if(request.method()==='POST'){
        const action=request.postDataJSON() as unknown;state.profileActions.push(action);
        await respond(route,options.profileAction?.(action)??{httpStatus:403},url,state.profileActions.length);
      }else{
        state.profileRequests.push(url);
        await respond(route,options.profile??{status:'disabled'},url,state.profileRequests.length);
      }
      return;
    }
    if (url.pathname === '/api/jobs') {
      state.jobsRequests.push(url);
      const result =
        typeof jobsMock === 'function'
          ? await jobsMock(new URL(url), state.jobsRequests.length)
          : jobsMock;

      if ('httpStatus' in result) {
        await fulfillJson(route, result.httpStatus, result.body ?? { error: 'synthetic error' });
        return;
      }

      await fulfillJson(route, 200, result);
      return;
    }

    if (url.pathname.startsWith('/api/')) {
      state.unexpectedApiRequests.push(url);
      await fulfillJson(route, 404, { error: 'unmocked API endpoint' });
      return;
    }

    await route.continue();
  });

  return state;
}
