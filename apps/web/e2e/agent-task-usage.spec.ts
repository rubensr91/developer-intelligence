import AxeBuilder from '@axe-core/playwright';
import { expect,test } from '@playwright/test';
import { CHECKED_AT,installApiMocks } from './support/api-mocks';
import { storageKey } from '../src/task-usage';

const id='a'.repeat(64), other='b'.repeat(64);
const m=(n:number|null,partial=false)=>({knownSubtotal:n,observedValue:partial?null:n,knownObservations:n===null?0:1,missingObservations:partial?(n===null?2:1):0});
const stream=(id:string,n:number)=>({id,observations:2,tokens:{uncachedInput:m(n,true),outputIncludingReasoning:m(0,true),reasoningIncludedInOutput:m(0,true),cacheRead:m(0,true),cacheWrite:m(0,true),totalExcludingDoubleCount:m(n,true)},
  money:{currency:'USD',estimatedCost:m(0.7,true),listPrice:m(0.9,true),balanceCharge:m(null,true),allowanceConsumption:m(1,true)}});
const dec=(status:string,match:string|null=null,declarationPersisted=false,conflictAttempt=false)=>({status,match,declarationPersisted,conflictAttempt,sourceInstanceVerified:false,bindingApplied:false,attribution:'none'});
const linkDeclarations=(status='ok')=>({status,sourceInstanceVerified:false,matchScope:'observation-digest-only',bindingApplied:false,attribution:'none'});
const tasks=[{taskId:id,startedAt:CHECKED_AT,outcome:'completed',binding:'unlinked-task',usageCoverage:'partial',streams:[stream('native',100),stream('go',60)],declaration:dec('absent')},
  {taskId:other,binding:'unlinked-task',usageCoverage:'partial',streams:[stream('native',50)],declaration:dec('absent')}];
function feed(status='ok',linkStatus='ok',items=tasks){return {schemaVersion:1,checkedAt:CHECKED_AT,readAt:CHECKED_AT,cached:false,status,readOnly:true,executionAuthorized:false,ledgerEnforced:false,
  attribution:'source-task-only',crossStreamTotal:null,sourceFreshness:'not-observed',linkDeclarations:linkDeclarations(linkStatus),
  snapshot:status==='ok'?{adapter:{id:'opencode',version:1},coverage:'partial',omittedEvents:1,totalTasks:2,returnedTasks:2,omittedTasks:0,tasks:items}:null};}
type DeclarationPhase='possible-declaration'|'expired'|'revoked'|'ambiguous'|'ambiguous-attempt'|'absent'|'not-configured'|'unreadable';
function declarationFeed(phase:DeclarationPhase){
  const status=phase==='ambiguous-attempt'?'ambiguous':phase;
  const matched=['possible-declaration','expired','revoked','ambiguous','ambiguous-attempt'].includes(phase)?'observation-digest-only':null;
  const persisted=['possible-declaration','expired','revoked','ambiguous'].includes(phase);
  const first={...tasks[0],declaration:dec(status,matched,persisted,phase==='ambiguous-attempt')};
  const second=phase==='not-configured'||phase==='unreadable'
    ?{...tasks[1],declaration:dec(phase,null)}:{...tasks[1],declaration:dec('absent',null)};
  const inventoryStatus=phase==='not-configured'?'not-configured':phase==='unreadable'?'unavailable':'ok';
  return feed('ok',inventoryStatus,[first,second]);
}

