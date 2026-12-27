import { expect,test } from '@playwright/test';
import type { AgentFeed,AgentRow } from '../src/agent-console.component';
import { storageKey } from '../src/task-usage';
import { parseSessionBudgets,sessionBudgetKey,sessionSelection,sessionStorageKey,sessionThreshold,sessionUsageState,updateSessionBudget } from '../src/session-budget';
import { CHECKED_AT,installApiMocks } from './support/api-mocks';

const source={instanceId:'INSTANCE-DEMO',adapter:'opencode',version:'1',mode:'external' as const,status:'observed' as const,observedAt:CHECKED_AT};
const money={knownSubtotal:'0.9',knownObservations:1,missingObservations:1};
const absent={knownSubtotal:null,knownObservations:0,missingObservations:2};
const usage=(id:string,n:number)=>({id,tokens:{knownSubtotal:n,knownObservations:1,missingObservations:1},
  estimatedCostUsd:money,listPriceUsd:money,balanceChargeUsd:absent,allowanceConsumptionUsd:money});
const row:AgentRow={instanceId:source.instanceId,sessionId:'SESSION-ONE',agentId:'AGENT-ONE',adapter:source.adapter,adapterVersion:source.version,mode:source.mode,
  binding:{projectId:'PROJECT-DEMO',taskId:'TASK-DEMO',runId:'RUN-DEMO',attempt:1,roleId:'ROLE-QA'},model:'fixture-model',
  startedAt:CHECKED_AT,heartbeatAt:CHECKED_AT,lastActivityAt:CHECKED_AT,effectiveState:'active',usage:[usage('native',100),usage('go',60)],
  events:[{revision:1,at:CHECKED_AT,state:'active',kind:'milestone',referenceId:'REF-DEMO'}],readOnly:true};
const other:AgentRow={...row,sessionId:'SESSION-TWO',agentId:'AGENT-TWO'};
const feed=(sessions=[row,other],sources:AgentFeed['sources']=[source],checkedAt=CHECKED_AT):AgentFeed=>({schemaVersion:1,checkedAt,status:'ok',sources,sessions,readOnly:true});

test('session limits compare explicit streams and money dimensions without task storage or other session attribution',async({page},info)=>{
  const raw=JSON.stringify({schemaVersion:1,entries:[{adapterId:'opencode',adapterVersion:1,taskId:'a'.repeat(64),streamId:'native',dimension:'totalTokens',limit:1}]});
  await page.addInitScript(({key,raw})=>localStorage.setItem(key,raw),{key:storageKey,raw});
  const mock=await installApiMocks(page,{agents:feed()});
  await page.goto('/#agentes');await page.getByRole('button',{name:'Detalle de AGENT-ONE'}).click();
  const panel=page.getByRole('region',{name:'Presupuesto de sesión'});
  const stream=panel.getByLabel('Stream de sesión'),dimension=panel.getByLabel('Dimensión de sesión'),limit=panel.getByLabel('Límite de sesión');
  await stream.selectOption('native');await dimension.selectOption('totalTokens');
  await expect(panel.getByText('Presupuesto de sesión sin configurar.')).toBeVisible();
  await limit.fill('100');await panel.getByRole('button',{name:'Guardar presupuesto de sesión'}).click();
  const threshold=panel.getByRole('status',{name:'Umbral observado de sesión'});
  await expect(threshold).toContainText('alcanzó o superó el 100 %');
  await page.screenshot({path:info.outputPath('session-budget-configured.png'),fullPage:true,animations:'disabled'});
  await stream.selectOption('go');await dimension.selectOption('totalTokens');
  await expect(panel.getByText('Presupuesto de sesión sin configurar.')).toBeVisible();
  await limit.fill('100');await panel.getByRole('button',{name:'Guardar presupuesto de sesión'}).click();
  await expect(threshold).toContainText('faltan observaciones');
  await dimension.selectOption('listPrice');await limit.fill('1000000');await panel.getByRole('button',{name:'Guardar presupuesto de sesión'}).click();
  await expect(threshold).toContainText('alcanzó el 90 %');
  await limit.fill('1e3');await expect(panel.getByRole('button',{name:'Guardar presupuesto de sesión'})).toBeDisabled();
  await page.getByRole('button',{name:'Detalle de AGENT-TWO'}).click();
  await expect(page.getByRole('complementary',{name:'AGENT-TWO'})).toBeVisible();
  await expect(stream).toHaveValue('');await expect(dimension).toBeDisabled();
  await stream.selectOption('native');await expect(dimension).toBeEnabled();await dimension.selectOption('totalTokens');
  await expect(panel.getByText('Presupuesto de sesión sin configurar.')).toBeVisible();
  await page.reload();await page.getByRole('button',{name:'Detalle de AGENT-ONE'}).click();
  await stream.selectOption('native');await dimension.selectOption('totalTokens');await expect(limit).toHaveValue('100');
  await panel.getByRole('button',{name:'Quitar presupuesto de sesión'}).click();
  await expect(panel.getByText('Presupuesto de sesión sin configurar.')).toBeVisible();
  await panel.getByRole('button',{name:'Borrar todos los presupuestos de sesión'}).click();
  expect(await page.evaluate(k=>localStorage.getItem(k),sessionStorageKey)).toBeNull();
  expect(await page.evaluate(k=>localStorage.getItem(k),storageKey)).toBe(raw);
  expect(mock.unexpectedApiRequests).toEqual([]);expect(mock.externalRequests).toEqual([]);
});

