import { test,expect } from '@playwright/test';
import { installApiMocks, jobsResponse, demoJob, CHECKED_AT } from './support/api-mocks';
test('CV learning plan uses selected observed coverage, explicit gaps, unknown skills and editable goal without leakage',async({page})=>{
  const a=demoJob({id:'a',url:'https://jobs.lever.co/fixture/a',title:'Frontend fixture',requirements:['Angular TypeScript Docker']});
  const b=demoJob({id:'b',url:'https://jobs.lever.co/fixture/b',title:'Backend fixture',requirements:['Docker PostgreSQL']});
  const c=demoJob({id:'c',url:'https://jobs.lever.co/fixture/c',title:'No requirement fixture',requirements:undefined});
  const mock=await installApiMocks(page,{jobs:jobsResponse([a,b,c],{status:'partial',failedSources:['fixture-unavailable']})});
  await page.goto('/#perfil'); const profile=page.getByRole('region',{name:'Mi perfil / CV'});
  await profile.getByLabel('Angular',{exact:true}).selectOption('known');
  await profile.getByLabel('Docker',{exact:true}).selectOption('missing');
  await profile.getByLabel('PostgreSQL',{exact:true}).selectOption('missing');
  await profile.getByRole('button',{name:'Confirmar perfil para esta sesión'}).click();
  await page.getByRole('link',{name:'Job Intelligence'}).click();
  const plan=page.getByRole('region',{name:'Plan de aprendizaje según tu CV'});
  await expect(plan).toContainText('3 ofertas únicas · 2 con requisitos publicados · 2 con habilidades reconocidas.');
  await expect(plan).toContainText('Cobertura parcial');
  await expect(plan.getByRole('heading',{level:4}).first()).toHaveText('Docker · Carencia confirmada');
  await expect(plan.getByText('Demanda observada: 2 de 2 ofertas con requisitos (100%).')).toBeVisible();
  await expect(plan.getByRole('heading',{name:'TypeScript · Por revisar (no declarada)'})).toBeVisible();
  await expect(plan.getByRole('heading',{name:'Angular · Declarada'})).toBeVisible();
  await plan.getByLabel('Objetivo de aprendizaje (opcional)').selectOption('postgresql');
  await expect(plan.getByRole('heading',{level:4}).first()).toHaveText('PostgreSQL · Carencia confirmada');
  await expect(plan.getByRole('link',{name:b.title}).first()).toHaveAttribute('href',b.url);
  await plan.getByLabel('Objetivo de aprendizaje (opcional)').selectOption('react');
  await expect(plan).toContainText('El objetivo elegido no aparece');
  expect(mock.profileActions).toEqual([]);expect(mock.externalRequests).toEqual([]);
  expect(mock.jobsRequests.every(url=>url.search==='')).toBe(true);
});

test('discovery and explicit requirements coverage are separate, including filtered source limits',async({page})=>{
 const rss=demoJob({id:'rss',title:'Angular título sin requisitos',source:'Tecnoempleo fixture',url:'https://example.invalid/rss',country:undefined,workplaceType:undefined,requirements:undefined});
 const remote=demoJob({id:'remote',title:'TypeScript title only',source:'Remotive fixture',url:'https://example.invalid/remote',country:undefined,remoteEligibility:{kind:'worldwide',label:'Worldwide'},requirements:undefined});
 const employer=demoJob({id:'employer',title:'Employer fixture',source:'Employer fixture',url:'https://example.invalid/employer',requirements:['Node.js'],workplaceType:'on-site'});
 const sourceCoverage=[rss,remote,employer].map(job=>({source:job.source,label:'Synthetic source',checkedAt:CHECKED_AT,ok:true,count:1,limit:100}));
 const mock=await installApiMocks(page,{jobs:url=>{
  const source=url.searchParams.get('source');
  return jobsResponse(source===rss.source?[rss]:source===remote.source?[{...remote,requirements:['Communication']}]:source===employer.source?[]:[rss,remote,employer],{coverage:sourceCoverage});
 }});
 await page.goto('/#perfil'); const profile=page.getByRole('region',{name:'Mi perfil / CV'});
 await profile.getByRole('button',{name:'Confirmar perfil para esta sesión'}).click();
 const panel=page.getByRole('region',{name:'Ofertas y compatibilidad'});
 const coverage=panel.getByRole('region',{name:'Evidencia en la muestra filtrada'});
 const plan=panel.getByRole('region',{name:'Plan de aprendizaje según tu CV'});
 await expect(coverage).toContainText('Ofertas únicas: 3 · Elegibilidad remota explícita desde España: 1 · Con requisitos publicados: 1 · Con habilidades reconocidas: 1.');
 await expect(coverage).toContainText('Tecnoempleo fixture · Únicas: 1 · Elegibles en remoto desde España: 0 · Con requisitos: 0 · Con habilidades reconocidas: 0.');
 await expect(plan.getByRole('heading',{name:'Node.js · Por revisar (no declarada)'})).toBeVisible();
 const filter=async(source:string)=>{await panel.getByLabel('Fuente',{exact:true}).selectOption(source);await panel.getByRole('button',{name:'Aplicar filtros'}).click();};
 await filter(rss.source);
 await expect(coverage).toContainText('no aportan requisitos para comparar tu CV');await expect(plan).toContainText('No es una carencia del perfil.');
 await expect(plan.getByRole('heading',{level:4})).toHaveCount(0);
 await filter(remote.source);
 await expect(coverage).toContainText('Hay requisitos publicados, pero no contienen habilidades reconocidas');
 await expect(plan).toContainText('sin habilidades reconocidas por el vocabulario actual');
 await filter(employer.source);await expect(coverage).toContainText('Muestra vacía');await expect(plan).toContainText('Muestra vacía');
 expect(mock.profileActions).toEqual([]);expect(mock.externalRequests).toEqual([]);
});

test('AI engineering role and explicit skill evidence in the CV workspace without external requests',async({page})=>{
 const a=demoJob({id:'ai',title:'AI Engineer fixture',url:'https://example.invalid/ai',requirements:['Orquestación multiagente, prompt engineering, evaluación de modelos, optimización de tokens']});
 const b=demoJob({id:'ai-title',title:'Prompt engineering title only',url:'https://example.invalid/ai-title',requirements:undefined});
 const mock=await installApiMocks(page,{jobs:jobsResponse([a,b])});await page.goto('/#perfil');const profile=page.getByRole('region',{name:'Mi perfil / CV'});
 await profile.getByRole('checkbox',{name:'AI Engineering',exact:true}).check();
 await profile.getByLabel('Orquestación multiagente',{exact:true}).selectOption('known');await profile.getByLabel('Evaluación de modelos',{exact:true}).selectOption('missing');
 await profile.getByRole('button',{name:'Confirmar perfil para esta sesión'}).click();const plan=page.getByRole('region',{name:'Plan de aprendizaje según tu CV'});
 await expect(plan).toContainText('2 ofertas únicas · 1 con requisitos publicados · 1 con habilidades reconocidas.');await expect(plan.getByRole('heading',{name:'Evaluación de modelos · Carencia confirmada'})).toBeVisible();await expect(plan.getByRole('heading',{name:'Ingeniería de prompts · Por revisar (no declarada)'})).toBeVisible();await expect(plan.getByRole('heading',{name:'Orquestación multiagente · Declarada'})).toBeVisible();
 await plan.getByLabel('Objetivo de aprendizaje (opcional)').selectOption('ai-cost-optimization');await expect(plan).toContainText('sin gasto real');expect(mock.profileActions).toEqual([]);expect(mock.externalRequests).toEqual([]);
});
