import { expect,test } from '@playwright/test';
import { CHECKED_AT,installApiMocks } from './support/api-mocks';
import type { AgentFeed } from '../src/agent-console.component';
const base={schemaVersion:1,readOnly:true,executionAuthorized:false,capacityVerified:false,networkUsed:false,trust:'local-reported-unverified',status:'ok',checkedAt:CHECKED_AT};
const pool={provider:'opencode-go',poolRef:'abcdef0123456789',observedAt:CHECKED_AT,state:'fresh-complete',level:'checkpoint',advice:'checkpoint-before-new-work',operatorRequired:false,providerBlocked:null,nextPollAt:'2026-12-24T12:01:00.000Z',retryAt:null,pollState:'cooldown',windowCount:1,omittedWindows:0,windows:[{bucketRef:'abcdef012345',kind:'rolling',usedPercent:92,resetsAt:'2026-12-24T13:00:00.000Z',serverLimited:false}]};
const response=(items:unknown[])=>({...base,total:items.length,omitted:0,items});
const feed=(value:unknown):AgentFeed=>({schemaVersion:1,checkedAt:CHECKED_AT,status:'not-configured',sources:[],sessions:[],readOnly:true,quotaObservation:value});
test('agent console shows observed quota even without active agents; refresh marks stale and does not request provider or another API',async({page})=>{
 const stale={...pool,state:'stale',level:'unknown',advice:'refresh-required',windows:[],omittedWindows:1};const mock=await installApiMocks(page,{agents:(_url,n)=>feed(n===1?response([pool]):response([stale]))});
 await page.goto('/#agentes');const panel=page.getByRole('region',{name:'Cuotas de proveedores'});await expect(panel.getByText('OpenCode Go / Plus')).toBeVisible();await expect(panel.getByText('92 % usado')).toBeVisible();await expect(panel.getByText('Guardar checkpoint ≥ 90 %')).toBeVisible();await expect(panel.getByText('Sondeo: En espera')).toBeVisible();
 await page.setViewportSize({width:320,height:800});await expect(panel).toBeVisible();expect(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
 await page.getByRole('button',{name:'Actualizar ahora',exact:true}).click();await expect(panel.getByText('Observación caducada')).toBeVisible();await expect(panel.getByText('92 % usado')).toHaveCount(0);await expect(panel.getByText('Nivel desconocido')).toBeVisible();expect(mock.externalRequests).toEqual([]);expect(mock.unexpectedApiRequests).toEqual([]);
});
test('unknown malformed or remote quota cannot show use or private data',async({page})=>{
 const bad={...pool,privateField:'UNTRUSTED-QUOTA-FIXTURE'};await installApiMocks(page,{agents:(_url,n)=>feed(n===1?response([bad]):{...base,status:'remote-disabled',total:0,omitted:0,items:[]})});
 await page.goto('/#agentes');const panel=page.getByRole('region',{name:'Cuotas de proveedores'});await expect(panel.getByText('Caché no disponible')).toBeVisible();await expect(panel.getByText('UNTRUSTED-QUOTA-FIXTURE')).toHaveCount(0);await expect(panel.getByText('92 % usado')).toHaveCount(0);await page.getByRole('button',{name:'Actualizar ahora',exact:true}).click();await expect(panel.getByText('Cuotas locales no disponibles en acceso remoto')).toBeVisible();
});
