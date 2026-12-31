import AxeBuilder from '@axe-core/playwright';
import { expect,test } from '@playwright/test';
import { CHECKED_AT,installApiMocks } from './support/api-mocks';
import { storageKey } from '../src/task-usage';
import { sessionStorageKey } from '../src/session-budget';

const id='a'.repeat(64), other='b'.repeat(64);
const at=(ms=0)=>new Date(Date.parse(CHECKED_AT)+ms).toISOString();
const m=(n:number|null,partial=false)=>({knownSubtotal:n,observedValue:partial?null:n,knownObservations:n===null?0:1,missingObservations:partial?(n===null?2:1):0});
const stream=(id:string,n:number)=>({id,observations:2,tokens:{uncachedInput:m(n,true),outputIncludingReasoning:m(0,true),reasoningIncludedInOutput:m(0,true),cacheRead:m(0,true),cacheWrite:m(0,true),totalExcludingDoubleCount:m(n,true)},
  money:{currency:'USD',estimatedCost:m(0.7,true),listPrice:m(0.9,true),balanceCharge:m(null,true),allowanceConsumption:m(1,true)}});
const declaration={status:'absent',match:null,declarationPersisted:false,conflictAttempt:false,sourceInstanceVerified:false,bindingApplied:false,attribution:'none'};
const tasks=[{taskId:id,binding:'unlinked-task',usageCoverage:'partial',streams:[stream('native',100),stream('go',60)],declaration},
  {taskId:other,binding:'unlinked-task',usageCoverage:'partial',streams:[stream('native',50)],declaration}];
function feed(status='ok',checkedAt=at(),readAt:string|null=at(),cached=false){return {schemaVersion:1,checkedAt,readAt,cached,status,readOnly:true,executionAuthorized:false,ledgerEnforced:false,
  attribution:'source-task-only',crossStreamTotal:null,sourceFreshness:'not-observed',linkDeclarations:{status:'ok',sourceInstanceVerified:false,matchScope:'observation-digest-only',bindingApplied:false,attribution:'none'},
  snapshot:status==='ok'?{adapter:{id:'opencode',version:1},coverage:'partial',omittedEvents:1,totalTasks:2,returnedTasks:2,omittedTasks:0,tasks}:null};}
const localSessionPref=JSON.stringify({schemaVersion:1,entries:[{mode:'external',instanceId:'INSTANCE-DEMO',sessionId:'SESSION-DEMO',adapter:'opencode',adapterVersion:'2.6.6',streamId:'native',dimension:'totalTokens',limit:5}]});

