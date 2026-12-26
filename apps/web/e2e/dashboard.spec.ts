import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { CHECKED_AT, DEMO_SOURCE, installApiMocks, demoJob, jobsResponse, type RadarResponseFixture, type SkillsResponseFixture, type SkillFixture } from './support/api-mocks';

const radar = (page: Page) => page.getByRole('region', { name: 'AI Radar' });
const skills = (page: Page) => page.getByRole('region', { name: 'Skill Gap Analyzer' });
const news = { title: 'Novedad de ejemplo', url: 'https://github.com/angular/angular/releases/tag/example', source: 'angular/angular', publishedAt: '2026-12-24T11:00:00Z', categories: ['Frontend'] };
const radarResult = (overrides: Partial<RadarResponseFixture> = {}): RadarResponseFixture => ({ items: [news], status: 'ok', failedSources: [], checkedAt: CHECKED_AT, ...overrides });
const docker: SkillFixture = { id: 'docker', label: 'Docker', inProfile: false, jobCount: 2, frequency: 2/3, recommendation: 'review', evidence: [{ id: 'demo-1', title: 'Oferta Docker de ejemplo', source: DEMO_SOURCE, url: 'https://jobs.eu.lever.co/demo-site/demo-1' }] };
const ts: SkillFixture = { id: 'typescript', label: 'TypeScript', inProfile: true, jobCount: 1, frequency: 1/3, recommendation: 'maintain', evidence: [{ id: 'demo-2', title: 'Oferta TypeScript de ejemplo', source: DEMO_SOURCE, url: 'https://jobs.eu.lever.co/demo-site/demo-2' }] };
type ConfiguredSkills = Exclude<SkillsResponseFixture, { status: 'not-configured' }>;
const skillResult = (overrides: Partial<ConfiguredSkills> = {}): ConfiguredSkills => ({ status: 'ok', items: [docker, ts], totalJobs: 4, jobsWithRequirements: 3, jobsWithRecognizedSkills: 2, taxonomyVersion: 1, failedSources: [], checkedAt: CHECKED_AT, ...overrides });

async function waitRequest(page: Page, path: string, action: () => Promise<void>): Promise<URL> {
  const [response] = await Promise.all([page.waitForResponse(r => new URL(r.url()).pathname === path), action()]);
  return new URL(response.url());
}

async function checkAxe(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  expect(result.violations, result.violations.map(v => `${v.id}: ${v.nodes.map(n => n.target.join(' ')).join(', ')}`).join('\n')).toEqual([]);
}

