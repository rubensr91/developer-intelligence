import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, realpathSync, writeFileSync, readFileSync, chmodSync, symlinkSync, linkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createReadOnlyMcp } from './mcp/server';
import { prepareContextSelection, exportReviewedContext, readApprovedContextSelection, previewCompactContext, exportReviewedCompactContext } from './mcp/context-selection';

import { buildContextCheckpoint, type ContextCheckpointInputV1 } from './delivery/context-checkpoint';

const hash = (s: string) => createHash('sha256').update(s,'utf8').digest('hex');
const cli = join(__dirname, 'mcp-cli.ts');
function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'di-context-mcp-')));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const repo = join(root,'repo'), dir = join(root,'share');
  mkdirSync(repo); mkdirSync(dir,{mode:0o700}); mkdirSync(join(repo,'src'));
  const env = {PATH:'/usr/bin:/bin', LC_ALL:'C', GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null'};
  const git = (...args:string[]) => {
    const r=spawnSync('/usr/bin/git',['-c','core.hooksPath=/dev/null',...args],{cwd:repo,env,encoding:'utf8',timeout:5000});
    assert.equal(r.status,0); return r.stdout.trim();
  };
  git('init','-q','--initial-branch=develop','--object-format=sha1');
  git('config','user.name','Synthetic Fixture'); git('config','user.email','fixture@example.invalid');
  const content='export function checkFixture() { return "PRIVATE-FIXTURE-CONTENT"; }\n';
  const file=join(repo,'src','fixture.ts');
  writeFileSync(file,content);
  git('add','-A'); git('commit','-qm','Synthetic context fixture');
  const request={
    schemaVersion:1,checkout:repo,allowedPrefixes:['src'],maxOutputBytes:4096,
    task:{taskId:'TASK-SYNTHETIC',revision:{algorithm:'sha1' as const,hash:git('rev-parse','HEAD')},
      objective:'Validate checkFixture PRIVATE-OBJECTIVE',requirements:[{id:'REQ-FIXTURE',text:'PRIVATE-REQUIREMENT'}],
      focusPaths:['src/fixture.ts']},
  };
  const raw=JSON.stringify(request), summary=prepareContextSelection(raw), path=join(dir,'context-selection.json');
  writeFileSync(path,summary,{mode:0o600});
  const pin=hash(summary), config={DI_MCP_ENABLED:'true',DI_MCP_CONTEXT_DIR:dir,DI_MCP_CONTEXT_SHA256:pin};
  return {repo,dir,path,root,file,content,request,raw,summary,pin,config,git};
}

function runCli(args:string[],input='') {
  return spawnSync(process.execPath,['--import','tsx',cli,...args],{input,encoding:'utf8',env:{PATH:process.env.PATH},timeout:15000});
}

test('operator explicit preparation and digest-bound reviewed local export; changed scope, budget, task or revision blocked',t=>{
  const f=fixture(t), metadata=JSON.parse(f.summary);
  assert.equal(prepareContextSelection(JSON.stringify(f.request,null,2)),f.summary);
  assert.equal(metadata.selectedFragments,1);
  assert.equal(metadata.rawContentShared,false);
  assert.equal(metadata.executionAuthorized,false);
  assert.equal(metadata.actualTokenSavings,null);
  assert.ok(!f.summary.includes('PRIVATE') && !f.summary.includes(f.repo) && !f.summary.includes('src/fixture.ts') && !f.summary.includes('TASK-SYNTHETIC'));
  const local=exportReviewedContext(f.raw,f.pin);
  assert.equal(hash(local),metadata.packSha256);
  assert.equal(JSON.parse(local).fragments[0].content,f.content);
  assert.equal(Buffer.byteLength(local),metadata.serializedPackBytes);
  const prepared=runCli(['--prepare-context-selection'],f.raw);
  assert.equal(prepared.status,0); assert.equal(prepared.stdout,f.summary);
  const exported=runCli(['--export-reviewed-context',f.pin],f.raw);
  assert.equal(exported.status,0); assert.equal(exported.stdout,local);
  for(const changed of [
    {...f.request,allowedPrefixes:['src','docs']},
    {...f.request,maxOutputBytes:8192},
    {...f.request,task:{...f.request.task,objective:'PRIVATE-CHANGED'}},
  ]) assert.throws(()=>exportReviewedContext(JSON.stringify(changed),f.pin));
  for (const pin of ['0'.repeat(64),'not-a-digest']) {
    const failure=runCli(['--export-reviewed-context',pin],f.raw);
    assert.equal(failure.status,1); assert.equal(failure.stdout,'');
    assert.doesNotMatch(failure.stderr,/PRIVATE|fixture\.ts|di-context-mcp/);
  }
  writeFileSync(f.file,'changed fixture');
  f.git('commit','-qam','Synthetic next revision');
  assert.throws(()=>exportReviewedContext(f.raw,f.pin));
});

