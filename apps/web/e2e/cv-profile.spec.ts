import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { Buffer } from 'node:buffer';
import { installApiMocks } from './support/api-mocks';
import { emptyCvProfile, parseCvProfile, type CvStoreState } from '../../api/src/cv-profile';

// Deliberately generated in test: no real CV, personal data or binary fixture.
function pdf(text = ''): Buffer {
  const stream = text ? 'BT /F1 14 Tf 50 700 Td (' + text + ') Tj ET' : 'q Q';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length '+Buffer.byteLength(stream)+' >>\nstream\n'+stream+'\nendstream',
  ];
  let output='%PDF-1.4\n';
  const offsets=[0];
  for(let i=0;i<objects.length;i++){offsets.push(Buffer.byteLength(output));output+=(i+1)+' 0 obj\n'+objects[i]+'\nendobj\n';}
  const xref=Buffer.byteLength(output);
  output+='xref\n0 '+offsets.length+'\n0000000000 65535 f \n'+offsets.slice(1).map(offset=>String(offset).padStart(10,'0')+' 00000 n \n').join('')+'trailer\n<< /Size '+offsets.length+' /Root 1 0 R >>\nstartxref\n'+xref+'\n%%EOF\n';
  return Buffer.from(output);
}

test('PDF text parsing is local, draft editable and only confirmed projection becomes active',async({page})=>{
  const mock=await installApiMocks(page);
  await page.goto('/#perfil');
  const panel=page.getByRole('region',{name:'Mi perfil / CV'});
  await expect(panel).toBeVisible();
  await panel.getByLabel('Importar PDF').setInputFiles({name:'fixture.pdf',mimeType:'application/pdf',buffer:pdf('Frontend Developer Angular TypeScript 5 years of experience Synthetic Candidate fixture@example.invalid')});
  await expect(panel.getByRole('status')).toHaveText('Menciones extraídas. Revisa y confirma el borrador.',{timeout:20_000});
  await expect(panel.getByLabel('Angular',{exact:true})).toHaveValue('known');
  await expect(panel.getByLabel('TypeScript',{exact:true})).toHaveValue('known');
  await expect(panel.getByLabel('Frontend',{exact:true})).toBeChecked();
  await expect(panel.getByLabel('Años de experiencia explícitamente declarados', {exact:false})).toHaveValue('5');
  await expect(panel).not.toContainText('Synthetic Candidate');
  await expect(panel).not.toContainText('fixture@example.invalid');
  await expect(panel.getByText('Perfil confirmado en esta sesión:',{exact:false})).toHaveCount(0);
  await panel.getByLabel('Angular',{exact:true}).selectOption('unknown');
  await panel.getByLabel('Java',{exact:true}).selectOption('missing');
  await panel.getByRole('button',{name:'Confirmar perfil para esta sesión'}).click();
  await expect(panel.getByText('Perfil confirmado en esta sesión: 1 habilidades declaradas, 1 carencias confirmadas.',{exact:false})).toBeVisible();
  await page.getByRole('link',{name:'Resumen'}).click();
  await page.getByRole('link',{name:'Mi perfil / CV'}).click();
  await expect(panel.getByLabel('Java',{exact:true})).toHaveValue('missing');
  await panel.getByRole('button',{name:'Eliminar perfil de esta sesión'}).click();
  await expect(panel.getByLabel('Java',{exact:true})).toHaveValue('unknown');
  expect(mock.profileActions).toEqual([]);
  expect(mock.externalRequests).toEqual([]);
  expect(mock.unexpectedApiRequests).toEqual([]);
  const axe=await new AxeBuilder({page}).withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa']).analyze();
  expect(axe.violations.map(v=>v.id)).toEqual([]);
});

test('rejects no-text, invalid and oversized PDF, leaving manual editing available',async({page})=>{
  const mock=await installApiMocks(page);
  await page.goto('/#perfil');
  const panel=page.getByRole('region',{name:'Mi perfil / CV'});
  const input=panel.getByLabel('Importar PDF');
  for(const buffer of [pdf(),Buffer.from('not a PDF'),Buffer.alloc(5*1024*1024+1)]){
    await input.setInputFiles({name:'fixture.pdf',mimeType:'application/pdf',buffer});
    await expect(panel.getByRole('status')).toContainText('Introduce los datos manualmente.',{timeout:20_000});
  }
  await panel.getByLabel('Node.js',{exact:true}).selectOption('known');
  await panel.getByRole('button',{name:'Confirmar perfil para esta sesión'}).click();
  await expect(panel.getByText('Perfil confirmado en esta sesión: 1 habilidades declaradas',{exact:false})).toBeVisible();
  expect(mock.profileActions).toEqual([]);
  expect(mock.externalRequests).toEqual([]);
});

test('optional save and explicit deletion send only closed projection after confirmation',async({page})=>{
  let state:CvStoreState={status:'ready',revision:null,profile:null};
  const mock=await installApiMocks(page,{profile:()=>state,profileAction:value=>{
    const action=value as {action:string;confirmation:string;expectedRevision:string|null;profile?:unknown};
    if(state.status!=='ready'||action.expectedRevision!==state.revision)return {httpStatus:409};
    if(action.action==='save')state={status:'ready',revision:'a'.repeat(64),profile:parseCvProfile(action.profile)};
    else state={status:'ready',revision:null,profile:null};
    return state;
  }});
  await page.goto('/#perfil');
  const panel=page.getByRole('region',{name:'Mi perfil / CV'});
  await expect(panel.getByRole('button',{name:'Guardar perfil confirmado'})).toBeDisabled();
  await panel.getByLabel('Docker',{exact:true}).selectOption('known');
  await panel.getByRole('button',{name:'Confirmar perfil para esta sesión'}).click();
  await panel.getByRole('button',{name:'Guardar perfil confirmado'}).click();
  await expect(panel.getByRole('status')).toHaveText('Proyección privada guardada.');
  expect(mock.profileActions).toEqual([{action:'save',confirmation:'save-confirmed-profile',expectedRevision:null,profile:{...emptyCvProfile(),skills:['docker']}}]);
  await panel.getByRole('button',{name:'Eliminar perfil guardado'}).click();
  expect(mock.profileActions).toHaveLength(1);
  await panel.getByRole('button',{name:'Confirmar eliminación guardada'}).click();
  await expect(panel.getByRole('status')).toHaveText('Proyección guardada eliminada.');
  expect(mock.profileActions).toHaveLength(2);
  expect(mock.profileActions[1]).toEqual({action:'delete',confirmation:'delete-profile',expectedRevision:'a'.repeat(64)});
  expect(mock.externalRequests).toEqual([]);
});
