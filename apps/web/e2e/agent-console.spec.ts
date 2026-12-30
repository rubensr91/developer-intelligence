import AxeBuilder from '@axe-core/playwright';
import { expect,test } from '@playwright/test';
import type { AgentFeed, AgentRow } from '../src/agent-console.component';
import { CHECKED_AT,installApiMocks } from './support/api-mocks';
import { OBSERVED_TITLE_MAX_LENGTH, sanitizeObservedTitle } from '../src/agent-title';
import { sanitizeObservedTitle as sanitizeApiObservedTitle } from '../../api/src/delivery/agent-registry';

const source={instanceId:'INSTANCE-DEMO',adapter:'fixture',version:'1',mode:'fixture' as const,status:'observed' as const,observedAt:CHECKED_AT};
const metric={knownSubtotal:'0.03',knownObservations:1,missingObservations:1};
const unknown={knownSubtotal:null,knownObservations:0,missingObservations:2};
const waiting:AgentRow={instanceId:source.instanceId,sessionId:'SESSION-ONE',agentId:'AGENT-ONE',adapter:source.adapter,adapterVersion:source.version,mode:source.mode,
  binding:{projectId:'PROJECT-DEMO',taskId:'TASK-DEMO',runId:'RUN-DEMO',attempt:1,roleId:'ROLE-QA'},model:'fixture-model',
  startedAt:CHECKED_AT,heartbeatAt:CHECKED_AT,lastActivityAt:CHECKED_AT,effectiveState:'waiting-for-human',revision:1,usage:[{id:'STREAM-DEMO',tokens:{knownSubtotal:120,knownObservations:1,missingObservations:1},estimatedCostUsd:metric,listPriceUsd:metric,balanceChargeUsd:unknown,allowanceConsumptionUsd:unknown}],
  events:[{revision:1,at:CHECKED_AT,state:'waiting-for-human',kind:'milestone',referenceId:'REF-DEMO'}],readOnly:true};
const stale:AgentRow={...waiting,sessionId:'SESSION-TWO',agentId:'AGENT-TWO',binding:null,model:null,effectiveState:'stale',usage:null,events:[{revision:1,at:CHECKED_AT,state:'active',kind:'registered',referenceId:null}]};
const feed=(sessions:AgentRow[]=[waiting,stale]):AgentFeed=>({schemaVersion:1,checkedAt:CHECKED_AT,status:'ok',sources:[source],sessions,readOnly:true});

test('agent console handles filters, detail, coverage and read-only state',async({page},info)=>{
  const mock=await installApiMocks(page,{agents:feed()});await page.goto('/#resumen');
  expect(mock.agentsRequests).toHaveLength(0);
  await page.getByRole('link',{name:'Centro de control de agentes'}).click();
  const panel=page.getByRole('region',{name:'Centro de control de agentes'});
  await expect(panel.getByRole('heading',{name:'AGENT-ONE'})).toBeVisible();
  await expect(panel).toBeFocused();
  await expect(panel.getByText('Simulación',{exact:false}).first()).toBeVisible();
  await panel.getByRole('button',{name:'Detalle de AGENT-ONE'}).click();
  await expect(panel.getByText('120 · 1 observadas, 1 sin datos')).toBeVisible();
  await expect(panel.getByText('Referencia REF-DEMO')).toBeVisible();
  await expect(panel.locator('dd').filter({hasText:/^Desconocido$/}).first()).toBeVisible();
  await expect(panel.getByRole('button',{name:/pausar|cancelar|continuar|enviar/i})).toHaveCount(0);
  const axe=await new AxeBuilder({page}).withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa']).analyze();
  expect(axe.violations).toEqual([]);
  await page.screenshot({path:info.outputPath('dashboard-agents-desktop.png'),fullPage:true,animations:'disabled'});
  await panel.getByRole('searchbox',{name:'Agente, tarea o proyecto'}).fill('PROJECT-DEMO');
  await expect(panel.getByRole('heading',{name:'AGENT-TWO'})).toHaveCount(0);
  await panel.getByRole('searchbox').fill('');
  await panel.getByRole('combobox',{name:'Estado'}).selectOption('stale');
  await expect(panel.getByRole('heading',{name:'AGENT-TWO'})).toBeVisible();
  await expect(panel.getByRole('heading',{name:'AGENT-ONE'})).toHaveCount(0);
  await panel.getByRole('searchbox').fill('NO-MATCH');
  await panel.getByRole('button',{name:'Limpiar filtros'}).click();
  await expect(panel.getByRole('searchbox')).toBeFocused();
  await expect(panel.getByRole('region',{name:'Requieren atención'}).getByRole('heading',{name:'AGENT-ONE'})).toBeVisible();
  await panel.getByText('Conexiones del registro (1)',{exact:true}).click();
  await expect(panel.getByText('fixture 1 · Simulación · Observada')).toBeVisible();
  await panel.getByRole('button',{name:'Detalle de AGENT-TWO'}).click();
  await expect(panel.getByRole('complementary',{name:'AGENT-TWO'})).toBeFocused();
  await panel.getByRole('button',{name:'Cerrar detalle'}).click();
  await expect(panel.getByRole('button',{name:'Detalle de AGENT-TWO'})).toBeFocused();
  expect(mock.unexpectedApiRequests).toEqual([]);expect(mock.externalRequests).toEqual([]);
});

