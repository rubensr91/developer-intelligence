import { expect,test } from '@playwright/test';
import type { AgentFeed,AgentRow } from '../src/agent-console.component';
import { sessionCacheState,validSessionCache } from '../src/session-cache';
import { cacheReadShare } from '../../api/src/delivery/cache-efficiency-math';
import { CHECKED_AT,installApiMocks } from './support/api-mocks';

const source={instanceId:'INSTANCE-DEMO',adapter:'opencode',version:'1',mode:'external' as const,status:'observed' as const,observedAt:CHECKED_AT};
const m=(n:number|null)=>({knownSubtotal:n,observedValue:n,knownObservations:n===null?0:1,missingObservations:n===null?1:0});
const usage=(uncached:number|null,read:number,write:number)=>({observations:1,tokens:{uncachedInput:m(uncached),cacheRead:m(read),cacheWrite:m(write),
  outputIncludingReasoning:m(40),reasoningIncludedInOutput:m(10)}});
const absent={knownSubtotal:null,knownObservations:0,missingObservations:1};
const stream=(id:string)=>({id,tokens:{knownSubtotal:165,knownObservations:1,missingObservations:0},estimatedCostUsd:absent,listPriceUsd:absent,balanceChargeUsd:absent,allowanceConsumptionUsd:absent});
const native={kind:'actor-bound-usage-v1' as const,asOf:CHECKED_AT,aggregate:usage(100,20,5),models:[{model:'fixture/model',usage:usage(100,20,5)}],omittedModels:0};
const partial={...native,aggregate:usage(null,20,5),models:[]};
const row:AgentRow={instanceId:source.instanceId,sessionId:'SESSION-ONE',agentId:'AGENT-ONE',adapter:source.adapter,adapterVersion:source.version,mode:source.mode,
  binding:{projectId:'PROJECT-DEMO',taskId:'TASK-DEMO',runId:'RUN-DEMO',attempt:1,roleId:'ROLE-QA'},model:'fixture/model',
  startedAt:CHECKED_AT,heartbeatAt:CHECKED_AT,lastActivityAt:CHECKED_AT,effectiveState:'active',usage:[{...stream('native'),cacheBreakdown:native},{...stream('go'),cacheBreakdown:partial},stream('opencode-input-output')],
  events:[{revision:1,at:CHECKED_AT,state:'active',kind:'milestone',referenceId:'REF-DEMO'}],readOnly:true};
const other:AgentRow={...row,sessionId:'SESSION-TWO',agentId:'AGENT-TWO',usage:[stream('opencode-input-output')]};
const feed=(sessions=[row,other],sources:AgentFeed['sources']=[source],checkedAt=CHECKED_AT):AgentFeed=>({schemaVersion:1,checkedAt,status:'ok',sources,sessions,readOnly:true});