test('navegación por teclado mediante enlaces profundos entre los tres módulos', async ({ page }) => {
  await installApiMocks(page, { radar: radarResult(), skills: skillResult() });
  await page.goto('/#resumen');
  const nav = page.getByRole('navigation', { name: 'Módulos del dashboard' });
  // Wait for the authenticated configuration request before testing keyboard order.
  await expect(nav).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Saltar al contenido' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(nav.getByRole('link', { name: 'Centro de control de agentes' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(nav.getByRole('link', { name: 'Resumen' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(nav.getByRole('link', { name: 'Job Intelligence' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(nav.getByRole('link', { name: 'AI Radar' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#radar$/);
  await expect(radar(page)).toBeFocused();
  await expect(nav.getByRole('link', { name: 'AI Radar' })).toHaveAttribute('aria-current','location');
  await nav.getByRole('link', { name: 'Skill Gap Analyzer' }).click();
  await expect(page).toHaveURL(/#habilidades$/);
  await expect(skills(page)).toBeFocused();
  await page.goBack();
  await expect(page).toHaveURL(/#radar$/);
  await page.goto('/#ofertas');
  await expect(page.getByRole('region', { name: 'Job Intelligence' })).toBeVisible();
});

test('radar aplica parámetros validados, limpia filtros y no navega a URL insegura', async ({ page }) => {
  const unsafe = { ...news, title: 'Enlace no seguro', url: 'javascript:alert(1)' };
  const mock = await installApiMocks(page, { radar: url => radarResult({ items: url.search ? [] : [news, unsafe] }) });
  await page.goto('/#resumen');
  const region = radar(page);
  await expect(region.getByRole('link', { name: news.title })).toHaveAttribute('href', news.url);
  await expect(region.getByText('Frontend', { exact: false }).first()).toBeVisible();
  await expect(region.getByRole('link', { name: 'Enlace no seguro' })).toHaveCount(0);
  await region.getByRole('combobox', { name: 'Fuente' }).selectOption('angular-releases');
  await region.getByRole('searchbox', { name: 'Buscar novedades' }).fill('  Angular  ');
  await region.getByRole('textbox', { name: 'Categoría exacta' }).fill('Frontend');
  await region.getByRole('combobox', { name: 'Máximo de resultados' }).selectOption('5');
  let url = await waitRequest(page, '/api/radar', () => region.getByRole('button', { name: 'Aplicar filtros' }).click());
  expect(Object.fromEntries(url.searchParams)).toEqual({ source: 'angular-releases', q: 'Angular', category: 'Frontend', limit: '5' });
  await expect(region.getByText('Ninguna novedad coincide con los filtros aplicados.')).toBeVisible();
  url = await waitRequest(page, '/api/radar', () => region.getByRole('button', { name: 'Limpiar' }).click());
  expect(url.search).toBe('');
  await expect(region.getByRole('link', { name: news.title })).toBeVisible();
  expect(mock.unexpectedApiRequests).toEqual([]);
  expect(mock.externalRequests).toEqual([]);
});

test('radar muestra estado parcial, no disponible y fallo HTTP con reintento', async ({ page }) => {
  const mock = await installApiMocks(page, { radar: (_url, n) => n === 1 ? radarResult({ status: 'partial', failedSources: ['blog.python.org'] }) : n === 2 ? radarResult({ status: 'unavailable', items: [], failedSources: ['blog.python.org'] }) : n === 3 ? { httpStatus: 503 } : radarResult() });
  await page.goto('/#resumen');
  const region = radar(page);
  await expect(region.getByRole('status')).toHaveText('Algunas fuentes no disponibles');
  await expect(region.getByText('Fuentes con error: blog.python.org')).toBeVisible();
  await expect(region.getByRole('link', { name: news.title })).toBeVisible();
  await waitRequest(page, '/api/radar', () => region.getByRole('button', { name: 'Reintentar' }).click());
  await expect(region.getByRole('status')).toHaveText('Fuentes no disponibles');
  await expect(region.getByRole('link', { name: news.title })).toHaveCount(0);
  await waitRequest(page, '/api/radar', () => region.getByRole('button', { name: 'Reintentar' }).click());
  await expect(region.getByRole('status')).toHaveText('Radar no disponible');
  await waitRequest(page, '/api/radar', () => region.getByRole('button', { name: 'Reintentar' }).click());
  await expect(region.getByRole('link', { name: news.title })).toBeVisible();
  expect(mock.radarRequests).toHaveLength(4);
});

test('skill gap sin configurar no inventa recomendaciones ni presenta formulario de perfil', async ({ page }) => {
  await installApiMocks(page);
  await page.goto('/#resumen');
  const region = skills(page);
  await expect(region.getByRole('status')).toHaveText('Análisis sin configurar');
  await expect(region.getByText(/SKILLS_PROFILE_PATH/)).toBeVisible();
  await expect(region.getByRole('heading', { name: 'Docker' })).toHaveCount(0);
  await expect(region.getByRole('button', { name: 'Reintentar' })).toHaveCount(0);
  await expect(region.getByRole('textbox')).toHaveCount(0);
});

test('skill gap muestra cobertura, frecuencia, revisión, perfil y enlaces seguros; filtra sin nueva consulta', async ({ page }) => {
  const unsafe = { ...docker, id: 'go', label: 'Go', evidence: [{ ...docker.evidence[0], title: 'No abrir', url: 'https://user:pass@example.com/' }] };
  const mock = await installApiMocks(page, { skills: skillResult({ items: [docker, ts, unsafe] }) });
  await page.goto('/#resumen');
  const region = skills(page);
  await expect(region.getByRole('status')).toHaveText('3 habilidades detectadas');
  await expect(region.getByText('Ofertas analizadas')).toBeVisible();
  const dockerCard = region.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Docker', exact: true }) });
  await expect(dockerCard.getByText(/2 de 3 ofertas \(66,7\s?%\)/)).toBeVisible();
  await expect(region.getByRole('link', { name: docker.evidence[0].title })).toHaveAttribute('href', docker.evidence[0].url);
  await expect(region.getByRole('link', { name: 'No abrir' })).toHaveCount(0);
  const goCard = region.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Go', exact: true }) });
  await expect(goCard).toContainText('No abrir');
  const view = region.getByRole('combobox', { name: 'Mostrar habilidades' });
  await view.selectOption('review');
  await expect(region.getByRole('heading', { name: 'Docker' })).toBeVisible();
  await expect(region.getByRole('heading', { name: 'TypeScript' })).toHaveCount(0);
  await view.selectOption('maintain');
  await expect(region.getByRole('heading', { name: 'TypeScript' })).toBeVisible();
  await expect(region.getByRole('heading', { name: 'Docker' })).toHaveCount(0);
  expect(mock.skillsRequests).toHaveLength(1);
  expect(mock.externalRequests).toEqual([]);
});

test('skill gap aplica filtros independientes y distingue ofertas vacías de requisitos ausentes', async ({ page }) => {
  const mock = await installApiMocks(page, { skills: url => url.searchParams.has('country') ? skillResult({ totalJobs: 0, jobsWithRequirements: 0, jobsWithRecognizedSkills: 0, items: [] }) : url.searchParams.has('region') ? skillResult({ totalJobs: 2, jobsWithRequirements: 0, jobsWithRecognizedSkills: 0, items: [] }) : skillResult() });
  await page.goto('/#resumen');
  const region = skills(page);
  await expect(region.getByRole('heading', { name: 'Docker' })).toBeVisible();
  await region.getByRole('combobox', { name: 'Ubicación' }).selectOption('ES');
  await region.getByRole('checkbox', { name: 'Solo remoto' }).check();
  let url = await waitRequest(page, '/api/skills', () => region.getByRole('button', { name: 'Aplicar filtros' }).click());
  expect(Object.fromEntries(url.searchParams)).toEqual({ country: 'ES', workplaceType: 'remote' });
  await expect(region.getByText('No hay ofertas que coincidan con los filtros.')).toBeVisible();
  await region.getByRole('combobox', { name: 'Ubicación' }).selectOption('EU');
  url = await waitRequest(page, '/api/skills', () => region.getByRole('button', { name: 'Aplicar filtros' }).click());
  expect(Object.fromEntries(url.searchParams)).toEqual({ region: 'EU', workplaceType: 'remote' });
  await expect(region.getByText('Las ofertas no publican requisitos; no se pueden estimar brechas.')).toBeVisible();
  url = await waitRequest(page, '/api/skills', () => region.getByRole('button', { name: 'Limpiar' }).click());
  expect(url.search).toBe('');
  await expect(region.getByRole('heading', { name: 'Docker' })).toBeVisible();
  expect(mock.jobsRequests).toHaveLength(1);
});

test('skill gap muestra estado parcial, fallo HTTP, no disponible y recuperación sin recomendaciones falsas', async ({ page }) => {
  await installApiMocks(page, { skills: (_url, n) => n === 1 ? skillResult({ status: 'partial', failedSources: [DEMO_SOURCE] }) : n === 2 ? { httpStatus: 503 } : n === 3 ? skillResult({ status: 'unavailable', totalJobs: 0, jobsWithRequirements: 0, jobsWithRecognizedSkills: 0, items: [], failedSources: [DEMO_SOURCE] }) : skillResult() });
  await page.goto('/#resumen');
  const region = skills(page);
  await expect(region.getByRole('status')).toHaveText('Análisis parcial: algunas fuentes no respondieron');
  await expect(region.getByRole('heading', { name: 'Docker' })).toBeVisible();
  await waitRequest(page, '/api/skills', () => region.getByRole('button', { name: 'Reintentar' }).click());
  await expect(region.getByRole('status')).toHaveText('No se pudieron analizar las habilidades');
  await expect(region.getByRole('heading', { name: 'Docker' })).toHaveCount(0);
  await waitRequest(page, '/api/skills', () => region.getByRole('button', { name: 'Reintentar' }).click());
  await expect(region.getByRole('status')).toHaveText('Análisis no disponible');
  await expect(region.getByRole('heading', { name: 'Docker' })).toHaveCount(0);
  await waitRequest(page, '/api/skills', () => region.getByRole('button', { name: 'Reintentar' }).click());
  await expect(region.getByRole('heading', { name: 'Docker' })).toBeVisible();
});

test('dashboard con los tres módulos a 320 px: sin overflow y sin hallazgos axe en estados con datos', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const mock = await installApiMocks(page, { radar: radarResult({ items: [{ ...news, title: 'Novedad' + 'x'.repeat(120) }] }), skills: skillResult({ items: [{ ...docker, evidence: [{ ...docker.evidence[0], title: 'Oferta' + 'x'.repeat(120) }] }, ts] }) });
  await page.goto('/#resumen');
  await expect(skills(page).getByRole('heading', { name: 'Docker' })).toBeVisible();
  await expect(radar(page).getByRole('link')).toBeVisible();
  await checkAxe(page);
  const overflow = await page.evaluate(() => Array.from(document.querySelectorAll('body *')).filter(element => {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && (rect.left < -0.5 || rect.right > innerWidth + .5);
  }).map(element => `${element.tagName}#${element.id}`));
  expect(overflow).toEqual([]);
  expect(mock.unexpectedApiRequests).toEqual([]);
  expect(mock.externalRequests).toEqual([]);
});


test('radar y skill gap anuncian carga y distinguen requisitos sin habilidades reconocidas', async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await installApiMocks(page, {
    radar: async () => { await gate; return radarResult({ items: [] }); },
    skills: async () => { await gate; return skillResult({ totalJobs: 2, jobsWithRequirements: 2, jobsWithRecognizedSkills: 0, items: [] }); },
  });
  await page.goto('/#resumen');
  await expect(radar(page)).toHaveAttribute('aria-busy', 'true');
  await expect(radar(page).getByRole('status')).toHaveText('Cargando novedades');
  await expect(skills(page)).toHaveAttribute('aria-busy', 'true');
  await expect(skills(page).getByRole('status')).toHaveText('Analizando habilidades');
  release();
  await expect(radar(page).getByRole('status')).toHaveText('Sin novedades');
  await expect(skills(page).getByText('No se han reconocido habilidades de la taxonomía en los requisitos.')).toBeVisible();
  await expect(skills(page)).not.toHaveAttribute('aria-busy', 'true');
});

