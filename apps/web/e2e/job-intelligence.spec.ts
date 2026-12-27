import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import {
  CHECKED_AT,
  DEMO_SOURCE,
  demoJob,
  installApiMocks,
  jobsResponse,
  type JobFixture,
  type JobsResponseFixture,
} from './support/api-mocks';

const JOB_HEADING = 'Job Intelligence';
const WCAG_AA_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

function jobsRegion(page: Page) {
  return page.getByRole('region', { name: JOB_HEADING });
}

function waitForJobsResponse(page: Page) {
  return page.waitForResponse((response) => new URL(response.url()).pathname === '/api/jobs');
}

async function applyAndWaitForJobs(page: Page, action: () => Promise<void>): Promise<URL> {
  const [response] = await Promise.all([waitForJobsResponse(page), action()]);
  await expect(jobsRegion(page)).not.toHaveAttribute('aria-busy', 'true');
  return new URL(response.url());
}

async function expectNoWcagAaViolations(page: Page): Promise<void> {
  const results = await new AxeBuilder({ page }).withTags(WCAG_AA_TAGS).analyze();
  const summary = results.violations
    .map(
      (violation) =>
        `${violation.id}: ${violation.help} -> ${violation.nodes
          .map((node) => JSON.stringify(node.target))
          .join(', ')}`,
    )
    .join('\n');
  expect(results.violations, summary).toEqual([]);
}

test('mockea /api/health, /api/radar, /api/skills y /api/jobs en el navegador sin backend ni egress', async ({
  page,
}) => {
  const mock = await installApiMocks(page, { jobs: jobsResponse([demoJob()]) });
  await page.goto('/#resumen');

  await expect(page.getByText('API: conectada', { exact: true })).toBeVisible();
  await expect(page.getByText('Sin novedades', { exact: true })).toBeVisible();
  await expect(
    jobsRegion(page).getByRole('heading', { name: JOB_HEADING, level: 2 }),
  ).toBeVisible();
  await expect(
    jobsRegion(page).getByRole('link', { name: 'Desarrolladora Frontend Angular' }),
  ).toBeVisible();

  expect(mock.healthRequests).toHaveLength(1);
  expect(mock.radarRequests).toHaveLength(1);
  expect(mock.skillsRequests).toHaveLength(1);
  expect(mock.jobsRequests).toHaveLength(1);
  expect(mock.jobsRequests[0]?.search).toBe('');
  expect(mock.unexpectedApiRequests).toEqual([]);
  expect(mock.externalRequests).toEqual([]);
});

test('muestra el contrato visible de filtros con roles accesibles', async ({ page }) => {
  await installApiMocks(page, { jobs: jobsResponse([demoJob()]) });
  await page.goto('/#resumen');
  const region = jobsRegion(page);

  await expect(region.getByRole('heading', { name: JOB_HEADING, level: 2 })).toBeVisible();
  const location = region.getByRole('combobox', { name: 'Ubicación' });
  await expect(location).toBeVisible();
  expect(await location.locator('option').allTextContents()).toEqual([
    'Todas',
    'España',
    'Unión Europea',
  ]);
  await expect(location).toHaveValue('');

  const remote = region.getByRole('checkbox', { name: 'Solo remoto' });
  await expect(remote).toBeVisible();
  await expect(remote).not.toBeChecked();

  await expect(region.getByRole('button', { name: 'Aplicar filtros' })).toBeEnabled();
});

test('muestra carga accesible y después resuelve las ofertas', async ({ page }) => {
  let releaseJobs!: () => void;
  const jobsGate = new Promise<void>((resolve) => {
    releaseJobs = resolve;
  });
  const mock = await installApiMocks(page, {
    jobs: async () => {
      await jobsGate;
      return jobsResponse([demoJob()]);
    },
  });

  await page.goto('/#resumen');
  const region = jobsRegion(page);
  await expect(region.getByRole('status')).toHaveText('Cargando ofertas');
  await expect(region).toHaveAttribute('aria-busy', 'true');
  await expect(
    region.getByText('Consultando las fuentes configuradas.', { exact: true }),
  ).toBeVisible();
  await expect.poll(() => mock.jobsRequests.length).toBe(1);

  releaseJobs();
  await expect(region.getByRole('status')).toHaveText('1 oferta');
  await expect(region).not.toHaveAttribute('aria-busy', 'true');
  await expect(
    region.getByRole('link', { name: 'Desarrolladora Frontend Angular' }),
  ).toBeVisible();
});

