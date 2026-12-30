import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readlinkSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { Agent, get } from 'node:http';
import { createConnection } from 'node:net';
import { dirname, isAbsolute } from 'node:path';
import openCodeContract from '../../apps/api/src/delivery/opencode-contract.js';

const invalid=()=>new Error('Shared OpenCode service unavailable or unverified');
const identityUnverified=()=>new Error('Shared OpenCode service identity unverified');
const verificationTimeout=()=>new Error('Shared OpenCode service verification timeout');
export const isOpenCodeVersion=openCodeContract.isOpenCodeVersion;
export const openCodeInfoContract=openCodeContract.openCodeInfoContract;
const safeFile=info=>info.isFile()&&info.uid===process.getuid()&&(info.mode&0o7777)===0o600&&info.nlink===1&&info.size>0&&info.size<=4096;
const endpoint=port=>'0100007F:'+port.toString(16).padStart(4,'0').toUpperCase();
const rows=()=>readFileSync('/proc/net/tcp','utf8').trim().split('\n').slice(1).map(line=>line.trim().split(/\s+/));
const ownsSocket=(pid,inode)=>readdirSync(`/proc/${pid}/fd`).some(fd=>{
  try{return readlinkSync(`/proc/${pid}/fd/${fd}`)===`socket:[${inode}]`;}catch{return false;}
});

// Bind the observation to the process lifetime, not just a reusable PID or port.
export function sharedOpenCodeIdentity(pid,port,binary){
  try{
    if(!Number.isSafeInteger(pid)||pid<=1||!Number.isInteger(port)||port<1024||port>65535||
      !isAbsolute(binary)||statSync(`/proc/${pid}`).uid!==process.getuid()||readlinkSync(`/proc/${pid}/exe`)!==binary)return null;
    const stat=readFileSync(`/proc/${pid}/stat`,'utf8');
    const fields=stat.slice(stat.lastIndexOf(')')+2).split(' ');
    if(fields[0]==='Z'||!/^\d+$/.test(fields[19]??''))return null;
    const boot=readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
    const suffix=endpoint(port).slice(8);
    const listeners=rows().filter(row=>row[1]?.endsWith(suffix)&&row[3]==='0A');
    if(listeners.length!==1||listeners[0][1]!==endpoint(port)||!ownsSocket(pid,listeners[0][9]))return null;
    // Refuse IPv6 listeners on the same port rather than assuming they are isolated.
    const ipv6=readFileSync('/proc/net/tcp6','utf8').trim().split('\n').slice(1).map(line=>line.trim().split(/\s+/));
    if(ipv6.some(row=>row[1]?.endsWith(suffix)&&row[3]==='0A'))return null;
    return {pid,port,binary,started:fields[19],boot,listener:listeners[0][9]};
  }catch{return null;}
}

export function sameSharedOpenCodeIdentity(left,right){
  return Boolean(left&&right&&typeof left==='object'&&typeof right==='object'&&['pid','port','binary','started','boot','listener'].every(key=>left[key]===right[key]));
}

function verified(identity){
  return identity&&sameSharedOpenCodeIdentity(identity,sharedOpenCodeIdentity(identity.pid,identity.port,identity.binary));
}

// Do not hand Node's HTTP client a connected socket until the accepted server-side
// TCP socket belongs to the exact verified process. No Authorization header is sent
// to an unrelated listener even if the port is reused between polls.
export function sharedOpenCodeAgent(identity){
  if(!verified(identity))throw invalid();
  const agent=new Agent({keepAlive:false});
  agent.createConnection=(options,callback)=>{
    if(options.host!=='127.0.0.1'||Number(options.port)!==identity.port||!verified(identity)){
      queueMicrotask(()=>callback(invalid()));return;
    }
    const socket=createConnection({host:'127.0.0.1',port:identity.port});
    let finished=false,timer;
    const finish=error=>{
      if(finished)return;
      finished=true;clearTimeout(timer);socket.removeListener('error',onError);
      if(error){socket.destroy();callback(error);}else callback(null,socket);
    };
    const onError=()=>finish(invalid());
    socket.once('error',onError);
    const deadline=Date.now()+1000;
    const check=()=>{
      try{
        if(socket.destroyed)return finish(invalid());
        if(!verified(identity))return finish(identityUnverified());
        if(socket.localPort){
          const peer=rows().filter(row=>row[1]===endpoint(identity.port)&&row[2]===endpoint(socket.localPort));
          const established=peer.filter(row=>row[3]==='01');
          if(established.length===1&&ownsSocket(identity.pid,established[0][9]))return finish();
          if(peer.length===1&&peer[0][3]==='03'&&peer[0][7]===String(process.getuid())&&verified(identity))return finish();
        }
      }catch{return finish(invalid());}
      if(Date.now()>=deadline)return finish(verificationTimeout());
      timer=setTimeout(check,20);
    };
    socket.once('connect',()=>{clearTimeout(timer);check();});
    timer=setTimeout(()=>finish(verificationTimeout()),1000);
  };
  return agent;
}

