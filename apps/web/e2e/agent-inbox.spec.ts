import { expect,test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import type { QuestionAction, QuestionFeed, QuestionRow } from '../src/agent-question-inbox.component';
import { CHECKED_AT,installApiMocks } from './support/api-mocks';
const binding={instanceId:'INSTANCE-DEMO',sessionId:'SESSION-DEMO',taskId:'TASK-DEMO',runId:'RUN-DEMO',attempt:1,sessionRevision:1};
const question:QuestionRow={binding,question:{id:'QUESTION-DEMO',revision:1,kind:'ordinary',prompt:'¿Revisamos el contrato API?',options:[{id:'OPTION-YES',label:'Sí'}],allowText:true,
  createdAt:CHECKED_AT,expiresAt:'2026-12-24T12:10:00.000Z',state:'pending'},source:'fixture',mode:'fixture',canRespond:true,displayState:'pending',receipt:null};
const permission:QuestionRow={...question,binding:{...binding,sessionId:'SESSION-PERMISSION'},question:{...question.question,id:'QUESTION-PERMISSION',kind:'permission',prompt:'Solicitud de permiso',options:[{id:'OPTION-DENY',label:'Denegar'}],allowText:false}};
const feed=(rows:QuestionRow[]=[question,permission]):QuestionFeed=>({schemaVersion:1,checkedAt:CHECKED_AT,mode:'fixture',questions:rows,executionAuthorized:false});
test('explicit fixture reply, ACK and permission denial; no automatic sending',async({page},info)=>{
  let rows=[question,permission];
  const mock=await installApiMocks(page,{questions:()=>feed(rows),respond:(a:QuestionAction)=>{
    const ack={requestId:a.requestId,questionId:a.questionId,revision:a.revision,state:'acknowledged' as const,checkedAt:CHECKED_AT,simulated:true as const};
    rows=rows.map(r=>r.question.id===a.questionId?{...r,canRespond:false,displayState:r.question.kind==='permission'?'denied':'answered',receipt:ack}:r);
    return ack;
  }});
  await page.goto('/#agentes');const inbox=page.getByRole('region',{name:'Preguntas y decisiones'});
  await expect(inbox.getByText('¿Revisamos el contrato API?')).toBeVisible();
  expect(mock.questionActions).toHaveLength(0);
  await inbox.getByRole('button',{name:'Responder pregunta'}).click();await inbox.getByRole('combobox',{name:'Seleccionar respuesta'}).selectOption('OPTION-YES');expect(mock.questionActions).toHaveLength(0);
  await inbox.getByRole('button',{name:'Confirmar respuesta'}).click();
  await expect(inbox.getByText('Respondida',{exact:true})).toBeVisible();
  expect(mock.questionActions[0]).toMatchObject({...binding,questionId:'QUESTION-DEMO',revision:1,choiceId:'OPTION-YES',confirmation:'answer-question'});
  await inbox.getByRole('button',{name:'Revisar denegación'}).click();
  await expect(inbox.getByRole('button',{name:'Confirmar denegación'})).toBeVisible();
  await inbox.getByRole('button',{name:'Confirmar denegación'}).click();await expect(inbox.getByText('Denegada',{exact:true})).toBeVisible();
  expect(mock.questionActions[1].confirmation).toBe('deny-permission');
  expect(mock.questionActions).toHaveLength(2);expect(mock.externalRequests).toEqual([]);expect(mock.unexpectedApiRequests).toEqual([]);
  const axe=await new AxeBuilder({page}).withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa']).analyze();expect(axe.violations).toEqual([]);
  await page.screenshot({path:info.outputPath('dashboard-agent-inbox.png'),fullPage:true});
});
test('external, expired and uncertain responses stay disabled',async({page})=>{
  const external:QuestionRow={...question,binding:{...binding,sessionId:'SESSION-EXT'},question:{...question.question,id:'QUESTION-EXT'},canRespond:false,mode:'external',source:'external'};
  const expired:QuestionRow={...question,binding:{...binding,sessionId:'SESSION-OLD'},question:{...question.question,id:'QUESTION-OLD'},canRespond:false,displayState:'expired'};
  const mock=await installApiMocks(page,{questions:()=>feed([question,external,expired]),respond:()=>({httpStatus:503})});
  await page.goto('/#agentes');const inbox=page.getByRole('region',{name:'Preguntas y decisiones'});
  await expect(inbox.getByText('Caducada',{exact:true})).toBeVisible();
  await expect(inbox.getByRole('button',{name:'Responder pregunta'})).toHaveCount(1);
  await inbox.getByRole('button',{name:'Responder pregunta'}).click();await inbox.getByRole('combobox').selectOption('OPTION-YES');
  await inbox.getByRole('button',{name:'Confirmar respuesta'}).click();
  await expect(inbox.getByText('Recepción desconocida. No se reenvía automáticamente.')).toBeVisible();
  await expect(inbox.getByRole('button',{name:'Responder pregunta'})).toHaveCount(0);expect(mock.questionActions).toHaveLength(1);
});
