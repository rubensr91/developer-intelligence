import { test, expect, type Browser, type Page, type BrowserContext } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { qualityFixture } from '../../api/src/delivery/quality-fixtures';
import { catalogDigest } from '../../api/src/delivery/catalog';
import type { EvidenceRefV1, GateDefinitionV1, GitRevisionV1 } from '../../api/src/delivery/contracts';
import { captureGitManifest, type GitManifestV1 } from '../../api/src/delivery/git-manifest';
import { newExecution, reduceExecution, type ExecutionEventV1, type ExecutionStateV1 } from '../../api/src/delivery/execution';
import { corroborateChangeLinks, corroborateLocalEvidence, evaluateTraceability } from '../../api/src/delivery/quality';
import { deliveryDigest, policySnapshot, sealPlan, type VerifiedPlanBundleV1 } from '../../api/src/delivery/snapshots';

const fixtureDir=resolve(__dirname,'../../../fixtures/delivery/frontend');
const origin='http://di-fixture.invalid';
const data=[{title:'Component starter',category:'frontend'},{title:'Accessible list',category:'frontend'},{title:'API starter',category:'backend'}];
const viewports=[{width:1024,height:768},{width:390,height:844}];
const cases={
  e2e:['CASE-LOADING','CASE-FILTER','CASE-EMPTY','CASE-RETRY','CASE-KEYBOARD','CASE-RESPONSIVE'],
  accessibility:['CASE-AXE-LOADED','CASE-AXE-EMPTY','CASE-AXE-ERROR'],
  visual:['CASE-VISUAL-DESKTOP','CASE-VISUAL-MOBILE'],
} as const;
type GateKind=keyof typeof cases;
type CaseOutcome='pass'|'fail'|'not-run';
type CaseResult={id:string;outcome:CaseOutcome};
const sha=(b:Buffer|string)=>createHash('sha256').update(b).digest('hex');
const git=(repo:string,...args:string[])=>execFileSync('/usr/bin/git',['-c','user.name=Fixture','-c','user.email=example@example.invalid','-c','core.hooksPath=/dev/null',...args],{cwd:repo,encoding:'utf8',env:{PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',LC_ALL:'C'},stdio:['ignore','pipe','pipe']}).trim();
const at=(s:number)=>'2026-01-01T10:00:'+String(s).padStart(2,'0')+'.000Z';
const hash='f'.repeat(64);
function advance(s:ExecutionStateV1,fields:Record<string,unknown>){
  const b=s.binding;
  return reduceExecution(s,{schemaVersion:1,id:'EVENT-'+(s.stateVersion+1),taskId:b.taskId,projectId:b.projectId,
    specDigest:b.specDigest,planDigest:b.planDigest,policyDigest:b.policyDigest,sequence:s.stateVersion+1,
    expectedStateVersion:s.stateVersion,previousEventDigest:s.lastEventDigest,at:at(s.stateVersion+1),...fields} as ExecutionEventV1);
}
function validationState(bundle:VerifiedPlanBundleV1,manifest:GitManifestV1,runId:string){
  const operator={channel:'local-operator',actorId:'ACTOR-3'}, supervisor={channel:'local-supervisor',actorId:'ACTOR-4'};
  const p=bundle.plan;
  let s=newExecution(bundle);
  s=advance(s,{kind:'approve-plan',...operator,approvalId:'APPROVAL-1',approvalDigest:hash});
  s=advance(s,{kind:'reserve-attempt',...operator,runId,attempt:1,reservationRef:'REF-RESERVE',dispatchAuthorizationRef:'REF-AUTH',implementerActorId:'ACTOR-0'});
  s=advance(s,{kind:'dispatch-manual',...operator,runId,reservationRef:'REF-RESERVE'});
  s=advance(s,{kind:'record-receipt',...operator,receipt:{schemaVersion:1,taskId:p.taskId,projectId:p.projectId,runId,attempt:1,
    specDigest:p.specDigest,planDigest:p.planDigest,policyDigest:p.policy.digest,base:{...p.base},candidate:{...manifest.candidate},
    adapterId:'ADAPTER-MANUAL',adapterVersion:'1.0.0',profileId:p.profileId,startedAt:at(3),finishedAt:at(4),status:'completed',evidenceIds:[],metricsRefs:[]}});
  s=advance(s,{kind:'freeze-candidate',...supervisor,runId,candidate:manifest.candidate,manifestDigest:manifest.manifestDigest,
    terminationRef:'REF-FIXTURE-STOP',settlementRef:'REF-FIXTURE-SETTLE'});
  return advance(s,{kind:'begin-validation',channel:'local-verifier',actorId:'ACTOR-1',runId,candidate:manifest.candidate,reservationRef:'REF-QA'});
}
async function browserContext(browser:Browser,viewport=viewports[0]):Promise<BrowserContext>{
  return browser.newContext({viewport,deviceScaleFactor:1,locale:'en-US',timezoneId:'UTC',colorScheme:'light',
    serviceWorkers:'block',reducedMotion:'reduce'});
}
interface Baseline { environmentDigest:string; referenceDigest:string; images:Buffer[]; digests:string[]; approval:'synthetic-fixture-only' }
async function stableScreenshot(page:Page,viewport:{width:number;height:number}):Promise<Buffer>{
  const current=page.viewportSize();
  if(!current||current.width!==viewport.width||current.height!==viewport.height)await page.setViewportSize(viewport);
  await page.mouse.move(0,0);
  await page.evaluate(async()=>{
    (document.activeElement as HTMLElement|null)?.blur();
    window.scrollTo(0,0);
    await document.fonts.ready;
    await new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())));
  });
  return page.screenshot({animations:'disabled',caret:'hide'});
}
// Compare decoded pixels, not PNG container bytes. No tolerance/masks are
// introduced; encoding metadata/compression alone cannot fail a visual gate.
async function pixelDifference(page:Page,before:Buffer,after:Buffer){
  return page.evaluate(async pair=>{
    const images=await Promise.all(pair.map(async data=>{
      const bytes=Uint8Array.from(atob(data),c=>c.charCodeAt(0));
      return createImageBitmap(new Blob([bytes],{type:'image/png'}));
    }));
    const [a,b]=images;
    if(a.width!==b.width||a.height!==b.height){a.close();b.close();return {changed:-1,bounds:null};}
    const canvas=document.createElement('canvas');canvas.width=a.width;canvas.height=a.height;
    const ctx=canvas.getContext('2d',{willReadFrequently:true})!;
    ctx.drawImage(a,0,0);const x=ctx.getImageData(0,0,a.width,a.height).data;
    ctx.clearRect(0,0,a.width,a.height);ctx.drawImage(b,0,0);const y=ctx.getImageData(0,0,a.width,a.height).data;
    let changed=0,minX=a.width,minY=a.height,maxX=-1,maxY=-1;
    for(let i=0;i<x.length;i+=4)if(x[i]!==y[i]||x[i+1]!==y[i+1]||x[i+2]!==y[i+2]||x[i+3]!==y[i+3]){
      changed++;const col=i/4%a.width,row=Math.floor(i/4/a.width);
      minX=Math.min(minX,col);minY=Math.min(minY,row);maxX=Math.max(maxX,col);maxY=Math.max(maxY,row);
    }
    a.close();b.close();return {changed,bounds:changed?[minX,minY,maxX,maxY]:null};
  },[before.toString('base64'),after.toString('base64')]);
}
async function referenceBaseline(browser:Browser,reference:string,environmentDigest:string):Promise<Baseline>{
  // Each viewport starts in a fresh context at its final size, never a
  // resized reference. Candidate mobile is measured the same way.
  const images:Buffer[]=[];
  for(const viewport of viewports){
    const ctx=await browserContext(browser,viewport);
    try{
      await ctx.route('**/*',route=>route.request().url()===origin+'/'?route.fulfill({contentType:'text/html',body:reference}):route.abort());
      const page=await ctx.newPage();await page.goto(origin+'/');
      images.push(await stableScreenshot(page,viewport));
    }finally{await ctx.close();}
  }
  return {environmentDigest,referenceDigest:sha(reference),images,digests:images.map(sha),approval:'synthetic-fixture-only'};
}
async function visualCase(page:Page,index:number,baseline:Baseline|undefined,environmentDigest:string,referenceDigest:string){
  const id=cases.visual[index];
  if(!baseline||baseline.approval!=='synthetic-fixture-only'||baseline.environmentDigest!==environmentDigest||baseline.referenceDigest!==referenceDigest)
    return {result:{id,outcome:'not-run' as CaseOutcome},imageDigest:null,diagnostic:null};
  if(sha(baseline.images[index])!==baseline.digests[index]) throw new Error('Invalid independent fixture reference');
  const actual=await stableScreenshot(page,viewports[index]);
  const difference=await pixelDifference(page,baseline.images[index],actual);
  return {result:{id,outcome:(difference.changed===0?'pass':'fail') as CaseOutcome},imageDigest:sha(actual),diagnostic:difference};
}
async function mobileVisual(browser:Browser,html:string,baseline:Baseline,environment:string,referenceDigest:string){
  const ctx=await browserContext(browser,viewports[1]);let failNext=false;
  const externalRequests:string[]=[];
  try{
    await ctx.route('**/*',async route=>{
      const url=new URL(route.request().url());
      if(url.origin!==origin){externalRequests.push(url.origin);return route.abort();}
      if(url.pathname==='/')return route.fulfill({contentType:'text/html',body:html});
      if(url.pathname==='/api/items'){
        if(failNext){failNext=false;return route.fulfill({status:503,contentType:'application/json',body:'{}'});}
        const category=url.searchParams.get('category');
        return route.fulfill({contentType:'application/json',body:JSON.stringify(data.filter(item=>category==='all'||item.category===category))});
      }
      return route.fulfill({status:404,body:''});
    });
    const page=await ctx.newPage(),select=page.getByRole('combobox',{name:'Category'}),status=page.getByRole('status');
    await page.goto(origin+'/');await expect(status).toHaveText('3 results');
    await select.selectOption('frontend');await expect(status).toHaveText('2 results');
    failNext=true;await page.getByRole('button',{name:'Refresh'}).click();await expect(page.getByRole('alert')).toBeVisible();
    await page.getByRole('button',{name:'Retry'}).press('Enter');
    await expect(page.getByRole('heading',{name:'Results'})).toBeFocused();
    const result=await visualCase(page,1,baseline,environment,referenceDigest);
    expect(externalRequests).toEqual([]);return result;
  }finally{await ctx.close();}
}
async function observe(browser:Browser,html:string,baseline:Baseline,environment:string,referenceDigest:string){
  const startedAt=new Date().toISOString(),started=performance.now();
  const ctx=await browserContext(browser);
  const externalRequests:string[]=[];
  let failNext=false,holdFirst=true,release!:()=>void;
  const first=new Promise<void>(r=>{release=r;});
  await ctx.route('**/*',async route=>{
    const url=new URL(route.request().url());
    if(url.origin!==origin){externalRequests.push(url.origin);return route.abort();}
    if(url.pathname==='/')return route.fulfill({contentType:'text/html',body:html});
    if(url.pathname==='/api/items'){
      if(holdFirst){holdFirst=false;await first;}
      if(failNext){failNext=false;return route.fulfill({status:503,contentType:'application/json',body:'{}'});}
      const category=url.searchParams.get('category');
      return route.fulfill({contentType:'application/json',body:JSON.stringify(data.filter(item=>category==='all'||item.category===category))});
    }
    return route.fulfill({status:404,body:''});
  });
  const functional:CaseResult[]=[],a11y:CaseResult[]=[];
  async function check(target:CaseResult[],id:string,fn:()=>Promise<void>){
    try{await fn();target.push({id,outcome:'pass'});}catch{target.push({id,outcome:'fail'});}
  }
  try{
    const page=await ctx.newPage(), select=page.getByRole('combobox',{name:'Category'}),status=page.getByRole('status');
    await page.goto(origin+'/',{waitUntil:'domcontentloaded'});
    await check(functional,'CASE-LOADING',async()=>{await expect(status).toHaveText('Loading');});
    release();
    await expect(status).toHaveText('3 results');
    const axe=async()=>{const result=await new AxeBuilder({page}).withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa']).analyze();expect(result.violations).toHaveLength(0);};
    await check(a11y,'CASE-AXE-LOADED',axe);
    await check(functional,'CASE-FILTER',async()=>{await select.selectOption('frontend');await expect(status).toHaveText('2 results');await expect(page.getByRole('listitem')).toHaveCount(2);});
    await check(functional,'CASE-EMPTY',async()=>{await select.selectOption('mobile');await expect(status).toHaveText('No results');await expect(page.getByRole('listitem')).toHaveCount(0);});
    await check(a11y,'CASE-AXE-EMPTY',axe);
    await select.selectOption('frontend');await expect(status).toHaveText('2 results');
    failNext=true;await page.getByRole('button',{name:'Refresh'}).click();await expect(page.getByRole('alert')).toHaveText('Could not load items.');
    await check(a11y,'CASE-AXE-ERROR',axe);
    await check(functional,'CASE-RETRY',async()=>{
      await expect(page.getByRole('button',{name:'Retry'})).toBeFocused();
      await page.getByRole('button',{name:'Retry'}).press('Enter');
      await expect(page.getByRole('heading',{name:'Results'})).toBeFocused();
      expect(await select.inputValue()).toBe('frontend');
      expect(await status.textContent()).toBe('2 results');
    });
    await check(functional,'CASE-KEYBOARD',async()=>{
      await select.focus();await page.keyboard.press('Tab');await expect(page.getByRole('button',{name:'Refresh'})).toBeFocused();
    });
    const absent=await visualCase(page,0,undefined,environment,referenceDigest);
    expect(absent.result.outcome).toBe('not-run');
    const desktop=await visualCase(page,0,baseline,environment,referenceDigest);
    const mobile=await mobileVisual(browser,html,baseline,environment,referenceDigest);
    await check(functional,'CASE-RESPONSIVE',async()=>{
      await page.setViewportSize({width:320,height:844});
      expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
      await expect(select).toBeVisible();await expect(page.getByRole('heading',{name:'Results'})).toBeVisible();
    });
    expect(externalRequests).toEqual([]);
    return {results:{e2e:functional,accessibility:a11y,visual:[desktop.result,mobile.result]},
      imageDigests:[desktop.imageDigest,mobile.imageDigest],visualDiagnostics:[desktop.diagnostic,mobile.diagnostic],
      startedAt,finishedAt:new Date().toISOString(),durationMs:Math.round(performance.now()-started)};
  }finally{release();await ctx.close();}
}
function policyFor(base:GitRevisionV1,environmentDigest:string,fixtureDigest:string,recipeDigest:string,referenceDigest:string){
  const f=qualityFixture('frontend',base);
  const gates:GateDefinitionV1[]=structuredClone(f.bundle.plan.gates);
  gates.push({...structuredClone(gates[0]),id:'GT-VISUAL',kind:'visual',global:true,criterionIds:[],
    recipe:{id:'RECIPE-VISUAL',revision:1,digest:recipeDigest},oracle:{id:'ORACLE-VISUAL',revision:1,digest:referenceDigest}});
  for(const gate of gates)if(Object.hasOwn(cases,gate.kind)){
    const kind=gate.kind as GateKind;
    const slots=gate.slotIds.map(id=>({id,criterionIds:[...gate.criterionIds],caseIds:[...cases[kind]]}));
    gate.recipe={...gate.recipe,digest:recipeDigest};
    gate.oracle={...gate.oracle,digest:deliveryDigest('evidence',{kind,cases:cases[kind],referenceDigest,fixtureDigest})};
    gate.verification={environmentDigest,fixtureDigest,inventoryDigest:deliveryDigest('evidence',{slots}),slots};
  }
  const catalog={...f.catalog,recipes:gates.map(g=>({...g.recipe,gateKind:g.kind})),oracles:gates.map(g=>({...g.oracle}))};
  const policy={...f.policy,revision:3,risks:['visual'] as const,catalogDigest:catalogDigest(catalog),gates:structuredClone(gates),mandatoryGateIds:gates.map(g=>g.id)};
  const bundle=sealPlan(f.spec,policy,{...f.preimage,base:{...base},gates:structuredClone(gates),policy:{...f.preimage.policy,revision:3,digest:policySnapshot(policy).digest}});
  return {bundle,trusted:{catalog,roster:f.roster}};
}
function report(bundle:VerifiedPlanBundleV1,manifest:GitManifestV1,runId:string,g:GateDefinitionV1,index:number,observed:Awaited<ReturnType<typeof observe>>):EvidenceRefV1{
  const c=observed.results[g.kind as GateKind],v=g.verification!,slot=v.slots[0],p=bundle.plan;
  const failed=c.filter(x=>x.outcome==='fail').length,passed=c.filter(x=>x.outcome==='pass').length,skipped=c.filter(x=>x.outcome==='not-run').length;
  return {schemaVersion:1,taskId:p.taskId,projectId:p.projectId,runId,attempt:1,specDigest:p.specDigest,planDigest:p.planDigest,policyDigest:p.policy.digest,
    base:{...p.base},candidate:{...manifest.candidate},id:'EV-'+index,verificationId:'VER-'+index,gateId:g.id,slotId:slot.id,criterionIds:[...slot.criterionIds],
    manifestDigest:manifest.manifestDigest,recipeDigest:g.recipe.digest,oracleDigest:g.oracle.digest,environmentDigest:v.environmentDigest,fixtureDigest:v.fixtureDigest,
    inventoryDigest:v.inventoryDigest,claimedActorId:'ACTOR-1',claimedRoleId:'ROLE-QA',startedAt:observed.startedAt,finishedAt:observed.finishedAt,durationMs:observed.durationMs,
    outcome:failed?'fail':skipped?'not-run':'pass',reason:failed?'assertion-failed':skipped?'skipped':'completed',localRef:'REF-FE-'+index,
    artifactDigest:deliveryDigest('evidence',{cases:c,imageDigests:g.kind==='visual'?observed.imageDigests:[]}),
    counts:{expected:slot.caseIds.length,selected:c.length,executed:failed+passed,passed,failed,skipped,unknown:0},caseResults:c};
}
test('independent frontend fixture detects retry defect then re-runs functional, visual and axe gates on exact corrected commit',async({browser})=>{
  test.setTimeout(60_000);
  const candidateTemplate=readFileSync(join(fixtureDir,'candidate.html'),'utf8'),reference=readFileSync(join(fixtureDir,'reference.html'),'utf8');
  expect(candidateTemplate.split('const retryPreservesFilter = true;').length).toBe(2);
  const environment=deliveryDigest('evidence',{browser:browser.version(),platform:process.platform,arch:process.arch,viewports,scale:1,locale:'en-US',timezone:'UTC',scheme:'light'});
  const referenceDigest=sha(reference);
  const fixtureDigest=deliveryDigest('evidence',{data,referenceDigest,fixture:'frontend-v2-crisp'});
  const recipeDigest=sha(readFileSync(__filename));
  // Capture independent, static reference BEFORE running candidate. This is
  // a synthetic reference approval inside a fixture, not a human approval.
  const baseline=await referenceBaseline(browser,reference,environment);
  // Instrument self-check using the independent reference ONLY before
  // looking at either candidate. V2 uses square, pixel-aligned border
  // geometry rather than rounded anti-aliased corners. Exact pixel gate
  // remains unchanged; do not generate/update a baseline from the candidate.
  const baselineRepeat=await referenceBaseline(browser,reference,environment);
  const referenceContext=await browserContext(browser);
  try{
    const diagnosticPage=await referenceContext.newPage();
    for(const [i,image] of baseline.images.entries()){
      expect((await pixelDifference(diagnosticPage,image,baselineRepeat.images[i])).changed).toBe(0);
    }
  }finally{await referenceContext.close();}
  const repo=mkdtempSync(join(tmpdir(),'di-fe-front-'));
  try{
    git(repo,'init','--object-format=sha1','-q');mkdirSync(join(repo,'src/app'),{recursive:true});
    const path=join(repo,'src/app/index.html');
    writeFileSync(path,'<!doctype html><title>Fixture base</title>');
    git(repo,'add','.');git(repo,'commit','-qm','fixture base');
    const base={algorithm:'sha1' as const,hash:git(repo,'rev-parse','HEAD')};
    const {bundle,trusted}=policyFor(base,environment,fixtureDigest,recipeDigest,referenceDigest);
    const assessments=[];
    for(const fixed of [false,true]){
      writeFileSync(path,fixed?candidateTemplate:candidateTemplate.replace('const retryPreservesFilter = true;','const retryPreservesFilter = false;'));
      git(repo,'add','.');git(repo,'commit','-qm',fixed?'corrected fixture':'defective fixture');
      const candidate={algorithm:'sha1' as const,hash:git(repo,'rev-parse','HEAD')};
      const manifest=captureGitManifest(bundle,{id:bundle.plan.projectId,checkout:repo},candidate);
      const html=readFileSync(path,'utf8');
      const runId=fixed?'RUN-FE-FIXED':'RUN-FE-DEFECT';
      const ctx={bundle,manifest,state:validationState(bundle,manifest,runId)};
      const observed=await observe(browser,html,baseline,environment,referenceDigest);
      expect(captureGitManifest(bundle,{id:bundle.plan.projectId,checkout:repo},candidate).manifestDigest).toBe(manifest.manifestDigest);
      const authority={actorId:'ACTOR-1',roleId:'ROLE-QA',proofRef:'REF-FE-INDEPENDENT',at:new Date().toISOString()};
      const links=corroborateChangeLinks(ctx,trusted,manifest.changes.map(c=>({changeId:c.id,criterionIds:['AC-01'],deliverableIds:['DEL-01']})),authority);
      const gates=bundle.plan.gates.filter(g=>Object.hasOwn(cases,g.kind));
      const evidence=gates.map((gate,i)=>corroborateLocalEvidence(ctx,trusted,report(bundle,manifest,runId,gate,i,observed),authority));
      const matrix=evaluateTraceability(ctx,[],evidence,links);
      const results=Object.fromEntries(gates.map(g=>[g.kind,matrix.gateResults.find(x=>x.id===g.id)?.outcome]));
      expect(observed.results.e2e.filter(c=>c.id!=='CASE-RETRY').map(c=>c.outcome)).toEqual(Array(5).fill('pass'));
      expect(observed.results.e2e.find(c=>c.id==='CASE-RETRY')?.outcome).toBe(fixed?'pass':'fail');
      expect(results,JSON.stringify(observed.visualDiagnostics)).toEqual({e2e:fixed?'pass':'fail',accessibility:'pass',visual:fixed?'pass':'fail'});
      // Other base/profile gates were not run by this frontend harness.
      expect(matrix.requiredOutcome).toBe(fixed?'not-run':'fail');
      assessments.push(matrix);
    }
    expect(assessments[0].manifestDigest).not.toBe(assessments[1].manifestDigest);
    expect(assessments[0].assessmentDigest).not.toBe(assessments[1].assessmentDigest);
  }finally{rmSync(repo,{recursive:true,force:true});}
});
