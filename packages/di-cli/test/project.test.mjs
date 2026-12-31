import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,linkSync,symlinkSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const bin=fileURLToPath(new URL('../bin/di.mjs',import.meta.url));
function fixture(t){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'di-project-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const project=join(root,'Proyecto á 1');mkdirSync(project);
  const manifest=join(project,'package.json');
  const run=(verb='info')=>{const r=spawnSync(process.execPath,[bin,'project',verb,'--json'],{encoding:'utf8',timeout:5000,cwd:project});assert.equal(r.stderr,'');return {code:r.status,body:JSON.parse(r.stdout),raw:r.stdout};};
  return {root,project,manifest,run};
}
test('direct package metadata and signals only, Unicode and spaces; no absolute paths or secrets',t=>{
  const f=fixture(t);
  writeFileSync(f.manifest,JSON.stringify({name:'@di/sample',version:'1.2.3-beta+build',dependencies:{'@angular/core':'22','other-private-package':'secret-dependency-url'},devDependencies:{typescript:'6'},scripts:{start:'secret-command'},privateValue:'secret-value'}));
  const result=f.run();assert.equal(result.code,0);
  assert.deepEqual(result.body.result,{folder:'Proyecto á 1',name:'@di/sample',version:'1.2.3-beta+build',manifest:'observed',stackSignals:['node-manifest','typescript','angular'],source:'current-directory',identityVerified:false});
  assert.equal(result.body.executionAuthorized,false);assert.equal(result.body.modelCalls,0);assert.doesNotMatch(result.raw,/secret-|other-private-package/);assert.ok(!result.raw.includes(f.root));
});
test('absent direct manifest never climbs to a parent; no invented name or version',t=>{
  const f=fixture(t);writeFileSync(join(f.root,'package.json'),'{"name":"parent-project","version":"9.9.9"}');
  const result=f.run();assert.equal(result.code,0);assert.equal(result.body.result.manifest,'absent');assert.equal(result.body.result.version,null);assert.equal(result.body.result.name,null);assert.ok(!result.raw.includes('parent-project'));
  writeFileSync(f.manifest,'{"name":"my-project"}');const local=f.run();assert.equal(local.code,0);assert.equal(local.body.result.name,'my-project');assert.equal(local.body.result.version,null);
});
test('invalid encoding, unsupported metadata and oversized files abstain',t=>{
  const f=fixture(t);
  for(const [body,status] of [[Buffer.from([255]),'invalid'],['{"name":"bad name"}','invalid'],['{"version":null}','invalid'],['{"version":"secret-value"}','invalid'],[' '.repeat(65537),'unavailable']]){
    writeFileSync(f.manifest,body);const result=f.run();assert.equal(result.code,1);assert.equal(result.body.result.manifest,status);assert.equal(result.body.result.name,null);assert.equal(result.body.result.version,null);assert.doesNotMatch(result.raw,/secret-value/);
  }
});
test('hardlinks and symlink/junction manifest are rejected without reading targets',t=>{
  const f=fixture(t);const foreign=join(f.root,'foreign.json');writeFileSync(foreign,'{"name":"external-project","version":"3.3.3"}');
  linkSync(foreign,f.manifest);let result=f.run();assert.equal(result.code,1);assert.equal(result.body.result.manifest,'unavailable');assert.doesNotMatch(result.raw,/external-project/);rmSync(f.manifest);
  if(process.platform==='win32'){const dir=join(f.root,'foreign-dir');mkdirSync(dir);symlinkSync(dir,f.manifest,'junction');}
  else symlinkSync(foreign,f.manifest);
  result=f.run();assert.equal(result.code,1);assert.equal(result.body.result.manifest,'unavailable');assert.doesNotMatch(result.raw,/external-project/);
});


test('direct root map shows only safe directory names and extension counts, no child or file content',t=>{
  const f=fixture(t);
  for(const name of ['src','docs','Árbol con espacios','node_modules','.hidden','private-keys','dist'])mkdirSync(join(f.project,name));
  writeFileSync(join(f.project,'src','nested-secret.ts'),'secret-content');
  writeFileSync(join(f.project,'example.ts'),'secret-content');
  writeFileSync(join(f.project,'style.css'),'secret-content');
  writeFileSync(join(f.project,'package.json'),'secret-content');
  writeFileSync(join(f.project,'README.md'),'secret-content');
  writeFileSync(join(f.project,'other.unknown'),'secret-content');
  writeFileSync(join(f.project,'api-token.txt'),'secret-content');
  writeFileSync(join(f.project,'.env'),'secret-content');
  const foreign=join(f.root,'outside');mkdirSync(foreign);writeFileSync(join(foreign,'secret.ts'),'secret-content');
  symlinkSync(foreign,join(f.project,'linked'),process.platform==='win32'?'junction':'dir');
  const target=join(f.root,'outside.txt');writeFileSync(target,'secret-content');linkSync(target,join(f.project,'hardlink.txt'));
  const r=f.run('map');assert.equal(r.code,0);assert.equal(r.body.result.status,'observed');
  assert.deepEqual(r.body.result.directories,['docs','src','Árbol con espacios']);
  assert.deepEqual(r.body.result.filesByKind,{'code':1,'markup':1,'data-config':1,'docs':1,'other':1});
  assert.equal(r.body.result.excluded,8);assert.equal(r.body.result.entriesScanned,16);
  assert.equal(r.body.result.recursive,false);assert.equal(r.body.result.contentsRead,false);assert.equal(r.body.executionAuthorized,false);
  assert.doesNotMatch(r.raw,/secret-content|nested-secret|api-token|private-keys|hardlink|linked|outside|example\.ts/);assert.ok(!r.raw.includes(f.root));
});
test('directory and entry bounds expose no arbitrary partial subset',t=>{
  const f=fixture(t);
  for(let i=0;i<65;i++)mkdirSync(join(f.project,'dir'+i));
  let r=f.run('map');assert.equal(r.code,1);assert.equal(r.body.result.status,'bounded-partial');assert.equal(r.body.result.reason,'directory-limit');assert.equal(r.body.result.directories,null);assert.equal(r.body.result.filesByKind,null);
  for(let i=0;i<65;i++)rmSync(join(f.project,'dir'+i),{recursive:true});
  for(let i=0;i<513;i++)writeFileSync(join(f.project,'entry'+i),'secret');
  r=f.run('map');assert.equal(r.code,1);assert.equal(r.body.result.reason,'entry-limit');assert.equal(r.body.result.entriesScanned,512);assert.equal(r.body.result.directories,null);assert.equal(r.body.result.filesByKind,null);assert.equal(r.body.result.excluded,null);
});