test('dashboard protege módulos ante 401 y los carga solo tras comprobar acceso', async ({ page }) => {
  const mock = await installApiMocks(page, { health: (_url, n) => n === 1 ? { httpStatus: 401 } : { status: 'ok' } });
  await page.goto('/#resumen');
  const access = page.getByRole('region', { name: 'Acceso restringido' });
  await expect(access).toBeVisible();
  await expect(access.getByRole('link', { name: /Iniciar sesión/ })).toHaveAttribute('href', '/api/health');
  await expect(access.getByRole('link')).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(page.getByRole('navigation', { name: 'Módulos del dashboard' })).toHaveCount(0);
  expect(mock.jobsRequests).toHaveLength(0);
  expect(mock.radarRequests).toHaveLength(0);
  expect(mock.skillsRequests).toHaveLength(0);
  await access.getByRole('button', { name: 'Comprobar acceso' }).click();
  await expect(page.getByText('API: conectada', { exact: true })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Módulos del dashboard' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Job Intelligence' })).toBeVisible();
  expect(mock.healthRequests).toHaveLength(2);
  expect(mock.externalRequests).toEqual([]);
});

test('dashboard distingue solicitudes denegadas y no pide credenciales en 403 o 429', async ({ page }) => {
  const mock = await installApiMocks(page, { health: (_url, n) => n === 1 ? { httpStatus: 403 } : { httpStatus: 429 } });
  await page.goto('/#resumen');
  const access = page.getByRole('region', { name: 'Acceso restringido' });
  await expect(access).toBeVisible();
  await expect(access.getByRole('link')).toHaveCount(0);
  await access.getByRole('button', { name: 'Comprobar acceso' }).click();
  await expect(access).toBeVisible();
  await expect(access.getByRole('link')).toHaveCount(0);
  expect(mock.jobsRequests).toHaveLength(0);
  expect(mock.radarRequests).toHaveLength(0);
  expect(mock.skillsRequests).toHaveLength(0);
});