test('task-budget attention shares actual configuration and exactly one existing read per refresh, no upload or session attribution',async({page},info)=>{
  let phase:'live'|'cached'|'stale'|'unavailable'|'transport'|'regressed'|'recovered'='live';
  await page.addInitScript(({key,raw})=>localStorage.setItem(key,raw),{key:sessionStorageKey,raw:localSessionPref});
  // Deliberately unavailable independent agent registry: imported tasks still
  // have their own reading/status and cannot be attributed to an agent/session.
  const mock=await installApiMocks(page,{agents:{httpStatus:503},taskUsage:()=>{
    if(phase==='transport')return {httpStatus:503};
    if(phase==='cached')return feed('ok',at(30_000),at(),true);
    if(phase==='stale')return feed('ok',at(60_000),at(),true);
    if(phase==='unavailable')return feed('unavailable',at(61_000),at(61_000),false);
    if(phase==='regressed')return feed();
    if(phase==='recovered')return feed('ok',at(62_000),at(62_000),false);
    return feed();
  }});
  let reads=0;const writes:string[]=[];
  page.on('request',req=>{if(new URL(req.url()).pathname==='/api/agents/task-usage')reads++;if(req.url().includes('/api/')&&req.method()!=='GET')writes.push(req.method());});
  await page.setViewportSize({width:320,height:844});await page.goto('/#agentes');
  const panel=page.getByRole('region',{name:'Historial de consumo por tarea'});
  const advanced=panel.getByText('Costes, presupuestos y datos técnicos',{exact:true});
  await advanced.click();
  const queue=page.getByRole('region',{name:'Presupuestos locales de tareas importadas · sin vincular'});
  await expect(panel.getByText('Datos de consumo importados')).toBeVisible();expect(reads).toBe(1);await expect(queue).toHaveCount(0);
  const task=panel.getByLabel('Tarea de origen'),streamField=panel.getByLabel('Fuente de consumo'),dimension=panel.getByLabel('Dimensión del presupuesto'),limit=panel.getByLabel('Límite local');
  const save=panel.getByRole('button',{name:'Guardar presupuesto local'});
  await task.selectOption(id);await streamField.selectOption('native');await dimension.selectOption('totalTokens');await limit.fill('100');await save.click();
  await expect(queue.getByText('Subtotal importado alcanzó o superó el 100 % del límite')).toBeVisible();
  await expect(queue.getByText('Subtotal importado: 100 tokens')).toBeVisible();
  await expect(queue.getByText('Subtotal parcial: cota inferior importada.')).toBeVisible();
  const digest=queue.locator(`[title="${id}"]`);
  await expect(digest).toBeVisible();await expect(digest).toHaveText('a'.repeat(12)+'…'+'a'.repeat(8));
  await expect(queue.locator('.sr-only')).toHaveText(id);
  await expect(queue.locator(`[title="${other}"]`)).toHaveCount(0);
  await expect(task).toHaveValue(id);
  await expect(task.locator(`option[value="${id}"]`)).toContainText('a'.repeat(12)+'…'+'a'.repeat(8));
  await expect(queue.getByText('SESSION-DEMO',{exact:false})).toHaveCount(0);
  await streamField.selectOption('go');await dimension.selectOption('totalTokens');await limit.fill('100');await save.click();
  await expect(queue.getByText('Umbral de tarea indeterminado')).toBeVisible();
  await streamField.selectOption('native');await dimension.selectOption('listPrice');await limit.fill('1000000');
  await expect(panel.getByText('Equivale a 1 USD.',{exact:true})).toBeVisible();
  await limit.fill('1');await expect(panel.getByText('Equivale a 0.000001 USD.',{exact:true})).toBeVisible();
  await limit.fill('1000000');await save.click();
  await expect(queue.getByText('Límite local: 1 USD',{exact:true})).toBeVisible();
  await expect(limit).toHaveValue('1000000');
  await expect(queue.getByText('Subtotal importado alcanzó el 90 % del límite')).toBeVisible();
  await expect(queue.getByText('Subtotal importado: 0.9 USD')).toBeVisible();
  await expect(queue.getByText('opencode 1 · native · Precio de lista USD')).toBeVisible();
  await expect(queue.getByRole('listitem')).toHaveCount(3);await expect(queue.getByRole('button')).toHaveCount(0);
  expect(reads).toBe(1);expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  const audit=await new AxeBuilder({page}).include('app-agent-task-budget-attention').withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa']).analyze();expect(audit.violations).toEqual([]);
  await queue.screenshot({path:info.outputPath('dashboard-task-budget-attention-configured-mobile.png'),animations:'disabled'});
  await page.setViewportSize({width:1280,height:900});
  await expect(queue.getByText('Límite local: 1 USD',{exact:true})).toBeVisible();
  await queue.screenshot({path:info.outputPath('dashboard-task-budget-attention-configured-desktop.png'),animations:'disabled'});
  await page.setViewportSize({width:320,height:844});
  const stored=await page.evaluate(k=>localStorage.getItem(k),storageKey);
  await page.reload();await expect(panel.getByText('Datos de consumo importados')).toBeVisible();
  await advanced.click();
  await expect(queue.getByRole('listitem')).toHaveCount(3);expect(reads).toBe(2);
  const refresh=panel.getByRole('button',{name:'Actualizar consumo'});
  const refreshOnce=async(expected:number)=>{await refresh.click();await expect.poll(()=>reads).toBe(expected);await expect(refresh).toBeEnabled();};
  phase='cached';await refreshOnce(3);await expect(queue.getByText('Lectura en caché.',{exact:false})).toHaveCount(3);expect(reads).toBe(3);
  phase='stale';await refreshOnce(4);await expect(queue.getByText('Umbral de tarea indeterminado')).toHaveCount(3);
  await expect(queue.getByText('Lectura importada caducada; no confirma resolución.')).toHaveCount(3);await expect(queue.getByText(/Subtotal importado:/)).toHaveCount(0);expect(reads).toBe(4);
  phase='unavailable';await refreshOnce(5);await expect(queue.getByText('Sin lectura importada válida de esta fuente; no confirma resolución.')).toHaveCount(3);expect(reads).toBe(5);
  phase='transport';await refreshOnce(6);await expect(panel.getByText('No se pudo leer el consumo; datos desconocidos')).toBeVisible();await expect(queue.getByText('Umbral de tarea indeterminado')).toHaveCount(3);expect(reads).toBe(6);
  expect(await page.evaluate(k=>localStorage.getItem(k),storageKey)).toBe(stored);
  phase='regressed';await refreshOnce(7);await expect(panel.getByText('No se pudo leer el consumo; datos desconocidos')).toBeVisible();
  await expect(queue.getByText('Umbral de tarea indeterminado')).toHaveCount(3);expect(reads).toBe(7);
  phase='recovered';await refreshOnce(8);await expect(queue.getByText('Subtotal importado alcanzó el 90 % del límite')).toBeVisible();expect(reads).toBe(8);
  await task.selectOption(id);await streamField.selectOption('go');await dimension.selectOption('totalTokens');await panel.getByRole('button',{name:'Quitar presupuesto'}).click();await expect(queue.getByRole('listitem')).toHaveCount(2);
  await panel.getByRole('button',{name:'Borrar todos los presupuestos locales'}).click();await expect(queue).toHaveCount(0);
  expect(await page.evaluate(k=>localStorage.getItem(k),storageKey)).toBeNull();
  expect(await page.evaluate(k=>localStorage.getItem(k),sessionStorageKey)).toBe(localSessionPref);
  expect(reads).toBe(8);expect(writes).toEqual([]);expect(mock.externalRequests).toEqual([]);expect(mock.unexpectedApiRequests).toEqual([]);
});