test('explicit stream and model show exact token-weighted share, partial fields, then direct IDE unknown without cross-session reuse',async({page},info)=>{
  const mock=await installApiMocks(page,{agents:feed()});
  await page.goto('/#agentes');await page.getByRole('button',{name:'Detalle de AGENT-ONE'}).click();
  const panel=page.getByRole('region',{name:'Eficiencia de caché observada'});
  const selectedStream=panel.getByLabel('Stream de caché'),model=panel.getByLabel('Modelo observado en el stream');
  const ratio=panel.getByRole('status',{name:'Proporción observada de lectura de caché'});
  await expect(model).toBeDisabled();await selectedStream.selectOption('native');await expect(model).toBeEnabled();
  await model.selectOption('aggregate');await expect(ratio).toContainText('16,00 % · 20 de 125 tokens');
  await expect(panel.getByText('Razonamiento (incluido en salida)')).toBeVisible();
  await expect(panel.getByText('10 · 1 observadas, 0 sin datos')).toBeVisible();
  await page.screenshot({path:info.outputPath('dashboard-session-cache-efficiency.png'),fullPage:true,animations:'disabled'});
  await model.selectOption('model:fixture/model');await expect(ratio).toContainText('16,00 % · 20 de 125 tokens');
  await selectedStream.selectOption('go');await expect(model).toHaveValue('');await model.selectOption('aggregate');
  await expect(ratio).toContainText('faltan campos o filas de entrada');
  await expect(panel.getByText('Desconocido · 0 observadas, 1 sin datos')).toBeVisible();
  await selectedStream.selectOption('opencode-input-output');await expect(model).toBeDisabled();
  await expect(panel.getByRole('status',{name:'Estado de caché de sesión'})).toContainText('Desglose normalizado no observado');
  await expect(ratio).toHaveCount(0);
  await page.getByRole('button',{name:'Detalle de AGENT-TWO'}).click();
  await expect(page.getByRole('complementary',{name:'AGENT-TWO'})).toBeVisible();
  await expect(selectedStream).toHaveValue('');await expect(model).toBeDisabled();
  await selectedStream.selectOption('opencode-input-output');await expect(ratio).toHaveCount(0);
  expect(mock.unexpectedApiRequests).toEqual([]);expect(mock.externalRequests).toEqual([]);
});

test('stale normalized evidence cannot drive ratio while fresh session and fixture remain explicitly distinct',async({page})=>{
  const later=new Date(Date.parse(CHECKED_AT)+120001).toISOString();
  let stage:'current'|'stale'|'fixture'='current';
  await installApiMocks(page,{agents:()=>stage==='stale'?feed([{...row,heartbeatAt:later}],[{...source,observedAt:later}],later):
    stage==='fixture'?feed([{...row,mode:'fixture'}],[{...source,mode:'fixture'}]):feed([row])});
  await page.setViewportSize({width:390,height:844});await page.goto('/#agentes');await page.getByRole('button',{name:'Detalle de AGENT-ONE'}).click();
  const panel=page.getByRole('region',{name:'Eficiencia de caché observada'}),stream=panel.getByLabel('Stream de caché');
  await stream.focus();await expect(stream).toBeFocused();await page.keyboard.press('ArrowDown');await page.keyboard.press('Enter');await stream.selectOption('native');
  await panel.getByLabel('Modelo observado en el stream').selectOption('aggregate');
  await expect(panel.getByRole('status',{name:'Proporción observada de lectura de caché'})).toContainText('16,00 %');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  stage='stale';await page.getByRole('button',{name:'Actualizar ahora'}).click();
  await expect(panel.getByRole('status',{name:'Estado de caché de sesión'})).toContainText('caducada');
  await expect(panel.getByRole('status',{name:'Proporción observada de lectura de caché'})).toHaveCount(0);
  stage='fixture';await page.getByRole('button',{name:'Actualizar ahora'}).click();
  await expect(panel.getByRole('status',{name:'Estado de caché de sesión'})).toContainText('Simulación');
  await expect(stream).toHaveCount(0);
});

test('pure cache evidence validation and exact share preserve unknown and reject malformed fields',()=>{
  expect(validSessionCache(native)).toBe(true);
  expect(cacheReadShare(native.aggregate).ratio).toEqual({cacheReadTokens:'20',inputTokens:'125',basisPoints:1600});
  expect(cacheReadShare(partial.aggregate).ratio).toBeNull();
  expect(validSessionCache({...native,models:[...native.models,...native.models]})).toBe(false);
  expect(validSessionCache({...native,aggregate:{...native.aggregate,observations:2}})).toBe(false);
  expect(validSessionCache({...native,privatePrompt:'synthetic'})).toBe(false);
  expect(sessionCacheState(row,feed(),native)).toBe('current');
  expect(sessionCacheState(row,feed(),undefined)).toBe('no-breakdown');
  expect(sessionCacheState({...row,effectiveState:'stopped'},feed([row],[{...source,coverage:{selected:2,unavailable:1}}]),native)).toBe('stale');
});
