import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildContextPack, ContextPackError, serializeContextPack, type ContextPackInputV1 } from './delivery/context-pack';
import { retrieveCommittedContext, type ContextRetrievalInputV1 } from './delivery/context-retrieval';
import { renderContextPack, verifyContextRender, ContextRenderError } from './delivery/context-render';

const hash=(s:string)=>createHash('sha256').update(s,'utf8').digest('hex');
const lines=(s:string)=>s.match(/[^\n]*\n|[^\n]+$/g)??[];
type Declaration=NonNullable<ContextRetrievalInputV1['task']['requiredEvidence']>[number];
const error=(code:string)=>(e:unknown)=>e instanceof Error && e.message===code;
function fixture(t:TestContext){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'di-required-context-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const env={PATH:'/usr/bin:/bin',LC_ALL:'C',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null'};
  const git=(...args:string[])=>{const r=spawnSync('/usr/bin/git',['-c','core.hooksPath=/dev/null',...args],{cwd:root,env,encoding:'utf8',timeout:5000});
    assert.equal(r.status,0);return r.stdout.trim();};
  git('init','-q','--initial-branch=develop','--object-format=sha1');
  git('config','user.name','Synthetic Fixture');git('config','user.email','fixture@example.invalid');
  const source='const first = "Café";\r\nconst payload = "</script> & 🙂";\r\nconst end = "FIN";\r\n';
  const files:Record<string,string>={
    'src/evidence.ts':source,'src/duplicate.ts':source,
    'src/optional.ts':'export const distractor = "focus target";\n',
    'src/large.ts':'export const large = 1;\n'.repeat(1500),
    'src/wide.ts':'const largeLiteral = "'+'x'.repeat(9000)+'";\n',
    'src/.env':'SYNTHETIC-DENIED',
    'outside/source.ts':'outside focus target\n',
  };
  for(const [path,text] of Object.entries(files)){const p=join(root,path);mkdirSync(dirname(p),{recursive:true});writeFileSync(p,text);}
  symlinkSync('evidence.ts',join(root,'src','alias.ts'));
  git('add','-A');git('commit','-qm','Synthetic evidence');
  const revision={algorithm:'sha1' as const,hash:git('rev-parse','HEAD')};
  const declaration=(path:string,startLine:number,endLine:number):Declaration=>({
    path,startLine,endLine,revision:{...revision},contentSha256:hash(lines(files[path]??'').slice(startLine-1,endLine).join('')),
  });
  const request=(requiredEvidence:Declaration[],maxOutputBytes=8192):ContextRetrievalInputV1=>({
    schemaVersion:1,checkout:root,allowedPrefixes:['src'],maxOutputBytes,
    task:{taskId:'TASK-EVIDENCE',revision:{...revision},objective:'focus target',requirements:[{id:'REQ-ONE',text:'Keep exact required evidence'}],
      focusPaths:['src/optional.ts'],requiredEvidence},
  });
  return {root,source,files,git,revision,declaration,request};
}

test('required overlaps merge byte-exact CRLF and Unicode, equal content at distinct required locations is preserved',t=>{
  const f=fixture(t);
  const declarations=[f.declaration('src/evidence.ts',1,2),f.declaration('src/evidence.ts',2,3),f.declaration('src/duplicate.ts',1,3)];
  const request=f.request(declarations);
  const result=retrieveCommittedContext(request);
  assert.deepEqual(result.report.requiredEvidence,{status:'complete',declared:3,mergedRanges:2});
  assert.equal(result.report.coverage,'bounded-partial'); // unrelated oversized remains visible
  assert.deepEqual(result.pack.fragments.slice(0,2).map(p=>p.source.path),['src/duplicate.ts','src/evidence.ts']);
  for(const fragment of result.pack.fragments.slice(0,2)){
    assert.equal(fragment.content,f.source);
    assert.equal(fragment.source.contentSha256,hash(f.source));
    assert.equal(fragment.trust,'untrusted-data');
    assert.equal(fragment.source.startLine,1);assert.equal(fragment.source.endLine,3);
  }
  assert.equal(result.pack.fragments.filter(p=>p.content===f.source).length,2);
  assert.deepEqual(result,retrieveCommittedContext(f.request([...structuredClone(declarations)].reverse())));
  const rendered=renderContextPack(result.pack,8192);
  const parsed=JSON.parse(rendered.rendered);
  assert.deepEqual(parsed.requiredEvidenceRefs,['F01','F02']);
  assert.ok(!rendered.rendered.includes('</script>'));
  assert.equal(parsed.untrustedData[0][4],f.source);
  assert.equal(parsed.untrustedData[1][4],f.source);
  assert.equal(verifyContextRender(result.pack,rendered.rendered,rendered.sidecar),true);
  assert.equal(rendered.sidecar.requiredEvidence?.length,3);
  assert.equal(rendered.sidecar.executionAuthorized,false);
  const tampered=structuredClone(rendered.sidecar);
  tampered.requiredEvidenceRefs?.reverse();
  assert.throws(()=>verifyContextRender(result.pack,rendered.rendered,tampered),error('invalid-artifact'));
});