test('agent timeline truncation notice follows the raw event window for full, filtered and heartbeat-only cases',async({page})=>{
  const local={...source,adapter:'opencode',mode:'external' as const};
  const full:AgentRow={...waiting,instanceId:local.instanceId,mode:'external',adapter:local.adapter,effectiveState:'active',
    sessionId:'SESSION-FULL',agentId:'AGENT-FULL',revision:2,events:[
      {revision:1,at:CHECKED_AT,state:'active',kind:'heartbeat',referenceId:null},
      {revision:2,at:CHECKED_AT,state:'active',kind:'state-changed',referenceId:null}
    ]};
  const truncated:AgentRow={...waiting,instanceId:local.instanceId,mode:'external',adapter:local.adapter,effectiveState:'active',
    sessionId:'SESSION-TRUNC',agentId:'AGENT-TRUNC',revision:6,events:[
      {revision:5,at:CHECKED_AT,state:'active',kind:'heartbeat',referenceId:null},
      {revision:6,at:CHECKED_AT,state:'active',kind:'heartbeat',referenceId:null}
    ]};
  await installApiMocks(page,{agents:{...feed([full,truncated]),sources:[local]}});
  await page.goto('/#agentes');
  const panel=page.getByRole('region',{name:'Centro de control de agentes'});
  await panel.getByRole('button',{name:'Detalle de AGENT-FULL'}).click();
  await expect(panel.getByText('Historial anterior omitido por el límite de tamaño',{exact:false})).toHaveCount(0);
  await expect(panel.getByText('Cambio de estado · Activo')).toBeVisible();
  await panel.getByRole('button',{name:'Detalle de AGENT-TRUNC'}).click();
  await expect(panel.getByText('Historial anterior omitido por el límite de tamaño',{exact:false})).toBeVisible();
  await expect(panel.getByText('No se observaron cambios recientes.')).toBeVisible();
});

test('OpenCode activity separates idle from a running execution without recent progress and confirms interruption',async({page})=>{
  const local={...source,adapter:'opencode',mode:'external' as const};
  const executionRef='REF-EXECUTION';
  const heartbeatAt=new Date(Date.parse(CHECKED_AT)+120_000).toISOString();
  const active:AgentRow={...waiting,mode:'external',adapter:local.adapter,effectiveState:'active',executionStartedAt:CHECKED_AT,executionRef,heartbeatAt};
  const idle:AgentRow={...stale,mode:'external',adapter:local.adapter,effectiveState:'idle'};
  let interrupted=false;
  await installApiMocks(page,{agents:()=>({...feed(interrupted?[{...idle,agentId:active.agentId,sessionId:active.sessionId},idle]:[active,idle]),
    checkedAt:heartbeatAt,sources:[{...local,observedAt:heartbeatAt}],interruptible:interrupted?[]:[`${active.instanceId}:${active.sessionId}`]})});
  await page.route('**/api/agents/opencode/interrupt',async route=>{
    expect(route.request().headers()['x-di-operator-action']).toBe('1');
    expect(route.request().postDataJSON()).toEqual({instanceId:active.instanceId,sessionId:active.sessionId,executionRef,revision:active.revision,confirmed:true});
    interrupted=true;
    await route.fulfill({json:{status:'interrupted'}});
  });
  await page.goto('/#agentes');
  const panel=page.getByRole('region',{name:'Centro de control de agentes'});
  const activeColumn=panel.getByRole('region',{name:'En curso',exact:true});
  const idleColumn=panel.getByRole('region',{name:'Inactivos',exact:true});
  await expect(activeColumn.getByRole('heading',{name:'AGENT-ONE'})).toBeVisible();
  await expect(activeColumn.getByText('TASK-DEMO',{exact:true})).toBeVisible();
  await expect(activeColumn.getByText('ROLE-QA',{exact:false})).toBeVisible();
  await expect(activeColumn.getByText('fixture-model',{exact:true})).toBeVisible();
  await expect(activeColumn.getByText('120 tokens · parcial',{exact:true})).toBeVisible();
  await expect(idleColumn.getByRole('heading',{name:'AGENT-TWO'})).toBeVisible();
  await expect(activeColumn.getByRole('heading',{name:'AGENT-TWO'})).toHaveCount(0);
  await expect(panel.getByText('Activo sin actividad reciente',{exact:true})).toBeVisible();
  const interrupt=activeColumn.getByRole('button',{name:'Interrumpir ejecución de AGENT-ONE'});
  await interrupt.click();
  const dialog=page.getByRole('dialog',{name:'Interrumpir ejecución'});
  await expect(dialog.getByText('AGENT-ONE',{exact:false})).toBeVisible();
  await expect(dialog.getByRole('button',{name:'Volver'})).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(interrupt).toBeFocused();
  expect(interrupted).toBe(false);
  await panel.getByRole('button',{name:'Detalle de AGENT-TWO'}).click();
  await expect(panel.getByText('OpenCode no reporta ningún turno ni comando activo para esta sesión.')).toBeVisible();
  await expect(idleColumn.getByRole('button',{name:/interrumpir/i})).toHaveCount(0);
  await interrupt.click();
  await dialog.getByRole('button',{name:'Confirmar interrupción'}).click();
  await expect(panel.getByText('OpenCode confirmó la interrupción y ya no reporta esa ejecución activa. No confirma el fin del proceso.')).toBeVisible();
  await expect(interrupt).toHaveCount(0);
  await expect(activeColumn.getByText('Sin ejecuciones activas en esta vista.')).toBeVisible();
  await expect(idleColumn.getByRole('heading',{name:'AGENT-ONE'})).toBeVisible();
});