test('reject unpinned, malformed, missing, public or aliased context summary',async t=>{
  const f=fixture(t);
  for(const env of [
    {},{DI_MCP_ENABLED:'true',DI_MCP_CONTEXT_DIR:f.dir},
    {DI_MCP_ENABLED:'true',DI_MCP_CONTEXT_SHA256:f.pin},
    {...f.config,DI_MCP_ENABLED:'false'},
    {...f.config,DI_MCP_CONTEXT_SHA256:'0'.repeat(64)},
  ]) await assert.rejects(createReadOnlyMcp(env));
  assert.deepEqual(await readApprovedContextSelection(f.dir,f.pin),JSON.parse(f.summary));
  const rewrite=(text:string)=>writeFileSync(f.path,text,{mode:0o600});
  // Even a freshly pinned file must satisfy strict metadata-only schema.
  for(const text of [
    JSON.stringify({...JSON.parse(f.summary),source:'PRIVATE-FIXTURE'})+'\n',
    JSON.stringify({...JSON.parse(f.summary),selectedFragments:65})+'\n',
    f.summary+' ', '\uFEFF'+f.summary,
    '{ "schemaVersion": 1, "schemaVersion": 1 }',
    'x'.repeat(2049),
  ]) {rewrite(text);await assert.rejects(readApprovedContextSelection(f.dir,hash(text)));}
  rewrite(f.summary);
  chmodSync(f.path,0o644); await assert.rejects(readApprovedContextSelection(f.dir,f.pin));
  unlinkSync(f.path); await assert.rejects(readApprovedContextSelection(f.dir,f.pin));
  const external=join(f.root,'external.json');writeFileSync(external,f.summary,{mode:0o600});
  symlinkSync(external,f.path);await assert.rejects(readApprovedContextSelection(f.dir,f.pin));unlinkSync(f.path);
  linkSync(external,f.path);await assert.rejects(readApprovedContextSelection(f.dir,f.pin));unlinkSync(f.path);
  rewrite(f.summary);
  const alias=join(f.root,'alias');symlinkSync(f.dir,alias);
  await assert.rejects(createReadOnlyMcp({...f.config,DI_MCP_CONTEXT_DIR:alias}));
  chmodSync(f.dir,0o755); await assert.rejects(createReadOnlyMcp(f.config));
});