function request(port,credential,identity){
  const agent=sharedOpenCodeAgent(identity);
  return new Promise((resolve,reject)=>{
    const headers={accept:'application/json'};
    if(credential)headers.authorization=`Basic ${Buffer.from(`opencode:${credential}`).toString('base64')}`;
    const req=get({hostname:'127.0.0.1',port,path:'/api/info',agent,headers},res=>{
      if(!credential){res.destroy();resolve({status:res.statusCode});return;}
      if(res.statusCode!==200||!res.headers['content-type']?.startsWith('application/json')){res.destroy();reject(invalid());return;}
      let total=0;const chunks=[];
      res.on('data',chunk=>{total+=chunk.length;if(total>16384)req.destroy(invalid());else chunks.push(chunk);});
      res.on('end',()=>{try{resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));}catch{reject(invalid());}});
      res.on('error',()=>reject(invalid()));
    });
    const timer=setTimeout(()=>req.destroy(invalid()),3000);
    req.once('close',()=>{clearTimeout(timer);agent.destroy();});req.once('error',()=>reject(invalid()));
  });
}

async function probe(port,credential,identity){
  const guest=await request(port,null,identity);
  if(![401,403].includes(guest.status))throw invalid();
  return request(port,credential,identity);
}

export async function readSharedOpenCodeService(path,binary,{verifyProcess=sharedOpenCodeIdentity,probe:query=probe}={}){
  let fd;
  try{
    const parent=dirname(path),dir=lstatSync(parent);
    const before=lstatSync(path);
    if(!dir.isDirectory()||dir.uid!==process.getuid()||(dir.mode&0o022)!==0||realpathSync(parent)!==parent||
      realpathSync(path)!==path||!safeFile(before)||typeof verifyProcess!=='function')throw invalid();
    fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const initial=fstatSync(fd);
    if(!safeFile(initial)||initial.ino!==before.ino||initial.dev!==before.dev)throw invalid();
    const bytes=Buffer.alloc(initial.size);
    if(readSync(fd,bytes,0,bytes.length,null)!==bytes.length)throw invalid();
    let value;
    try{value=JSON.parse(bytes.toString('utf8'));}finally{bytes.fill(0);}
    const keys=Object.keys(value).sort().join(',');
    const match=typeof value.url==='string'&&/^http:\/\/127\.0\.0\.1:([1-9]\d{3,4})\/?$/.exec(value.url);
    const port=Number(match?.[1]);
    if(keys!=='id,password,pid,url,version'||typeof value.id!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(value.id)||
      !isOpenCodeVersion(value.version)||!Number.isSafeInteger(value.pid)||value.pid<=1||!match||port<1024||port>65535||
      typeof value.password!=='string'||!value.password||value.password.length>1024||
      [...value.password].some(c=>c.charCodeAt(0)<32||c.charCodeAt(0)===127))throw invalid();
    const identity=verifyProcess(value.pid,port,binary);
    if(!identity)throw invalid();
    const info=await query(port,value.password,identity);
    const end=fstatSync(fd),current=lstatSync(path);
    if(!safeFile(end)||!safeFile(current)||end.ino!==initial.ino||current.ino!==initial.ino||
      end.dev!==initial.dev||current.dev!==initial.dev||end.size!==initial.size||end.mtimeMs!==initial.mtimeMs||
      end.ctimeMs!==initial.ctimeMs||!openCodeInfoContract(info,{version:value.version,pid:value.pid,requirePid:true})||
      !sameSharedOpenCodeIdentity(identity,verifyProcess(value.pid,port,binary)))throw invalid();
    return {pid:value.pid,port,credential:value.password,id:value.id,identity,public:{version:value.version}};
  }catch{throw invalid();}finally{if(fd!==undefined)closeSync(fd);}
}