test('a confirmation cannot interrupt a new execution observed for the same agent',async({page})=>{
  await page.clock.install();
  const local={...source,adapter:'opencode',mode:'external' as const};
  const row:AgentRow={...waiting,mode:'external',adapter:local.adapter,effectiveState:'active',executionStartedAt:CHECKED_AT,executionRef:'REF-OLD'};
  const mock=await installApiMocks(page,{agents:(_url,n)=>({...feed([{...row,executionRef:n===1?'REF-OLD':'REF-NEW'}]),
    sources:[local],interruptible:[`${row.instanceId}:${row.sessionId}`]})});
  await page.goto('/#agentes');
  await page.getByRole('button',{name:'Interrumpir ejecución de AGENT-ONE'}).click();
  const dialog=page.getByRole('dialog',{name:'Interrumpir ejecución'});
  await expect(dialog.getByRole('button',{name:'Confirmar interrupción'})).toBeEnabled();
  await page.clock.fastForward(15_000);
  await expect(dialog.getByText('La ejecución cambió o ya no se puede interrumpir.')).toBeVisible();
  await expect(dialog.getByRole('button',{name:'Confirmar interrupción'})).toBeDisabled();
  await dialog.getByRole('button',{name:'Volver'}).click();
  await expect(dialog).toHaveCount(0);
  expect(mock.unexpectedApiRequests).toEqual([]);
});

test('a confirmation cannot use an old observation revision even if the execution reference is unchanged',async({page})=>{
  await page.clock.install();
  const local={...source,adapter:'opencode',mode:'external' as const};
  const row:AgentRow={...waiting,mode:'external',adapter:local.adapter,effectiveState:'active',executionStartedAt:CHECKED_AT,executionRef:'REF-SAME'};
  const mock=await installApiMocks(page,{agents:(_url,n)=>({...feed([{...row,revision:n===1?1:2,
    events:n===1?row.events:[...row.events,{revision:2,at:CHECKED_AT,state:'active',kind:'heartbeat',referenceId:null}]}]),
    sources:[local],interruptible:[`${row.instanceId}:${row.sessionId}`]})});
  await page.goto('/#agentes');
  await page.getByRole('button',{name:'Interrumpir ejecución de AGENT-ONE'}).click();
  const dialog=page.getByRole('dialog',{name:'Interrumpir ejecución'});
  await expect(dialog.getByRole('button',{name:'Confirmar interrupción'})).toBeEnabled();
  await page.clock.fastForward(15_000);
  await expect(dialog.getByRole('button',{name:'Confirmar interrupción'})).toBeDisabled();
  await dialog.getByRole('button',{name:'Volver'}).click();
  expect(mock.unexpectedApiRequests).toEqual([]);
});

test('agent console reconnects via full snapshots, degrades cached active state, stops when leaving',async({page})=>{
  await page.clock.install();
  const active={...waiting,effectiveState:'active' as const};
  const mock=await installApiMocks(page,{agents:(_url,n)=>n===1?feed([active]):n===2?{httpStatus:503}:feed([waiting])});
  await page.goto('/#agentes');const panel=page.getByRole('region',{name:'Centro de control de agentes'});
  await expect(panel.getByRole('heading',{name:'AGENT-ONE'})).toBeVisible();
  await page.clock.fastForward(15_000);
  await expect(panel.getByRole('status',{name:'Estado del registro'})).toHaveText('No se pudo actualizar; conexión desconocida');
  await expect(panel.getByRole('listitem').getByText('Desconocido',{exact:true})).toBeVisible();
  await page.clock.fastForward(30_000);
  await expect(panel.getByRole('status',{name:'Estado del registro'})).toHaveText('Registro conectado');
  await expect(panel.getByRole('listitem').getByText('Requiere atención',{exact:true})).toBeVisible();
  const before=mock.agentsRequests.length;
  await page.getByRole('link',{name:'Resumen'}).click();
  await expect(panel).toHaveCount(0);
  await page.clock.fastForward(60_000);
  expect(mock.agentsRequests.length).toBe(before);
});

