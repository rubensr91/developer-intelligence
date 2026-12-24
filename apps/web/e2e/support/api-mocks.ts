import type { Page, Route } from '@playwright/test';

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
};

export type JobsStatus = 'not-configured' | 'ok' | 'partial' | 'unavailable';

export type JobsResponseFixture = {
  items: JobFixture[];
  status: JobsStatus;
  failedSources?: string[];
  checkedAt?: string;
};

export type RadarItemFixture = {
  title: string;
  url: string;
  source: string;
  publishedAt?: string;
  categories?: string[];
};

export type JobsMockResult = JobsResponseFixture | { httpStatus: number; body?: unknown };

export type JobsMock =
  | JobsResponseFixture
  | ((url: URL, requestNumber: number) => JobsMockResult | Promise<JobsMockResult>);

export type ApiMock = {
  jobsRequests: URL[];
  healthRequests: URL[];
  radarRequests: URL[];
  unexpectedApiRequests: URL[];
  externalRequests: string[];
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
  options: { jobs?: JobsMock; radarItems?: RadarItemFixture[] } = {},
): Promise<ApiMock> {
  const state: ApiMock = {
    jobsRequests: [],
    healthRequests: [],
    radarRequests: [],
    unexpectedApiRequests: [],
    externalRequests: [],
  };

  const jobsMock: JobsMock =
    options.jobs ?? jobsResponse([]);
  const radarItems = options.radarItems ?? [];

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
      await fulfillJson(route, 200, { status: 'ok' });
      return;
    }

    if (url.pathname === '/api/radar') {
      state.radarRequests.push(url);
      await fulfillJson(route, 200, {
        items: radarItems,
        status: 'ok',
        failedSources: [],
        checkedAt: CHECKED_AT,
      });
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