test('explicit selection compares separate imported streams and saves only local scoped limits',async({page})=>{
  const mocks=await installApiMocks(page,{taskUsage:feed()});
  await page.goto('/#agentes');
  const panel=page.getByRole('region',{name:'Historial de consumo por tarea'});
  const advanced=panel.getByText('Costes, presupuestos y datos técnicos',{exact:true});
  await advanced.click();
  await expect(panel.getByText('Frescura de ejecución no observada',{exact:false})).toBeVisible();
  await panel.getByLabel('Tarea de origen').selectOption(id);
  await panel.getByLabel('Fuente de consumo').selectOption('native');
  await panel.getByLabel('Dimensión del presupuesto').selectOption('totalTokens');
  const limit=panel.getByLabel('Límite local');
  await limit.fill('100');await panel.getByRole('button',{name:'Guardar presupuesto local'}).click();
  await expect(panel.getByText('Subtotal importado alcanzó o superó el 100 %',{exact:false})).toBeVisible();
  await panel.getByLabel('Fuente de consumo').selectOption('go');
  await panel.getByLabel('Dimensión del presupuesto').selectOption('totalTokens');
  await expect(panel.getByText('Presupuesto sin configurar.')).toBeVisible();
  await limit.fill('100');await panel.getByRole('button',{name:'Guardar presupuesto local'}).click();
  await expect(panel.getByText('Umbral indeterminado: faltan observaciones',{exact:false})).toBeVisible();
  await panel.getByLabel('Dimensión del presupuesto').selectOption('listPrice');
  await limit.fill('1000000');await panel.getByRole('button',{name:'Guardar presupuesto local'}).click();
  await expect(panel.getByText('Subtotal importado alcanzó el 90 %',{exact:false})).toBeVisible();
  await limit.fill('1e3');await expect(panel.getByRole('button',{name:'Guardar presupuesto local'})).toBeDisabled();
  await page.reload();await advanced.click();await panel.getByLabel('Tarea de origen').selectOption(id);
  await panel.getByLabel('Fuente de consumo').selectOption('native');
  await panel.getByLabel('Dimensión del presupuesto').selectOption('totalTokens');
  await expect(limit).toHaveValue('100');
  await panel.getByLabel('Tarea de origen').selectOption(other);
  await panel.getByLabel('Fuente de consumo').selectOption('native');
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
  const panel=page.getByRole('region',{name:'Historial de consumo por tarea'});
  await panel.getByText('Costes, presupuestos y datos técnicos',{exact:true}).click();
  await expect(panel.getByRole('alert')).toHaveText('Presupuestos locales no disponibles o inválidos.');
  await panel.getByRole('button',{name:'Borrar todos los presupuestos locales'}).click();
  expect(await page.evaluate(k=>localStorage.getItem(k),storageKey)).toBeNull();
  const task=panel.getByLabel('Tarea de origen');
  await task.focus();await expect(task).toBeFocused();await page.keyboard.press('ArrowDown');await page.keyboard.press('Enter');
  await task.selectOption(id);await panel.getByLabel('Fuente de consumo').selectOption('native');
  await panel.getByLabel('Dimensión del presupuesto').selectOption('balanceCharge');
  await panel.getByLabel('Límite local').fill('1000');await panel.getByRole('button',{name:'Guardar presupuesto local'}).click();
  await expect(panel.getByText('Umbral indeterminado: sin valor observado',{exact:false})).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  status='unavailable';await panel.getByRole('button',{name:'Actualizar consumo'}).click();
  await expect(panel.getByText('Fuente de consumo no disponible',{exact:true})).toBeVisible();
  await expect(task).toHaveCount(0);await expect(panel.getByText('Umbral indeterminado',{exact:false})).toHaveCount(0);
});

