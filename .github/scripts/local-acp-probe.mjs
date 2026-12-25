import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, mkdirSync, mkdtempSync, openSync, readSync, realpathSync, rmSync, writeSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_WIRE=65536, MAX_BINARY=512*1024*1024;
const invalid=(code='probe-rejected')=>{throw new Error(code);};
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const version=/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]{1,20})?$/;
const sessionId=/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const known=['_meta','loadSession','mcpCapabilities','promptCapabilities','sessionCapabilities'];
const preview=()=>({schemaVersion:1,mode:'preview',engineInvoked:false,executionAuthorized:false,inferenceAuthorized:false,decision:'explicit-local-probe-required',usage:'node .github/scripts/local-acp-probe.mjs --execute --binary ABSOLUTE_CANONICAL_ELF --sha256 EXPECTED_SHA256 --version EXPECTED_VERSION [--session-lifecycle]'});
export function parseProbeArgs(args){
  if(args.length===0||args.length===1&&args[0]==='--help')return null;
  const seen=new Set(),out={sessionLifecycle:false};
  for(let i=0;i<args.length;i++){
    const flag=args[i];if(seen.has(flag))invalid('invalid-arguments');seen.add(flag);
    if(flag==='--execute')out.execute=true;
    else if(flag==='--session-lifecycle')out.sessionLifecycle=true;
    else if(['--binary','--sha256','--version'].includes(flag)){const value=args[++i];if(!value||value.startsWith('--'))invalid('invalid-arguments');out[flag.slice(2)]=value;}
    else invalid('invalid-arguments');
  }
  if(!out.execute||!out.binary||!isAbsolute(out.binary)||!out.sha256||!/^[a-f0-9]{64}$/.test(out.sha256)||!out.version||!version.test(out.version))invalid('invalid-arguments');
  return out;
}

// JSON.parse validates the grammar; a separate bounded token scan rejects duplicate keys
// and excessive nesting before any response is used.
export function parseProbeResponse(line,expectedId){
  if(!(line instanceof Uint8Array)||!line.length||line.length>MAX_WIRE)invalid('invalid-wire');
  let text,r;
  try{text=new TextDecoder('utf-8',{fatal:true}).decode(line);r=JSON.parse(text);}catch{invalid('invalid-json');}
  const tokens=text.match(/"(?:[^"\\]|\\.)*"|[{}[\]:,]|true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)??[];
  const stack=[];
  for(let i=0;i<tokens.length;i++){
    const t=tokens[i];
    if(t==='{')stack.push(new Set());else if(t==='[')stack.push(null);else if(t==='}'||t===']')stack.pop();
    else if(t.startsWith('"')&&tokens[i+1]===':'){
      const keys=stack.at(-1),key=JSON.parse(t);
      if(!keys||keys.has(key))invalid('duplicate-json-key');keys.add(key);
    }
    if(stack.length>32)invalid('wire-depth');
  }
  if(!object(r)||r.jsonrpc!=='2.0'||r.id!==expectedId)invalid('uncorrelated-response');
  if(Object.keys(r).some(k=>!['jsonrpc','id','result','error'].includes(k))||Object.hasOwn(r,'result')===Object.hasOwn(r,'error'))invalid('invalid-envelope');
  if(Object.hasOwn(r,'error'))invalid('agent-returned-error');
  return r.result;
}
export function inspectInitialize(result,expectedVersion){
  if(!object(result)||result.protocolVersion!==1)invalid('unsupported-version-no-fallback');
  if(!object(result.agentInfo)||result.agentInfo.name!=='OpenCode'||result.agentInfo.version!==expectedVersion)invalid('declared-identity-mismatch');
  const capabilities=result.agentCapabilities??{},auth=result.authMethods??[];
  if(!object(capabilities)||Object.keys(capabilities).length>32||!Array.isArray(auth)||auth.length>32)invalid('unsupported-capabilities');
  const close=object(capabilities.sessionCapabilities)&&object(capabilities.sessionCapabilities.close);
  return {protocolVersion:1,agentInfo:{name:'OpenCode',version:expectedVersion},capabilityNames:known.filter(k=>Object.hasOwn(capabilities,k)),
    otherCapabilityCount:Object.keys(capabilities).filter(k=>!known.includes(k)).length,authMethodCount:auth.length,sessionCloseDeclared:close};
}
export function initializeRequest(){return {jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:1,clientCapabilities:{},clientInfo:{name:'di-local-probe',version:'1.0.0'}}};}
export function newSessionRequest(){return {jsonrpc:'2.0',id:2,method:'session/new',params:{cwd:'/work/project',mcpServers:[]}};}
export function closeSessionRequest(id){if(typeof id!=='string'||!sessionId.test(id))invalid('invalid-session-id');return {jsonrpc:'2.0',id:3,method:'session/close',params:{sessionId:id}};}

