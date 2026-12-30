import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, readdirSync, writeFileSync, symlinkSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { observeRegisteredWorktrees } from './delivery/git-manifest';
const git=(cwd:string,...args:string[])=>execFileSync('/usr/bin/git',['-c','user.name=Fixture','-c','user.email=fixture@example.invalid',...args],{cwd,encoding:'utf8',env:{PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',LC_ALL:'C'},stdio:['ignore','pipe','pipe']}).trim();
function fixture(){const parent=mkdtempSync(join(realpathSync(tmpdir()),'di-worktrees-'));const root=join(parent,'private-root');mkdirSync(root,{mode:0o700});git(root,'init','--object-format=sha1','-q');writeFileSync(join(root,'file.txt'),'base');git(root,'add','.');git(root,'commit','-qm','base');return {parent,root,cleanup:()=>rmSync(parent,{recursive:true,force:true})};}
test('real registered worktrees: aggregate heads and lock metadata without exposing or inspecting referenced workspaces',()=>{
 const f=fixture();try{
  git(f.root,'worktree','add','-qb','private-feature',join(f.parent,'private-tree'));git(f.root,'worktree','add','-q','--detach',join(f.parent,'detached-tree'));git(f.root,'worktree','lock','--reason','private-lock',join(f.parent,'private-tree'));
  writeFileSync(join(f.parent,'private-tree','private-untracked'),'secret-marker');
  const r=observeRegisteredWorktrees(f.root);assert.equal(r.status,'observed');assert.equal(r.registeredWorktrees,3);assert.equal(r.linkedRegistrations,2);assert.equal(r.symbolicHeads,2);assert.equal(r.detachedHeads,1);assert.equal(r.lockedLinkedRegistrations,1);assert.equal(r.duplicateSymbolicRefs,0);assert.equal(r.liveness,'unknown');assert.equal(r.globalCoverage,'partial');assert.equal(r.executionAuthorized,false);assert.equal(r.modelCalls,0);assert.doesNotMatch(JSON.stringify(r),/private-root|private-feature|private-tree|secret-marker|private-lock|detached-tree/);
  assert.equal(readFileSync(join(f.parent,'private-tree','private-untracked'),'utf8'),'secret-marker');
  rmSync(join(f.parent,'detached-tree'),{recursive:true,force:true});const stale=observeRegisteredWorktrees(f.root);assert.equal(stale.registeredWorktrees,3);assert.equal(stale.liveness,'unknown');
 }finally{f.cleanup();}
});
test('malformed, symlink or partial metadata is unavailable not zero; standalone root required',()=>{
 const f=fixture();try{
  git(f.root,'worktree','add','-qb','private-feature',join(f.parent,'private-tree'));const reg=join(f.root,'.git','worktrees',readdirSync(join(f.root,'.git','worktrees'))[0]);
  assert.equal(observeRegisteredWorktrees(join(f.parent,'private-tree')).status,'unavailable');
  const old=readFileSync(join(reg,'HEAD'));writeFileSync(join(reg,'HEAD'),'unrecognised');assert.equal(observeRegisteredWorktrees(f.root).status,'unavailable');assert.equal(observeRegisteredWorktrees(f.root).registeredWorktrees,null);
  writeFileSync(join(reg,'HEAD'),old);rmSync(join(reg,'HEAD'));symlinkSync(join(f.root,'.git','HEAD'),join(reg,'HEAD'));assert.equal(observeRegisteredWorktrees(f.root).status,'unavailable');
  rmSync(join(reg,'HEAD'));writeFileSync(join(reg,'HEAD'),old);writeFileSync(join(reg,'commondir'),'../../outside\n');assert.equal(observeRegisteredWorktrees(f.root).status,'unavailable');
 }finally{f.cleanup();}
});
test('duplicate symbolic branches are counted conservatively and excessive records fail closed',()=>{
 const f=fixture();try{
  git(f.root,'worktree','add','-qb','private-feature',join(f.parent,'private-tree'));const regs=join(f.root,'.git','worktrees'),reg=join(regs,readdirSync(regs)[0]);writeFileSync(join(reg,'HEAD'),readFileSync(join(f.root,'.git','HEAD')));
  const r=observeRegisteredWorktrees(f.root);assert.equal(r.duplicateSymbolicRefs,1);assert.equal(r.globalCoverage,'partial');assert.equal(r.liveness,'unknown');
  for(let i=0;i<128;i++)mkdirSync(join(regs,'extra-'+i));assert.equal(observeRegisteredWorktrees(f.root).status,'unavailable');
 }finally{f.cleanup();}
});

test('CLI returns only inventory counts and refuses execution flags',()=>{
 const f=fixture();try{const cli=join(__dirname,'delivery-cli.ts');
  const args=['--import','tsx',cli,'worktree-inventory','--checkout',f.root];
  const good=spawnSync(process.execPath,args,{encoding:'utf8'});assert.equal(good.status,0,good.stderr);const r=JSON.parse(good.stdout);assert.equal(r.registeredWorktrees,1);assert.equal(r.executionAuthorized,false);assert.doesNotMatch(good.stdout,/private-root|refs\/heads/);
  const refused=spawnSync(process.execPath,[...args,'--execute'],{encoding:'utf8'});assert.notEqual(refused.status,0);
 }finally{f.cleanup();}
});
