import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { accessSync, constants, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statfsSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { attestPublicRelease, readReleaseConfig, releaseFailureDetails, requireFreshPublicRelease } from './di-release-attestation.mjs';
import { compatibleNode, dependencyEvidence } from './di-doctor.mjs';
import { openStageJournal, releaseSha, verifyReleaseDirectory, withStageLock, within, stageReasons } from './di-release-state.mjs';
import { LOCAL_HEAD_MODE, LocalHeadError, parseLocalReleaseConfig, verifyLocalHeadRepo } from './di-release-local.mjs';

const ROOT=resolve(dirname(fileURLToPath(import.meta.url)),'../..'), GIT='/usr/bin/git', PIN='10.28.0';
const MAX=2_000_000, SIZE_LIMIT=3*1024**3, FILE_LIMIT=200000, FREE_MIN=2*1024**3;
const executableKinds=Object.freeze(['pnpm','git']);
const runtimeDetails=Object.freeze(['unsupported-node','pnpm-version-unavailable','pnpm-version-mismatch',...executableKinds.flatMap(kind=>['not-canonical','unavailable','not-regular','untrusted-owner','writable-by-group-or-others','not-executable'].map(code=>kind+'-'+code))]);
export const diskDetails=Object.freeze(['bytes-unavailable','inodes-exhausted','temp-creation-failed','temp-identity-unverified']);
const safeDetail=(reason,detail)=>reason==='runtime'&&runtimeDetails.includes(detail)||reason==='disk-limit'&&diskDetails.includes(detail)?detail:null;
class StageFailure extends Error {constructor(reason,unknown=false,detail=null){super('DI stage blocked');this.reason=reason;this.unknown=unknown;this.detail=safeDetail(reason,detail);}}
const need=(ok,reason,detail)=>{if(!ok)throw new StageFailure(reason,false,detail);};
export function stageFailureReport(error){
  const evidence=releaseFailureDetails(error);
  if(evidence)return {state:'blocked',...evidence,activationAuthorized:false};
  const reason=error instanceof StageFailure&&stageReasons.includes(error.reason)&&!['reserved','ready'].includes(error.reason)?error.reason:'unknown';
  const detail=safeDetail(reason,error?.detail);
  return {state:'blocked',reason,...(detail?{detail}:{}),activationAuthorized:false};
}
const hash=b=>createHash('sha256').update(b).digest('hex');
function regular(root,file,max=MAX){const p=join(root,file),s=lstatSync(p);need(s.isFile()&&s.size>0&&s.size<=max&&realpathSync(p)===p&&within(root,p),'project-policy');return readFileSync(p);}
export function validateReleaseTree(output){
  const rows=output.split('\0');need(rows.pop()===''&&rows.length>0&&rows.length<=10000,'tree-policy');
  for(const row of rows){const m=/^(100644|100755) blob [a-f0-9]{40}\t(.+)$/.exec(row);need(m,'tree-policy');const name=m[2],parts=name.split('/');need(![...name].some(c=>c.charCodeAt(0)<32||c.charCodeAt(0)===127)&&!isAbsolute(name)&&!name.includes('\\')&&parts.every(p=>p&&p!=='.'&&p!=='..'&&!/^(?:\.git|\.gitmodules|\.gitattributes|\.npmrc|\.pnpmfile\.(?:cjs|mjs|js)|pnpmfile\.(?:cjs|mjs))$/i.test(p)),'tree-policy');}
  return rows.length;
}
export function validateProject(root){
  const manifest=p=>JSON.parse(regular(root,p,65536));const main=manifest('package.json'),api=manifest('apps/api/package.json'),web=manifest('apps/web/package.json');
  need(main.name==='developer-intelligence'&&main.packageManager===`pnpm@${PIN}`&&main.scripts?.build==='pnpm -r build'&&api.name==='@di/api'&&api.scripts?.build==='tsc'&&web.name==='@di/web'&&web.scripts?.build==='ng build','project-policy');
  const dirs=readdirSync(join(root,'apps')).sort();need(dirs.join(',')==='api,web','project-policy');need(regular(root,'pnpm-workspace.yaml',1024).toString().trim()==='packages:\n  - apps/*','project-policy');
  for(const p of [main,api,web]){need(!p.pnpm&&!p.configDependencies&&!p.overrides&&!p.resolutions,'project-policy');for(const key of ['dependencies','devDependencies','optionalDependencies','peerDependencies']){if(p[key]===undefined)continue;need(p[key]&&typeof p[key]==='object'&&!Array.isArray(p[key])&&Object.values(p[key]).every(v=>typeof v==='string'&&/^[~^]?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(v)),'project-policy');}}
  const lock=regular(root,'pnpm-lock.yaml');const s=lock.toString('utf8');need(/^lockfileVersion: '9\.0'\s*$/m.test(s)&&!/\b(?:tarball|directory|repo|commit|git|patchedDependencies|pnpmfileChecksum):\s*|(?:specifier|version):\s*['"]?(?:file:|link:|git\+|git:|https?:|workspace:|patch:)/im.test(s),'project-policy');
  return hash(lock);
}
export function requireStageStorage(stats){
  // files=0 can represent an FS not reporting a finite inode inventory; a
  // real private mkdir probe is still required. Never turn known exhaustion
  // into an unknown/healthy status. Do not equate free bytes with free inodes.
  need(stats&&['bavail','bsize','files','ffree'].every(k=>typeof stats[k]==='bigint'&&stats[k]>=0n),'disk-limit','temp-identity-unverified');
  need(stats.bavail*stats.bsize>=BigInt(FREE_MIN),'disk-limit','bytes-unavailable');
  need(stats.files===0n||stats.ffree>0n,'disk-limit','inodes-exhausted');
}
function checkDisk(dir){let stats;try{stats=statfsSync(dir,{bigint:true});}catch{throw new StageFailure('disk-limit',false,'temp-identity-unverified');}requireStageStorage(stats);}
function checkSize(dir){let total=0,count=0;const stack=[dir];while(stack.length){const p=stack.pop();const s=lstatSync(p);count++;if(s.isDirectory()){for(const n of readdirSync(p))stack.push(join(p,n));}else if(s.isFile())total+=s.size;need(count<=FILE_LIMIT&&total<=SIZE_LIMIT,'disk-limit');}}
// The diagnostic detail is a closed enumeration, not an exception message,
// executable path, UID or permission value supplied by an outside process.
export function verifyRuntimeExecutable(path,kind){
  need(executableKinds.includes(kind),'runtime');
  const deny=code=>{throw new StageFailure('runtime',false,kind+'-'+code);};
  if(typeof path!=='string'||!isAbsolute(path)||resolve(path)!==path)deny('not-canonical');
  let real,info;try{real=realpathSync(path);info=lstatSync(path);}catch{deny('unavailable');}
  if(real!==path)deny('not-canonical');
  if(!info.isFile())deny('not-regular');
  if(process.getuid===undefined||(info.uid!==0&&info.uid!==process.getuid()))deny('untrusted-owner');
  if((info.mode&0o022)!==0)deny('writable-by-group-or-others');
  try{accessSync(path,constants.X_OK);}catch{deny('not-executable');}
  return path;
}
export function requirePinnedPnpmVersion(output){
  need(typeof output==='string'&&output.trim()===PIN,'runtime','pnpm-version-mismatch');
  return PIN;
}
function cleanEnv(home,gitProtocol='https'){return {PATH:`${dirname(process.execPath)}:/usr/bin:/bin`,HOME:home,TMPDIR:home,XDG_CONFIG_HOME:join(home,'config'),XDG_CACHE_HOME:join(home,'cache'),LC_ALL:'C',CI:'true',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_TERMINAL_PROMPT:'0',GIT_ASKPASS:'/bin/false',GIT_ALLOW_PROTOCOL:gitProtocol,GIT_OPTIONAL_LOCKS:'0',GIT_NO_REPLACE_OBJECTS:'1',COREPACK_ENABLE_NETWORK:'0',npm_config_userconfig:'/dev/null',npm_config_globalconfig:'/dev/null',npm_config_manage_package_manager_versions:'false',npm_config_ignore_scripts:'true',npm_config_ignore_pnpmfile:'true',NG_CLI_ANALYTICS:'false',NG_BUILD_MAX_WORKERS:'2'};}
const gitArgs=['--no-pager','-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','credential.helper=','-c','http.followRedirects=false'];
function runBounded(command,args,cwd,env,ms,reason,signal){
  return new Promise((ok,fail)=>{
    if(signal?.aborted){fail(new StageFailure('cancelled'));return;}
    let child,done=false,stopping=false,total=0,chunks=[],timer,kill,force;const finish=(error,value)=>{if(done)return;done=true;clearTimeout(timer);clearTimeout(kill);clearTimeout(force);signal?.removeEventListener('abort',cancel);if(error)fail(error);else ok(value);};
    const group=s=>{if(child?.pid&&child.exitCode===null&&child.signalCode===null)try{process.kill(-child.pid,s);}catch{/* unconfirmed */}};
    const stop=()=>{if(stopping)return;stopping=true;group('SIGTERM');kill=setTimeout(()=>group('SIGKILL'),1500);force=setTimeout(()=>{child?.stdout?.destroy();child?.stderr?.destroy();child?.unref();finish(new StageFailure('unknown',true));},4000);};
    const cancel=()=>stop();
    try{child=spawn(command,args,{cwd,env,stdio:['ignore','pipe','pipe'],detached:true});}catch{finish(new StageFailure(reason));return;}
    signal?.addEventListener('abort',cancel,{once:true});if(signal?.aborted)cancel();
    timer=setTimeout(stop,ms);
    child.stdout.on('data',b=>{total+=b.length;if(total>MAX)stop();else chunks.push(b);});child.stderr.on('data',b=>{total+=b.length;if(total>MAX)stop();});
    child.once('error',()=>finish(new StageFailure(reason)));
    child.once('close',(code)=>{if(stopping){finish(new StageFailure('unknown',true));return;}if(code!==0){finish(new StageFailure(reason));return;}finish(null,Buffer.concat(chunks).toString('utf8'));});
  });
}
async function checkPnpmVersion(pnpm,cwd,env,signal){
  let version;
  try{version=await runBounded(pnpm,['--version'],cwd,env,10000,'runtime',signal);}
  catch(error){
    if(error instanceof StageFailure&&error.reason==='runtime')throw new StageFailure('runtime',false,'pnpm-version-unavailable');
    throw error;
  }
  requirePinnedPnpmVersion(version);
}
export async function verifyStagePnpm(pnpmPath,cwd,signal,stateDir){
  const pnpm=verifyRuntimeExecutable(pnpmPath,'pnpm');
  // The already-authorized release state is on the filesystem that must
  // sustain the installation. Never fall back to global or inherited /tmp.
  const root=realpathSync(cwd);let parent,before;
  try{parent=verifyReleaseDirectory(stateDir,root);before=lstatSync(parent,{bigint:true});}
  catch{throw new StageFailure('disk-limit',false,'temp-identity-unverified');}
  checkDisk(parent);
  const sameParent=()=>{try{verifyReleaseDirectory(parent,root);const current=lstatSync(parent,{bigint:true});return current.dev===before.dev&&current.ino===before.ino;}catch{return false;}};
  need(sameParent(),'disk-limit','temp-identity-unverified');
  let home,created;
  try{home=mkdtempSync(join(parent,'di-pnpm-check-'));verifyReleaseDirectory(home,root);created=lstatSync(home,{bigint:true});}
  catch{throw new StageFailure('disk-limit',false,'temp-creation-failed');}
  const sameHome=()=>{try{verifyReleaseDirectory(home,root);const current=lstatSync(home,{bigint:true});return sameParent()&&current.dev===created.dev&&current.ino===created.ino;}catch{return false;}};
  need(sameHome(),'disk-limit','temp-identity-unverified');
  const cleanup=()=>{need(sameHome(),'disk-limit','temp-identity-unverified');try{rmSync(home,{recursive:true,force:true});}catch{throw new StageFailure('disk-limit',false,'temp-creation-failed');}};
  try{await checkPnpmVersion(pnpm,cwd,cleanEnv(home),signal);}
  catch(error){if(!(error instanceof StageFailure&&error.unknown))cleanup();throw error;}
  cleanup();
  return pnpm;
}
export function stageCommandPlan(proof,paths,pnpm,previous=null){
  need(proof&&releaseSha(proof.sha)&&typeof proof.origin==='string'&&/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\.git$/.test(proof.origin)&&proof.branch==='develop'&&(previous===null||releaseSha(previous)),'project-policy');
  const {release,repo,home,store}=paths;
  return Object.freeze({clone:{cmd:GIT,args:[...gitArgs,'clone','--quiet','--no-checkout','--no-tags','--no-recurse-submodules','--single-branch','--branch','develop','--',proof.origin,repo],cwd:release,ms:120000},install:{cmd:pnpm,args:['install','--frozen-lockfile','--ignore-scripts','--ignore-pnpmfile','--config.manage-package-manager-versions=false','--config.side-effects-cache=false','--network-concurrency=4','--fetch-retries=1','--fetch-timeout=20000','--registry=https://registry.npmjs.org','--reporter=append-only','--store-dir',store],cwd:repo,ms:300000},buildApi:{cmd:process.execPath,args:['--max-old-space-size=1536','node_modules/typescript/bin/tsc'],cwd:join(repo,'apps/api'),ms:120000},buildWeb:{cmd:process.execPath,args:['--max-old-space-size=1536','node_modules/@angular/cli/bin/ng.js','build'],cwd:join(repo,'apps/web'),ms:180000},environment:cleanEnv(home),previous});
}
function localHead(path,protectedRoots){
  try{return verifyLocalHeadRepo(path,protectedRoots);}
  catch(error){throw new StageFailure(error instanceof LocalHeadError&&error.reason.startsWith('local-repo-git')?'runtime':'checkout');}
}
export function localStageCommandPlan(local,paths,pnpm,previous=null){
  const config=parseLocalReleaseConfig({schemaVersion:local?.schemaVersion,mode:local?.mode,repo:local?.repo});
  need(releaseSha(local.sha)&&(previous===null||releaseSha(previous)),'project-policy');
  const {release,repo,home,store}=paths;
  return Object.freeze({clone:{cmd:GIT,args:[...gitArgs,'clone','--quiet','--no-checkout','--no-tags','--no-recurse-submodules','--no-hardlinks','--no-local','--',config.repo,repo],cwd:release,ms:120000},install:{cmd:pnpm,args:['install','--frozen-lockfile','--ignore-scripts','--ignore-pnpmfile','--config.manage-package-manager-versions=false','--config.side-effects-cache=false','--network-concurrency=4','--fetch-retries=1','--fetch-timeout=20000','--registry=https://registry.npmjs.org','--reporter=append-only','--store-dir',store],cwd:repo,ms:300000},buildApi:{cmd:process.execPath,args:['--max-old-space-size=1536','node_modules/typescript/bin/tsc'],cwd:join(repo,'apps/api'),ms:120000},buildWeb:{cmd:process.execPath,args:['--max-old-space-size=1536','node_modules/@angular/cli/bin/ng.js','build'],cwd:join(repo,'apps/web'),ms:180000},environment:cleanEnv(home,'file'),previous,provenance:LOCAL_HEAD_MODE});
}
async function verifyCheckout(repo,expected,git){const head=(await git(repo,['rev-parse','--verify','HEAD'],'source-changed')).trim();need(head===expected,'source-changed');const tree=(await git(repo,['rev-parse','--verify','HEAD^{tree}'],'source-changed')).trim();need(releaseSha(tree),'source-changed');need((await git(repo,['status','--porcelain=v1','-z','--untracked-files=normal'],'source-changed'))==='','source-changed');return tree;}
/** Test-only runner receives only the fixed stage plan shape; never performs real filesystem/network work from fixture facts. */
export async function stageFixture(steps,runner){const seen=[];for(const label of ['clone','ref','tree','ancestry','checkout','policy','manager','install','lock','buildApi','buildWeb','recheck']){const result=await runner(label,steps[label]);seen.push(label);if(result!==true)return {mode:'synthetic-only',state:'blocked',stage:label,seen,executionAuthorized:false};}return{mode:'synthetic-only',state:'staged-declared',seen,executionAuthorized:false};}
export async function prepareRelease({configPath,stateDir,pnpmPath,execute,allowNetworkInstall,previousSha=null,signal}){
  need(execute===true&&allowNetworkInstall===true,'project-policy');const root=realpathSync(ROOT),dir=verifyReleaseDirectory(stateDir,root),config=readReleaseConfig(configPath);
  return withStageLock(dir,root,async()=>{
    const journal=openStageJournal(dir,root,config),old=journal.read();need(!old.records.some(r=>r.state==='preparing'||r.state==='unknown'),'unknown');need(old.records.length<4,'journal-capacity');if(signal?.aborted)throw new StageFailure('cancelled');
    need(compatibleNode(process.versions.node),'runtime','unsupported-node');const pnpm=await verifyStagePnpm(pnpmPath,root,signal,dir);verifyRuntimeExecutable(GIT,'git');checkDisk(dir);
    const proof=await attestPublicRelease(config);requireFreshPublicRelease(proof,config);const sha=proof.sha;
    const existing=[...old.records,...(old.archive??[])].find(r=>r.sha===sha);need(!existing,'unknown');const previous=previousSha??old.records.filter(r=>r.state==='ready').at(-1)?.sha??null;need(previous===null||old.records.some(r=>r.sha===previous&&r.state==='ready'),'checkout');
    const base={sha,previous,runId:proof.ci.runId,updatedAt:new Date().toISOString(),state:'preparing',reason:'reserved',tree:null,lockDigest:null};journal.reserve(base);
    try{
      const release=join(dir,`release-${sha}`),repo=join(release,'repo'),home=join(release,'home'),store=join(release,'store');mkdirSync(release,{mode:0o700});mkdirSync(home,{mode:0o700});mkdirSync(store,{mode:0o700});
      const plan=stageCommandPlan(proof,{release,repo,home,store},pnpm,previous),env=plan.environment;
      const run=(s,reason)=>runBounded(s.cmd,s.args,s.cwd,env,s.ms,reason,signal);
      const git=(cwd,args,reason)=>runBounded(GIT,[...gitArgs,...args],cwd,env,10000,reason,signal);
      requireFreshPublicRelease(proof,config);await run(plan.clone,'git-clone');checkSize(release);
      await git(repo,['fetch','--no-tags','--no-recurse-submodules','origin','refs/heads/develop:refs/remotes/origin/develop'],'git-clone');
      const ref=(await git(repo,['rev-parse','--verify','refs/remotes/origin/develop'],'candidate-moved')).trim();need(ref===sha,'candidate-moved');
      need((await git(repo,['config','--local','--get','remote.origin.url'],'candidate-moved')).trim()===proof.origin,'candidate-moved');
      validateReleaseTree(await git(repo,['ls-tree','-r','-z',sha],'tree-policy'));
      if(previous!==null){need(previous!==sha,'checkout');await git(repo,['merge-base','--is-ancestor',previous,sha],'checkout');}
      await git(repo,['checkout','--detach',sha],'checkout');const originalTree=await verifyCheckout(repo,sha,git),lockDigest=validateProject(repo);
      await checkPnpmVersion(pnpm,repo,env,signal);
      checkDisk(release);await run(plan.install,'install');checkSize(release);
      const deps=dependencyEvidence(repo);need(deps.managerExpected===PIN&&deps.managerInstalled===PIN&&deps.lock==='match'&&Object.values(deps.files).every(s=>s==='present'),'lock-or-dependency');
      for(const s of [plan.buildApi,plan.buildWeb]){const p=realpathSync(join(s.cwd,s.args[1]));need(within(repo,p)&&lstatSync(p).isFile(),'build');await run(s,'build');checkSize(release);}
      need(await verifyCheckout(repo,sha,git)===originalTree&&validateProject(repo)===lockDigest&&dependencyEvidence(repo).lock==='match','source-changed');
      journal.finish(sha,{...base,state:'ready',reason:'ready',updatedAt:new Date().toISOString(),tree:originalTree,lockDigest});
      return {schemaVersion:1,state:'staged',sha,tree:originalTree,lockDigest,runId:proof.ci.runId,activationAuthorized:false,processesStarted:false};
    }catch(error){const reason=stageReasons.includes(error?.reason)&&error.reason!=='reserved'&&error.reason!=='ready'?error.reason:'unknown';journal.finish(sha,{...base,state:error?.unknown||reason==='unknown'?'unknown':'failed',reason,updatedAt:new Date().toISOString()});throw new StageFailure(reason,error?.unknown,error instanceof StageFailure?error.detail:null);}
  });
}
export async function prepareLocalRelease({localRepo,stateDir,pnpmPath,execute,allowNetworkInstall,previousSha=null,signal}){
  need(execute===true&&allowNetworkInstall===true,'project-policy');const root=realpathSync(ROOT),dir=verifyReleaseDirectory(stateDir,root);
  const config=parseLocalReleaseConfig({schemaVersion:1,mode:LOCAL_HEAD_MODE,repo:localRepo});
  return withStageLock(dir,root,async()=>{
    const journal=openStageJournal(dir,root,config),old=journal.read();need(!old.records.some(r=>r.state==='preparing'||r.state==='unknown'),'unknown');need(old.records.length<4,'journal-capacity');if(signal?.aborted)throw new StageFailure('cancelled');
    need(compatibleNode(process.versions.node),'runtime','unsupported-node');verifyRuntimeExecutable(GIT,'git');checkDisk(dir);
    const head=localHead(config.repo,[dir]),sha=head.sha;
    const existing=[...old.records,...(old.archive??[])].find(r=>r.sha===sha);need(!existing,'unknown');const previous=previousSha??old.records.filter(r=>r.state==='ready').at(-1)?.sha??null;need(previous===null||old.records.some(r=>r.sha===previous&&r.state==='ready'),'checkout');
    const pnpm=await verifyStagePnpm(pnpmPath,head.repo,signal,dir);
    const base={sha,previous,source:LOCAL_HEAD_MODE,updatedAt:new Date().toISOString(),state:'preparing',reason:'reserved',tree:null,lockDigest:null};journal.reserve(base);
    try{
      const release=join(dir,`release-${sha}`),repo=join(release,'repo'),home=join(release,'home'),store=join(release,'store');mkdirSync(release,{mode:0o700});mkdirSync(home,{mode:0o700});mkdirSync(store,{mode:0o700});
      const plan=localStageCommandPlan({...config,sha},{release,repo,home,store},pnpm,previous),env=plan.environment;
      const run=(s,reason)=>runBounded(s.cmd,s.args,s.cwd,env,s.ms,reason,signal);
      const git=(cwd,args,reason)=>runBounded(GIT,[...gitArgs,...args],cwd,env,10000,reason,signal);
      await run(plan.clone,'git-clone');checkSize(release);
      localHead(config.repo,[dir]);
      need((await git(repo,['config','--local','--get','remote.origin.url'],'candidate-moved')).trim()===config.repo,'candidate-moved');
      try{await git(repo,['cat-file','-e',`${sha}^{commit}`],'checkout');}
      catch{await git(repo,['fetch','--no-tags','--no-recurse-submodules','--no-write-fetch-head','origin','HEAD'],'git-clone');await git(repo,['cat-file','-e',`${sha}^{commit}`],'checkout');}
      need(localHead(config.repo,[dir]).sha===sha,'candidate-moved');
      validateReleaseTree(await git(repo,['ls-tree','-r','-z',sha],'tree-policy'));
      if(previous!==null){need(previous!==sha,'checkout');await git(repo,['merge-base','--is-ancestor',previous,sha],'checkout');}
      await git(repo,['checkout','--detach',sha],'checkout');const originalTree=await verifyCheckout(repo,sha,git),lockDigest=validateProject(repo);
      await checkPnpmVersion(pnpm,repo,env,signal);
      checkDisk(release);await run(plan.install,'install');checkSize(release);
      const deps=dependencyEvidence(repo);need(deps.managerExpected===PIN&&deps.managerInstalled===PIN&&deps.lock==='match'&&Object.values(deps.files).every(s=>s==='present'),'lock-or-dependency');
      for(const s of [plan.buildApi,plan.buildWeb]){const p=realpathSync(join(s.cwd,s.args[1]));need(within(repo,p)&&lstatSync(p).isFile(),'build');await run(s,'build');checkSize(release);}
      need(await verifyCheckout(repo,sha,git)===originalTree&&validateProject(repo)===lockDigest&&dependencyEvidence(repo).lock==='match','source-changed');
      need(localHead(config.repo,[dir]).sha===sha,'candidate-moved');
      journal.finish(sha,{...base,state:'ready',reason:'ready',updatedAt:new Date().toISOString(),tree:originalTree,lockDigest});
      return {schemaVersion:1,state:'staged',sha,tree:originalTree,lockDigest,provenance:LOCAL_HEAD_MODE,activationAuthorized:false,processesStarted:false};
    }catch(error){const reason=stageReasons.includes(error?.reason)&&error.reason!=='reserved'&&error.reason!=='ready'?error.reason:'unknown';journal.finish(sha,{...base,state:error?.unknown||reason==='unknown'?'unknown':'failed',reason,updatedAt:new Date().toISOString()});throw new StageFailure(reason,error?.unknown,error instanceof StageFailure?error.detail:null);}
  });
}
// Future supervisor rechecks a privately staged release before any proposed start.
// This is read-only and does not infer a process is active or healthy.
export async function verifyPreparedRelease({configPath,localRepo=null,stateDir,sha,signal,repairWith=null}){
  const root=realpathSync(ROOT),dir=verifyReleaseDirectory(stateDir,root),local=typeof localRepo==='string';
  const config=local?parseLocalReleaseConfig({schemaVersion:1,mode:LOCAL_HEAD_MODE,repo:localRepo}):readReleaseConfig(configPath);
  if(local)localHead(config.repo,[dir]);
  need(releaseSha(sha),'checkout');const records=openStageJournal(dir,root,config).read().records;need(!records.some(r=>r.state==='unknown'||r.state==='preparing'),'unknown');const record=records.find(r=>r.sha===sha&&r.state==='ready');need(record,'checkout');verifyRuntimeExecutable(GIT,'git');
  const release=join(dir,`release-${sha}`),repo=join(release,'repo'),home=join(release,'home');
  for(const p of [release,repo,home]){const st=lstatSync(p);need(st.isDirectory()&&st.uid===process.getuid()&&realpathSync(p)===p,'checkout');}
  verifyReleaseDirectory(home,root);
  const env=cleanEnv(home,local?'file':'https'),git=(cwd,args,reason)=>runBounded(GIT,[...gitArgs,...args],cwd,env,10000,reason,signal);
  need((await git(repo,['config','--local','--get','remote.origin.url'],'source-changed')).trim()===(local?config.repo:config.origin),'source-changed');
  need(await verifyCheckout(repo,sha,git)===record.tree&&validateProject(repo)===record.lockDigest,'source-changed');
  const ready=()=>{const deps=dependencyEvidence(repo);return deps.managerExpected===PIN&&deps.managerInstalled===PIN&&deps.lock==='match'&&Object.values(deps.files).every(s=>s==='present');};
  if(!ready()&&repairWith){
    await withStageLock(dir,root,async()=>{
      const store=join(release,'store');
      verifyReleaseDirectory(store,root);
      checkDisk(release);
      const pnpm=verifyRuntimeExecutable(repairWith,'pnpm');
      requirePinnedPnpmVersion(await runBounded(pnpm,['--version'],repo,env,10000,'runtime',signal));
      const plan=local?localStageCommandPlan({...config,sha},{release,repo,home,store},pnpm):stageCommandPlan({sha,origin:config.origin,branch:config.branch},{release,repo,home,store},pnpm);
      if(!ready())await runBounded(pnpm,plan.install.args,repo,env,plan.install.ms,'install',signal);
      checkSize(release);
      need(await verifyCheckout(repo,sha,git)===record.tree&&validateProject(repo)===record.lockDigest,'source-changed');
      if(local)need(localHead(config.repo,[dir]).sha===sha,'source-changed');
    });
  }
  need(ready(),'lock-or-dependency');
  return Object.freeze({schemaVersion:1,sha,tree:record.tree,lockDigest:record.lockDigest,repo,stageVerified:true,activationAuthorized:false,...(local?{provenance:LOCAL_HEAD_MODE}:{})});
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
 const a=process.argv.slice(2);if(!a.length||(a.length===1&&a[0]==='--help'))console.log(JSON.stringify({mode:'preview',usage:'--config PATH --state-dir PATH --pnpm PATH --allow-network-install --execute',activationAuthorized:false,network:false}));
 else {const flags=new Map();let invalid=false;for(let i=0;i<a.length;i++){const k=a[i];if(flags.has(k)){invalid=true;break;}if(['--execute','--allow-network-install'].includes(k)){flags.set(k,true);continue;}if(!['--config','--state-dir','--pnpm'].includes(k)||!a[i+1]||a[i+1].startsWith('--')){invalid=true;break;}flags.set(k,a[++i]);}
  if(invalid||!['--execute','--allow-network-install','--config','--state-dir','--pnpm'].every(k=>flags.has(k))){console.error('DI stage requires explicit local opt-in.');process.exitCode=1;}
  else{const stop=new AbortController(),cancel=()=>stop.abort();process.on('SIGINT',cancel);process.on('SIGTERM',cancel);prepareRelease({configPath:flags.get('--config'),stateDir:flags.get('--state-dir'),pnpmPath:flags.get('--pnpm'),execute:true,allowNetworkInstall:true,signal:stop.signal}).then(v=>console.log(JSON.stringify(v,null,2))).catch(e=>{console.error(JSON.stringify(stageFailureReport(e)));process.exitCode=1;}).finally(()=>{process.off('SIGINT',cancel);process.off('SIGTERM',cancel);});}
 }
}
