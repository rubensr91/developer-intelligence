import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { retrieveCommittedContext, type ContextRetrievalInputV1 } from './delivery/context-retrieval';
import { serializeContextPack } from './delivery/context-pack';
import { renderContextPack, verifyContextRender } from './delivery/context-render';
import { canonicalDeliveryJson } from './delivery/snapshots';

type Gold = {path:string;start:number;end:number};
type Scenario = {id:string;objective:string;requirements:{id:string;text:string}[];focusPaths:string[];gold:Gold[]};
type Fixture = {size:'small'|'large'|'partial';domain:'frontend'|'backend';files:Record<string,string>;excluded:Record<string,string>;scenarios:Scenario[]};
type Row = [string,string,number,number,string];
const bytes=(s:string)=>Buffer.byteLength(s,'utf8');
const lines=(...rows:string[])=>rows.join('\n')+'\n';
const exactLines=(s:string)=>s.match(/[^\n]*\n|[^\n]+$/g)??[];
const gold=(path:string,start:number,end:number):Gold=>({path,start,end});

const frontend:Fixture={
  size:'small',domain:'frontend',
  files:{
    'src/cart/cart-view.ts':lines(
      'import { formatSubtotal } from "./money";',
      'export function renderCart(prices: number[]) {',
      '  const subtotal = prices.reduce((a,b) => a+b, 0);',
      '  return formatSubtotal(subtotal);',
      '}'),
    'src/cart/money.ts':lines(
      'export function formatSubtotal(cents:number) {',
      '  return (cents / 100).toFixed(2) + " €";',
      '}'),
    'src/cart/money.test.ts':lines(
      'import { formatSubtotal } from "./money";',
      'assert.equal(formatSubtotal(123), "1.23 €");'),
    'src/menu/menu.ts':lines(
      'import { menuLabel } from "./label";',
      'export function renderMenu(name:string) {',
      '  return `<button aria-label="${menuLabel(name)}">${name}</button>`;',
      '}'),
    'src/menu/label.ts':'export const menuLabel = (name:string) => "Abrir menú: " + name;\r\n',
    'src/menu/menu.test.ts':lines(
      'import { renderMenu } from "./menu";',
      'assert.ok(renderMenu("Peña & Café").includes("aria-label"));'),
    'src/theme/colors.css':lines(':root {','  --accent: #4682b4;','  --bg: #fff;','}'),
    'src/routes/router.ts':lines('export const routes = [','  {path: "/help", page: "Help"},','  {path: "/profile", page: "Profile"},','];'),
    'src/profile/preferences.ts':lines('export const preferences = {locale:"es", density:"comfortable", showHints:true};'),
    'outside/notes.md':lines('Irrelevant text beyond the allowed scope.'),
  },
  excluded:{'outside/notes.md':'outside-scope'},
  scenarios:[
    {id:'subtotal',objective:'Corregir formatSubtotal y renderCart con céntimos',
      requirements:[{id:'REQ-AMOUNT',text:'Conservar prueba de formatSubtotal(123) y símbolo €.'},{id:'REQ-LOCAL',text:'No modificar el contrato.'}],
      focusPaths:['src/cart/cart-view.ts'],
      gold:[gold('src/cart/cart-view.ts',3,4),gold('src/cart/money.ts',1,2),gold('src/cart/money.test.ts',2,2)]},
    {id:'menu',objective:'renderMenu debe mantener menuLabel y aria-label en botón',
      requirements:[{id:'REQ-LABEL',text:'Preservar Peña & Café y el contrato de menuLabel.'},{id:'REQ-CRLF',text:'Conservar líneas CRLF completas.'}],
      focusPaths:['src/menu/menu.ts'],
      gold:[gold('src/menu/menu.ts',2,3),gold('src/menu/label.ts',1,1),gold('src/menu/menu.test.ts',2,2)]},
  ],
};
const backend:Fixture={
  size:'small',domain:'backend',
  files:{
    'src/orders/controller.ts':lines(
      'import { validateQuantity } from "./validation";',
      'export async function createOrder(dto, store) {',
      '  if (!validateQuantity(dto.quantity)) return {status:400};',
      '  return store.save(dto);',
      '}'),
    'src/orders/validation.ts':lines('export function validateQuantity(value:number) {','  return Number.isInteger(value) && value > 0;','}'),
    'src/orders/validation.test.ts':lines('import { validateQuantity } from "./validation";','assert.equal(validateQuantity(-1), false);','assert.equal(validateQuantity(1), true);'),
    'src/shipping/controller.ts':lines('import { shippingFee } from "./rates";','export function quoteShipping(zone:string, weight:number) {','  return {fee:shippingFee(zone, weight)};','}'),
    'src/shipping/rates.ts':lines('export function shippingFee(zone:string, weight:number) {','  const base = zone === "local" ? 5 : 10;','  return base + Math.max(0, weight - 1);','}'),
    'src/shipping/rates.test.ts':lines('import { shippingFee } from "./rates";','assert.equal(shippingFee("local", 1), 5);','assert.equal(shippingFee("remote", 2), 11);'),
    'src/storage/connection.ts':lines('export async function createConnection(config, connector) {','  return connector.open(config);','}'),
    'src/account/profile.ts':lines('export const profileResponse = (row) => ({id:row.id, displayName:row.name.trim()});'),
    'src/status/response.ts':lines('export const statusResponse = (ready:boolean) => ({status:ready ? "ready" : "unavailable"});'),
    'outside/notes.md':lines('Irrelevant text beyond the allowed scope.'),
  },
  excluded:{'outside/notes.md':'outside-scope'},
  scenarios:[
    {id:'quantity',objective:'validateQuantity rechaza decimales en createOrder',
      requirements:[{id:'REQ-VALIDATION',text:'Mantener validateQuantity(-1) y validateQuantity(1).'}],
      focusPaths:['src/orders/controller.ts'],
      gold:[gold('src/orders/controller.ts',2,3),gold('src/orders/validation.ts',1,2),gold('src/orders/validation.test.ts',2,3)]},
    {id:'shipping',objective:'quoteShipping y shippingFee calculan surcharge según weight',
      requirements:[{id:'REQ-RATES',text:'Comprobar shippingFee para las zonas local/remote.'}],
      focusPaths:[],
      gold:[gold('src/shipping/controller.ts',2,3),gold('src/shipping/rates.ts',2,3),gold('src/shipping/rates.test.ts',2,3)]},
  ],
};