test('real MCP stdio only discloses pinned historical metadata; no source read or caller-controlled roots', {timeout:20000}, async t=>{
  const f=fixture(t);
  // Remove checkout after the operator prepared metadata. The MCP must
  // function from the pinned snapshot alone, not attempt live Git or source.
  rmSync(f.repo,{recursive:true,force:true});
  const transport=new StdioClientTransport({command:process.execPath,args:['--import','tsx',cli,'--serve'],env:f.config,stderr:'pipe'});
  const client=new Client({name:'synthetic-context-client',version:'1'});
  try {
    await client.connect(transport,{timeout:10000});
    const {tools}=await client.listTools();
    assert.deepEqual(tools.map(tool=>tool.name),['context_selection']);
    assert.equal(tools[0].annotations?.readOnlyHint,true);
    const result=await client.callTool({name:'context_selection',arguments:{}});
    assert.equal(result.isError,undefined);
    assert.deepEqual(result.structuredContent,JSON.parse(f.summary));
    assert.doesNotMatch(JSON.stringify(result),/PRIVATE|fixture\.ts|di-context-mcp|TASK-SYNTHETIC/);
    for(const request of [
      {name:'context_selection',arguments:{checkout:'/etc'}},
      {name:'context_selection',arguments:{path:'../private'}},
      {name:'context_selection',arguments:{digest:f.pin,includeSource:true}},
      {name:'export_reviewed_context',arguments:{}},
    ]) {
      const rejected=await client.callTool(request).catch(()=>({isError:true}));
      assert.equal(rejected.isError,true);
    }
    assert.equal(readFileSync(f.path,'utf8'),f.summary);
    writeFileSync(f.path,f.summary+' ');
    const changed=await client.callTool({name:'context_selection',arguments:{}});
    assert.equal(changed.isError,true);
    assert.doesNotMatch(JSON.stringify(changed),/PRIVATE|di-context-mcp/);
    unlinkSync(f.path);
    assert.equal((await client.callTool({name:'context_selection',arguments:{}})).isError,true);
  } finally {await client.close();await transport.close();}
});

function composed(f:ReturnType<typeof fixture>){
  const selection=structuredClone(f.request);
  const requiredEvidence=[{path:'src/fixture.ts',revision:{...selection.task.revision},
    startLine:1,endLine:1,contentSha256:hash(f.content)}];
  const note:ContextCheckpointInputV1={
    schemaVersion:1,taskId:selection.task.taskId,revision:{...selection.task.revision},maxOutputBytes:4096,
    objective:selection.task.objective,requirements:structuredClone(selection.task.requirements),
    restrictions:[{id:'RES-ONE',text:'PRIVATE-RESTRICTION'}],
    decisions:[{id:'DEC-TEXT',text:'PRIVATE-CHECKPOINT </script> café 🙂',evidenceIds:['EV-ONE']}],
    evidence:[{id:'EV-ONE',reference:'REF-PRIVATE',kind:'test',revision:{...selection.task.revision},contentSha256:'c'.repeat(64)}],
    failures:[{id:'FAIL-ONE',text:'PRIVATE-FAILURE',evidenceIds:['EV-ONE']}],
    openQuestions:[{id:'Q-ONE',text:'PRIVATE-QUESTION'}],
    nextStep:{text:'PRIVATE-NEXT',requirementIds:['REQ-FIXTURE'],evidenceIds:['EV-ONE']},
  };
  return {note,input:{schemaVersion:1 as const,selection:{...selection,task:{...selection.task,requiredEvidence}},
    maxExportBytes:4096,checkpoint:buildContextCheckpoint(note)}};
}

