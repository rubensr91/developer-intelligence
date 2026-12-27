import AxeBuilder from '@axe-core/playwright';
import { expect,test } from '@playwright/test';
import type { AgentFeed,AgentRow } from '../src/agent-console.component';
import { projectAgentAttention } from '../../api/src/delivery/agent-attention';
import { sessionStorageKey } from '../src/session-budget';
import { storageKey as taskStorageKey } from '../src/task-usage';
import { CHECKED_AT,installApiMocks } from './support/api-mocks';

const source={instanceId:'INSTANCE-DEMO',adapter:'opencode',version:'2.6.6',mode:'external' as const,status:'observed' as const,observedAt:CHECKED_AT};
const money={knownSubtotal:'0.9',knownObservations:1,missingObservations:1};
const absent={knownSubtotal:null,knownObservations:0,missingObservations:2};
const usage=(id:string,n:number)=>({id,tokens:{knownSubtotal:n,knownObservations:1,missingObservations:1},
  estimatedCostUsd:money,listPriceUsd:money,balanceChargeUsd:absent,allowanceConsumptionUsd:money});
const row:AgentRow&{state:'active'|'stopped'}={instanceId:source.instanceId,sessionId:'SESSION-ONE',agentId:'AGENT-ONE',adapter:source.adapter,adapterVersion:source.version,mode:source.mode,
  binding:{projectId:'PROJECT-DEMO',taskId:'TASK-DEMO',runId:'RUN-DEMO',attempt:1,roleId:'ROLE-DEV'},model:'fixture-model',
  startedAt:CHECKED_AT,heartbeatAt:CHECKED_AT,lastActivityAt:CHECKED_AT,effectiveState:'active',state:'active',revision:1,usage:[usage('native',100),usage('go',60)],
  events:[{revision:1,at:CHECKED_AT,state:'active',kind:'registered',referenceId:null}],readOnly:true};
const other={...row,sessionId:'SESSION-TWO',agentId:'AGENT-TWO'};
function feed(sessions:AgentRow[]=[row,other],sources:AgentFeed['sources']=[source],checkedAt=CHECKED_AT,status:AgentFeed['status']='ok'):AgentFeed {
  const base={schemaVersion:1 as const,readOnly:true as const,checkedAt,status,sources,sessions};
  return {...base,attention:projectAgentAttention(base)};
}
const savedTask=JSON.stringify({schemaVersion:1,entries:[{adapterId:'opencode',adapterVersion:1,taskId:'a'.repeat(64),streamId:'native',dimension:'totalTokens',limit:1}]});