// Moderate synthetic applications with repeated layer conventions and
// domain-specific names; no arbitrary whitespace or repeated padding.
// Keep the original task facts/gold unchanged for small vs large pairs.
const featureNames=['account','activity','alerts','billing','calendar','comments','dashboard','devices',
  'exports','favorites','feedback','groups','help','inventory','invoices','labels','library','members',
  'notifications','permissions','projects','reports','search','settings'];
function larger(base:Fixture):Fixture {
  const files={...base.files};
  for(const name of featureNames){
    const symbol=name[0].toUpperCase()+name.slice(1);
    const dir='src/features/'+name;
    if(base.domain==='frontend'){
      files[dir+'/view.ts']=lines(
        'import { '+name+'State } from "./state";',
        'interface '+symbol+'Item { id:string; title:string; enabled:boolean; }',
        'export function render'+symbol+'(items:'+symbol+'Item[]) {',
        '  const active = items.filter(item => item.enabled);',
        '  const rows = active.map(item => `<li data-id="${item.id}">${item.title}</li>`);',
        '  return {header:"'+symbol+'", html:`<ul>${rows.join("")}</ul>`, state:'+name+'State(active)};',
        '}');
      files[dir+'/state.ts']=lines(
        'export function '+name+'State(items) {',
        '  return {items, count: items.length, expanded: false, error: null};',
        '}',
        'export function select'+symbol+'(state, id:string) {',
        '  return {...state, selected:state.items.find(item => item.id === id) ?? null};',
        '}',
        'export function reset'+symbol+'() { return '+name+'State([]); }');
      files[dir+'/view.test.ts']=lines(
        'import { render'+symbol+' } from "./view";',
        'const rows = [{id:"x", title:"Café & té", enabled:true}, {id:"y", title:"Hidden", enabled:false}];',
        'assert.equal(render'+symbol+'(rows).state.count, 1);',
        'assert.ok(render'+symbol+'(rows).html.includes("Café & té"));');
    }else{
      files[dir+'/repository.ts']=lines(
        'export interface '+symbol+'Record { id:string; createdAt:string; enabled:boolean; }',
        'export async function find'+symbol+'(storage, id:string) {',
        '  const row = await storage.findOne("'+name+'", id);',
        '  return row && row.enabled ? row : null;',
        '}',
        'export async function list'+symbol+'(storage, limit:number) {',
        '  return storage.findMany("'+name+'", {limit, enabled:true});',
        '}');
      files[dir+'/service.ts']=lines(
        'import { find'+symbol+', list'+symbol+' } from "./repository";',
        'export async function get'+symbol+'(request, storage) {',
        '  if (!request.id) return {status:400, error:"missing id"};',
        '  const row = await find'+symbol+'(storage, request.id);',
        '  return row ? {status:200, body:row} : {status:404};',
        '}',
        'export async function index'+symbol+'(storage) {',
        '  return {status:200, body:await list'+symbol+'(storage, 20)};',
        '}');
      files[dir+'/service.test.ts']=lines(
        'import { get'+symbol+' } from "./service";',
        'const storage = {findOne: async () => ({id:"demo", enabled:true, createdAt:"2000-01-01"})};',
        'assert.equal((await get'+symbol+'({id:"demo"}, storage)).status, 200);',
        'assert.equal((await get'+symbol+'({}, storage)).status, 400);');
    }
  }
  // Plausible lexical distractors contain some task terms but not gold facts.
  if(base.domain==='frontend'){
    files['src/experiments/money-preview.ts']=lines('export const currencyPreview = (amount:number) => ({amount, label:"subtotal preview", unit:"€"});');
    files['src/help/menu-preview.ts']=lines('export const menuPreview = (name:string) => `<button>${name}</button>`;');
  }else{
    files['src/maintenance/validation.ts']=lines('export const validateScheduleQuantity = (hour:number) => hour >= 0 && hour < 24;');
    files['src/experiments/shipping-display.ts']=lines('export const shippingDisplay = (zone:string) => ({zone, label:"shipping preview"});');
  }
  return {...base,size:'large',files};
}
function checkout(t:TestContext,files:Record<string,string>){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'di-render-benchmark-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const env={PATH:'/usr/bin:/bin',LC_ALL:'C',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null',
    GIT_AUTHOR_DATE:'2000-01-01T00:00:00Z',GIT_COMMITTER_DATE:'2000-01-01T00:00:00Z'};
  const git=(...args:string[])=>{
    const r=spawnSync('/usr/bin/git',['-c','core.hooksPath=/dev/null',...args],{cwd:root,env,encoding:'utf8',timeout:5000});
    assert.equal(r.status,0,'synthetic Git setup failed');return r.stdout.trim();
  };
  git('init','-q','--initial-branch=develop','--object-format=sha1');
  git('config','user.name','Synthetic Benchmark');git('config','user.email','fixture@example.invalid');
  for(const [path,content] of Object.entries(files)){const target=join(root,path);mkdirSync(dirname(target),{recursive:true});writeFileSync(target,content);}
  git('add','-A');git('commit','-qm','Synthetic render benchmark v1');
  return {root,hash:git('rev-parse','HEAD')};
}

