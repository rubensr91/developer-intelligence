import { expect,test } from '@playwright/test';
import { CHECKED_AT,installApiMocks } from './support/api-mocks';
import type { AgentFeed } from '../src/agent-console.component';

const common={schemaVersion:1,readOnly:true,executionAuthorized:false,coverage:'last-record-only'};
const observation={schemaVersion:1,observedAt:CHECKED_AT,operation:'output',status:'partial',selectedCount:1,
  omittedCount:null,sourceBytes:815,responseBytes:934,estimatedTokens:{before:204,after:150,method:'heuristic-utf8-bytes-div-4-v1'},
  observedTokens:null,executionAuthorized:false};
function feed(value:unknown):AgentFeed {
  return {schemaVersion:1,checkedAt:CHECKED_AT,status:'not-configured',sources:[],sessions:[],readOnly:true,contextGatewayObservation:value};
}
test('compactador displays truthful local measurements, missing values and stale state without a second endpoint',async({page})=>{
  const mock=await installApiMocks(page,{agents:(_url,n)=>feed(n===1?{...common,status:'observed',observation}:{...common,status:'stale',observation:null})});
  await page.goto('/#agentes');
  const panel=page.getByRole('region',{name:'Observación del compactador'});
  await expect(panel.getByText('Última respuesta observada')).toBeVisible();
  await expect(panel.getByText('Salida compactada · Parcial',{exact:false})).toBeVisible();
  await expect(panel.getByText('815',{exact:true})).toBeVisible();
  await expect(panel.getByText('934',{exact:true})).toBeVisible();
  await expect(panel.getByText('204 → 150',{exact:true})).toBeVisible();
  await expect(panel.getByText('Desconocido',{exact:true})).toBeVisible();
  await expect(panel.getByText('No observados',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Actualizar ahora',exact:true}).click();
  await expect(panel.getByText('Última observación caducada')).toBeVisible();
  await expect(panel.getByText('934',{exact:true})).toHaveCount(0);
  expect(mock.unexpectedApiRequests).toEqual([]);expect(mock.externalRequests).toEqual([]);
});
test('malformed or extra metadata is never shown as an observation',async({page})=>{
  await installApiMocks(page,{agents:feed({...common,status:'observed',observation:{...observation,privateText:'UNTRUSTED-FIXTURE',observedTokens:99}})});
  await page.goto('/#agentes');
  const panel=page.getByRole('region',{name:'Observación del compactador'});
  await expect(panel.getByText('Observación no disponible')).toBeVisible();
  await expect(panel.getByText('UNTRUSTED-FIXTURE')).toHaveCount(0);
  await expect(panel.getByText('934',{exact:true})).toHaveCount(0);
});