test('stale and unknown session observations suppress alerts; fixture is never persisted and invalid storage can be reset',async({page})=>{
  let stage:'current'|'stale'|'unknown'|'fixture'|'no-usage'='current';
  await page.addInitScript(k=>localStorage.setItem(k,'{"schemaVersion":1,"entries":[{"limit":0}]}'),sessionStorageKey);
  await installApiMocks(page,{agents:()=>{
    if(stage==='fixture')return feed([{...row,mode:'fixture'}],[{...source,mode:'fixture'}]);
    if(stage==='stale')return feed([{...row,effectiveState:'stopped'}],[{...source,status:'stale'}],new Date(Date.parse(CHECKED_AT)+120001).toISOString());
    if(stage==='unknown')return feed([{...row,effectiveState:'unknown'}],[{...source,status:'unknown'}]);
    if(stage==='no-usage')return feed([{...row,usage:null}]);
    return feed([row]);
  }});
  await page.setViewportSize({width:390,height:844});await page.goto('/#agentes');await page.getByRole('button',{name:'Detalle de AGENT-ONE'}).click();
  const panel=page.getByRole('region',{name:'Presupuesto de sesión'}),state=panel.getByRole('status',{name:'Estado del presupuesto de sesión'});
  await expect(panel.getByRole('alert')).toHaveText('Presupuestos de sesión locales no disponibles o inválidos.');
  await panel.getByRole('button',{name:'Borrar todos los presupuestos de sesión'}).click();
  const stream=panel.getByLabel('Stream de sesión');await stream.focus();await expect(stream).toBeFocused();
  await page.keyboard.press('ArrowDown');await page.keyboard.press('Enter');await stream.selectOption('native');
  await panel.getByLabel('Dimensión de sesión').selectOption('totalTokens');
  await panel.getByLabel('Límite de sesión').fill('100');await panel.getByRole('button',{name:'Guardar presupuesto de sesión'}).click();
  await expect(panel.getByRole('status',{name:'Umbral observado de sesión'})).toContainText('100 %');
  const stored=await page.evaluate(k=>localStorage.getItem(k),sessionStorageKey);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  const refresh=page.getByRole('button',{name:'Actualizar ahora'});
  stage='stale';await refresh.click();await expect(state).toContainText('caducada');await expect(stream).toHaveCount(0);
  await expect(panel.getByRole('status',{name:'Umbral observado de sesión'})).toHaveCount(0);
  stage='unknown';await refresh.click();await expect(state).toContainText('desconocida');await expect(stream).toHaveCount(0);
  stage='fixture';await refresh.click();await expect(state).toContainText('Simulación');await expect(panel.getByRole('button')).toHaveCount(0);
  expect(await page.evaluate(k=>localStorage.getItem(k),sessionStorageKey)).toBe(stored);
  stage='no-usage';await refresh.click();await expect(state).toContainText('no observado');
  stage='current';await refresh.click();await expect(stream).toHaveValue('');
  await expect(panel.getByRole('status',{name:'Umbral observado de sesión'})).toHaveCount(0);
});