test('configuración portable backend adapta regiones de ambos paneles, fuentes e intereses sin filtrar idiomas', async ({ page }) => {
  const mock = await installApiMocks(page, { configuration: { version: 1, preferences: { role: 'backend', technologies: ['Go','PostgreSQL'], languages: ['en','pt'], regions: ['DE','US','EU'] }, radarSourceIds: ['python-blog'] } });
  await page.goto('/#resumen');
  const prefs = page.getByRole('region', { name: 'Objetivos profesionales' });
  await expect(prefs.getByText('Perfil objetivo: Backend')).toBeVisible();
  await expect(prefs.getByText('Tecnologías de interés: Go, PostgreSQL')).toBeVisible();
  await expect(prefs.getByText(/Idiomas de interés: inglés, portugués/)).toBeVisible();
  const jobs = page.getByRole('region', { name: 'Job Intelligence' });
  const jobLocation = jobs.getByRole('combobox', { name: 'Ubicación' });
  await expect(jobLocation.getByRole('option', { name: 'Alemania' })).toHaveCount(1);
  await expect(jobLocation.getByRole('option', { name: 'España' })).toHaveCount(0);
  await jobLocation.selectOption('DE');
  let url = await waitRequest(page, '/api/jobs', () => jobs.getByRole('button', { name: 'Aplicar filtros' }).click());
  expect(Object.fromEntries(url.searchParams)).toEqual({ country: 'DE' });
  const skill = skills(page);
  await skill.getByRole('combobox', { name: 'Ubicación' }).selectOption('US');
  url = await waitRequest(page, '/api/skills', () => skill.getByRole('button', { name: 'Aplicar filtros' }).click());
  expect(Object.fromEntries(url.searchParams)).toEqual({ country: 'US' });
  const source = radar(page).getByRole('combobox', { name: 'Fuente' });
  await expect(source.locator('option[value="python-blog"]')).toHaveCount(1);
  await expect(source.locator('option[value="angular-releases"]')).toHaveCount(0);
  await expect(radar(page).getByRole('combobox', { name: 'Buscar novedades' })).toHaveAttribute('list', 'radar-technologies');
  await expect(page.locator('#radar-technologies option[value="Go"]')).toHaveCount(1);
  expect(mock.configRequests).toHaveLength(1);
  expect(mock.externalRequests).toEqual([]);
});