test('explicit reviewed compact CLI exact combined envelope, required evidence and checkpoint; audit private',t=>{
  const f=fixture(t),{input,note}=composed(f),raw=JSON.stringify(input);
  const preview=previewCompactContext(raw),summary=JSON.parse(preview.summary),payload=JSON.parse(preview.payload),audit=JSON.parse(preview.audit);
  assert.deepEqual(preview,previewCompactContext(raw));
  assert.equal(payload.executionAuthorized,false);
  assert.equal(payload.context.taskAuthority,'caller-declared-unverified');
  assert.equal(payload.checkpointNotes.trust,'caller-declared-unverified');
  assert.equal(payload.checkpointNotes.reviewStatus,'required');
  assert.deepEqual(payload.checkpointNotes.restrictions,note.restrictions);
  assert.deepEqual(payload.checkpointNotes.decisions,note.decisions);
  assert.deepEqual(payload.checkpointNotes.failures,note.failures);
  assert.deepEqual(payload.checkpointNotes.openQuestions,note.openQuestions);
  assert.deepEqual(payload.checkpointNotes.nextStep,note.nextStep);
  assert.deepEqual(payload.checkpointNotes.evidence,[{id:'EV-ONE',kind:'test'}]);
  assert.equal(payload.context.objective,note.objective);
  assert.deepEqual(payload.context.requirements,note.requirements.map(r=>[r.id,r.text]));
  assert.deepEqual(payload.context.requiredEvidenceRefs,['F01']);
  assert.equal(payload.context.untrustedData[0][4],f.content);
  assert.ok(!preview.payload.includes('</script>')&&!preview.payload.includes('REF-PRIVATE')&&!preview.payload.includes('c'.repeat(64)));
  assert.ok(!preview.payload.includes('checkpointDigest')&&!preview.payload.includes('inputPackSha256'));
  assert.deepEqual(audit.checkpoint,input.checkpoint);
  assert.equal(audit.render.requiredEvidence[0].contentSha256,hash(f.content));
  assert.equal(audit.render.references[0].source.contentSha256,hash(f.content));
  assert.equal(audit.outputSha256,hash(preview.payload));
  assert.equal(audit.summarySha256,hash(preview.summary));
  assert.equal(summary.compactExport.outputSha256,hash(preview.payload));
  assert.equal(summary.compactExport.exportBytes,Buffer.byteLength(preview.payload));
  assert.equal(summary.compactExport.exportBytes,summary.compactExport.renderBytes+summary.compactExport.envelopeOverheadBytes);
  assert.ok(summary.compactExport.exportBytes<=input.maxExportBytes);
  assert.equal(summary.compactExport.checkpointIncluded,true);
  assert.equal(summary.actualTokenSavings,null);
  assert.deepEqual(summary.requiredEvidence,{status:'complete',declared:1,mergedRanges:1});
  assert.doesNotMatch(preview.summary,/PRIVATE|fixture\.ts|TASK-SYNTHETIC|REF-PRIVATE/);
  const pin=hash(preview.summary);
  for(const [args,expected] of [
    [['--preview-compact-context'],preview.payload],
    [['--prepare-compact-context'],preview.summary],
    [['--preview-compact-context-audit'],preview.audit],
    [['--export-reviewed-compact-context',pin],preview.payload],
  ] as [string[],string][]){const r=runCli(args,raw);assert.equal(r.status,0,r.stderr);assert.equal(r.stdout,expected);}
  assert.equal(exportReviewedCompactContext(raw,pin),preview.payload);
  const exact=previewCompactContext(JSON.stringify({...input,maxExportBytes:Buffer.byteLength(preview.payload)}));
  assert.equal(exact.payload,preview.payload);
  assert.throws(()=>previewCompactContext(JSON.stringify({...input,maxExportBytes:Buffer.byteLength(preview.payload)-1})));
  const noCheckpoint=previewCompactContext(JSON.stringify({...input,checkpoint:undefined}));
  assert.equal(JSON.parse(noCheckpoint.payload).checkpointNotes,null);
  assert.equal(JSON.parse(noCheckpoint.summary).compactExport.checkpointIncluded,false);
  assert.notEqual(hash(noCheckpoint.summary),pin);
});