test('agent console shows observed parent and child session links without inheriting task',async({page})=>{
  const local={...source,adapter:'opencode',mode:'external' as const};
  const parent:AgentRow={...waiting,instanceId:local.instanceId,mode:'external',adapter:local.adapter,effectiveState:'active',
    sessionId:'SESSION-PARENT',agentId:'AGENT-PARENT',
    binding:{projectId:'PROJECT-DEMO',taskId:'TASK-PARENT',runId:'RUN-PARENT',attempt:1,roleId:'ROLE-ORCH'}};
  const child:AgentRow={...parent,sessionId:'SESSION-CHILD',agentId:'AGENT-CHILD',parentSessionId:'SESSION-PARENT',
    binding:{projectId:'PROJECT-DEMO',taskId:'TASK-CHILD',runId:'RUN-CHILD',attempt:1,roleId:'ROLE-DEV'}};
  const unbound:AgentRow={...parent,sessionId:'SESSION-UNBOUND',agentId:'AGENT-UNBOUND',parentSessionId:'SESSION-PARENT',binding:null,usage:null,model:null};
  const orphan:AgentRow={...parent,sessionId:'SESSION-ORPHAN',agentId:'AGENT-ORPHAN',parentSessionId:'SESSION-MISSING',
    binding:{projectId:'PROJECT-DEMO',taskId:'TASK-ORPHAN',runId:'RUN-ORPHAN',attempt:1,roleId:'ROLE-ORPHAN'}};
  const mock=await installApiMocks(page,{agents:{...feed([parent,child,unbound,orphan]),sources:[{...local,status:'observed',observedAt:CHECKED_AT,parentCoverage:{candidates:2,observed:1,unavailable:0,omitted:1}}]}});
  await page.goto('/#agentes');
  const panel=page.getByRole('region',{name:'Centro de control de agentes'});
  await expect(panel.getByText('Sesión padre: AGENT-PARENT',{exact:true}).first()).toBeVisible();
  await expect(panel.getByText('2 sesiones hijas observadas',{exact:true})).toBeVisible();
  await expect(panel.getByText('Sesión padre no observada',{exact:true})).toBeVisible();
  await panel.getByRole('button',{name:'Detalle de AGENT-CHILD'}).click();
  let inspector=panel.getByRole('complementary',{name:'AGENT-CHILD'});
  await expect(inspector.getByRole('heading',{name:'Relación de sesiones'})).toBeVisible();
  await expect(inspector.getByText('Sesión padre observada mediante parentID. La tarea y el rol propios de esta sesión no se heredan.')).toBeVisible();
  await expect(inspector.getByText('TASK-CHILD',{exact:true})).toBeVisible();
  await expect(inspector.getByText('TASK-PARENT',{exact:true})).toBeVisible();
  await expect(inspector.getByText('AGENT-PARENT',{exact:true})).toBeVisible();
  await expect(inspector.getByText('Sin sesiones hijas observadas.',{exact:true})).toBeVisible();
  await panel.getByRole('button',{name:'Detalle de AGENT-UNBOUND'}).click();
  inspector=panel.getByRole('complementary',{name:'AGENT-UNBOUND'});
  await expect(inspector.getByText('Sin atribución explícita a un plan o tarea.',{exact:true})).toBeVisible();
  await expect(inspector.getByText('TASK-PARENT',{exact:true})).toBeVisible();
  await panel.getByRole('button',{name:'Detalle de AGENT-PARENT'}).click();
  inspector=panel.getByRole('complementary',{name:'AGENT-PARENT'});
  await expect(inspector.getByText('Sin sesión padre observada.',{exact:true})).toBeVisible();
  await expect(inspector.getByText('Sesiones hijas observadas (2)',{exact:true})).toBeVisible();
  await expect(inspector.getByText('AGENT-CHILD',{exact:true})).toBeVisible();
  await expect(inspector.getByText(/TASK-CHILD/)).toBeVisible();
  await expect(inspector.getByText(/Sin tarea asignada/)).toBeVisible();
  await panel.getByRole('button',{name:'Detalle de AGENT-ORPHAN'}).click();
  inspector=panel.getByRole('complementary',{name:'AGENT-ORPHAN'});
  await expect(inspector.getByText('Sesión padre no observada en este registro. La relación procede del identificador padre real de OpenCode; no se infiere tarea.',{exact:true})).toBeVisible();
  await expect(inspector.getByText('TASK-ORPHAN',{exact:true})).toBeVisible();
  await panel.getByRole('searchbox',{name:'Agente, tarea o proyecto'}).fill('TASK-CHILD');
  await expect(panel.getByRole('heading',{name:'AGENT-CHILD'})).toBeVisible();
  await expect(panel.getByRole('heading',{name:'AGENT-PARENT'})).toHaveCount(0);
  await expect(panel.getByText('Sesión padre: AGENT-PARENT',{exact:true})).toBeVisible();
  await panel.getByRole('button',{name:'Detalle de AGENT-CHILD'}).click();
  inspector=panel.getByRole('complementary',{name:'AGENT-CHILD'});
  await expect(inspector.getByText('AGENT-PARENT',{exact:true})).toBeVisible();
  await panel.getByRole('searchbox').fill('');
  await panel.getByText('Conexiones del registro (1)',{exact:true}).click();
  await expect(panel.getByText(/Padres enlazados: 1 observados, 0 no disponibles, 1 omitidos por límite de 64 \(no son sesiones activas ausentes\)/)).toBeVisible();
  const axe=await new AxeBuilder({page}).withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa']).analyze();
  expect(axe.violations).toEqual([]);
  expect(mock.unexpectedApiRequests).toEqual([]);expect(mock.externalRequests).toEqual([]);
});