test('muestra estado desconfigurado sin botón de reintento', async ({ page }) => {
  await installApiMocks(page, {
    jobs: { items: [], status: 'not-configured' },
  });

  await page.goto('/#resumen');
  const region = jobsRegion(page);
  await expect(region.getByRole('status')).toHaveText('Sin fuentes configuradas');
  await expect(
    region.getByText('La instalación no tiene fuentes de ofertas habilitadas.', {
      exact: true,
    }),
  ).toBeVisible();
  await expect(region.getByRole('button', { name: 'Reintentar' })).toHaveCount(0);
});

test('muestra sin resultados cuando la API responde ok sin ofertas', async ({ page }) => {
  await installApiMocks(page, { jobs: jobsResponse([]) });

  await page.goto('/#resumen');
  const region = jobsRegion(page);
  await expect(region.getByRole('status')).toHaveText('Sin resultados');
  await expect(
    region.getByText('Ninguna oferta coincide con los filtros aplicados.', { exact: true }),
  ).toBeVisible();
  await expect(region.getByRole('button', { name: 'Reintentar' })).toHaveCount(0);
});

test('muestra estado parcial con fuentes fallidas y permite reintentar', async ({ page }) => {
  const partial: JobsResponseFixture = {
    ...jobsResponse([demoJob()]),
    status: 'partial',
    failedSources: [DEMO_SOURCE],
  };
  const recovered = demoJob({
    id: 'job-recovered',
    title: 'Oferta recuperada',
    url: 'https://jobs.eu.lever.co/demo-site/recovered',
  });
  const mock = await installApiMocks(page, {
    jobs: (_url, requestNumber) => (requestNumber === 1 ? partial : jobsResponse([recovered])),
  });

  await page.goto('/#resumen');
  const region = jobsRegion(page);
  await expect(region.getByRole('status')).toHaveText(
    'Resultados parciales: algunas fuentes no respondieron',
  );
  await expect(region.getByText(`Fuentes con error: ${DEMO_SOURCE}`, { exact: true })).toBeVisible();
  await expect(region.getByRole('link', { name: 'Desarrolladora Frontend Angular' })).toBeVisible();
  await expect(region.getByRole('button', { name: 'Reintentar' })).toBeVisible();

  await applyAndWaitForJobs(page, () =>
    region.getByRole('button', { name: 'Reintentar' }).click(),
  );
  await expect(region.getByRole('status')).toHaveText('1 oferta');
  await expect(region.getByRole('link', { name: 'Oferta recuperada' })).toBeVisible();
  await expect(region.getByRole('button', { name: 'Reintentar' })).toHaveCount(0);
  expect(mock.jobsRequests).toHaveLength(2);
});

test('muestra estado no disponible con fuentes fallidas y se recupera al reintentar', async ({
  page,
}) => {
  const unavailable: JobsResponseFixture = {
    items: [],
    status: 'unavailable',
    failedSources: [DEMO_SOURCE],
    checkedAt: CHECKED_AT,
  };
  const mock = await installApiMocks(page, {
    jobs: (_url, requestNumber) =>
      requestNumber === 1 ? unavailable : jobsResponse([demoJob()]),
  });

  await page.goto('/#resumen');
  const region = jobsRegion(page);
  await expect(region.getByRole('status')).toHaveText('Ofertas no disponibles');
  await expect(region.getByText(`Fuentes con error: ${DEMO_SOURCE}`, { exact: true })).toBeVisible();
  await expect(
    region.getByText('Ninguna fuente de ofertas respondió.', { exact: true }),
  ).toBeVisible();
  await expect(region.getByRole('button', { name: 'Reintentar' })).toBeVisible();

  await applyAndWaitForJobs(page, () =>
    region.getByRole('button', { name: 'Reintentar' }).click(),
  );
  await expect(region.getByRole('status')).toHaveText('1 oferta');
  await expect(
    region.getByRole('link', { name: 'Desarrolladora Frontend Angular' }),
  ).toBeVisible();
  await expect(region.getByRole('button', { name: 'Reintentar' })).toHaveCount(0);
  expect(mock.jobsRequests).toHaveLength(2);
});

