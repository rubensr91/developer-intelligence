import { expect,test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { CHECKED_AT,installApiMocks } from './support/api-mocks';
import type { AgentFeed } from '../src/agent-console.component';

const common={schemaVersion:1,readOnly:true,executionAuthorized:false,coverage:'last-record-only'};
const legacy={schemaVersion:1,observedAt:CHECKED_AT,operation:'output',status:'partial',selectedCount:1,
  omittedCount:null,sourceBytes:815,responseBytes:934,estimatedTokens:{before:204,after:150,method:'heuristic-utf8-bytes-div-4-v1'},
  observedTokens:null,executionAuthorized:false};
const observation={...legacy,schemaVersion:2,outputPayload:{structuredBytes:0,compactedBytes:600},computeCache:'not-applicable'};
function feed(value:unknown,native?:unknown,evaluation?:unknown):AgentFeed {
  return {schemaVersion:1,checkedAt:CHECKED_AT,status:'not-configured',sources:[],sessions:[],readOnly:true,contextGatewayObservation:value,nativeTapObservation:native,linkedEvaluation:evaluation};
}
test('compactador shows actual response growth even with a smaller estimated payload; stale hides it',async({page})=>{
  const mock=await installApiMocks(page,{agents:(_url,n)=>feed(n===1?{...common,status:'observed',observation}:{...common,status:'stale',observation:null})});
  await page.goto('/#agentes');
  const panel=page.getByRole('region',{name:'Observación del compactador'});
  await expect(panel.getByText('Última respuesta observada')).toBeVisible();
  await expect(panel.getByText('Salida compactada · Parcial',{exact:false})).toBeVisible();
  await expect(panel.getByText('815 B',{exact:true})).toBeVisible();
  await expect(panel.getByText('934 B',{exact:true})).toBeVisible();
  await expect(panel.getByText('119 B más de respuesta',{exact:true})).toBeVisible();
  await expect(panel.getByText('204 → 150',{exact:true})).toBeVisible();
  await expect(panel.getByRole('article',{name:'Consumo y coste reales'}).getByText('No observado',{exact:true})).toBeVisible();
  await panel.getByText('Detalle de la observación y cobertura').click();
  await expect(panel.getByText('Desconocido',{exact:true})).toBeVisible();
  await expect(panel.getByText('No observados',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Actualizar ahora',exact:true}).click();
  await expect(panel.getByText('Última observación caducada')).toBeVisible();
  await expect(panel.getByText('934 B',{exact:true})).toHaveCount(0);
  expect(mock.unexpectedApiRequests).toEqual([]);expect(mock.externalRequests).toEqual([]);
});
test('legacy observation does not fabricate a comparison or cache evidence',async({page})=>{
  await installApiMocks(page,{agents:feed({...common,status:'observed',observation:legacy})});
  await page.goto('/#agentes'); const panel=page.getByRole('region',{name:'Observación del compactador'});
  await expect(panel.getByText('Respuesta serializada; no hay desglose comparable de salida.')).toBeVisible();
  await panel.getByText('Detalle de la observación y cobertura').click();
  await expect(panel.getByText('No registrado en esta versión')).toBeVisible();
  await expect(panel.getByText('119 B más de respuesta')).toHaveCount(0);
});
test('malformed or extra metadata is never shown as an observation',async({page})=>{
  await installApiMocks(page,{agents:feed({...common,status:'observed',observation:{...observation,privateText:'UNTRUSTED-FIXTURE',observedTokens:99}})});
  await page.goto('/#agentes');
  const panel=page.getByRole('region',{name:'Observación del compactador'});
  await expect(panel.getByText('Observación no disponible')).toBeVisible();
  await expect(panel.getByText('UNTRUSTED-FIXTURE')).toHaveCount(0);
  await expect(panel.getByText('934 B',{exact:true})).toHaveCount(0);
});
test('fresh cache evidence is visible in the agent centre on a narrow screen',async({page})=>{
  await page.setViewportSize({width:320,height:680});
  const mock=await installApiMocks(page,{agents:feed({...common,status:'observed',observation:{...observation,operation:'skeleton',status:'ok',omittedCount:0,estimatedTokens:null,outputPayload:null,computeCache:'hit'}})});
  await page.goto('/#agentes');
  const panel=page.getByRole('region',{name:'Observación del compactador'});
  await expect(panel.getByText('Esqueleto · Completa',{exact:false})).toBeVisible();
  await expect(panel.getByText('Caché AST: Acierto de cómputo',{exact:true})).toBeVisible();
  await panel.getByText('Detalle de la observación y cobertura').click();
  await expect(panel.getByText('Acierto de cómputo',{exact:true})).toBeVisible();
  expect(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  const audit=await new AxeBuilder({page}).include('app-agent-context-observation').withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa']).analyze();
  expect(audit.violations).toHaveLength(0);
  expect(mock.unexpectedApiRequests).toEqual([]);expect(mock.externalRequests).toEqual([]);
});

const native={schemaVersion:1,observedAt:CHECKED_AT,source:'native-tap-summary',trust:'caller-supplied-unverified',
  status:'reported-fail',reason:null,sourceBytes:2149,responseBytes:1780,summary:{total:2,passed:0,failed:2},
  observedTokens:null,actualCost:null,taskAcceptance:null,processExitCode:null,executionAuthorized:false};
test('real-source shapes distinguish native TAP from unrelated Gateway and hide stale evidence',async({page})=>{
  const mock=await installApiMocks(page,{agents:(_url,n)=>feed({...common,status:'observed',observation},
    n===1?{...common,status:'observed',observation:native}:{...common,status:'stale',observation:null})});
  await page.setViewportSize({width:320,height:680}); await page.goto('/#agentes');
  const panel=page.getByRole('region',{name:'Observación del compactador'});
  const section=panel.getByRole('region',{name:'Evidencia del extractor nativo'});
  await expect(section.getByText('Última salida TAP observada')).toBeVisible();
  await expect(section.getByText('Pruebas reportadas fallidas',{exact:false})).toBeVisible();
  await expect(section.getByText('2149 B → 1780 B',{exact:true})).toBeVisible();
  await expect(section.getByText('0/2',{exact:true})).toBeVisible();
  await expect(section.getByText('Sin código de salida observado ni aceptación de tarea.',{exact:false})).toBeVisible();
  await expect(section.getByText('No comparable con la última respuesta Gateway',{exact:false})).toBeVisible();
  expect(await section.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  const audit=await new AxeBuilder({page}).include('app-agent-context-observation').withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa']).analyze();
  expect(audit.violations).toHaveLength(0);
  await page.getByRole('button',{name:'Actualizar ahora',exact:true}).click();
  await expect(section.getByText('Observación TAP caducada')).toBeVisible();
  await expect(section.getByText('2149 B → 1780 B',{exact:true})).toHaveCount(0);
  await expect(panel.getByText('934 B',{exact:true})).toBeVisible();
  expect(mock.unexpectedApiRequests).toEqual([]);expect(mock.externalRequests).toEqual([]);
});
test('native TAP refusal never reports bytes or acceptance; extra data is rejected',async({page})=>{
  const unavailable={...native,status:'unavailable',reason:'unsupported-tap',summary:null,sourceBytes:null};
  await installApiMocks(page,{agents:(_url,n)=>feed({...common,status:'missing',observation:null},
    n===1?{...common,status:'observed',observation:unavailable}:{...common,status:'observed',observation:{...native,taskAcceptance:true,privateText:'UNTRUSTED-NATIVE'}})});
  await page.goto('/#agentes');
  const section=page.getByRole('region',{name:'Evidencia del extractor nativo'});
  await expect(section.getByText('Formato TAP no admitido. Sin cifras comparables.')).toBeVisible();
  await expect(section.getByRole('article')).toHaveCount(0);
  await page.getByRole('button',{name:'Actualizar ahora',exact:true}).click();
  await expect(section.getByText('Evidencia TAP no disponible')).toBeVisible();
  await expect(section.getByText('UNTRUSTED-NATIVE')).toHaveCount(0);
});

const evaluation={schemaVersion:1,observedAt:CHECKED_AT,source:'linked-gateway-evaluation',trust:'caller-declared-unverified',
  mode:'gateway-used',status:'observed-only',pairs:1,qualityRegression:false,
  baseline:{attempts:2,nonCompleted:1,accepted:1,linkedPartialAttempts:1,representation:{totalBytes:550,catalogBytes:100,initializationBytes:20,toolCalls:2,rereads:1,toolFailures:0}},
  candidate:{attempts:2,nonCompleted:1,accepted:1,linkedPartialAttempts:0,representation:{totalBytes:590,catalogBytes:200,initializationBytes:40,toolCalls:4,rereads:2,toolFailures:1}},
  observedTokens:null,actualCost:null,independentAcceptanceVerified:false,executionAuthorized:false};
test('linked comparison includes overhead and failed attempts; stale evidence hides totals',async({page})=>{
  const mock=await installApiMocks(page,{agents:(_url,n)=>feed({...common,status:'missing',observation:null},undefined,
    n===1?{...common,status:'observed',observation:evaluation}:{...common,status:'stale',observation:null})});
  await page.setViewportSize({width:320,height:680}); await page.goto('/#agentes');
  const panel=page.getByRole('region',{name:'Evaluación vinculada del compactador'});
  await expect(panel.getByText('Evaluación declarada · no verificada')).toBeVisible();
  await expect(panel.getByRole('article',{name:'Base nativa'}).getByText('550 B',{exact:true})).toBeVisible();
  await expect(panel.getByRole('article',{name:'Candidato Gateway'}).getByText('590 B/tarea aceptada',{exact:false})).toBeVisible();
  await expect(panel.getByText('Catálogo 200 B · inicio 40 B')).toBeVisible();
  await expect(panel.getByText('4 llamadas · 2 relecturas · 1 fallos de herramienta')).toBeVisible();
  await expect(panel.getByText('1/2 intentos con vínculo de métricas parcial')).toBeVisible();
  await expect(panel.getByText('Tokens y coste reales no observados',{exact:false})).toBeVisible();
  expect(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  const audit=await new AxeBuilder({page}).include('app-agent-context-observation').withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa']).analyze();
  expect(audit.violations).toHaveLength(0);
  await page.getByRole('button',{name:'Actualizar ahora',exact:true}).click();
  await expect(panel.getByText('Evaluación caducada')).toBeVisible();
  await expect(panel.getByRole('article')).toHaveCount(0);
  expect(mock.unexpectedApiRequests).toEqual([]);expect(mock.externalRequests).toEqual([]);
});
test('incomparable or invalid evaluation cannot show any numeric result',async({page})=>{
  const invalid={...evaluation,observedTokens:42,privateText:'UNTRUSTED-EVAL'};
  const blocked={...evaluation,status:'not-comparable',baseline:null,candidate:null,qualityRegression:null};
  await installApiMocks(page,{agents:(_url,n)=>feed({...common,status:'missing',observation:null},undefined,
    {...common,status:'observed',observation:n===1?blocked:invalid})});
  await page.goto('/#agentes');const panel=page.getByRole('region',{name:'Evaluación vinculada del compactador'});
  await expect(panel.getByText('Evaluación no comparable')).toBeVisible();
  await expect(panel.getByRole('article')).toHaveCount(0);
  await page.getByRole('button',{name:'Actualizar ahora',exact:true}).click();
  await expect(panel.getByText('Evaluación vinculada no disponible')).toBeVisible();
  await expect(panel.getByText('UNTRUSTED-EVAL')).toHaveCount(0);
});