test('agent console shows observed local agent roles and explicit absence',async({page})=>{
  const local={...source,adapter:'opencode',mode:'external' as const};
  const parent:AgentRow={...stale,instanceId:local.instanceId,mode:'external',adapter:local.adapter,sessionId:'SESSION-NOROLE',agentId:'AGENT-NOROLE',binding:null,model:null,effectiveState:'idle',usage:null};
  const child:AgentRow={...parent,sessionId:'SESSION-ROLE',agentId:'AGENT-ROLE',effectiveState:'active',parentSessionId:'SESSION-NOROLE',observedRole:'persistente-coder'};
  const bound:AgentRow={...parent,sessionId:'SESSION-BOUND',agentId:'AGENT-BOUND',binding:{projectId:'PROJECT-DEMO',taskId:'TASK-DEMO',runId:'RUN-DEMO',attempt:1,roleId:'ROLE-EXPLICITO'},observedRole:'alias-observado'};
  const mock=await installApiMocks(page,{agents:{...feed([parent,child,bound]),sources:[{...local,observedAt:CHECKED_AT}]}});
  await page.goto('/#agentes');
  const panel=page.getByRole('region',{name:'Centro de control de agentes'});
  const active=panel.getByRole('region',{name:'En curso',exact:true});
  const idle=panel.getByRole('region',{name:'Inactivos',exact:true});
  await expect(active.getByText('persistente-coder',{exact:true})).toBeVisible();
  await expect(idle.getByText('Rol no observado',{exact:true})).toBeVisible();
  await expect(idle.getByText('ROLE-EXPLICITO',{exact:true})).toBeVisible();
  await expect(idle.getByText('alias-observado',{exact:true})).toHaveCount(0);
  await panel.getByRole('button',{name:'Detalle de AGENT-ROLE'}).click();
  let inspector=panel.getByRole('complementary',{name:'AGENT-ROLE'});
  await expect(inspector.getByText('Sin atribución explícita a un plan o tarea.')).toBeVisible();
  await expect(inspector.locator('dd').filter({hasText:/^persistente-coder$/})).toBeVisible();
  await expect(inspector.locator('dd').filter({hasText:/^Rol no observado$/})).toBeVisible();
  await panel.getByRole('searchbox',{name:'Agente, tarea o proyecto'}).fill('persistente-coder');
  await expect(active.getByRole('heading',{name:'AGENT-ROLE'})).toBeVisible();
  await expect(active.getByRole('heading',{name:'AGENT-NOROLE'})).toHaveCount(0);
  await expect(idle.getByRole('heading',{name:'AGENT-BOUND'})).toHaveCount(0);
  await panel.getByRole('searchbox').fill('');
  await panel.getByRole('button',{name:'Detalle de AGENT-NOROLE'}).click();
  inspector=panel.getByRole('complementary',{name:'AGENT-NOROLE'});
  await expect(inspector.locator('dd').filter({hasText:/^Rol no observado$/})).toBeVisible();
  await expect(inspector.locator('li').filter({hasText:/persistente-coder/})).toBeVisible();
  const axe=await new AxeBuilder({page}).withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa']).analyze();
  expect(axe.violations).toEqual([]);
  expect(mock.unexpectedApiRequests).toEqual([]);expect(mock.externalRequests).toEqual([]);
});

test('observed title sanitizer is idempotent after removing separators and truncating',()=>{
  const separated=sanitizeObservedTitle('e\u200B\u0301');
  expect(separated).toBe('é');
  expect(sanitizeObservedTitle(separated)).toBe(separated);
  for(const raw of ['e\u200B\u0301','  Sesión\u202e ficticia\u0085  de\tprueba  ','x'.repeat(OBSERVED_TITLE_MAX_LENGTH+50),'<img src=x onerror=alert(1)>']){
    const once=sanitizeObservedTitle(raw);
    expect(once).toBeTruthy();
    expect(sanitizeObservedTitle(once)).toBe(once);
    expect(once).toBe(sanitizeApiObservedTitle(raw));
  }
  expect(sanitizeObservedTitle('\u0000\u202e \n')).toBeUndefined();
  expect(sanitizeApiObservedTitle('\u0000\u202e \n')).toBeUndefined();
  const boundaryCases=[
    `A${'q\u0301'.repeat(100)}`,
    `${'x'.repeat(158)}e\u0301${'z'.repeat(20)}`,
  ];
  for(const raw of boundaryCases){
    expect(Array.from(raw).length).toBeGreaterThan(OBSERVED_TITLE_MAX_LENGTH);
    const once=sanitizeObservedTitle(raw);
    expect(once).toBeTruthy();
    expect(once).toBe(sanitizeApiObservedTitle(raw));
    expect(once!.normalize('NFC')).toBe(once);
    expect(Array.from(once!).length).toBeLessThanOrEqual(OBSERVED_TITLE_MAX_LENGTH);
    expect(sanitizeObservedTitle(once)).toBe(once);
    expect(sanitizeApiObservedTitle(once)).toBe(once);
  }
  expect(sanitizeObservedTitle(boundaryCases[1]!)).toBe(`${'x'.repeat(158)}é…`);
});