test('muestra error HTTP y Reintentar recupera las ofertas', async ({ page }) => {
  const mock = await installApiMocks(page, {
    jobs: (_url, requestNumber) =>
      requestNumber === 1
        ? { httpStatus: 503, body: { error: 'synthetic error' } }
        : jobsResponse([demoJob()]),
  });

  await page.goto('/#resumen');
  const region = jobsRegion(page);
  await expect(region.getByRole('status')).toHaveText('No se pudieron cargar las ofertas');
  await expect(
    region.getByText('La API de ofertas no respondió o devolvió un error.', { exact: true }),
  ).toBeVisible();
  await expect(region.getByRole('button', { name: 'Reintentar' })).toBeVisible();

  await applyAndWaitForJobs(page, () =>
    region.getByRole('button', { name: 'Reintentar' }).click(),
  );
  await expect(region.getByRole('status')).toHaveText('1 oferta');
  await expect(
    region.getByRole('link', { name: 'Desarrolladora Frontend Angular' }),
  ).toBeVisible();
  expect(mock.jobsRequests).toHaveLength(2);
});

test('aplica filtros España, Unión Europea y Solo remoto sin mezclar país y región', async ({
  page,
}) => {
  const mock = await installApiMocks(page, {
    jobs: (url) => {
      const parts = [
        url.searchParams.get('country'),
        url.searchParams.get('region'),
        url.searchParams.get('workplaceType'),
      ].filter((value): value is string => value !== null);
      const label = parts.length > 0 ? parts.join('-') : 'todas';
      return jobsResponse([
        demoJob({
          id: `job-${label}`,
          title: `Oferta ${label}`,
          url: `https://jobs.eu.lever.co/demo-site/${label}`,
        }),
      ]);
    },
  });

  await page.goto('/#resumen');
  const region = jobsRegion(page);
  const location = region.getByRole('combobox', { name: 'Ubicación' });
  const remote = region.getByRole('checkbox', { name: 'Solo remoto' });
  const apply = region.getByRole('button', { name: 'Aplicar filtros' });

  await expect(region.getByRole('link', { name: 'Oferta todas' })).toBeVisible();
  expect(mock.jobsRequests).toHaveLength(1);
  expect(mock.jobsRequests[0]?.search).toBe('');

  const applyFilters = async (expectedLabel: string): Promise<URL> => {
    const url = await applyAndWaitForJobs(page, () => apply.click());
    await expect(region.getByRole('link', { name: `Oferta ${expectedLabel}` })).toBeVisible();
    return url;
  };

  await location.selectOption({ label: 'España' });
  let url = await applyFilters('ES');
  expect(url.searchParams.get('country')).toBe('ES');
  expect(url.searchParams.get('region')).toBeNull();
  expect(url.searchParams.get('workplaceType')).toBeNull();

  await location.selectOption({ label: 'Unión Europea' });
  url = await applyFilters('EU');
  expect(url.searchParams.get('region')).toBe('EU');
  expect(url.searchParams.get('country')).toBeNull();
  expect(url.searchParams.get('workplaceType')).toBeNull();

  await remote.check();
  url = await applyFilters('EU-remote');
  expect(url.searchParams.get('region')).toBe('EU');
  expect(url.searchParams.get('country')).toBeNull();
  expect(url.searchParams.get('workplaceType')).toBe('remote');

  await location.selectOption({ label: 'España' });
  url = await applyFilters('ES-remote');
  expect(url.searchParams.get('country')).toBe('ES');
  expect(url.searchParams.get('region')).toBeNull();
  expect(url.searchParams.get('workplaceType')).toBe('remote');

  await remote.uncheck();
  await location.selectOption({ label: 'Todas' });
  url = await applyFilters('todas');
  expect(url.searchParams.get('country')).toBeNull();
  expect(url.searchParams.get('region')).toBeNull();
  expect(url.searchParams.get('workplaceType')).toBeNull();
  expect(url.search).toBe('');

  await location.selectOption({ label: 'España' });
  await remote.check();
  url = await applyFilters('ES-remote');
  expect(url.searchParams.get('country')).toBe('ES');
  expect(url.searchParams.get('region')).toBeNull();
  expect(url.searchParams.get('workplaceType')).toBe('remote');

  expect(mock.jobsRequests).toHaveLength(7);
  for (const request of mock.jobsRequests) {
    expect(
      request.searchParams.has('country') && request.searchParams.has('region'),
      `country y region no deben coexistir: ${request.search}`,
    ).toBe(false);
  }
});

