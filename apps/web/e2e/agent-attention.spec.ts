import AxeBuilder from '@axe-core/playwright';
import { expect,test } from '@playwright/test';
import { projectAgentAttention } from '../../api/src/delivery/agent-attention';
import type { AgentFeed,AgentRow } from '../src/agent-console.component';
import { CHECKED_AT,installApiMocks } from './support/api-mocks';

const at=(ms=0)=>new Date(Date.parse(CHECKED_AT)+ms).toISOString();
const real={instanceId:'INSTANCE-REAL',adapter:'opencode',version:'2.6.6',mode:'external' as const,status:'observed' as const,observedAt:at()};
const fixture={instanceId:'INSTANCE-FIXTURE',adapter:'fixture',version:'1',mode:'fixture' as const,status:'observed' as const,observedAt:at()};
const missing={instanceId:'INSTANCE-MISSING',adapter:'opencode',version:'2.6.6',mode:'external' as const,status:'unknown' as const,observedAt:null};
const link={projectId:'PROJECT-DEMO',taskId:'TASK-DEMO',roleId:'ROLE-DEMO',runId:'RUN-DEMO',attempt:1};
const question={id:'QUESTION-REAL',revision:1,kind:'ordinary',state:'pending',createdAt:at(),expiresAt:at(60_000),prompt:'Fixture private text /tmp/example',options:[] as {id:string;label:string}[],allowText:true};
type Source=AgentFeed['sources'][number];
type Row=AgentRow&{state:'active'|'idle'|'waiting-for-human'|'failed';questions?:typeof question[]};
function row(source:Source,id:string,time:number,revision:number,state:Row['state']='waiting-for-human',q={...question,id:`QUESTION-${id}`}):Row {
  const checkedAt=at(time);
  return {instanceId:source.instanceId,sessionId:`SESSION-${id}`,agentId:`AGENT-${id}`,adapter:source.adapter,adapterVersion:source.version,
    mode:source.mode,binding:link,model:null,startedAt:at(),heartbeatAt:checkedAt,lastActivityAt:at(),state,effectiveState:state,
    revision,usage:null,readOnly:true,questions:[q],events:[{revision,at:checkedAt,state,kind:'registered',referenceId:null}]};
}
function projected(sessions:Row[],sources:Source[],time=0,status:AgentFeed['status']='ok'):AgentFeed{
  const snapshot={schemaVersion:1 as const,readOnly:true as const,checkedAt:at(time),status,sources,sessions};
  const attention=projectAgentAttention(snapshot);
  expect(attention.status).toBe('projected');
  return {...snapshot,attention};
}
const fixtureRow=(time=0,revision=1)=>row(fixture,'FIXTURE',time,revision,'waiting-for-human',{
  ...question,id:'QUESTION-FIXTURE',kind:'permission',expiresAt:at(180_000),options:[{id:'OPTION-DENY',label:'Denegar'}],allowText:false});