test('pure session budget selection and threshold invariants',()=>{
  const native=row.usage![0],key=sessionSelection(row,native,'listPrice')!;
  expect(sessionThreshold(native,'listPrice',1000000).status).toBe('observed-critical');
  expect(sessionThreshold(native,'listPrice',1000001).status).toBe('observed-warning');
  expect(sessionThreshold(row.usage![1],'totalTokens',100).reason).toBe('partial-below');
  expect(sessionThreshold(native,'balanceCharge',100).reason).toBe('no-value');
  const legacy={...native,id:'opencode-input-output'};
  expect(sessionThreshold(legacy,'totalTokens',1)).toEqual({status:'unknown',reason:'unverified-total'});
  expect(sessionSelection(row,legacy,'totalTokens')).toBeNull();
  expect(sessionUsageState(row,feed())).toBe('current');
  expect(sessionUsageState({...row,effectiveState:'stopped'},feed([row],[source],new Date(Date.parse(CHECKED_AT)+120001).toISOString()))).toBe('stale');
  // #193 retains omitted terminal observations with the terminal state and
  // possibly a still-recent heartbeat. Partial source coverage cannot prove
  // which terminal row was actually refreshed.
  const partial={...source,coverage:{selected:2,unavailable:1}};
  for(const effectiveState of ['stopped','failed'] as const){
    const terminal={...row,effectiveState};
    expect(sessionUsageState(terminal,feed([terminal],[partial]))).toBe('stale');
  }
  expect(sessionUsageState(row,feed([row],[partial]))).toBe('current');
  expect(sessionUsageState(row,feed([row],[{...source,status:'unknown'}]))).toBe('unknown');
  expect(sessionUsageState({...row,heartbeatAt:new Date(Date.parse(CHECKED_AT)+1).toISOString()},feed())).toBe('unknown');
  expect(sessionSelection({...row,mode:'fixture'},native,'totalTokens')).toBeNull();
  const entry=updateSessionBudget([],key,100);
  expect(parseSessionBudgets(JSON.stringify({schemaVersion:1,entries:entry}))).toEqual(entry);
  expect(()=>parseSessionBudgets(JSON.stringify({schemaVersion:1,entries:[...entry,...entry]}))).toThrow();
  expect(()=>parseSessionBudgets(JSON.stringify({schemaVersion:1,entries:[{...entry[0],mode:'fixture'}]}))).toThrow();
  expect(sessionBudgetKey(key)).not.toBe(sessionBudgetKey(sessionSelection(other,native,'listPrice')!));
});

test('existing legacy OpenCode input-output subtotal preference cannot trigger a total budget or mislead the token label',async({page})=>{
  const legacy={...row,adapterVersion:'2.6.6',usage:[{...row.usage![0],id:'opencode-input-output'}]};
  const raw=JSON.stringify({schemaVersion:1,entries:[{mode:'external',instanceId:legacy.instanceId,sessionId:legacy.sessionId,adapter:legacy.adapter,
    adapterVersion:legacy.adapterVersion,streamId:'opencode-input-output',dimension:'totalTokens',limit:1}]});
  await page.addInitScript(({key,raw})=>localStorage.setItem(key,raw),{key:sessionStorageKey,raw});
  const mock=await installApiMocks(page,{agents:feed([legacy],[{...source,version:'2.6.6'}])});
  await page.goto('/#agentes');
  await expect(page.getByText('100 tokens · subtotal input + salida visible (no total)',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Detalle de AGENT-ONE'}).click();
  await expect(page.getByText('Subtotal input + salida visible (no total)',{exact:true})).toBeVisible();
  const panel=page.getByRole('region',{name:'Presupuesto de sesión'});
  await panel.getByLabel('Stream de sesión').selectOption('opencode-input-output');
  await expect(panel.getByLabel('Dimensión de sesión')).toBeDisabled();
  await expect(panel.getByRole('status',{name:'Presupuesto de subtotal no acreditado'})).toContainText('Umbral indeterminado');
  await expect(panel.getByRole('status',{name:'Umbral observado de sesión'})).toHaveCount(0);
  await expect(panel.getByRole('button',{name:'Guardar presupuesto de sesión'})).toHaveCount(0);
  expect(await page.evaluate(k=>localStorage.getItem(k),sessionStorageKey)).toBe(raw);
  expect(mock.unexpectedApiRequests).toEqual([]);expect(mock.externalRequests).toEqual([]);
});
