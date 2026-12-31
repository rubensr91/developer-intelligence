import { createHash, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync, fsyncSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { get } from 'node:http';
import { StringDecoder } from 'node:string_decoder';

const ROOT=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const MAX=2_000_000, MAX_LINE=2048, MAX_LINES=10000;
const categories=['missing-pdfjs','missing-dependency','unsupported-runtime','ipc-permission','port-in-use','compilation-error','api-startup-error','proxy-error','ready-marker','other'];
const services=['api','web'];
const version=/^\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const sha=/^[a-f0-9]{40}$/;
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const invalid=()=>new Error('DI diagnostics unavailable or invalid local scope');
const under=(root,path)=>{const r=relative(root,path);return r===''||(!r.startsWith('..'+(process.platform==='win32'?'\\':'/'))&&r!=='..'&&!isAbsolute(r));};
function boundedFile(path,max=MAX){
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{const s=fstatSync(fd);if(!s.isFile()||s.size<1||s.size>max)throw invalid();
    const data=Buffer.alloc(s.size);if(readSync(fd,data,0,data.length,null)!==s.size||fstatSync(fd).size!==s.size)throw invalid();return data;
  }finally{closeSync(fd);}
}
function scopedFile(root,path,max=MAX){const expected=join(root,path),p=realpathSync(expected);if(p!==expected||!under(root,p))throw invalid();return boundedFile(p,max);}
function fileEvidence(root,path){try{const p=realpathSync(join(root,path));return under(root,p)&&statSync(p).isFile()?'present':'outside-scope';}catch(e){return e.code==='ENOENT'?'missing':'unknown';}}
export function compatibleNode(node){if(!version.test(node))return false;const [major,minor,patch]=node.split('.').map(Number);return major===26||(major===24&&minor>=15)||(major===22&&(minor>22||(minor===22&&patch>=3)));}
export function dependencyEvidence(root){
  const files={pdfjs:fileEvidence(root,'apps/web/node_modules/pdfjs-dist/package.json'),angular:fileEvidence(root,'apps/web/node_modules/@angular/core/package.json'),angularCli:fileEvidence(root,'apps/web/node_modules/@angular/cli/bin/ng.js'),nest:fileEvidence(root,'apps/api/node_modules/@nestjs/core/package.json'),tsx:fileEvidence(root,'apps/api/node_modules/tsx/package.json')};
  let managerExpected=null,managerInstalled=null,lock='unknown';
  try{const p=JSON.parse(scopedFile(root,'package.json',65536));const m=/^pnpm@(\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(p.packageManager);managerExpected=m?.[1]??null;}catch{/* no raw content */}
  try{const modules=scopedFile(root,'node_modules/.modules.yaml').toString('utf8');managerInstalled=/^packageManager: pnpm@(\d{1,3}\.\d{1,3}\.\d{1,3})\s*$/m.exec(modules)?.[1]??null;}catch{/* unknown */}
  try{const a=scopedFile(root,'pnpm-lock.yaml'),b=scopedFile(root,'node_modules/.pnpm/lock.yaml');lock=createHash('sha256').update(a).digest('hex')===createHash('sha256').update(b).digest('hex')?'match':'different';}catch(e){if(e.code==='ENOENT')lock='missing';}
  return {managerExpected,managerInstalled,lock,files};
}
function checkout(root){
  // Fixed Git read-only operations; no hooks, no credential/provider/network access.
  const cmd=process.platform==='linux'?'/usr/bin/git':null;if(!cmd)return {sha:null,trackedChanges:'unknown'};
  const git=(args)=>spawnSync(cmd,['--no-pager','-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false',...args],{cwd:root,env:{PATH:'/usr/bin:/bin',LC_ALL:'C',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_ALLOW_PROTOCOL:'',GIT_OPTIONAL_LOCKS:'0',GIT_NO_REPLACE_OBJECTS:'1'},encoding:'utf8',timeout:2000,maxBuffer:256,stdio:['ignore','pipe','ignore']});
  try{const r=git(['rev-parse','--verify','HEAD']),v=r.stdout?.trim();if(r.status!==0||!sha.test(v??''))return {sha:null,trackedChanges:'unknown'};const d=git(['diff','--quiet','--no-ext-diff','HEAD','--']);return {sha:v,trackedChanges:d.status===0?'clean':d.status===1?'dirty':'unknown'};}catch{return {sha:null,trackedChanges:'unknown'};}
}
const endpoints={api:{port:3000,path:'/api/health',type:'health'},web:{port:4200,path:'/',type:'web'},proxy:{port:4200,path:'/api/health',type:'health'}};
/** Exactly fixed loopback endpoints; no redirect, auth, proxy env or arbitrary URL. */
export function loopbackProbe(key){
  const e=endpoints[key];if(!Object.hasOwn(endpoints,key))return Promise.resolve('unknown');
  return new Promise(resolveResult=>{
    let completed=false;const finish=value=>{if(!completed){completed=true;clearTimeout(timer);resolveResult(value);}};
    const req=get({hostname:'127.0.0.1',port:e.port,path:e.path,agent:false,headers:{accept:e.type==='health'?'application/json':'text/html'}},res=>{
      if(res.statusCode===401||res.statusCode===403){finish('authentication-required');res.destroy();return;}
      if(res.statusCode!==200){finish('unexpected-service-or-http-error');res.destroy();return;}
      let body=Buffer.alloc(0);res.on('data',chunk=>{if(body.length+chunk.length>16384){finish('unexpected-response');res.destroy();return;}body=Buffer.concat([body,chunk]);});
      res.on('end',()=>{try{const s=body.toString('utf8');finish(e.type==='health'?(JSON.parse(s)?.status==='ok'?'healthy':'unexpected-response'):(s.includes('<title>Developer Intelligence</title>')?'healthy':'unexpected-response'));}catch{finish('unexpected-response');}});
      res.on('error',()=>finish('unavailable'));
    });
    const timer=setTimeout(()=>{finish('timeout');req.destroy();},1800);req.on('error',e=>finish(e.code==='ECONNREFUSED'?'not-listening':e.code==='EACCES'||e.code==='EPERM'?'access-denied':'unavailable'));
  });
}
export function classifyLine(line){
  // Return only fixed category codes, never a matched substring or raw line.
  if(/pdfjs-dist/i.test(line)&&/(?:Could not resolve|Cannot find module|ERR_MODULE_NOT_FOUND|TS2307)/i.test(line))return 'missing-pdfjs';
  if(/(?:Could not resolve|Cannot find module|ERR_MODULE_NOT_FOUND|TS2307)/i.test(line))return 'missing-dependency';
  if(/(?:Unsupported engine|not supported by Angular|requires Node\.js|Unsupported Node)/i.test(line))return 'unsupported-runtime';
  if(/(?:EPERM|EACCES)/.test(line)&&/(?:\.pipe|IPC|tsx)/i.test(line))return 'ipc-permission';
  if(/(?:EADDRINUSE|port \d+ is already in use)/i.test(line))return 'port-in-use';
  if(/(?:Application bundle generation failed|\[ERROR\]|error TS\d{4})/i.test(line))return 'compilation-error';
  if(/API failed to start/i.test(line))return 'api-startup-error';
  if(/(?:http proxy error|proxy error|ECONNREFUSED.*proxy)/i.test(line))return 'proxy-error';
  if(/(?:Developer Intelligence API listening on loopback|Application bundle generation complete)/.test(line))return 'ready-marker';
  return 'other';
}
export function logProjector(){
  const counts=Object.fromEntries(categories.map(c=>[c,0]));let total=0,truncated=false;const partial={stdout:'',stderr:''};const codecs={stdout:new StringDecoder('utf8'),stderr:new StringDecoder('utf8')};
  const record=line=>{if(total>=MAX_LINES){truncated=true;return;}if(line.length>MAX_LINE){truncated=true;line=line.slice(0,MAX_LINE);}counts[classifyLine(line)]++;total++;};
  return {push(stream,chunk){if(!Object.hasOwn(partial,stream))return;if(total>=MAX_LINES){truncated=true;return;}
    const b=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);if(b.length>65536)truncated=true;
    const lines=(partial[stream]+codecs[stream].write(b.subarray(0,65536))).split('\n');for(const line of lines.slice(0,-1))record(line);
    const tail=lines.at(-1)??'';if(tail.length>MAX_LINE)truncated=true;partial[stream]=tail.slice(0,MAX_LINE);
  },finish(){for(const stream of Object.keys(partial)){const tail=partial[stream]+codecs[stream].end();if(tail)record(tail);partial[stream]='';}},snapshot(){return {counts:{...counts},total,truncated};}};
}
function privateDir(dir,root){
  if(process.getuid===undefined||!isAbsolute(dir)||resolve(dir)!==dir||realpathSync(dir)!==dir||under(root,dir)||under(dir,root))throw invalid();
  const s=lstatSync(dir);if(!s.isDirectory()||s.uid!==process.getuid()||(s.mode&0o077)!==0)throw invalid();return dir;
}
function privateExisting(path){try{const s=lstatSync(path);if(!s.isFile()||s.uid!==process.getuid()||(s.mode&0o077)!==0||s.nlink!==1||s.size>8192)throw invalid();return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}}
const stageValues=['starting','running','exited','blocked','stopped'];
const signals=['SIGINT','SIGTERM','SIGKILL','SIGHUP'];
function iso(s){return typeof s==='string'&&Number.isFinite(Date.parse(s))&&new Date(Date.parse(s)).toISOString()===s;}
function validRecord(r,service){
  return r&&Object.keys(r).sort().join(',')==='attempt,checkoutSha,exitCode,logs,observedAt,schemaVersion,service,signal,stage,startedAt'&&r.schemaVersion===1&&r.service===service&&typeof r.attempt==='string'&&uuid.test(r.attempt)&&
    (r.checkoutSha===null||(typeof r.checkoutSha==='string'&&sha.test(r.checkoutSha)))&&iso(r.startedAt)&&iso(r.observedAt)&&r.observedAt>=r.startedAt&&stageValues.includes(r.stage)&&
    (r.exitCode===null||(Number.isInteger(r.exitCode)&&r.exitCode>=0&&r.exitCode<=255))&&(r.signal===null||signals.includes(r.signal))&&r.logs&&Object.keys(r.logs).sort().join(',')==='counts,total,truncated'&&
    typeof r.logs.truncated==='boolean'&&Number.isInteger(r.logs.total)&&r.logs.total>=0&&r.logs.total<=MAX_LINES&&r.logs.counts&&Object.keys(r.logs.counts).sort().join(',')===[...categories].sort().join(',')&&categories.every(k=>Number.isInteger(r.logs.counts[k])&&r.logs.counts[k]>=0)&&categories.reduce((n,k)=>n+r.logs.counts[k],0)===r.logs.total;
}
function recordPath(dir,service){if(!services.includes(service))throw invalid();return join(dir,`di-${service}-diagnostics.json`);}
export function writeDiagnosticRecord(dir,root,r){privateDir(dir,root);if(!validRecord(r,r.service))throw invalid();const dest=recordPath(dir,r.service);privateExisting(dest);const temp=join(dir,`.diag-${randomUUID()}.tmp`);let fd;
  try{fd=openSync(temp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);writeFileSync(fd,JSON.stringify(r));fsyncSync(fd);closeSync(fd);fd=undefined;privateExisting(dest);renameSync(temp,dest);}
  finally{if(fd!==undefined)closeSync(fd);rmSync(temp,{force:true});}
}
function readValidatedDiagnosticRecord(dir,root,service){
  try{privateDir(dir,root);const path=recordPath(dir,service);if(!privateExisting(path))return {status:'not-recorded'};const r=JSON.parse(boundedFile(path,8192));if(!validRecord(r,service))throw invalid();return {record:r};}catch{return {status:'unavailable'};}
}
function classifyRecord(sample,now){
  if(!('record' in sample))return sample;
  const age=+now-Date.parse(sample.record.observedAt);
  return {status:!Number.isFinite(age)||age<0||age>120000?'historical':'observed',record:sample.record};
}
export function readDiagnosticRecord(dir,root,service,now){
  const sample=readValidatedDiagnosticRecord(dir,root,service);
  return classifyRecord(sample,now??new Date());
}
export async function collectDoctor(root,{stateDir=null,node=process.versions.node,probe=loopbackProbe,now,clock=()=>new Date(),git=checkout}={}){
  const real=realpathSync(root),deps=dependencyEvidence(real),current=git(real);const checks=Object.fromEntries(await Promise.all(Object.keys(endpoints).map(async k=>[k,await probe(k)])));
  const config={privateConfigSelected:Boolean(process.env.DI_CONFIG_PATH),authModeConfigured:Boolean(process.env.DI_AUTH_MODE),databaseConfigured:Boolean(process.env.DATABASE_URL)};
  const samples=Object.fromEntries(services.map(service=>[service,stateDir?readValidatedDiagnosticRecord(stateDir,real,service):{status:'not-configured'}]));
  // Use one timestamp AFTER probes and file reads. The owned services refresh
  // their snapshots concurrently; sampling the clock before the probes used
  // to misclassify a freshly written record as future/historical, causing
  // alternating fingerprints and unnecessary durable relay reservations.
  // A genuinely future or >120s old record is still historical. Explicit
  // fixture `now` retains its original fixed-time semantics.
  const observed=now??clock();if(!(observed instanceof Date)||!Number.isFinite(+observed))throw invalid();
  const logs=Object.fromEntries(services.map(service=>[service,classifyRecord(samples[service],observed)]));
  return {schemaVersion:1,mode:'di-local-diagnostics',observedAt:observed.toISOString(),node:version.test(node)?node:null,nodeCompatible:compatibleNode(node),checkout:current,dependencies:deps,configurationPresence:config,loopback:checks,logs,executionAuthorized:false,externalNetworkUsed:false,rawLogsIncluded:false};
}
async function runService(root,service,dir){
  const real=realpathSync(root);privateDir(dir,real);if(!services.includes(service))throw invalid();
  const lock=recordPath(dir,service)+'.lock';const fd=openSync(lock,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);closeSync(fd);
  const attempt=randomUUID(),startedAt=new Date().toISOString(),head=checkout(real),checkoutSha=head.trackedChanges==='clean'?head.sha:null,projector=logProjector();let child,exitCode=null,signal=null,stage='starting',timer,killTimer;
  const publish=()=>writeDiagnosticRecord(dir,real,{schemaVersion:1,service,attempt,checkoutSha,startedAt,observedAt:new Date().toISOString(),stage,exitCode,signal,logs:projector.snapshot()});
  const stop=s=>{signal=s;stage='stopped';if(child?.pid&&child.exitCode===null&&child.signalCode===null){try{process.kill(-child.pid,s);}catch{/* already gone */}killTimer??=setTimeout(()=>{try{process.kill(-child.pid,'SIGKILL');}catch{/* gone */}},5000);}};
  const onInt=()=>stop('SIGINT'),onTerm=()=>stop('SIGTERM');
  try{publish();const deps=dependencyEvidence(real),required=service==='api'?['nest','tsx']:['angular','angularCli','pdfjs'];if(!compatibleNode(process.versions.node)||deps.lock!=='match'||required.some(name=>deps.files[name]!=='present')){stage='blocked';publish();console.error('DI startup preflight blocked; run doctor check --execute and install the pinned lockfile if needed.');return 2;}
    const cwd=join(real,'apps',service),args=service==='api'?['--import','tsx','src/main.ts']:[join(cwd,'node_modules/@angular/cli/bin/ng.js'),'serve','--host','127.0.0.1','--proxy-config','proxy.json'];
    child=spawn(process.execPath,args,{cwd,stdio:['ignore','pipe','pipe'],detached:true,env:{...process.env,NG_CLI_ANALYTICS:'false'}});
    process.on('SIGINT',onInt);process.on('SIGTERM',onTerm);
    child.stdout.on('data',chunk=>projector.push('stdout',chunk));child.stderr.on('data',chunk=>projector.push('stderr',chunk));child.stdout.pipe(process.stdout,{end:false});child.stderr.pipe(process.stderr,{end:false});
    timer=setInterval(()=>{try{publish();}catch{stop('SIGTERM');}},1000);child.once('spawn',()=>{stage='running';});
    const result=await new Promise(resolveResult=>{child.once('close',(code,s)=>resolveResult({code,s}));child.once('error',()=>resolveResult({code:1,s:null}));});
    projector.finish();exitCode=Number.isInteger(result.code)&&result.code>=0&&result.code<=255?result.code:null;signal=signals.includes(result.s)?result.s:signal;stage=signal?'stopped':'exited';publish();return exitCode??(signal?130:1);
  }finally{clearInterval(timer);clearTimeout(killTimer);process.off('SIGINT',onInt);process.off('SIGTERM',onTerm);unlinkSync(lock);}
}
function parseArgs(args){if(!args.length||(args.length===1&&args[0]==='--help'))return {command:'help'};const command=args[0],flags=new Map();if(!['check','run'].includes(command))throw invalid();for(let i=1;i<args.length;i++){const f=args[i];if(flags.has(f))throw invalid();if(f==='--execute'){flags.set(f,true);continue;}if(!['--state-dir','--service'].includes(f)||!args[i+1]||args[i+1].startsWith('--'))throw invalid();flags.set(f,args[++i]);}if(!flags.has('--execute')||flags.has('--service')!==(command==='run')||(command==='run'&&(!flags.has('--state-dir')||!services.includes(flags.get('--service')))))throw invalid();return {command,stateDir:flags.get('--state-dir')??null,service:flags.get('--service')};}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{const args=parseArgs(process.argv.slice(2));if(args.command==='help')console.log(JSON.stringify({mode:'preview',commands:['check --execute [--state-dir /absolute/private/dir]','run --service api|web --state-dir /absolute/private/dir --execute'],executionAuthorized:false}));else if(args.command==='check')console.log(JSON.stringify(await collectDoctor(ROOT,args),null,2));else process.exitCode=await runService(ROOT,args.service,args.stateDir);}catch{console.error('DI diagnostics unavailable or invalid local scope. No raw records printed.');process.exitCode=1;}
}
