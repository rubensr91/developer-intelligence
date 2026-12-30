import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RelativePrefixV1Schema } from './delivery/contracts';
import { dogfoodCheck } from './delivery/dogfood';

const git=(repo:string,...args:string[])=>execFileSync('/usr/bin/git',['-c','user.name=Fixture','-c','user.email=example@example.invalid',...args],{cwd:repo,encoding:'utf8',
  env:{PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',LC_ALL:'C'},stdio:['ignore','pipe','pipe']}).trim();
function fixture(){
  const root=mkdtempSync(join(tmpdir(),'di-dogfood-'));git(root,'init','--object-format=sha1','-q');
  mkdirSync(join(root,'.github'));mkdirSync(join(root,'apps'));mkdirSync(join(root,'apps','Folder with spaces'));
  writeFileSync(join(root,'apps','Folder with spaces','Index.md'),'existing template');
  writeFileSync(join(root,'apps/example.ts'),'export const example = 1;\n');
  git(root,'add','.');git(root,'commit','-qm','base fixture');
  const base=git(root,'rev-parse','HEAD');
  const declaration={schemaVersion:1,taskId:'TASK-DI-126',base:{algorithm:'sha1',hash:base},allowedPrefixes:['.github/di-change-scope.json','apps/example.ts'],sensitivePrefixes:['.github']};
  const writeScope=(value:unknown)=>writeFileSync(join(root,'.github/di-change-scope.json'),JSON.stringify(value));
  writeScope(declaration);
  writeFileSync(join(root,'apps/example.ts'),'export const example = 2;\n');
  const commit=()=>{git(root,'add','.');git(root,'commit','-qm','candidate fixture');return git(root,'rev-parse','HEAD');};
  const candidate=commit();
  return {root,base,candidate,writeScope,declaration,commit,clean:()=>rmSync(root,{recursive:true,force:true})};
}
test('real candidate manifest and explicit scope bind exact revision; CLI never requires authority store',()=>{
  const f=fixture();try{
    const view=dogfoodCheck(f.root,f.base,f.candidate,f.candidate);
    assert.equal(view.manifest.taskId,'TASK-DI-126');assert.equal(view.manifest.changes.length,2);
    assert.equal(view.scopeAuthority,'candidate-declared-not-approved');assert.equal(view.executionAuthorized,false);assert.equal(view.independentQA,false);
    assert.deepEqual(view,dogfoodCheck(f.root,f.base,f.candidate,f.candidate));
    const cli=spawnSync(process.execPath,['--import','tsx','src/delivery-cli.ts','self-check','--checkout',f.root,'--base',f.base,'--candidate',f.candidate,'--head',f.candidate],
      {cwd:join(__dirname,'..'),encoding:'utf8',env:{...process.env,DI_DELIVERY_DATA_DIR:'',DI_DELIVERY_AUTHORITY_DIR:''}});
    assert.equal(cli.status,0,cli.stderr);assert.deepEqual(JSON.parse(cli.stdout),view);
    assert.throws(()=>dogfoodCheck(f.root,f.base,f.candidate,f.base));
    writeFileSync(join(f.root,'untracked'),'fixture');assert.throws(()=>dogfoodCheck(f.root,f.base,f.candidate,f.candidate));
  }finally{f.clean();}
});
test('scope is explicit, does not absorb changed files, requires sensitive grants and fresh declaration',()=>{
  const f=fixture();try{
    writeFileSync(join(f.root,'apps/outside.ts'),'fixture');let next=f.commit();assert.throws(()=>dogfoodCheck(f.root,f.base,next,next));
    git(f.root,'reset','--hard',f.candidate);
    f.writeScope({...f.declaration,sensitivePrefixes:[]});next=f.commit();assert.throws(()=>dogfoodCheck(f.root,f.base,next,next));
    git(f.root,'reset','--hard',f.candidate);
    f.writeScope({...f.declaration,base:{algorithm:'sha1',hash:f.candidate}});next=f.commit();assert.throws(()=>dogfoodCheck(f.root,f.base,next,next));
    git(f.root,'reset','--hard',f.candidate);
    git(f.root,'commit','--allow-empty','-qm','same tree');next=git(f.root,'rev-parse','HEAD');assert.throws(()=>dogfoodCheck(f.root,f.candidate,next,next));
  }finally{f.clean();}
});
test('actual two-parent PR merge requires matching base/head and validates tested merged tree',()=>{
  const f=fixture();try{
    git(f.root,'checkout','--detach',f.base);
    git(f.root,'merge','--no-ff','--no-edit',f.candidate);
    const merge=git(f.root,'rev-parse','HEAD');
    const r=dogfoodCheck(f.root,f.base,merge,f.candidate);assert.equal(r.head.hash,f.candidate);assert.equal(r.manifest.candidate.hash,merge);
    assert.throws(()=>dogfoodCheck(f.root,f.base,merge,f.base));
  }finally{f.clean();}
});

test('safe internal spaces in literal Git paths are supported; traversal and shell/glob syntax still denied',()=>{
  const f=fixture();try{
    const path='apps/Folder with spaces/Index.md';
    assert.equal(RelativePrefixV1Schema.safeParse(path).success,true);
    for(const bad of ['apps/../x','apps/trailing /x','apps/ leading/x','apps/a;b','apps/a*b','apps/a\tname','apps/.git/x'])assert.equal(RelativePrefixV1Schema.safeParse(bad).success,false);
    writeFileSync(join(f.root,path),'updated template');
    f.writeScope({...f.declaration,allowedPrefixes:[...f.declaration.allowedPrefixes,path]});
    const next=f.commit();const r=dogfoodCheck(f.root,f.base,next,next);
    assert.ok(r.manifest.changes.some(c=>c.path===path));
  }finally{f.clean();}
});

const independentA='.github/di-scopes/TASK-DI-126/DEL-FIRST.json';
const independentB='.github/di-scopes/TASK-DI-126/DEL-SECOND.json';
function writeIndependent(root:string,path:string,base:string,target:string,extras:object={}){
  mkdirSync(join(root,path,'..'),{recursive:true});
  writeFileSync(join(root,path),JSON.stringify({schemaVersion:1,taskId:'TASK-DI-126',
    base:{algorithm:'sha1',hash:base},allowedPrefixes:[path,target],sensitivePrefixes:['.github'],...extras}));
}
test('two deliveries of the same issue integrate disjoint paths without sharing a manifest, exact PR merge and push',()=>{
  const f=fixture();try{
    // Keep an existing legacy manifest on the base. Both new deliveries
    // leave it untouched and have distinct identities even for one issue.
    const start=f.candidate;
    git(f.root,'checkout','--detach',start);
    writeIndependent(f.root,independentA,start,'apps/first.ts');
    writeFileSync(join(f.root,'apps/first.ts'),'export const first=1;');
    const a=f.commit(),first=dogfoodCheck(f.root,start,a,a);
    assert.equal(first.manifest.changes.length,2);
    git(f.root,'checkout','--detach',start);
    writeIndependent(f.root,independentB,start,'apps/second.ts');
    writeFileSync(join(f.root,'apps/second.ts'),'export const second=1;');
    const b=f.commit();
    assert.equal(dogfoodCheck(f.root,start,b,b).manifest.changes.length,2);
    // Renew B's *own* exact base before integration, without touching A.
    writeIndependent(f.root,independentB,a,'apps/second.ts');
    const updatedB=f.commit();
    git(f.root,'checkout','--detach',a);
    git(f.root,'merge','--no-ff','--no-edit',updatedB);
    const merged=git(f.root,'rev-parse','HEAD');
    const pr=dogfoodCheck(f.root,a,merged,updatedB),push=dogfoodCheck(f.root,a,merged,merged);
    assert.deepEqual(pr.manifest.changes.map(c=>c.path),[independentB,'apps/second.ts']);
    assert.equal(pr.manifest.manifestDigest,push.manifest.manifestDigest);
    assert.notEqual(pr.manifest.policyDigest,first.manifest.policyDigest);
    assert.equal(pr.executionAuthorized,false);
    assert.throws(()=>dogfoodCheck(f.root,start,merged,updatedB));
  }finally{f.clean();}
});
test('independent declarations are immutable on base, exact task/path and unique namespace; never fall back',()=>{
  const f=fixture();try{
    const base=f.candidate;
    const candidate=(path=independentA,extras:object={})=>{
      writeIndependent(f.root,path,base,'apps/second.ts',extras);
      writeFileSync(join(f.root,'apps/second.ts'),'fixture');
      return f.commit();
    };
    const first=candidate();
    assert.equal(dogfoodCheck(f.root,base,first,first).manifest.taskId,'TASK-DI-126');
    // Historical edit/removal never becomes a new delivery.
    writeIndependent(f.root,independentA,first,'apps/second.ts');
    let next=f.commit();assert.throws(()=>dogfoodCheck(f.root,first,next,next));
    git(f.root,'reset','--hard',first);git(f.root,'rm',independentA);next=f.commit();
    assert.throws(()=>dogfoodCheck(f.root,first,next,next));
    git(f.root,'reset','--hard',first);git(f.root,'mv',independentA,independentB);next=f.commit();
    assert.throws(()=>dogfoodCheck(f.root,first,next,next));
    git(f.root,'reset','--hard',base);
    next=candidate(independentA,{taskId:'TASK-DI-999'});
    assert.throws(()=>dogfoodCheck(f.root,base,next,next));
    git(f.root,'reset','--hard',base);
    next=candidate(independentA,{allowedPrefixes:[independentB,'apps/second.ts']});
    assert.throws(()=>dogfoodCheck(f.root,base,next,next));
    git(f.root,'reset','--hard',base);
    next=candidate(independentA,{allowedPrefixes:[independentA,'apps/second.ts','.github/di-scopes']});
    assert.throws(()=>dogfoodCheck(f.root,base,next,next));
    git(f.root,'reset','--hard',base);
    candidate();writeIndependent(f.root,independentB,base,'apps/second.ts');next=f.commit();
    assert.throws(()=>dogfoodCheck(f.root,base,next,next));
    git(f.root,'reset','--hard',base);
    candidate();f.writeScope({...f.declaration,base:{algorithm:'sha1',hash:base}});next=f.commit();
    assert.throws(()=>dogfoodCheck(f.root,base,next,next));
    git(f.root,'reset','--hard',base);
    next=candidate('.github/di-scopes/TASK-DI-126/incorrect.json');
    assert.throws(()=>dogfoodCheck(f.root,base,next,next));
    git(f.root,'reset','--hard',base);
    next=candidate('.github/DI-SCOPES/TASK-DI-126/DEL-FIRST.json');
    assert.throws(()=>dogfoodCheck(f.root,base,next,next));
    git(f.root,'reset','--hard',base);
    next=candidate(independentA+'\n');
    assert.throws(()=>dogfoodCheck(f.root,base,next,next));
    git(f.root,'reset','--hard',base);
    candidate();writeFileSync(join(f.root,'apps/outside.ts'),'not granted');next=f.commit();
    assert.throws(()=>dogfoodCheck(f.root,base,next,next));
    git(f.root,'reset','--hard',base);
    mkdirSync(join(f.root,independentA,'..'),{recursive:true});
    symlinkSync('../../di-change-scope.json',join(f.root,independentA));next=f.commit();
    assert.throws(()=>dogfoodCheck(f.root,base,next,next));
  }finally{f.clean();}
});