test('declaration projection distinguishes possible declaration, expired, revoked, ambiguous, absent, unconfigured and unreadable without mutation or attribution',async({page},info)=>{
  let phase:DeclarationPhase='possible-declaration';
  const mock=await installApiMocks(page,{taskUsage:()=>declarationFeed(phase)});
  const mutations:string[]=[];
  page.on('request',request=>{if(new URL(request.url()).pathname.startsWith('/api/')&&request.method()!=='GET')mutations.push(request.method());});
  await page.setViewportSize({width:390,height:844});
  await page.goto('/#agentes');
  const panel=page.getByRole('region',{name:'Historial de consumo por tarea'});
  await panel.getByText('Costes, presupuestos y datos técnicos',{exact:true}).click();
  const declaration=panel.getByRole('status',{name:'Estado de declaración persistida'});
  await expect(panel.getByText('sin vincular a agentes o sesiones',{exact:false})).toBeVisible();
  await expect(declaration).toContainText('Inventario de declaraciones disponible; selecciona una tarea');
  await panel.getByLabel('Tarea de origen').selectOption(id);
  await expect(declaration).toContainText('posible declaración explícita de operador');
  await expect(declaration).toContainText('no es prueba exacta de vínculo');
  await expect(declaration).toContainText('instancia de origen sin verificar');
  await expect(declaration).toContainText('binding sin cambios');
  await expect(panel.getByText('las fuentes pueden haber cambiado después de confirmar',{exact:false})).toBeVisible();
  await expect(declaration).not.toContainText(id);
  const refresh=panel.getByRole('button',{name:'Actualizar consumo'});
  const next=async(value:DeclarationPhase,text:string)=>{phase=value;await refresh.click();await expect(declaration).toContainText(text);};
  await next('expired','expirada');
  await expect(declaration).toContainText('instancia de origen sin verificar');
  await next('revoked','revocada');
  await next('ambiguous','ambigua por conflicto contra la declaración activa, varias coincidencias o histórico mixto');
  await expect(declaration).not.toContainText('instancia de origen sin verificar');
  await next('ambiguous-attempt','ambigua por intento conflictivo sin declaración persistida');
  await expect(declaration).not.toContainText('declaración activa');
  await next('absent','ausente para esta observación');
  await expect(declaration).toContainText('no se afirma vínculo ni instancia de origen');
  await next('not-configured','sin configurar');
  await next('unreadable','ilegible o no disponible');
  await expect(declaration).toContainText('no se afirma vínculo');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  const audit=await new AxeBuilder({page}).include('app-agent-task-usage').withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa']).analyze();
  expect(audit.violations).toEqual([]);
  expect(mutations).toEqual([]);
  expect(mock.unexpectedApiRequests).toEqual([]);expect(mock.externalRequests).toEqual([]);
  await panel.screenshot({path:info.outputPath('agent-task-usage-declaration-state.png'),animations:'disabled'});
});

test('declaration source states remain visible without a snapshot and never claim absence',async({page})=>{
  let status:'not-configured'|'unavailable'|'remote-disabled'='not-configured';
  const mock=await installApiMocks(page,{taskUsage:()=>feed(status,status)});
  await page.goto('/#agentes');
  const panel=page.getByRole('region',{name:'Historial de consumo por tarea'});
  await panel.getByText('Costes, presupuestos y datos técnicos',{exact:true}).click();
  const declaration=panel.getByRole('status',{name:'Estado de declaración persistida'});
  await expect(declaration).toContainText('sin configurar');
  await expect(declaration).not.toContainText('ausente');
  const refresh=panel.getByRole('button',{name:'Actualizar consumo'});
  status='unavailable';await refresh.click();
  await expect(declaration).toContainText('Inventario de declaraciones ilegible o no disponible; estado desconocido');
  await expect(declaration).not.toContainText('ausente');
  status='remote-disabled';await refresh.click();
  await expect(declaration).toContainText('no disponibles en acceso remoto');
  await expect(declaration).not.toContainText('ausente');
  await expect(panel.getByLabel('Tarea de origen')).toHaveCount(0);
  expect(mock.unexpectedApiRequests).toEqual([]);expect(mock.externalRequests).toEqual([]);
});