test('configured session budget queue reacts to same-tab save/remove/clear, reload and unknown observation without upload',async({page},info)=>{
  let stage:'current'|'stale'|'fixture'|'unknown'|'transport'='current';
  await page.addInitScript(({key,raw})=>localStorage.setItem(key,raw),{key:taskStorageKey,raw:savedTask});
  const mock=await installApiMocks(page,{agents:()=>{
    if(stage==='transport')return {httpStatus:503};
    if(stage==='stale')return feed([{...row,state:'stopped',effectiveState:'stopped',events:[{revision:1,at:CHECKED_AT,state:'stopped',kind:'registered',referenceId:null}]}],
      [{...source,status:'stale'}],new Date(Date.parse(CHECKED_AT)+120001).toISOString(),'unavailable');
    if(stage==='unknown')return feed([{...row,effectiveState:'unknown'}],[{...source,status:'unknown'}],CHECKED_AT,'unavailable');
    if(stage==='fixture')return feed([{...row,mode:'fixture'}],[{...source,mode:'fixture'}]);
    return feed();
  }});
  const mutations:string[]=[];page.on('request',request=>{if(request.url().includes('/api/')&&request.method()!=='GET')mutations.push(request.method());});
  await page.setViewportSize({width:320,height:844});await page.goto('/#agentes');
  const queue=page.getByRole('region',{name:'Presupuestos locales de sesión · externos'});
  await expect(queue).toHaveCount(0);
  await page.getByRole('button',{name:'Detalle de AGENT-ONE'}).click();
  const inspector=page.getByRole('region',{name:'Presupuesto de sesión'});
  const stream=inspector.getByLabel('Stream de sesión'),dimension=inspector.getByLabel('Dimensión de sesión'),limit=inspector.getByLabel('Límite de sesión');
  const save=inspector.getByRole('button',{name:'Guardar presupuesto de sesión'});
  await stream.selectOption('native');await dimension.selectOption('totalTokens');await limit.fill('100');await save.click();
  await expect(queue.getByText('Subtotal alcanzó o superó el 100 % del límite')).toBeVisible();
  await expect(queue.getByText('Subtotal observado: 100 tokens')).toBeVisible();
  await expect(queue.getByText('Subtotal parcial: cota inferior observada.')).toBeVisible();
  await expect(queue.getByText('AGENT-ONE',{exact:true})).toBeVisible();await expect(queue.getByText('AGENT-TWO',{exact:true})).toHaveCount(0);
  await stream.selectOption('go');await dimension.selectOption('totalTokens');await limit.fill('100');await save.click();
  await expect(queue.getByText('Umbral de sesión indeterminado')).toBeVisible();
  await expect(queue.getByText('Subtotal parcial por debajo del umbral; faltan observaciones.')).toBeVisible();
  await stream.selectOption('native');await dimension.selectOption('listPrice');await limit.fill('1000000');
  await expect(inspector.getByText('Equivale a 1 USD.',{exact:true})).toBeVisible();
  await limit.fill('1');await expect(inspector.getByText('Equivale a 0.000001 USD.',{exact:true})).toBeVisible();
  await limit.fill('1000000');await save.click();
  await expect(queue.getByText('Límite local: 1 USD',{exact:true})).toBeVisible();
  await expect(limit).toHaveValue('1000000');
  await expect(queue.getByText('Subtotal alcanzó el 90 % del límite')).toBeVisible();
  await expect(queue.getByText('Subtotal observado: 0.9 USD')).toBeVisible();
  await expect(queue.getByText('opencode 2.6.6 · native · Precio de lista USD')).toBeVisible();
  await expect(queue.getByRole('listitem')).toHaveCount(3);
  await expect(queue.getByRole('button')).toHaveCount(0);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  const audit=await new AxeBuilder({page}).include('app-agent-budget-attention').withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa']).analyze();
  expect(audit.violations).toEqual([]);
  await queue.screenshot({path:info.outputPath('dashboard-session-budget-attention-configured-mobile.png'),animations:'disabled'});
  await page.setViewportSize({width:1280,height:900});
  await expect(queue.getByText('Límite local: 1 USD',{exact:true})).toBeVisible();
  await queue.screenshot({path:info.outputPath('dashboard-session-budget-attention-configured-desktop.png'),animations:'disabled'});
  await page.setViewportSize({width:320,height:844});
  const stored=await page.evaluate(k=>localStorage.getItem(k),sessionStorageKey);
  await page.reload();await expect(queue.getByRole('listitem')).toHaveCount(3);
  const refresh=page.getByRole('button',{name:'Actualizar ahora'});
  stage='stale';await refresh.click();await expect(queue.getByText('Umbral de sesión indeterminado')).toHaveCount(3);
  await expect(queue.getByText(/Subtotal observado:/)).toHaveCount(0);
  stage='fixture';await refresh.click();await expect(queue.getByText('Sin observación externa actual de esta sesión; no confirma resolución.')).toHaveCount(3);
  await expect(queue.getByText(/Subtotal observado:/)).toHaveCount(0);
  stage='unknown';await refresh.click();await expect(queue.getByText('Umbral de sesión indeterminado')).toHaveCount(3);
  stage='transport';await refresh.click();await expect(queue.getByText('Umbral de sesión indeterminado')).toHaveCount(3);
  await expect(queue.getByText(/Subtotal observado:/)).toHaveCount(0);
  expect(await page.evaluate(k=>localStorage.getItem(k),sessionStorageKey)).toBe(stored);
  stage='current';await refresh.click();await expect(queue.getByText('Subtotal alcanzó el 90 % del límite')).toBeVisible();
  await page.getByRole('button',{name:'Detalle de AGENT-ONE'}).click();
  await stream.selectOption('go');await dimension.selectOption('totalTokens');await inspector.getByRole('button',{name:'Quitar presupuesto de sesión'}).click();
  await expect(queue.getByRole('listitem')).toHaveCount(2);
  await inspector.getByRole('button',{name:'Borrar todos los presupuestos de sesión'}).click();
  await expect(queue).toHaveCount(0);
  expect(await page.evaluate(k=>localStorage.getItem(k),sessionStorageKey)).toBeNull();
  expect(await page.evaluate(k=>localStorage.getItem(k),taskStorageKey)).toBe(savedTask);
  expect(mutations).toEqual([]);expect(mock.externalRequests).toEqual([]);expect(mock.unexpectedApiRequests).toEqual([]);
});