test('fallo de configuración usa opciones locales y avisa sin romper el dashboard', async ({ page }) => {
  await installApiMocks(page, { configuration: () => ({ httpStatus: 503 }) });
  await page.goto('/#resumen');
  await expect(page.getByText(/No se pudo cargar la configuración/)).toBeVisible();
  await expect(page.getByRole('region', { name: 'Job Intelligence' }).getByRole('combobox', { name: 'Ubicación' }).locator('option[value="ES"]')).toHaveCount(1);
});

test('resumen no duplica peticiones ni inventa cifras y diferencia parcial, vacío y desconocido', async ({page})=>{
  const mock=await installApiMocks(page,{
    jobs: url=>url.search?jobsResponse([]):jobsResponse([demoJob()],{status:'partial',failedSources:['fixture-source']}),
    radar: radarResult({status:'unavailable',items:[],failedSources:['fixture-source']}),
    skills: skillResult({items:[docker,ts]})
  });
  await page.goto('/#resumen');
  const summary=page.getByRole('region',{name:'Resumen'});
  const job=summary.locator('[data-metric="ofertas"]'),news=summary.locator('[data-metric="radar"]'),gap=summary.locator('[data-metric="habilidades"]');
  await expect(job.locator('.stat-value')).toHaveText('1');
  await expect(job).toContainText('Cobertura parcial');
  await expect(news.locator('.stat-value')).toHaveText('—');
  await expect(news).toContainText('Datos no disponibles');
  await expect(gap.locator('.stat-value')).toHaveText('1');
  await expect(gap).toContainText('Menciones en ofertas');
  expect(mock.jobsRequests).toHaveLength(1);expect(mock.radarRequests).toHaveLength(1);expect(mock.skillsRequests).toHaveLength(1);
  const jobs=page.getByRole('region',{name:'Job Intelligence'});
  await jobs.getByRole('combobox',{name:'Ubicación'}).selectOption('ES');
  await waitRequest(page,'/api/jobs',()=>jobs.getByRole('button',{name:'Aplicar filtros'}).click());
  await expect(job.locator('.stat-value')).toHaveText('0');
  await expect(job).toContainText('Resultados de la consulta');
  await waitRequest(page,'/api/jobs',()=>jobs.getByRole('button',{name:'Limpiar'}).click());
  await expect(job.locator('.stat-value')).toHaveText('1');
  expect(mock.unexpectedApiRequests).toEqual([]);expect(mock.externalRequests).toEqual([]);
});

test('tema claro persistente, contraste y navegación móvil sin overflow', async ({page})=>{
  await page.setViewportSize({width:320,height:680});
  await installApiMocks(page,{jobs:jobsResponse([demoJob()]),radar:radarResult(),skills:skillResult()});
  await page.goto('/#resumen');
  const toggle=page.getByRole('button',{name:'Tema claro'});
  await expect(toggle).toHaveAttribute('aria-pressed','false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed','true');
  await expect(page.locator('.workspace')).toHaveClass(/light/);
  await page.reload();
  await expect(toggle).toHaveAttribute('aria-pressed','true');
  await expect(skills(page).getByRole('heading',{name:'Docker'})).toBeVisible();
  await checkAxe(page);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed','false');
});