test('consumption and inventory states render independently across all combinations without false absence',async({page})=>{
  const feedStatuses=['ok','not-configured','unavailable','remote-disabled'] as const;
  const inventoryStatuses=['ok','not-configured','unavailable','remote-disabled'] as const;
  type FeedStatus=typeof feedStatuses[number];
  type InventoryStatus=typeof inventoryStatuses[number];
  let current:{feed:FeedStatus;inventory:InventoryStatus}={feed:'not-configured',inventory:'ok'};
  const mock=await installApiMocks(page,{taskUsage:()=>feed(current.feed,current.inventory)});
  await page.goto('/#agentes');
  const panel=page.getByRole('region',{name:'Historial de consumo por tarea'});
  await panel.getByText('Costes, presupuestos y datos técnicos',{exact:true}).click();
  const consumption=panel.getByRole('status',{name:'Estado de importación'});
  const declaration=panel.getByRole('status',{name:'Estado de declaración persistida'});
  const refresh=panel.getByRole('button',{name:'Actualizar consumo'});
  const consumptionText:Record<FeedStatus,string>={
    ok:'Datos de consumo importados',
    'not-configured':'Consumo sin configurar: DI_TASK_METRICS_DIR',
    unavailable:'Fuente de consumo no disponible',
    'remote-disabled':'Consumo local no disponible en acceso remoto',
  };
  for(const feedStatus of feedStatuses){
    for(const inventoryStatus of inventoryStatuses){
      current={feed:feedStatus,inventory:inventoryStatus};
      await refresh.click();
      await expect(consumption).toContainText(consumptionText[feedStatus]);
      const expected=inventoryStatus==='ok'
        ?(feedStatus==='ok'
          ?'Inventario de declaraciones disponible; selecciona una tarea'
          :'Inventario de declaraciones disponible; sin snapshot de consumo')
        :inventoryStatus==='not-configured'
          ?'Declaraciones persistentes: sin configurar (DI_TASK_USAGE_LINK_DIR)'
          :inventoryStatus==='unavailable'
            ?'Inventario de declaraciones ilegible o no disponible'
            :'Declaraciones persistentes no disponibles en acceso remoto';
      await expect(declaration).toContainText(expected);
      await expect(declaration).not.toContainText('ausente');
      await expect(panel.getByLabel('Tarea de origen')).toHaveCount(feedStatus==='ok'?1:0);
    }
  }
  expect(mock.unexpectedApiRequests).toEqual([]);expect(mock.externalRequests).toEqual([]);
});

test('history shows separate usage immediately and names survive reload only in this browser',async({page})=>{
  const mock=await installApiMocks(page,{taskUsage:feed()});
  await page.goto('/#agentes');
  const panel=page.getByRole('region',{name:'Historial de consumo por tarea'});
  const rows=panel.getByRole('list',{name:'Tareas recientes'}).getByRole('listitem');
  const completed=rows.filter({hasText:'Terminada'});
  await expect(rows).toHaveCount(2);
  await expect(completed).toContainText('OpenCode: 100 tokens');
  await expect(completed).toContainText('OpenCode Go: 60 tokens');
  await expect(completed).not.toContainText('160 tokens');
  await expect(panel.getByLabel('Tarea de origen')).toBeHidden();
  await completed.getByText('Cambiar nombre',{exact:true}).press('Enter');
  await completed.getByLabel('Nombre de la tarea').fill('Revisar el informe mensual');
  await completed.getByRole('button',{name:'Guardar nombre'}).click();
  await expect(completed.getByRole('heading')).toHaveText('Revisar el informe mensual');
  await page.reload();
  await expect(completed.getByRole('heading')).toHaveText('Revisar el informe mensual');
  await expect(rows.filter({hasText:'Fecha desconocida'}).getByRole('heading')).toHaveText('Tarea sin nombre');
  await completed.getByText('Cambiar nombre',{exact:true}).click();
  await completed.getByLabel('Nombre de la tarea').clear();
  await completed.getByRole('button',{name:'Guardar nombre'}).click();
  await expect(completed.getByRole('heading')).toHaveText('Tarea sin nombre');
  expect(mock.unexpectedApiRequests).toEqual([]);
  expect(mock.externalRequests).toEqual([]);
});