test('read-only queue uses real projection fixture for pending, expiry, explicit resolution, reopening and connection loss',async({page})=>{
  const observed=(time:number)=>[{...real,observedAt:at(time)},{...fixture,observedAt:at(time)},missing];
  const failure={...row(real,'FAILED',0,1,'failed'),questions:[]};
  const wait={...row(real,'WAIT',0,1),questions:[]};
  const initial=projected([row(real,'REAL',0,1),failure,wait,fixtureRow()],observed(0),0,'partial');
  const expired=projected([row(real,'REAL',60_000,2),fixtureRow(60_000,2)],observed(60_000),60_000,'partial');
  const answered=projected([row(real,'REAL',61_000,3,'idle',{...question,revision:2,state:'answered'}),fixtureRow(61_000,3)],observed(61_000),61_000,'partial');
  const reopened=projected([row(real,'REAL',62_000,4,'waiting-for-human',{...question,revision:3,expiresAt:at(180_000)}),fixtureRow(62_000,4)],observed(62_000),62_000,'partial');
  const unknown=projected([{...row(real,'REAL',62_000,4),effectiveState:'unknown'},fixtureRow(63_000,5)],
    [{...real,status:'unknown',observedAt:at(62_000)},{...fixture,observedAt:at(63_000)},missing],63_000,'partial');
  const recovery=projected([row(real,'REAL',64_000,5,'waiting-for-human',{...question,revision:3,expiresAt:at(180_000)}),fixtureRow(64_000,6)],observed(64_000),64_000,'partial');
  const malformed={...recovery,attention:{...(recovery.attention as object),prompt:'Fixture private payload'}};
  const sequence=[initial,expired,answered,reopened,unknown,{httpStatus:503},recovery,malformed];
  const mock=await installApiMocks(page,{agents:(_url,n)=>sequence[Math.min(n-1,sequence.length-1)]});
  await page.setViewportSize({width:390,height:844});
  await page.goto('/#agentes');
  const queue=page.getByRole('region',{name:'Bandeja de atención'});
  const external=queue.getByRole('group',{name:'Alertas externas'});
  const simulated=queue.getByRole('group',{name:'Alertas de simulación'});
  await expect(external.getByText('Pregunta pendiente',{exact:true})).toBeVisible();
  await expect(external.getByText('AGENT-REAL · TASK-DEMO')).toBeVisible();
  await expect(external.getByText('Observación de fuente desconocida')).toBeVisible();
  await expect(external.getByText('Fallo reportado')).toBeVisible();
  await expect(external.getByText('Espera de intervención humana')).toBeVisible();
  await expect(external.getByText('Sin plazo explícito observado.')).toBeVisible();
  await expect(simulated.getByText('Solicitud de permiso pendiente')).toBeVisible();
  await expect(simulated.getByText('Simulación · sin efectos reales')).toBeVisible();
  await expect(queue.getByText('Cobertura incompleta del registro; no demuestra ausencia de actividad.')).toBeVisible();
  await expect(queue.getByRole('button')).toHaveCount(0);
  await expect(queue.getByText(/Fixture private/)).toHaveCount(0);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  const audit=await new AxeBuilder({page}).include('app-agent-attention').withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa']).analyze();
  expect(audit.violations).toEqual([]);
  const refresh=page.getByRole('button',{name:'Actualizar ahora'});
  await refresh.click();
  await expect(external.getByText('Pregunta caducada')).toBeVisible();
  await expect(external.getByText('Pregunta pendiente',{exact:true})).toHaveCount(0);
  await refresh.click();
  await expect(external.getByText('Pregunta caducada')).toHaveCount(0);
  const resolution=external.getByText('Respuestas observadas (1)',{exact:true});
  await expect(resolution).toBeVisible();
  await resolution.focus();await page.keyboard.press('Enter');
  await expect(external.getByText('QUESTION-REAL · SESSION-REAL · Respuesta observada')).toBeVisible();
  await refresh.click();
  await expect(external.getByText('Pregunta pendiente',{exact:true})).toBeVisible();
  await expect(external.getByText('Respuesta observada',{exact:false})).toHaveCount(0);
  await refresh.click();
  await expect(external.getByText('Pregunta pendiente',{exact:true})).toHaveCount(0);
  await expect(external.getByText('Observación de fuente desconocida')).toHaveCount(2);
  await expect(external.getByText('Respuesta observada',{exact:false})).toHaveCount(0);
  await refresh.click();
  await expect(queue.getByText('Bandeja no disponible. No se confirman alertas ni resoluciones actuales.')).toBeVisible();
  await expect(queue.getByRole('group')).toHaveCount(0);
  await refresh.click();
  await expect(external.getByText('Pregunta pendiente',{exact:true})).toBeVisible();
  await refresh.click();
  await expect(queue.getByText('Bandeja no disponible. No se confirman alertas ni resoluciones actuales.')).toBeVisible();
  await expect(queue.getByText(/Fixture private/)).toHaveCount(0);
  await expect(page.getByRole('heading',{name:'AGENT-REAL',exact:true})).toBeVisible(); // feed still usable
  expect(mock.unexpectedApiRequests).toEqual([]);expect(mock.externalRequests).toEqual([]);expect(mock.questionActions).toEqual([]);expect(mock.controlActions).toEqual([]);
});

test('bounded projected queue reports omitted alerts separately and distinguishes unconfigured observation from no alerts',async({page})=>{
  const extra={...real,instanceId:'INSTANCE-EXTRA'};
  const rows=Array.from({length:64},(_,i)=>row(real,`REAL-${i}`,0,1));
  rows.push(row(extra,'EXTRA',0,1),fixtureRow());
  const full=projected(rows,[real,extra,fixture]);
  const missingRegistry=projected([],[],0,'not-configured');
  const mock=await installApiMocks(page,{agents:(_url,n)=>n===1?full:missingRegistry});
  await page.goto('/#agentes');const queue=page.getByRole('region',{name:'Bandeja de atención'});
  const external=queue.getByRole('group',{name:'Alertas externas'}),simulated=queue.getByRole('group',{name:'Alertas de simulación'});
  await expect(external.getByRole('listitem')).toHaveCount(64);
  await expect(external.getByText('1 alertas adicionales no mostradas por límite de la vista.')).toBeVisible();
  await expect(simulated.getByText('1 alertas adicionales no mostradas por límite de la vista.')).toBeVisible();
  await expect(simulated.getByRole('listitem')).toHaveCount(0);
  await page.getByRole('button',{name:'Actualizar ahora'}).click();
  await expect(queue.getByText('Registro sin configurar; no hay observación.')).toBeVisible();
  await expect(queue.getByText('Sin alertas observadas en esta consulta.')).toHaveCount(0);
  expect(mock.unexpectedApiRequests).toEqual([]);expect(mock.externalRequests).toEqual([]);
});