test('agent console shows mutable observed titles and explicit project labels without treating untrusted text as HTML',async({page})=>{
  const local={...source,adapter:'opencode',mode:'external' as const};
  const xssTitle='Título <img src=x onerror="window.__titleXss=1"> ficticio';
  const base:AgentRow={...waiting,instanceId:local.instanceId,mode:'external',adapter:local.adapter,effectiveState:'active',revision:1,
    observedTitle:xssTitle};
  const parent:AgentRow={...base,sessionId:'SESSION-PARENT',agentId:'AGENT-PARENT',
    observedWorkspace:{folder:'worktree-demo',name:'@fixture/project',version:'1.2.3'},
    binding:{projectId:'PROJECT-DEMO',taskId:'TASK-PARENT',runId:'RUN-PARENT',attempt:1,roleId:'ROLE-ORCH'}};
  const child:AgentRow={...base,sessionId:'SESSION-CHILD',agentId:'AGENT-CHILD',parentSessionId:'SESSION-PARENT',
    observedTitle:undefined,binding:null,usage:null,model:null};
  const unbound:AgentRow={...base,sessionId:'SESSION-UNBOUND',agentId:'AGENT-UNBOUND',observedTitle:undefined,
    binding:null,usage:null,model:null,effectiveState:'idle'};
  const updatedParent:AgentRow={...parent,observedTitle:'Título ficticio actualizado',revision:2,
    events:[...parent.events,{revision:2,at:CHECKED_AT,state:'active',kind:'heartbeat',referenceId:null}]};
  const mock=await installApiMocks(page,{agents:(_url,n)=>({...feed(n===1?[parent,child,unbound]:[updatedParent,child,unbound]),sources:[local]})});
  await page.goto('/#agentes');
  const panel=page.getByRole('region',{name:'Centro de control de agentes'});
  const row=(agentId:string)=>panel.locator('li.session-row').filter({has:page.getByRole('heading',{name:agentId,exact:true})});
  await expect(row('AGENT-PARENT').getByText('Título de sesión',{exact:true})).toBeVisible();
  await expect(row('AGENT-PARENT').getByText(xssTitle,{exact:true})).toBeVisible();
  await expect(row('AGENT-PARENT').getByText('Proyecto',{exact:true})).toBeVisible();
  await expect(row('AGENT-PARENT').getByText('@fixture/project',{exact:true})).toBeVisible();
  await expect(row('AGENT-PARENT').getByText('worktree-demo',{exact:true})).toBeVisible();
  await expect(row('AGENT-PARENT').getByText('1.2.3',{exact:true})).toBeVisible();
  await expect(row('AGENT-PARENT').getByText('PROJECT-DEMO',{exact:true})).toBeVisible();
  await expect(row('AGENT-PARENT').getByText('TASK-PARENT',{exact:true})).toBeVisible();
  await expect(row('AGENT-PARENT').locator('img')).toHaveCount(0);
  expect(await page.evaluate(()=>(window as {__titleXss?:number}).__titleXss)).toBeUndefined();
  await expect(row('AGENT-CHILD').getByText('Título no observado',{exact:true})).toBeVisible();
  await expect(row('AGENT-CHILD').getByText(xssTitle,{exact:true})).toHaveCount(0);
  await expect(row('AGENT-UNBOUND').getByText('Proyecto no observado',{exact:true})).toBeVisible();
  await panel.getByRole('button',{name:'Detalle de AGENT-PARENT'}).click();
  let inspector=panel.getByRole('complementary',{name:'AGENT-PARENT'});
  await expect(inspector.getByText('Título observado en OpenCode',{exact:true})).toBeVisible();
  await expect(inspector.getByText(xssTitle,{exact:true})).toBeVisible();
  await expect(inspector.getByText('Proyecto',{exact:true})).toBeVisible();
  await expect(inspector.getByText('@fixture/project',{exact:true})).toBeVisible();
  await expect(inspector.getByText('PROJECT-DEMO',{exact:true})).toBeVisible();
  await expect(inspector.getByText('Título de esta sesión en OpenCode; puede contener fragmentos o resúmenes de mensajes y no es el nombre de la tarea.',{exact:true})).toBeVisible();
  await expect(inspector.getByText('Se guarda en el snapshot local privado 0600 aunque la API remota omita el título.',{exact:true})).toBeVisible();
  await panel.getByRole('button',{name:'Detalle de AGENT-UNBOUND'}).click();
  inspector=panel.getByRole('complementary',{name:'AGENT-UNBOUND'});
  await expect(inspector.getByText('Título no observado',{exact:true})).toBeVisible();
  await expect(inspector.getByText('Proyecto no observado',{exact:true})).toBeVisible();
  await expect(inspector.getByText('Sin versión declarada',{exact:true})).toBeVisible();
  await expect(inspector.getByText('Sin atribución explícita a un plan o tarea.',{exact:true})).toBeVisible();
  await panel.getByRole('button',{name:'Actualizar ahora'}).click();
  await expect(row('AGENT-PARENT').getByText('Título ficticio actualizado',{exact:true})).toBeVisible();
  await expect(panel.getByText(xssTitle,{exact:true})).toHaveCount(0);
  await page.setViewportSize({width:390,height:844});
  await expect(row('AGENT-PARENT').getByText('@fixture/project',{exact:true})).toBeVisible();
  await expect(row('AGENT-PARENT').getByText('1.2.3',{exact:true})).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  const axe=await new AxeBuilder({page}).withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa']).analyze();
  expect(axe.violations).toEqual([]);
  expect(mock.unexpectedApiRequests).toEqual([]);expect(mock.externalRequests).toEqual([]);
});