test('malformed task preferences stay unavailable until explicit clear, never rewritten by save',async({page})=>{
  const invalid='{"schemaVersion":1,"entries":[{"limit":0}]}';
  await page.addInitScript(({key,raw})=>localStorage.setItem(key,raw),{key:storageKey,raw:invalid});
  await installApiMocks(page,{taskUsage:feed()});await page.goto('/#agentes');
  const panel=page.getByRole('region',{name:'Historial de consumo por tarea'}),queue=page.getByRole('region',{name:'Presupuestos locales de tareas importadas · sin vincular'});
  await panel.getByText('Costes, presupuestos y datos técnicos',{exact:true}).click();
  await expect(queue.getByText('Preferencias de tareas locales no disponibles; no hay evaluación de presupuesto.')).toBeVisible();
  await panel.getByLabel('Tarea de origen').selectOption(id);await panel.getByLabel('Fuente de consumo').selectOption('native');
  await panel.getByLabel('Dimensión del presupuesto').selectOption('totalTokens');await panel.getByLabel('Límite local').fill('100');
  await panel.getByRole('button',{name:'Guardar presupuesto local'}).click();
  expect(await page.evaluate(k=>localStorage.getItem(k),storageKey)).toBe(invalid);
  await expect(queue.getByText('Preferencias de tareas locales no disponibles; no hay evaluación de presupuesto.')).toBeVisible();
  await panel.getByRole('button',{name:'Borrar todos los presupuestos locales'}).click();await expect(queue).toHaveCount(0);
  expect(await page.evaluate(k=>localStorage.getItem(k),storageKey)).toBeNull();
});
