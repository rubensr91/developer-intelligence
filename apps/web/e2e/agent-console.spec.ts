import AxeBuilder from '@axe-core/playwright';
import { expect,test } from '@playwright/test';
import type { AgentFeed, AgentRow } from '../src/agent-console.component';
import { CHECKED_AT,installApiMocks } from './support/api-mocks';

const source={instanceId:'INSTANCE-DEMO',adapter:'fixture',version:'1',mode:'fixture' as const,status:'observed' as const,observedAt:CHECKED_AT};
const metric={knownSubtotal:'0.03',knownObservations:1,missingObservations:1};
const unknown={knownSubtotal:null,knownObservations:0,missingObservations:2};
const waiting:AgentRow={instanceId:source.instanceId,sessionId:'SESSION-ONE',agentId:'AGENT-ONE',adapter:source.adapter,adapterVersion:source.version,mode:source.mode,
  binding:{projectId:'PROJECT-DEMO',taskId:'TASK-DEMO',runId:'RUN-DEMO',attempt:1,roleId:'ROLE-QA'},model:'fixture-model',
  startedAt:CHECKED_AT,heartbeatAt:CHECKED_AT,lastActivityAt:CHECKED_AT,effectiveState:'waiting-for-human',usage:[{id:'STREAM-DEMO',tokens:{knownSubtotal:120,knownObservations:1,missingObservations:1},estimatedCostUsd:metric,listPriceUsd:metric,balanceChargeUsd:unknown,allowanceConsumptionUsd:unknown}],
  events:[{revision:1,at:CHECKED_AT,state:'waiting-for-human',kind:'milestone',referenceId:'REF-DEMO'}],readOnly:true};
const stale:AgentRow={...waiting,sessionId:'SESSION-TWO',agentId:'AGENT-TWO',binding:null,model:null,effectiveState:'stale',usage:null,events:[{revision:1,at:CHECKED_AT,state:'active',kind:'registered',referenceId:null}]};
const feed=(sessions:AgentRow[]=[waiting,stale]):AgentFeed=>({schemaVersion:1,checkedAt:CHECKED_AT,status:'ok',sources:[source],sessions,readOnly:true});

test('agent console handles filters, detail, coverage and read-only state',async({page},info)=>{
  const mock=await installApiMocks(page,{agents:feed()});await page.goto('/');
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
  expect(mock.unexpectedApiRequests).toEqual([]);expect(mock.externalRequests).toEqual([]);
});

test('agent console reconnects via full snapshots, degrades cached active state, stops when leaving',async({page})=>{
  await page.clock.install();
  const active={...waiting,effectiveState:'active' as const};
  const mock=await installApiMocks(page,{agents:(_url,n)=>n===1?feed([active]):n===2?{httpStatus:503}:feed([waiting])});
  await page.goto('/#agentes');const panel=page.getByRole('region',{name:'Centro de control de agentes'});
  await expect(panel.getByRole('heading',{name:'AGENT-ONE'})).toBeVisible();
  await page.clock.fastForward(15_000);
  await expect(panel.getByRole('status')).toHaveText('No se pudo actualizar; conexión desconocida');
  await expect(panel.getByRole('listitem').getByText('Desconocido',{exact:true})).toBeVisible();
  await page.clock.fastForward(30_000);
  await expect(panel.getByRole('status')).toHaveText('Registro conectado');
  await expect(panel.getByRole('listitem').getByText('Requiere atención',{exact:true})).toBeVisible();
  const before=mock.agentsRequests.length;
  await page.getByRole('link',{name:'Resumen'}).click();
  await expect(panel).toHaveCount(0);
  await page.clock.fastForward(60_000);
  expect(mock.agentsRequests.length).toBe(before);
});

test('agent console empty and not configured, keyboard and mobile',async({page},info)=>{
  await page.setViewportSize({width:390,height:844});
  const mock=await installApiMocks(page,{agents:(_u,n)=>n===1?{...feed([]),status:'not-configured',sources:[]}:n===2?feed([]):feed()});
  await page.goto('/#agentes');const panel=page.getByRole('region',{name:'Centro de control de agentes'});
  await expect(panel.getByRole('status')).toHaveText('Registro sin configurar');
  await panel.getByRole('button',{name:'Actualizar ahora'}).focus();await page.keyboard.press('Enter');
  await expect(panel.getByText('No hay sesiones registradas.')).toBeVisible();
  await panel.getByRole('button',{name:'Actualizar ahora'}).click();
  await expect(panel.getByRole('heading',{name:'AGENT-ONE'})).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({path:info.outputPath('dashboard-agents-mobile.png'),fullPage:true});
  expect(mock.unexpectedApiRequests).toEqual([]);
});