test('missing, outside, sensitive, invalid range, stale revision, wrong digest, symlink and oversized required evidence fail closed',t=>{
  const f=fixture(t), valid=f.declaration('src/evidence.ts',1,2);
  for(const [declaration,code] of [
    [f.declaration('src/nonexistent.ts',1,1),'required-evidence-unavailable'],
    [f.declaration('src/large.ts',1,1),'required-evidence-unavailable'],
    [f.declaration('src/wide.ts',1,1),'required-evidence-unavailable'],
    [f.declaration('src/alias.ts',1,1),'required-evidence-unavailable'],
    [f.declaration('outside/source.ts',1,1),'invalid-input'],
    [f.declaration('src/.env',1,1),'invalid-input'],
    [{...valid,endLine:9},'required-evidence-unavailable'],
    [{...valid,startLine:4,endLine:1},'invalid-input'],
    [{...valid,contentSha256:'0'.repeat(64)},'required-evidence-unavailable'],
    [{...valid,revision:{...valid.revision,hash:'b'.repeat(40)}},'stale-revision'],
  ] as [Declaration,string][]) assert.throws(()=>retrieveCommittedContext(f.request([declaration])),error(code));
  writeFileSync(join(f.root,'src','evidence.ts'),'changed source');
  f.git('commit','-qam','Synthetic next revision');
  assert.throws(()=>retrieveCommittedContext(f.request([valid])),error('stale-revision'));
});

test('pack and render mandatory budgets block rather than emit truncated evidence; old mode remains optional',t=>{
  const f=fixture(t), request=f.request([f.declaration('src/evidence.ts',1,3)]);
  const result=retrieveCommittedContext(request);
  // Find exact required-only minimum with no optional candidate. Then
  // optional focus cannot evict this required evidence even by one byte.
  const fragment=result.pack.fragments[0];
  const supplied:ContextPackInputV1={
    schemaVersion:1,task:structuredClone(request.task),maxOutputBytes:8192,
    fragments:result.pack.fragments.map(({trust,...other})=>{assert.equal(trust,"untrusted-data");return structuredClone(other);}),
  };
  const full=buildContextPack(supplied);
  let min=full.budget.serializedBytes;
  for(let n=min;n>=256;n--){
    try{buildContextPack({...supplied,maxOutputBytes:n});min=n;}
    catch(e){assert.ok(e instanceof ContextPackError);break;}
  }
  assert.equal(buildContextPack({...supplied,maxOutputBytes:min}).fragments[0].content,fragment.content);
  assert.throws(()=>buildContextPack({...supplied,maxOutputBytes:min-1}),error('required-evidence-over-budget'));
  const r=renderContextPack(result.pack,8192);
  let renderMin=r.sidecar.renderBytes;
  for(let n=renderMin;n>0;n--){
    try{renderContextPack(result.pack,n);renderMin=n;}
    catch(e){assert.ok(e instanceof ContextRenderError);break;}
  }
  const exact=renderContextPack(result.pack,renderMin);
  assert.equal(JSON.parse(exact.rendered).untrustedData[0][4],f.source);
  assert.throws(()=>renderContextPack(result.pack,renderMin-1),error('required-evidence-over-budget'));
  const {requiredEvidence,...task}=request.task; assert.ok(requiredEvidence);
  const old=retrieveCommittedContext({...request,task});
  assert.equal(old.report.requiredEvidence,undefined);
  assert.equal(JSON.parse(renderContextPack(old.pack,8192).rendered).requiredEvidenceRefs,undefined);
});

test('pure pack and CLI reject absent required union, mutated pack metadata and failed mandatory retrieval without source leakage',t=>{
  const f=fixture(t), req=f.request([f.declaration('src/evidence.ts',1,3)]);
  const p=retrieveCommittedContext(req).pack;
  assert.throws(()=>buildContextPack({schemaVersion:1,task:req.task,maxOutputBytes:8192,fragments:[]}),error('required-evidence-unavailable'));
  const forged=structuredClone(p);
  forged.task.requiredEvidence![0].contentSha256='0'.repeat(64);
  assert.throws(()=>serializeContextPack(forged),error('invalid-output'));
  assert.throws(()=>renderContextPack(forged,8192),error('invalid-pack'));
  const bad=f.request([f.declaration('src/large.ts',1,1)]);
  const cli=spawnSync(process.execPath,['--import','tsx','src/context-retrieval-cli.ts','--stdin'],{cwd:process.cwd(),input:JSON.stringify(bad),encoding:'utf8',timeout:15000});
  assert.equal(cli.status,1);assert.equal(cli.stdout,'');
  assert.deepEqual(JSON.parse(cli.stderr),{status:'blocked',code:'required-evidence-unavailable',executionAuthorized:false});
});