// Independent, minimal equivalent all-eligible-file JSON baseline. Same
// mandatory fields, tuple shape, escaping, LF and authority as compact
// render; no full provenance sidecar. Unrelated but allowed files included.
function escapedJson(value:unknown){
  return JSON.stringify(value).replace(/[<>&\u2028\u2029\u202a-\u202e\u2066-\u2069]/g,
    c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'))+'\n';
}
function fullBaseline(task:ContextRetrievalInputV1['task'],eligible:Array<[string,string]>){
  const rows:Row[]=eligible.map(([path,text],i)=>['F'+String(i+1).padStart(2,'0'),path,1,exactLines(text).length,text]);
  const raw={v:1,taskAuthority:'caller-declared-unverified',executionAuthorized:false,task:task.taskId,
    objective:task.objective,requirements:task.requirements.map(r=>[r.id,r.text]),focusPaths:task.focusPaths,
    omitted:{packDuplicate:0,packBudget:0,renderBudget:0},untrustedDataFormat:['ref','path','firstLine','lastLine','text'],untrustedData:rows};
  return {raw,rows,serialized:escapedJson(raw)};
}
function exactRecall(rows:Row[],fixture:Fixture,scenario:Scenario){
  const found=new Set<string>(),required=new Set<string>();
  for(const g of scenario.gold){
    assert.ok(g.start>=1&&g.end>=g.start&&g.end<=exactLines(fixture.files[g.path]).length);
    for(let n=g.start;n<=g.end;n++)required.add(g.path+':'+n);
  }
  for(const [,path,start,end,text] of rows){
    const source=fixture.files[path];assert.ok(source&&!fixture.excluded[path]);
    // Count only exact complete lines, including LF/CRLF and UTF-8 bytes.
    assert.equal(text,exactLines(source).slice(start-1,end).join(''));
    for(let n=start;n<=end;n++)found.add(path+':'+n);
  }
  return {hit:[...required].filter(k=>found.has(k)).length,total:required.size,missing:[...required].filter(k=>!found.has(k))};
}
function mandatory(v:{task:string;objective:string;requirements:string[][];focusPaths:string[];taskAuthority:string;executionAuthorized:boolean},
  task:ContextRetrievalInputV1['task']){
  assert.equal(v.task,task.taskId);assert.equal(v.objective,task.objective);assert.deepEqual(v.requirements,task.requirements.map(r=>[r.id,r.text]));
  assert.deepEqual(v.focusPaths,task.focusPaths);assert.equal(v.executionAuthorized,false);assert.equal(v.taskAuthority,'caller-declared-unverified');
}
function measure(t:TestContext,fixture:Fixture,repo:ReturnType<typeof checkout>,s:Scenario,maxRenderBytes=8192){
  const request:ContextRetrievalInputV1={schemaVersion:1,checkout:repo.root,allowedPrefixes:['src'],maxOutputBytes:16384,
    task:{taskId:'TASK-BENCHMARK',revision:{algorithm:'sha1',hash:repo.hash},objective:s.objective,
      requirements:structuredClone(s.requirements).sort((a,b)=>a.id.localeCompare(b.id)),focusPaths:[...s.focusPaths].sort()}};
  const result=retrieveCommittedContext(request);
  assert.deepEqual(result,retrieveCommittedContext(request),'deterministic retrieval');
  assert.deepEqual(result.pack.task,request.task);
  const eligible=Object.entries(fixture.files).filter(([p])=>!fixture.excluded[p]).sort(([a],[b])=>a.localeCompare(b));
  const baseline=fullBaseline(request.task,eligible);
  const eligibleBytes=eligible.reduce((n,[,v])=>n+bytes(v),0);
  assert.equal(result.report.consideredTextBytes,eligibleBytes);assert.equal(result.report.consideredTextFiles,eligible.length);
  const packRows:Row[]=result.pack.fragments.map((f,i)=>['F'+String(i+1).padStart(2,'0'),f.source.path,f.source.startLine,f.source.endLine,f.content]);
  const p=serializeContextPack(result.pack),render=renderContextPack(result.pack,maxRenderBytes);
  assert.deepEqual(render,renderContextPack(result.pack,maxRenderBytes));
  assert.equal(verifyContextRender(result.pack,render.rendered,render.sidecar),true);
  const parsed=JSON.parse(render.rendered);
  mandatory(parsed,request.task);mandatory(JSON.parse(baseline.serialized),request.task);
  const renderedRows=parsed.untrustedData as Row[];
  const packRaw=packRows.reduce((n,r)=>n+bytes(r[4]),0),renderRaw=renderedRows.reduce((n,r)=>n+bytes(r[4]),0);
  assert.equal(packRaw,result.report.selectedContentBytes);assert.equal(renderRaw,render.sidecar.selectedContentBytes);
  assert.equal(bytes(p),result.pack.budget.serializedBytes);assert.equal(bytes(render.rendered),render.sidecar.renderBytes);
  assert.ok(bytes(render.rendered)<=maxRenderBytes);
  assert.equal(render.sidecar.references.length,packRows.length);
  assert.ok(!render.rendered.includes('"references"')&&!render.rendered.includes('"inputPackSha256"'));
  for(const r of renderedRows)assert.deepEqual(r,packRows.find(p=>p[0]===r[0]));
  const recall={naive:exactRecall(baseline.rows,fixture,s),pack:exactRecall(packRows,fixture,s),render:exactRecall(renderedRows,fixture,s)};
  assert.ok(recall.render.hit<=recall.pack.hit&&recall.pack.hit<=recall.naive.hit);
  // Sidecar is explicitly local, not counted in the rendered payload.
  const sidecarBytes=bytes(canonicalDeliveryJson(render.sidecar)+'\n');
  const row={case:fixture.domain+'-'+fixture.size+'-'+s.id,coverage:result.report.coverage,eligibleFiles:eligible.length,
    excludedFiles:Object.entries(fixture.excluded).map(([path,reason])=>({reason,bytes:bytes(fixture.files[path])})),
    eligibleRawBytes:eligibleBytes,packSelectedRawBytes:packRaw,renderSelectedRawBytes:renderRaw,
    fullAllowedJsonBytes:bytes(baseline.serialized),fullPackJsonBytes:bytes(p),compactRenderBytes:bytes(render.rendered),
    fullAllowedOverheadBytes:bytes(baseline.serialized)-eligibleBytes,packOverheadBytes:bytes(p)-packRaw,
    renderOverheadBytes:bytes(render.rendered)-renderRaw,localSidecarBytes:sidecarBytes,
    fullAllowedExtraDelimiterEscapeBytes:bytes(baseline.serialized)-bytes(JSON.stringify(baseline.raw)+'\n'),
    compactExtraDelimiterEscapeBytes:bytes(render.rendered)-bytes(JSON.stringify(parsed)+'\n'),
    recall,omissions:{retrieval:result.report.skipped,pack:result.pack.metrics.omitted,render:render.sidecar.omittedByRenderBudget},
    executionAuthorized:false,actualTokenSavings:null};
  t.diagnostic(JSON.stringify(row));return row;
}

test('small and larger frontend/backend render benchmarks with equivalent full-allowed baseline',t=>{
  const fixtures=[frontend,backend,larger(frontend),larger(backend)];
  const rows=fixtures.flatMap(f=>{const repo=checkout(t,f.files);return f.scenarios.map(s=>measure(t,f,repo,s));});
  assert.ok(rows.every(r=>r.coverage==='admitted-scope-scanned'&&r.recall.naive.hit===r.recall.naive.total));
  assert.ok(rows.filter(r=>r.case.includes('-large-')).every(r=>r.eligibleFiles>=80&&r.eligibleRawBytes>=20000));
  assert.ok(rows.every(r=>r.compactRenderBytes<r.fullAllowedJsonBytes&&r.compactRenderBytes<r.fullPackJsonBytes));
  assert.ok(rows.some(r=>r.compactExtraDelimiterEscapeBytes>0));
  // Fixture-only regression guard; never imply universal recall or savings.
  const macro=(group:typeof rows)=>group.reduce((n,r)=>n+r.recall.render.hit/r.recall.render.total,0)/group.length;
  assert.equal(macro(rows.filter(r=>r.case.includes('-small-'))),1);
  assert.ok(macro(rows.filter(r=>r.case.includes('-large-')))>=0.9);
  const summary=(group:typeof rows)=>({
    cases:group.length,fullAllowedJsonBytes:group.map(r=>r.fullAllowedJsonBytes).sort((a,b)=>a-b),
    fullPackJsonBytes:group.map(r=>r.fullPackJsonBytes).sort((a,b)=>a-b),
    compactRenderBytes:group.map(r=>r.compactRenderBytes).sort((a,b)=>a-b),
    renderMinusNaiveBytes:group.map(r=>r.compactRenderBytes-r.fullAllowedJsonBytes).sort((a,b)=>a-b),
    macroRenderLineRecall:macro(group),
  });
  t.diagnostic(JSON.stringify({small:summary(rows.filter(r=>r.case.includes('-small-'))),
    large:summary(rows.filter(r=>r.case.includes('-large-'))),inferencePerformed:false}));
});

test('excluded oversized gold evidence and small render budget remain visible, not averaged into complete cases',t=>{
  const fixture:Fixture={...backend,size:'partial',files:{...backend.files,
    'src/orders/huge.ts':lines('export const validateQuantityLimit = 12;')+lines(...Array.from({length:1100},(_,i)=>'export const rule_'+i+' = {low:0, high:12};'))},
    excluded:{...backend.excluded,'src/orders/huge.ts':'oversized-unread'},
    scenarios:[]};
  const s={...backend.scenarios[0],gold:[...backend.scenarios[0].gold,gold('src/orders/huge.ts',1,1)]};
  const r=measure(t,fixture,checkout(t,fixture.files),s,720);
  assert.equal(r.coverage,'bounded-partial');assert.equal(r.omissions.retrieval.oversized,1);
  assert.ok(r.recall.naive.hit<r.recall.naive.total&&r.recall.render.hit<r.recall.naive.hit);
  assert.ok(r.omissions.render>0);
});

// #213 explicitly declare the existing independent gold labels, including
// their exact source-line digest and revision. This is an oracle-assisted
// opt-in experiment, not evidence that lexical retrieval improved unaided.
function requiredRequest(fixture:Fixture,repo:ReturnType<typeof checkout>,s:Scenario):ContextRetrievalInputV1{
  const revision={algorithm:'sha1' as const,hash:repo.hash};
  return {schemaVersion:1,checkout:repo.root,allowedPrefixes:['src'],maxOutputBytes:16384,
    task:{taskId:'TASK-BENCHMARK',revision:{...revision},objective:s.objective,
      requirements:structuredClone(s.requirements).sort((a,b)=>a.id.localeCompare(b.id)),focusPaths:[...s.focusPaths].sort(),
      requiredEvidence:s.gold.map(g=>({path:g.path,startLine:g.start,endLine:g.end,revision:{...revision},
        contentSha256:createHash('sha256').update(exactLines(fixture.files[g.path]).slice(g.start-1,g.end).join(''),'utf8').digest('hex')}))}};
}
test('all eight complete #211 cases preserve explicitly reviewed gold evidence before optional lexical context',t=>{
  const fixtures=[frontend,backend,larger(frontend),larger(backend)];
  const rows=fixtures.flatMap(f=>{
    const repo=checkout(t,f.files);
    return f.scenarios.map(s=>{
      const required=requiredRequest(f,repo,s);
      const {requiredEvidence,...task}=required.task;
      const previous=retrieveCommittedContext({...required,task});
      const previousRender=renderContextPack(previous.pack,8192);
      const next=retrieveCommittedContext(required), rendered=renderContextPack(next.pack,8192);
      assert.deepEqual(next,retrieveCommittedContext(required));
      assert.deepEqual(rendered,renderContextPack(next.pack,8192));
      assert.equal(verifyContextRender(next.pack,rendered.rendered,rendered.sidecar),true);
      assert.equal(next.report.requiredEvidence?.status,'complete');
      assert.equal(next.report.coverage,'admitted-scope-scanned');
      const oldRecall=exactRecall(JSON.parse(previousRender.rendered).untrustedData,f,s);
      const nextParsed=JSON.parse(rendered.rendered);
      const newRecall=exactRecall(nextParsed.untrustedData,f,s);
      const packRecall=exactRecall(next.pack.fragments.map((x,i)=>['F'+i,x.source.path,x.source.startLine,x.source.endLine,x.content]),f,s);
      assert.equal(packRecall.hit,packRecall.total);assert.equal(newRecall.hit,newRecall.total);
      assert.equal(nextParsed.requiredEvidenceRefs.length,requiredEvidence?.length);
      assert.ok(next.pack.budget.serializedBytes<=16384&&rendered.sidecar.renderBytes<=8192);
      const row={case:f.domain+'-'+f.size+'-'+s.id,eligibleRawBytes:next.report.consideredTextBytes,
        oldPackBytes:previous.pack.budget.serializedBytes,requiredPackBytes:next.pack.budget.serializedBytes,
        packDeltaBytes:next.pack.budget.serializedBytes-previous.pack.budget.serializedBytes,
        oldRenderBytes:previousRender.sidecar.renderBytes,requiredRenderBytes:rendered.sidecar.renderBytes,
        renderDeltaBytes:rendered.sidecar.renderBytes-previousRender.sidecar.renderBytes,
        oldRecall,newRecall,packRecall,requiredDeclared:requiredEvidence?.length,
        localSidecarBytes:bytes(canonicalDeliveryJson(rendered.sidecar)+'\n'),actualTokenSavings:null};
      t.diagnostic(JSON.stringify(row));
      return row;
    });
  });
  assert.equal(rows.length,8);
  const old=rows.find(r=>r.case==='frontend-large-menu')!;
  assert.equal(old.oldRecall.hit,3); assert.equal(old.newRecall.hit,4);
});
test('ninth #211 case fails closed with oversized gold; independently verify 720-byte render gate',t=>{
  const fixture:Fixture={...backend,size:'partial',files:{...backend.files,
    'src/orders/huge.ts':lines('export const validateQuantityLimit = 12;')+lines(...Array.from({length:1100},(_,i)=>'export const rule_'+i+' = {low:0, high:12};'))},
    excluded:{...backend.excluded,'src/orders/huge.ts':'oversized-unread'},scenarios:[]};
  const s={...backend.scenarios[0],gold:[...backend.scenarios[0].gold,gold('src/orders/huge.ts',1,1)]};
  const repo=checkout(t,fixture.files), required=requiredRequest(fixture,repo,s);
  const {requiredEvidence,...task}=required.task;
  const previous=retrieveCommittedContext({...required,task}), previousRender=renderContextPack(previous.pack,720);
  const oldRecall=exactRecall(JSON.parse(previousRender.rendered).untrustedData,fixture,s);
  assert.throws(()=>retrieveCommittedContext(required),e=>e instanceof Error&&e.message==='required-evidence-unavailable');
  // The original ninth case blocks before rendering. Isolate the render
  // gate using only its six available gold lines, not as a ninth success.
  const available=retrieveCommittedContext({...required,task:{...task,
    requiredEvidence:requiredEvidence!.filter(r=>r.path!=='src/orders/huge.ts')}});
  assert.throws(()=>renderContextPack(available.pack,720),e=>e instanceof Error&&e.message==='required-evidence-over-budget');
  t.diagnostic(JSON.stringify({case:'backend-partial-quantity',eligibleRawBytes:previous.report.consideredTextBytes,
    oldPackBytes:previous.pack.budget.serializedBytes,oldRenderBytes:previousRender.sidecar.renderBytes,oldRecall,
    requiredPackBytes:null,requiredRenderBytes:null,newRecall:null,requiredDeclared:requiredEvidence?.length,
    status:'blocked-required-evidence-unavailable',availableSubset720Status:'blocked-required-evidence-over-budget',
    executionAuthorized:false,actualTokenSavings:null}));
});