test('agent console shows MCP DI usage labels with OpenCode title, null binding, row and inspector open, and keyboard refresh true to false',async({page})=>{
  const local={...source,adapter:'opencode',mode:'external' as const};
  const usageRow=(observed:boolean):AgentRow=>({...waiting,instanceId:local.instanceId,mode:'external',adapter:local.adapter,
    sessionId:'SESSION-USAGE-YES',agentId:'AGENT-USAGE-YES',binding:null,model:null,usage:null,
    observedTitle:'Título sintético observado',effectiveState:'idle',revision:1,mcpUsageObserved:observed,
    events:[{revision:1,at:CHECKED_AT,state:'idle',kind:'registered',referenceId:null}]});
  const unverified:AgentRow={...stale,instanceId:local.instanceId,mode:'external',adapter:local.adapter,
    sessionId:'SESSION-USAGE-NO',agentId:'AGENT-USAGE-NO',mcpUsageObserved:false};
  const fixtureSource={...source,instanceId:'INSTANCE-FIXTURE',status:'observed' as const,observedAt:CHECKED_AT};
  const fixtureRow:AgentRow={...waiting,instanceId:fixtureSource.instanceId,sessionId:'SESSION-USAGE-FIXTURE',agentId:'AGENT-USAGE-FIXTURE'};
  const mock=await installApiMocks(page,{agents:(_url,n)=>({...feed([usageRow(n===1),unverified,fixtureRow]),sources:[local,fixtureSource]})});
  await page.goto('/#agentes');
  const panel=page.getByRole('region',{name:'Centro de control de agentes'});
  const row=(agentId:string)=>panel.locator('li.session-row').filter({has:page.getByRole('heading',{name:agentId,exact:true})});
  await expect(row('AGENT-USAGE-YES').getByText('Inactivo',{exact:true})).toBeVisible();
  await expect(row('AGENT-USAGE-YES').getByText('Título sintético observado',{exact:true})).toBeVisible();
  await expect(row('AGENT-USAGE-YES').getByText('Sin tarea asignada',{exact:true})).toBeVisible();
  await expect(row('AGENT-USAGE-YES').getByText('Proyecto no observado',{exact:true})).toBeVisible();
  await expect(row('AGENT-USAGE-YES').getByText('Uso de DI observado',{exact:true})).toBeVisible();
  await expect(row('AGENT-USAGE-YES').getByText('No verificado',{exact:true})).toHaveCount(0);
  await expect(row('AGENT-USAGE-NO').getByText('No verificado',{exact:true})).toBeVisible();
  await expect(row('AGENT-USAGE-NO').getByText('Uso de DI observado',{exact:true})).toHaveCount(0);
  await expect(row('AGENT-USAGE-NO').getByText('Desconectado',{exact:true})).toBeVisible();
  await expect(row('AGENT-USAGE-FIXTURE').getByText(/Uso de DI observado|No verificado/)).toHaveCount(0);
  await panel.getByRole('button',{name:'Detalle de AGENT-USAGE-YES'}).click();
  const inspector=panel.getByRole('complementary',{name:'AGENT-USAGE-YES'});
  await expect(inspector.getByText('Título observado en OpenCode',{exact:true})).toBeVisible();
  await expect(inspector.getByText('Título sintético observado',{exact:true})).toBeVisible();
  await expect(inspector.getByText('Proyecto no observado',{exact:true})).toBeVisible();
  await expect(inspector.getByText('Sin atribución explícita a un plan o tarea.',{exact:true})).toBeVisible();
  await expect(inspector.getByText('Uso de herramientas DI',{exact:true})).toBeVisible();
  await expect(inspector.getByText('Uso de DI observado',{exact:true})).toBeVisible();
  await expect(inspector.getByText('Rol no observado',{exact:true})).toBeVisible();
  const refresh=panel.getByRole('button',{name:'Actualizar ahora'});
  await refresh.focus();
  await page.keyboard.press('Enter');
  await expect(row('AGENT-USAGE-YES').getByText('No verificado',{exact:true})).toBeVisible();
  await expect(row('AGENT-USAGE-YES').getByText('Uso de DI observado',{exact:true})).toHaveCount(0);
  await expect(inspector.getByText('Uso de herramientas DI',{exact:true})).toBeVisible();
  await expect(inspector.getByText('No verificado',{exact:true})).toBeVisible();
  await expect(inspector.getByText('Uso de DI observado',{exact:true})).toHaveCount(0);
  await expect(inspector.getByText('Título sintético observado',{exact:true})).toBeVisible();
  await expect(row('AGENT-USAGE-YES').getByText('Inactivo',{exact:true})).toBeVisible();
  await expect(row('AGENT-USAGE-YES').getByText('Sin tarea asignada',{exact:true})).toBeVisible();
  await expect(row('AGENT-USAGE-NO').getByText('No verificado',{exact:true})).toBeVisible();
  await expect(row('AGENT-USAGE-FIXTURE').getByText(/Uso de DI observado|No verificado/)).toHaveCount(0);
  const axe=await new AxeBuilder({page}).withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa']).analyze();
  expect(axe.violations).toEqual([]);
  expect(mock.agentsRequests).toHaveLength(2);
  expect(mock.unexpectedApiRequests).toEqual([]);expect(mock.externalRequests).toEqual([]);
});

