import { expect,test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { CHECKED_AT,installApiMocks } from './support/api-mocks';
import type { AgentFeed } from '../src/agent-console.component';

const common={schemaVersion:1,readOnly:true,executionAuthorized:false,coverage:'last-record-only'};
const legacy={schemaVersion:1,observedAt:CHECKED_AT,operation:'output',status:'partial',selectedCount:1,
  omittedCount:null,sourceBytes:815,responseBytes:934,estimatedTokens:{before:204,after:150,method:'heuristic-utf8-bytes-div-4-v1'},
  observedTokens:null,executionAuthorized:false};
const observation={...legacy,schemaVersion:2,outputPayload:{structuredBytes:0,compactedBytes:600},computeCache:'not-applicable'};
function feed(value:unknown):AgentFeed {
  return {schemaVersion:1,checkedAt:CHECKED_AT,status:'not-configured',sources:[],sessions:[],readOnly:true,contextGatewayObservation:value};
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
