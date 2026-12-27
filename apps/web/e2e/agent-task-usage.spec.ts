import { expect,test } from '@playwright/test';
import { CHECKED_AT,installApiMocks } from './support/api-mocks';
import { storageKey } from '../src/task-usage';

const id='a'.repeat(64), other='b'.repeat(64);
const m=(n:number|null,partial=false)=>({knownSubtotal:n,observedValue:partial?null:n,knownObservations:n===null?0:1,missingObservations:partial?(n===null?2:1):0});
const stream=(id:string,n:number)=>({id,observations:2,tokens:{uncachedInput:m(n,true),outputIncludingReasoning:m(0,true),reasoningIncludedInOutput:m(0,true),cacheRead:m(0,true),cacheWrite:m(0,true),totalExcludingDoubleCount:m(n,true)},
  money:{currency:'USD',estimatedCost:m(0.7,true),listPrice:m(0.9,true),balanceCharge:m(null,true),allowanceConsumption:m(1,true)}});
const tasks=[{taskId:id,binding:'unlinked-task',usageCoverage:'partial',streams:[stream('native',100),stream('go',60)]},
  {taskId:other,binding:'unlinked-task',usageCoverage:'partial',streams:[stream('native',50)]}];
function feed(status='ok'){return {schemaVersion:1,checkedAt:CHECKED_AT,readAt:CHECKED_AT,cached:false,status,readOnly:true,executionAuthorized:false,ledgerEnforced:false,
  attribution:'source-task-only',crossStreamTotal:null,sourceFreshness:'not-observed',snapshot:status==='ok'?{adapter:{id:'opencode',version:1},coverage:'partial',omittedEvents:1,totalTasks:2,returnedTasks:2,omittedTasks:0,tasks}:null};}

test('explicit selection compares separate imported streams and saves only local scoped limits',async({page})=>{
  const mocks=await installApiMocks(page,{taskUsage:feed()});
  await page.goto('/#agentes');
  const panel=page.getByRole('region',{name:'Consumo por tarea importada'});
  await expect(panel.getByText('Frescura de ejecución no observada',{exact:false})).toBeVisible();
  await panel.getByLabel('Tarea de origen').selectOption(id);
  await panel.getByLabel('Stream de consumo').selectOption('native');
  await panel.getByLabel('Dimensión del presupuesto').selectOption('totalTokens');
  const limit=panel.getByLabel('Límite local');
  await limit.fill('100');await panel.getByRole('button',{name:'Guardar presupuesto local'}).click();
  await expect(panel.getByText('Subtotal importado alcanzó o superó el 100 %',{exact:false})).toBeVisible();
  await panel.getByLabel('Stream de consumo').selectOption('go');
  await panel.getByLabel('Dimensión del presupuesto').selectOption('totalTokens');
  await expect(panel.getByText('Presupuesto sin configurar.')).toBeVisible();
  await limit.fill('100');await panel.getByRole('button',{name:'Guardar presupuesto local'}).click();
  await expect(panel.getByText('Umbral indeterminado: faltan observaciones',{exact:false})).toBeVisible();
  await panel.getByLabel('Dimensión del presupuesto').selectOption('listPrice');
  await limit.fill('1000000');await panel.getByRole('button',{name:'Guardar presupuesto local'}).click();
  await expect(panel.getByText('Subtotal importado alcanzó el 90 %',{exact:false})).toBeVisible();
  await limit.fill('1e3');await expect(panel.getByRole('button',{name:'Guardar presupuesto local'})).toBeDisabled();
  await page.reload();await panel.getByLabel('Tarea de origen').selectOption(id);
  await panel.getByLabel('Stream de consumo').selectOption('native');
  await panel.getByLabel('Dimensión del presupuesto').selectOption('totalTokens');
  await expect(limit).toHaveValue('100');
  await panel.getByLabel('Tarea de origen').selectOption(other);
  await panel.getByLabel('Stream de consumo').selectOption('native');
  await panel.getByLabel('Dimensión del presupuesto').selectOption('totalTokens');
  await expect(panel.getByText('Presupuesto sin configurar.')).toBeVisible();
  await panel.getByRole('button',{name:'Borrar todos los presupuestos locales'}).click();
  expect(await page.evaluate(k=>localStorage.getItem(k),storageKey)).toBeNull();
  expect(mocks.unexpectedApiRequests).toEqual([]);expect(mocks.externalRequests).toEqual([]);
});

test('missing source clears prior observations; local invalid preferences and narrow keyboard viewport fail safely',async({page})=>{
  let status='ok';
  await page.addInitScript(k=>localStorage.setItem(k,'{"schemaVersion":1,"entries":[{"limit":0}]}'),storageKey);
  await installApiMocks(page,{taskUsage:()=>feed(status)});
  await page.setViewportSize({width:390,height:844});await page.goto('/#agentes');
  const panel=page.getByRole('region',{name:'Consumo por tarea importada'});
  await expect(panel.getByRole('alert')).toHaveText('Presupuestos locales no disponibles o inválidos.');
  await panel.getByRole('button',{name:'Borrar todos los presupuestos locales'}).click();
  expect(await page.evaluate(k=>localStorage.getItem(k),storageKey)).toBeNull();
  const task=panel.getByLabel('Tarea de origen');
  await task.focus();await expect(task).toBeFocused();await page.keyboard.press('ArrowDown');await page.keyboard.press('Enter');
  await task.selectOption(id);await panel.getByLabel('Stream de consumo').selectOption('native');
  await panel.getByLabel('Dimensión del presupuesto').selectOption('balanceCharge');
  await panel.getByLabel('Límite local').fill('1000');await panel.getByRole('button',{name:'Guardar presupuesto local'}).click();
  await expect(panel.getByText('Umbral indeterminado: sin valor observado',{exact:false})).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  status='unavailable';await panel.getByRole('button',{name:'Actualizar consumo'}).click();
  await expect(panel.getByText('Fuente de consumo no disponible',{exact:true})).toBeVisible();
  await expect(task).toHaveCount(0);await expect(panel.getByText('Umbral indeterminado',{exact:false})).toHaveCount(0);
});