test('agent console degrades a true MCP usage label to unverified on refresh error and preserves independent fields',async({page})=>{
  const local={...source,adapter:'opencode',mode:'external' as const};
  const observed:AgentRow={...waiting,instanceId:local.instanceId,mode:'external',adapter:local.adapter,
    sessionId:'SESSION-USAGE-ERROR',agentId:'AGENT-USAGE-ERROR',binding:null,observedTitle:'Título sintético de error',
    mcpUsageObserved:true};
  const mock=await installApiMocks(page,{agents:(_url,n)=>n===1?{...feed([observed]),sources:[local]}:{httpStatus:503}});
  await page.goto('/#agentes');
  const panel=page.getByRole('region',{name:'Centro de control de agentes'});
  const row=()=>panel.locator('li.session-row').filter({has:page.getByRole('heading',{name:'AGENT-USAGE-ERROR',exact:true})});
  await expect(row().getByText('Uso de DI observado',{exact:true})).toBeVisible();
  await panel.getByRole('button',{name:'Detalle de AGENT-USAGE-ERROR'}).click();
  const inspector=panel.getByRole('complementary',{name:'AGENT-USAGE-ERROR'});
  await expect(inspector.getByText('Uso de DI observado',{exact:true})).toBeVisible();
  const refresh=panel.getByRole('button',{name:'Actualizar ahora'});
  await refresh.focus();
  await page.keyboard.press('Enter');
  await expect(panel.getByRole('status',{name:'Estado del registro'})).toHaveText('No se pudo actualizar; conexión desconocida');
  await expect(row().getByText('No verificado',{exact:true})).toBeVisible();
  await expect(row().getByText('Uso de DI observado',{exact:true})).toHaveCount(0);
  await expect(inspector.getByText('Uso de herramientas DI',{exact:true})).toBeVisible();
  await expect(inspector.getByText('No verificado',{exact:true})).toBeVisible();
  await expect(inspector.getByText('Uso de DI observado',{exact:true})).toHaveCount(0);
  await expect(row().getByText('Título sintético de error',{exact:true})).toBeVisible();
  await expect(row().getByText('Desconocido',{exact:true})).toBeVisible();
  await expect(row().getByText('Sin tarea asignada',{exact:true})).toBeVisible();
  expect(mock.agentsRequests).toHaveLength(2);
  expect(mock.unexpectedApiRequests).toEqual([]);expect(mock.externalRequests).toEqual([]);
});

test('agent console omits MCP usage labels for an older OpenCode feed and never adds the field on refresh error',async({page})=>{
  const local={...source,adapter:'opencode',mode:'external' as const};
  const oldOpenCode:AgentRow={...waiting,instanceId:local.instanceId,mode:'external',adapter:local.adapter,
    sessionId:'SESSION-OLD-OPENCODE',agentId:'AGENT-OLD-OPENCODE',binding:null,observedTitle:'Título sintético antiguo'};
  const mock=await installApiMocks(page,{agents:(_url,n)=>n===1?{...feed([oldOpenCode]),sources:[local]}:{httpStatus:503}});
  await page.goto('/#agentes');
  const panel=page.getByRole('region',{name:'Centro de control de agentes'});
  const row=()=>panel.locator('li.session-row').filter({has:page.getByRole('heading',{name:'AGENT-OLD-OPENCODE',exact:true})});
  await expect(panel.getByText(/Uso de DI observado|No verificado/)).toHaveCount(0);
  await panel.getByRole('button',{name:'Detalle de AGENT-OLD-OPENCODE'}).click();
  const inspector=panel.getByRole('complementary',{name:'AGENT-OLD-OPENCODE'});
  await expect(inspector.getByText('Uso de herramientas DI',{exact:true})).toHaveCount(0);
  await panel.getByRole('button',{name:'Actualizar ahora'}).click();
  await expect(panel.getByRole('status',{name:'Estado del registro'})).toHaveText('No se pudo actualizar; conexión desconocida');
  await expect(panel.getByText(/Uso de DI observado|No verificado/)).toHaveCount(0);
  await expect(inspector.getByText('Uso de herramientas DI',{exact:true})).toHaveCount(0);
  await expect(row().getByText('Título sintético antiguo',{exact:true})).toBeVisible();
  await expect(row().getByText('Desconocido',{exact:true})).toBeVisible();
  expect(mock.agentsRequests).toHaveLength(2);
  expect(mock.unexpectedApiRequests).toEqual([]);expect(mock.externalRequests).toEqual([]);
});

test('agent console empty and not configured, keyboard and mobile',async({page},info)=>{
  await page.setViewportSize({width:390,height:844});
  const mock=await installApiMocks(page,{agents:(_u,n)=>n===1?{...feed([]),status:'not-configured',sources:[]}:n===2?feed([]):feed()});
  await page.goto('/#agentes');const panel=page.getByRole('region',{name:'Centro de control de agentes'});
  await expect(panel.getByRole('status',{name:'Estado del registro'})).toHaveText('Registro sin configurar');
  await panel.getByRole('button',{name:'Actualizar ahora'}).focus();await page.keyboard.press('Enter');
  await expect(panel.getByText('No hay sesiones registradas.')).toBeVisible();
  await panel.getByRole('button',{name:'Actualizar ahora'}).click();
  await expect(panel.getByRole('heading',{name:'AGENT-ONE'})).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({path:info.outputPath('dashboard-agents-mobile.png'),fullPage:true});
  expect(mock.unexpectedApiRequests).toEqual([]);
});