test('permite operar filtros y enlaces originales con teclado', async ({ page }) => {
  const initialJob = demoJob({
    id: 'job-keyboard-1',
    title: 'Oferta accesible por teclado',
  });
  const filteredJob = demoJob({
    id: 'job-keyboard-2',
    title: 'Oferta filtrada por teclado',
    url: 'https://jobs.eu.lever.co/demo-site/keyboard-filtered',
  });
  const mock = await installApiMocks(page, {
    jobs: (url) => {
      const filtered =
        url.searchParams.get('country') === 'ES' &&
        url.searchParams.get('workplaceType') === 'remote';
      return jobsResponse([filtered ? filteredJob : initialJob]);
    },
  });

  await page.goto('/#resumen');
  const region = jobsRegion(page);
  const location = region.getByRole('combobox', { name: 'Ubicación' });
  const remote = region.getByRole('checkbox', { name: 'Solo remoto' });
  const apply = region.getByRole('button', { name: 'Aplicar filtros' });
  await expect(region.getByRole('link', { name: initialJob.title })).toBeVisible();

  const nav = page.getByRole('navigation', { name: 'Módulos del dashboard' });
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Saltar al contenido' })).toBeFocused();
  for (const name of ['Centro de control de agentes','Resumen','Job Intelligence', 'AI Radar', 'Skill Gap Analyzer', 'Learning Intelligence', 'Mi perfil / CV']) {
    await page.keyboard.press('Tab');
    await expect(nav.getByRole('link', { name })).toBeFocused();
  }
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Tema claro' })).toBeFocused();
  for (const id of ['ofertas','radar','habilidades']) {
    await page.keyboard.press('Tab');
    await expect(page.locator('[data-metric='+id+']')).toBeFocused();
  }
  await page.keyboard.press('Tab');
  await expect(location).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(location).toHaveValue('ES');

  await page.keyboard.press('Tab');
  await expect(remote).toBeFocused();
  await page.keyboard.press('Space');
  await expect(remote).toBeChecked();

  await page.keyboard.press('Tab');
  await expect(apply).toBeFocused();
  const [response] = await Promise.all([waitForJobsResponse(page), page.keyboard.press('Enter')]);
  const responseUrl = new URL(response.url());
  expect(responseUrl.searchParams.get('country')).toBe('ES');
  expect(responseUrl.searchParams.get('region')).toBeNull();
  expect(responseUrl.searchParams.get('workplaceType')).toBe('remote');

  const filteredLink = region.getByRole('link', { name: filteredJob.title });
  await expect(filteredLink).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(region.getByRole('button', { name: 'Limpiar' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(filteredLink).toBeFocused();
  await expect(filteredLink).toHaveAttribute('href', filteredJob.url);
  await expect(filteredLink).toHaveAttribute('target', '_blank');
  const rel = (await filteredLink.getAttribute('rel')) ?? '';
  expect(rel.split(/\s+/)).toEqual(expect.arrayContaining(['noopener', 'noreferrer']));
  expect(mock.jobsRequests).toHaveLength(2);
});

test('muestra salario y requisitos solo si están publicados y enlaces originales seguros', async ({
  page,
}) => {
  const full = demoJob();
  const minimal: JobFixture = {
    id: 'job-minimal',
    title: 'Backend Node',
    url: 'https://jobs.lever.co/demo-site/minimal',
    source: 'lever:demo-site@global',
  };
  const unsafe: JobFixture[] = [
    {
      id: 'unsafe-js',
      title: 'Título javascript',
      url: 'javascript:alert(1)',
      source: DEMO_SOURCE,
    },
    {
      id: 'unsafe-http',
      title: 'Título http',
      url: 'http://jobs.lever.co/demo-site/inseguro',
      source: 'lever:demo-site@global',
    },
    {
      id: 'unsafe-credentials',
      title: 'Título credenciales',
      url: 'https://usuario:clave@jobs.lever.co/demo-site/credenciales',
      source: 'lever:demo-site@global',
    },
  ];

  await installApiMocks(page, { jobs: jobsResponse([full, minimal, ...unsafe]) });
  await page.goto('/#resumen');
  const region = jobsRegion(page);

  const fullCard = region
    .getByRole('listitem')
    .filter({ has: page.getByRole('heading', { level: 3, name: full.title, exact: true }) });
  const fullLink = fullCard.getByRole('link', { name: full.title, exact: true });
  await expect(fullLink).toBeVisible();
  await expect(fullLink).toHaveAttribute('href', full.url);
  await expect(fullLink).toHaveAttribute('target', '_blank');
  const fullRel = (await fullLink.getAttribute('rel')) ?? '';
  expect(fullRel.split(/\s+/)).toEqual(expect.arrayContaining(['noopener', 'noreferrer']));
  await expect(fullCard.getByText(`Procedencia: ${full.source}`, { exact: true })).toBeVisible();
  await expect(fullCard.getByText('País: ES', { exact: true })).toBeVisible();
  await expect(fullCard.getByText('Modalidad: remote', { exact: true })).toBeVisible();
  await expect(fullCard.getByText('Salario: 42000 - 58000 EUR (yearly)', { exact: true })).toBeVisible();
  await expect(fullCard.getByText('Requisitos:', { exact: true })).toBeVisible();
  for (const requirement of full.requirements ?? []) {
    await expect(fullCard.getByText(requirement, { exact: true })).toBeVisible();
  }

  const minimalCard = region
    .getByRole('listitem')
    .filter({ has: page.getByRole('heading', { level: 3, name: minimal.title, exact: true }) });
  await expect(minimalCard.getByRole('link', { name: minimal.title, exact: true })).toBeVisible();
  await expect(minimalCard.getByText(`Procedencia: ${minimal.source}`, { exact: true })).toBeVisible();
  await expect(minimalCard).not.toContainText('País:');
  await expect(minimalCard).not.toContainText('Modalidad:');
  await expect(minimalCard).not.toContainText('Salario:');
  await expect(minimalCard).not.toContainText('Requisitos:');

  for (const unsafeJob of unsafe) {
    const unsafeCard = region
      .getByRole('listitem')
      .filter({ has: page.getByRole('heading', { level: 3, name: unsafeJob.title, exact: true }) });
    await expect(unsafeCard).toContainText(unsafeJob.title);
    await expect(unsafeCard.getByRole('link')).toHaveCount(0);
  }

  const links = region.getByRole('link');
  await expect(links).toHaveCount(2);
  const hrefs = await links.evaluateAll((anchors) =>
    anchors.map((anchor) => anchor.getAttribute('href')),
  );
  expect(hrefs).toEqual([full.url, minimal.url]);
  await expect(region.locator('a[href^="javascript:"]')).toHaveCount(0);
  await expect(region.locator('a[href^="http:"]')).toHaveCount(0);
});

test('cumple WCAG AA con axe en estado con ofertas y sin resultados', async ({ page }) => {
  const job = demoJob();
  await installApiMocks(page, {
    jobs: (url) => {
      const filtered = url.searchParams.get('country') === 'ES';
      return filtered ? jobsResponse([]) : jobsResponse([job]);
    },
  });

  await page.goto('/#resumen');
  const region = jobsRegion(page);
  await expect(region.getByRole('link', { name: job.title })).toBeVisible();
  await expectNoWcagAaViolations(page);

  const location = region.getByRole('combobox', { name: 'Ubicación' });
  const apply = region.getByRole('button', { name: 'Aplicar filtros' });
  const responseUrl = await applyAndWaitForJobs(page, async () => {
    await location.selectOption({ label: 'España' });
    await apply.click();
  });
  expect(responseUrl.searchParams.get('country')).toBe('ES');
  await expect(region.getByRole('status')).toHaveText('Sin resultados');
  await expectNoWcagAaViolations(page);
});

test('a 320px de ancho no presenta desbordamiento horizontal', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const longTitle = `Ingeniería de Plataforma Angular ${'congestionada'.repeat(6)}`;
  const longJob = demoJob({
    id: 'job-long',
    title: longTitle,
    url: 'https://jobs.eu.lever.co/demo-site/long',
    requirements: [`Experiencia ${'muy'.repeat(40)}`, `Requisito ${'x'.repeat(120)}`],
  });
  await installApiMocks(page, { jobs: jobsResponse([longJob]) });

  await page.goto('/#resumen');
  const region = jobsRegion(page);
  await expect(region.getByRole('heading', { name: JOB_HEADING, level: 2 })).toBeVisible();
  await expect(region.getByRole('link', { name: longTitle })).toBeVisible();

  const layout = await page.evaluate(() => {
    const viewportWidth = window.innerWidth;
    const overflowing = Array.from(document.querySelectorAll('body *'))
      .filter((element) => {
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && (rect.left < -0.5 || rect.right > viewportWidth + 0.5);
      })
      .map((element) => `${element.tagName.toLowerCase()}#${element.id}`);
    return {
      viewportWidth,
      documentWidth: document.documentElement.scrollWidth,
      bodyWidth: document.body.scrollWidth,
      overflowing,
    };
  });

  expect(layout.viewportWidth).toBe(320);
  expect(layout.documentWidth).toBeLessThanOrEqual(layout.viewportWidth);
  expect(layout.bodyWidth).toBeLessThanOrEqual(layout.viewportWidth);
  expect(layout.overflowing).toEqual([]);
});

test('distingue cobertura española de elegibilidad remota y mantiene atribución y filtro de fuente', async ({ page }) => {
  const sources = [
    { source: 'Tecnoempleo · Sevilla', label: 'España · Sevilla (filtro del feed)', checkedAt: CHECKED_AT, ok: true, count: 1, limit: 100 },
    { source: 'Remotive', label: 'Desarrollo remoto', checkedAt: CHECKED_AT, ok: true, count: 1, limit: 100 },
  ];
  const seville: JobFixture = { id: 'feed-1', title: 'Backend de prueba', source: sources[0].source, url: 'https://www.tecnoempleo.com/oferta-ficticia' };
  const remote: JobFixture = { id: 'remote-1', title: 'Remote fixture', source: sources[1].source, url: 'https://remotive.com/remote-jobs/software-dev/fixture-1', workplaceType: 'remote', remoteEligibility: { kind: 'worldwide', label: 'Worldwide' } };
  const mock = await installApiMocks(page, { jobs: url => jobsResponse(url.searchParams.get('eligibleFrom') ? [remote] : [seville, remote], { coverage: sources }) });
  await page.goto('/#resumen');
  const region = jobsRegion(page);
  await expect(region.getByRole('heading', { name: 'Cobertura de fuentes' })).toBeVisible();
  await expect(region.getByText('Elegibilidad remota: Worldwide')).toBeVisible();
  await expect(region.getByRole('link', { name: remote.title })).toHaveAttribute('href', remote.url);
  await expect(region.getByText('País: ES')).toHaveCount(0);
  await region.getByRole('combobox', { name: 'Fuente' }).selectOption('Remotive');
  await region.getByRole('checkbox', { name: 'Remoto con elegibilidad explícita desde España' }).check();
  const response = await applyAndWaitForJobs(page, () => region.getByRole('button', { name: 'Aplicar filtros' }).click());
  expect(response.searchParams.get('source')).toBe('Remotive');
  expect(response.searchParams.get('eligibleFrom')).toBe('ES');
  expect(response.searchParams.get('country')).toBeNull();
  await expect(region.getByRole('link', { name: seville.title })).toHaveCount(0);
  await expectNoWcagAaViolations(page);
  expect(mock.externalRequests).toEqual([]);
});