function copyPinned(source,target,expected){
  if(realpathSync(source)!==source)invalid('noncanonical-binary');
  let input,output;
  try{
    input=openSync(source,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const info=fstatSync(input);if(!info.isFile()||!(info.mode&0o111)||info.size<64||info.size>MAX_BINARY)invalid('invalid-binary');
    output=openSync(target,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o500);
    const hash=createHash('sha256'),buf=Buffer.alloc(1024*1024);let size=0;
    for(;;){const n=readSync(input,buf,0,buf.length,null);if(!n)break;
      if(size===0&&(n<20||!buf.subarray(0,4).equals(Buffer.from([0x7f,0x45,0x4c,0x46]))||buf[4]!==2||buf[5]!==1||buf.readUInt16LE(18)!==62))invalid('unsupported-elf');
      size+=n;if(size>MAX_BINARY)invalid('binary-too-large');
      hash.update(buf.subarray(0,n));let offset=0;while(offset<n){const written=writeSync(output,buf,offset,n-offset);if(written<=0)invalid('copy-failed');offset+=written;}
    }
    if(size!==info.size||hash.digest('hex')!==expected)invalid('binary-hash-mismatch');
  }finally{if(input!==undefined)closeSync(input);if(output!==undefined)closeSync(output);}
}
export function sandboxArgs(binary,workspace){
  return ['--kill-after=2s','20s','/usr/bin/bwrap','--unshare-all','--unshare-user','--unshare-net','--die-with-parent','--new-session','--clearenv',
    '--ro-bind','/usr','/usr','--ro-bind','/bin','/bin','--ro-bind','/lib','/lib','--ro-bind-try','/lib64','/lib64',
    '--proc','/proc','--dev','/dev','--tmpfs','/tmp','--dir','/opt','--ro-bind',binary,'/opt/opencode',
    '--bind',workspace,'/work','--chdir','/work/project','--setenv','HOME','/work','--setenv','PATH','/usr/bin:/bin',
    '--setenv','XDG_CONFIG_HOME','/work/config','--setenv','XDG_DATA_HOME','/work/data','--setenv','XDG_CACHE_HOME','/work/cache',
    '--setenv','XDG_STATE_HOME','/work/state','/opt/opencode','acp'];
}
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function transport(child){
  let pending=null,buffer=Buffer.alloc(0),fault=false;
  const fail=()=>{fault=true;if(pending){const p=pending;pending=null;clearTimeout(p.timer);p.reject(new Error('wire-failed'));}};
  child.stdout.on('data',chunk=>{
    if(!pending||fault||buffer.length+chunk.length>MAX_WIRE){fail();return;}
    buffer=Buffer.concat([buffer,chunk]);const newline=buffer.indexOf(10);if(newline===-1)return;
    const p=pending;pending=null;clearTimeout(p.timer);
    if(buffer.subarray(newline+1).toString('utf8').trim()){fault=true;p.reject(new Error('unexpected-wire-output'));return;}
    try{const result=parseProbeResponse(buffer.subarray(0,newline),p.id);buffer=Buffer.alloc(0);p.resolve(result);}catch(error){fault=true;p.reject(error);}
  });
  child.once('error',fail);child.once('exit',()=>{if(pending)fail();});child.stdin.on('error',fail);
  return {ask(request){
    if(fault||pending)invalid('transport-not-available');
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{fail();},8000);pending={id:request.id,resolve,reject,timer};
      child.stdin.write(JSON.stringify(request)+'\n');
    });
  },failed:()=>fault};
}
async function stopChild(child){
  if(!child.pid||child.exitCode!==null||child.signalCode!==null)return true;
  // Only signal the detached process group created for this invocation; never
  // a discovered PID or user's running OpenCode. This is cleanup, not stop proof.
  try{process.kill(-child.pid,'SIGTERM');}catch{/* Already ended. */}
  await delay(500);
  if(child.exitCode===null&&child.signalCode===null){try{process.kill(-child.pid,'SIGKILL');}catch{/* Already ended. */}}
  const deadline=Date.now()+1000;
  while(child.exitCode===null&&child.signalCode===null&&Date.now()<deadline)await delay(50);
  return child.exitCode!==null||child.signalCode!==null;
}