test('reject changed digest or mode, stale checkout/checkpoint, wrong task facts, unsafe/insufficient required evidence and envelope budget',t=>{
  const f=fixture(t),{input,note}=composed(f),raw=JSON.stringify(input);
  const preview=previewCompactContext(raw),pin=hash(preview.summary);
  const bad=[
    {...input,checkpoint:buildContextCheckpoint({...note,taskId:'TASK-DIFFERENT'})},
    {...input,checkpoint:buildContextCheckpoint({...note,objective:'different instruction'})},
    {...input,checkpoint:buildContextCheckpoint({...note,requirements:[{id:'REQ-FIXTURE',text:'different fact'}]})},
    {...input,checkpoint:buildContextCheckpoint({...note,revision:{...note.revision,hash:'d'.repeat(40)},
      evidence:note.evidence.map(e=>({...e,revision:{...e.revision,hash:'d'.repeat(40)}}))})},
    {...input,checkpoint:{...input.checkpoint,checkpointDigest:'0'.repeat(64)}},
    {...input,checkpoint:{...input.checkpoint,rawHistory:'PRIVATE-HISTORY'}},
    {...input,maxExportBytes:100},
    {...input,maxExportBytes:Buffer.byteLength(preview.payload)-1},
    {...input,selection:{...input.selection,task:{...input.selection.task,
      requiredEvidence:[{...input.selection.task.requiredEvidence[0],contentSha256:'0'.repeat(64)}]}}},
    {...input,selection:{...input.selection,maxOutputBytes:700}},
    {...input,selection:{...input.selection,allowedPrefixes:['outside']}},
  ];
  for(const changed of bad) assert.throws(()=>previewCompactContext(JSON.stringify(changed)));
  for(const changed of [
    {...input,maxExportBytes:8192},
    {...input,checkpoint:buildContextCheckpoint({...note,nextStep:{...note.nextStep,text:'PRIVATE-ALTERED'}})},
    {...input,selection:{...input.selection,allowedPrefixes:['src','docs']}},
  ]) assert.throws(()=>exportReviewedCompactContext(JSON.stringify(changed),pin));
  assert.throws(()=>exportReviewedCompactContext(raw,f.pin)); // cannot reuse raw-mode pin
  assert.throws(()=>exportReviewedContext(f.raw,pin)); // nor compact pin for raw mode
  for (const [invalidInput,code] of [[bad[6],'combined-over-budget'],[bad[8],'required-evidence-unavailable']] as const) {
    const blocked=runCli(['--prepare-compact-context'],JSON.stringify(invalidInput));
    assert.equal(blocked.status,1);assert.equal(blocked.stdout,'');
    assert.deepEqual(JSON.parse(blocked.stderr),{status:'blocked',code,executionAuthorized:false});
  }
  const refused=runCli(['--export-reviewed-compact-context',pin],JSON.stringify(bad[0]));
  assert.equal(refused.status,1);assert.equal(refused.stdout,'');assert.doesNotMatch(refused.stderr,/PRIVATE|fixture\.ts|TASK-SYNTHETIC/);
  assert.deepEqual(JSON.parse(refused.stderr),{status:'blocked',code:'task-mismatch',executionAuthorized:false});
  writeFileSync(f.file,'changed fixture');f.git('commit','-qam','Synthetic next revision');
  assert.throws(()=>exportReviewedCompactContext(raw,pin));
});

test('compact selection metadata-only over real MCP; exact pin, no source/checkpoint, at most 32 valid queries', {timeout:20000}, async t=>{
  const f=fixture(t),{input}=composed(f);
  const prepared=previewCompactContext(JSON.stringify(input));
  writeFileSync(f.path,prepared.summary);
  rmSync(f.repo,{recursive:true,force:true});
  const transport=new StdioClientTransport({command:process.execPath,args:['--import','tsx',cli,'--serve'],
    env:{...f.config,DI_MCP_CONTEXT_SHA256:hash(prepared.summary)},stderr:'pipe'});
  const client=new Client({name:'synthetic-compact-context',version:'1'});
  try{
    await client.connect(transport,{timeout:10000});
    const {tools}=await client.listTools();
    assert.deepEqual(tools.map(x=>x.name),['context_selection']);
    for(let i=0;i<32;i++){
      const result=await client.callTool({name:'context_selection',arguments:{}});
      assert.equal(result.isError,undefined);
      assert.deepEqual(result.structuredContent,JSON.parse(prepared.summary));
      assert.doesNotMatch(JSON.stringify(result),/PRIVATE|fixture\.ts|TASK-SYNTHETIC|REF-PRIVATE|checkpointNotes|untrustedData/);
    }
    assert.equal((await client.callTool({name:'context_selection',arguments:{}})).isError,true);
    assert.equal((await client.callTool({name:'context_selection',arguments:{includeCheckpoint:true}}).catch(()=>({isError:true}))).isError,true);
    assert.equal((await client.callTool({name:'context_selection',arguments:{path:'../private'}}).catch(()=>({isError:true}))).isError,true);
    assert.equal(readFileSync(f.path,'utf8'),prepared.summary);
  }finally{await client.close();await transport.close();}
});
