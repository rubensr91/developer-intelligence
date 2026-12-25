import { expect,test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import type { ControlAction, ControlFeed, ControlSession } from '../src/agent-control-panel.component';
import { CHECKED_AT,installApiMocks } from './support/api-mocks';

const initial:ControlSession={binding:{instanceId:'INSTANCE-DEMO',sessionId:'SESSION-CONTROL',taskId:'TASK-DEMO',runId:'RUN-DEMO',attempt:1,revision:1,planDigest:'a'.repeat(64),ledgerGeneration:1},
  mode:'fixture',source:'fixture',capabilities:['pause','resume','cancel'],capabilityProof:'synthetic-only',available:['pause','cancel'],observedState:'active',pendingAction:null,receipt:null,
  ledger:{phase:'dispatched_manually',reservationRetained:true,retainedWallMs:300000,attempts:1,generation:1,executionAuthorized:false},audit:[],checkedAt:CHECKED_AT,executionAuthorized:false};
const feed=(session:ControlSession|null=initial):ControlFeed=>({schemaVersion:1,mode:session?'fixture':'not-configured',session,checkedAt:CHECKED_AT,executionAuthorized:false});
test('control requires explicit confirmation, shows ACK separate from observed state and retains cancel reservation',async({page},info)=>{
  let state=initial;
  const mock=await installApiMocks(page,{control:()=>feed(state),controlAction:(r:ControlAction)=>{
    const ack={requestId:r.requestId,action:r.action,status:'acknowledged' as const,checkedAt:CHECKED_AT,simulated:true as const};
    state={...state,binding:{...state.binding,revision:state.binding.revision+1},pendingAction:r.action,available:[],receipt:ack,
      ledger:{...state.ledger,phase:r.action==='cancel'?'cancel_requested':state.ledger.phase}};return ack;
  }});
  await page.goto('/#agentes');const panel=page.getByRole('region',{name:'Acciones supervisadas'});
  await expect(panel.getByText('Simulación local:',{exact:false})).toBeVisible();
  await panel.getByRole('button',{name:'Solicitar pausa'}).click();expect(mock.controlActions).toHaveLength(0);
  await panel.getByRole('button',{name:'Confirmar pausa simulada'}).click();
  await expect(panel.getByText('Pausa',{exact:true})).toBeVisible();await expect(panel.getByText('Activo',{exact:true})).toBeVisible();
  expect(mock.controlActions[0]).toMatchObject({action:'pause',confirmation:'pause',revision:1,ledgerGeneration:1});
  state={...state,binding:{...state.binding,revision:3},pendingAction:null,observedState:'paused',available:['resume','cancel']};
  await panel.getByRole('button',{name:'Actualizar controles'}).click();await expect(panel.getByText('Pausado',{exact:true})).toBeVisible();
  await panel.getByRole('button',{name:'Solicitar cancelación'}).click();expect(mock.controlActions).toHaveLength(1);
  await panel.getByRole('button',{name:'Confirmar cancelación simulada'}).click();await expect(panel.getByText('Parada solicitada.',{exact:false})).toBeVisible();
  await expect(panel.getByText('Retenida',{exact:true})).toBeVisible();await expect(panel.getByText('Pausado',{exact:true})).toBeVisible();
  const axe=await new AxeBuilder({page}).withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa']).analyze();expect(axe.violations).toEqual([]);
  await page.screenshot({path:info.outputPath('dashboard-agent-control.png'),fullPage:true});
  state={...state,binding:{...state.binding,revision:5},pendingAction:null,observedState:'stopped',available:[],ledger:{...state.ledger,phase:'cancelled',reservationRetained:false,retainedWallMs:0}};
  await panel.getByRole('button',{name:'Actualizar controles'}).click();await expect(panel.getByText('Detenido confirmado (simulación)')).toBeVisible();await expect(panel.getByText('Liquidada')).toBeVisible();
  expect(mock.controlActions).toHaveLength(2);expect(mock.externalRequests).toEqual([]);expect(mock.unexpectedApiRequests).toEqual([]);
});
test('uncertain response is not automatically retried and real controls stay off by default',async({page})=>{
  const mock=await installApiMocks(page,{control:(_u,n)=>n===1?feed(null):feed(initial),controlAction:()=>({httpStatus:503})});
  await page.goto('/#agentes');const panel=page.getByRole('region',{name:'Acciones supervisadas'});
  await expect(panel.getByText('Controles no configurados.')).toBeVisible();await expect(panel.getByRole('button',{name:'Solicitar pausa'})).toHaveCount(0);
  await panel.getByRole('button',{name:'Actualizar controles'}).click();
  await panel.getByRole('button',{name:'Solicitar pausa'}).click();await panel.getByRole('button',{name:'Confirmar pausa simulada'}).click();
  await expect(panel.getByText('Recepción desconocida. No se reenvía automáticamente.')).toBeVisible();
  await expect(panel.getByRole('button',{name:'Solicitar pausa'})).toHaveCount(0);expect(mock.controlActions).toHaveLength(1);
});