async function runProbe(selection){
  const report={schemaVersion:1,source:'local-operator-probe',mode:selection.sessionLifecycle?'session-lifecycle':'initialize-only',
    engineInvoked:false,engineLaunchAttempted:false,hashVerified:false,handshakeObserved:false,sessionCreated:false,sessionCloseObserved:false,
    processExitCode:null,processExitObserved:false,promptSent:false,authPerformed:false,declaredCapabilities:null,
    sandboxFullyVerified:false,cancellationVerified:false,executionAuthorized:false,inferenceAuthorized:false,
    cleanupCompleted:false,decision:'no-go-for-inference-and-delivery',reason:'probe-not-complete'};
  let directory,child;
  try{
    if(process.platform!=='linux'||process.arch!=='x64')invalid('unsupported-host');
    directory=mkdtempSync('/tmp/di-acp-probe-');const copy=join(directory,'opencode'),work=join(directory,'work');
    mkdirSync(work,{mode:0o700});mkdirSync(join(work,'project'),{mode:0o700});
    copyPinned(selection.binary,copy,selection.sha256);report.hashVerified=true;
    child=spawn('/usr/bin/timeout',sandboxArgs(copy,work),{env:{PATH:'/usr/bin:/bin'},stdio:['pipe','pipe','ignore'],detached:true});
    const exited=new Promise(resolve=>{
      child.once('close',(code,signal)=>resolve({code,signal}));
      child.once('error',()=>resolve({code:null,signal:null}));
    });
    report.engineLaunchAttempted=true;report.engineInvoked=null;
    const wire=transport(child),init=inspectInitialize(await wire.ask(initializeRequest()),selection.version);
    report.engineInvoked=true;report.handshakeObserved=true;report.declaredCapabilities=init;
    if(selection.sessionLifecycle){
      if(!init.sessionCloseDeclared)invalid('session-close-not-declared');
      const opened=await wire.ask(newSessionRequest());if(!object(opened)||typeof opened.sessionId!=='string'||!sessionId.test(opened.sessionId))invalid('invalid-session-response');
      report.sessionCreated=true;
      const closed=await wire.ask(closeSessionRequest(opened.sessionId));if(closed!==null&&!object(closed))invalid('invalid-close-response');
      report.sessionCloseObserved=true;
    }
    child.stdin.end();
    const exit=await Promise.race([exited,delay(4000).then(()=>null)]);
    if(!exit)invalid('process-exit-not-confirmed');
    report.processExitObserved=true;report.processExitCode=exit.code;
    if(exit.code!==0||wire.failed())invalid('process-exit-or-wire-failure');
    report.reason='selected-probe-observed';return report;
  }catch(error){
    const safeCodes=['unsupported-host','noncanonical-binary','invalid-binary','unsupported-elf','binary-too-large','copy-failed','binary-hash-mismatch',
      'wire-failed','transport-not-available','invalid-wire','invalid-json','duplicate-json-key','wire-depth','uncorrelated-response','invalid-envelope','agent-returned-error',
      'unsupported-version-no-fallback','declared-identity-mismatch','unsupported-capabilities','session-close-not-declared','invalid-session-response','invalid-close-response',
      'process-exit-not-confirmed','process-exit-or-wire-failure','unexpected-wire-output'];
    report.reason=error instanceof Error&&safeCodes.includes(error.message)?error.message:'local-probe-failed';
    return report;
  }finally{
    let stopped=true;
    if(child){try{child.stdin.end();}catch{/* No raw data. */}stopped=await stopChild(child);}
    if(directory&&stopped){try{rmSync(directory,{recursive:true,force:true});report.cleanupCompleted=true;}catch{report.reason='cleanup-not-confirmed';}}
    else if(directory)report.reason='cleanup-not-confirmed';
    else report.cleanupCompleted=true;
  }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    const options=parseProbeArgs(process.argv.slice(2));
    if(options===null)console.log(JSON.stringify(preview(),null,2));
    else{const result=await runProbe(options);console.log(JSON.stringify(result,null,2));if(result.reason!=='selected-probe-observed')process.exitCode=1;}
  }catch{console.error('Invalid probe arguments; use --help (no execution).');process.exitCode=2;}
}