test('malformed browser budget preferences stay unavailable until explicit clear, never zero or a healthy threshold',async({page})=>{
  const raw='{"schemaVersion":1,"entries":[{"limit":0}]}';
  await page.addInitScript(({key,raw})=>localStorage.setItem(key,raw),{key:sessionStorageKey,raw});
  await installApiMocks(page,{agents:feed()});await page.goto('/#agentes');
  const queue=page.getByRole('region',{name:'Presupuestos locales de sesión · externos'});
  await expect(queue.getByText('Preferencias locales no disponibles; no hay evaluación de presupuesto.')).toBeVisible();
  await page.getByRole('button',{name:'Detalle de AGENT-ONE'}).click();
  const inspector=page.getByRole('region',{name:'Presupuesto de sesión'});
  await inspector.getByLabel('Stream de sesión').selectOption('native');await inspector.getByLabel('Dimensión de sesión').selectOption('totalTokens');
  await inspector.getByLabel('Límite de sesión').fill('100');await inspector.getByRole('button',{name:'Guardar presupuesto de sesión'}).click();
  expect(await page.evaluate(k=>localStorage.getItem(k),sessionStorageKey)).toBe(raw);
  await expect(queue.getByText('Preferencias locales no disponibles; no hay evaluación de presupuesto.')).toBeVisible();
  await inspector.getByRole('button',{name:'Borrar todos los presupuestos de sesión'}).click();
  await expect(queue).toHaveCount(0);
  expect(await page.evaluate(k=>localStorage.getItem(k),sessionStorageKey)).toBeNull();
});


test('legacy OpenCode subtotal saved budget appears indeterminate with no threshold value or control',async({page})=>{
  const legacy={...row,usage:[{...usage('opencode-input-output',50000),tokens:{knownSubtotal:50000,knownObservations:1,missingObservations:0}}]};
  const saved=JSON.stringify({schemaVersion:1,entries:['totalTokens','listPrice'].map(dimension=>({mode:'external',instanceId:legacy.instanceId,
    sessionId:legacy.sessionId,adapter:legacy.adapter,adapterVersion:legacy.adapterVersion,streamId:'opencode-input-output',dimension,limit:1}))});
  await page.addInitScript(({key,raw})=>localStorage.setItem(key,raw),{key:sessionStorageKey,raw:saved});
  const mock=await installApiMocks(page,{agents:feed([legacy])});await page.goto('/#agentes');
  const queue=page.getByRole('region',{name:'Presupuestos locales de sesión · externos'});
  await expect(queue.getByText('Umbral de sesión indeterminado')).toHaveCount(2);
  await expect(queue.getByText('Subtotal OpenCode input + salida visible sin total normalizado verificado; consumo no evaluado.')).toHaveCount(2);
  await expect(queue.getByText(/Subtotal observado:|alcanzó el|alcanzó o superó/)).toHaveCount(0);
  await expect(queue.getByRole('button')).toHaveCount(0);
  await page.getByRole('button',{name:'Detalle de AGENT-ONE'}).click();
  const inspector=page.getByRole('region',{name:'Presupuesto de sesión'});
  await inspector.getByLabel('Stream de sesión').selectOption('opencode-input-output');
  await expect(inspector.getByLabel('Dimensión de sesión')).toBeDisabled();
  await expect(inspector.getByRole('status',{name:'Presupuesto de subtotal no acreditado'})).toContainText('Umbral indeterminado');
  expect(await page.evaluate(k=>localStorage.getItem(k),sessionStorageKey)).toBe(saved);
  expect(mock.unexpectedApiRequests).toEqual([]);expect(mock.externalRequests).toEqual([]);
});
