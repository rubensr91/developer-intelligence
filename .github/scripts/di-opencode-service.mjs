import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { get } from 'node:http';

const invalid=()=>new Error('Shared OpenCode service unavailable or unverified');
const safeFile=info=>info.isFile()&&info.uid===process.getuid()&&(info.mode&0o7777)===0o600&&info.nlink===1&&info.size>0&&info.size<=4096;

function request(port,credential){
  return new Promise((resolve,reject)=>{
    const headers={accept:'application/json'};
    if(credential)headers.authorization=`Basic ${Buffer.from(`opencode:${credential}`).toString('base64')}`;
    const req=get({hostname:'127.0.0.1',port,path:'/api/info',agent:false,headers},res=>{
      if(!credential){res.resume();resolve({status:res.statusCode});return;}
      if(res.statusCode!==200||!res.headers['content-type']?.startsWith('application/json')){res.destroy();reject(invalid());return;}
      let total=0;const chunks=[];
      res.on('data',chunk=>{total+=chunk.length;if(total>16384)req.destroy(invalid());else chunks.push(chunk);});
      res.on('end',()=>{try{resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));}catch{reject(invalid());}});
      res.on('error',()=>reject(invalid()));
    });
    const timer=setTimeout(()=>req.destroy(invalid()),3000);
    req.once('close',()=>clearTimeout(timer));req.once('error',()=>reject(invalid()));
  });
}

async function probe(port,credential){
  const guest=await request(port,null);
  if(![401,403].includes(guest.status))throw invalid();
  return request(port,credential);
}

export async function readSharedOpenCodeService(path,binary,{verifyProcess,probe:query=probe}){
  let fd;
  try{
    const before=lstatSync(path);
    if(realpathSync(path)!==path||!safeFile(before)||typeof verifyProcess!=='function')throw invalid();
    fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const initial=fstatSync(fd);
    if(!safeFile(initial)||initial.ino!==before.ino||initial.dev!==before.dev)throw invalid();
    const bytes=Buffer.alloc(initial.size);
    if(readSync(fd,bytes,0,bytes.length,null)!==bytes.length)throw invalid();
    const value=JSON.parse(bytes.toString('utf8'));
    bytes.fill(0);
    const keys=Object.keys(value).sort().join(',');
    const match=typeof value.url==='string'&&/^http:\/\/127\.0\.0\.1:([1-9]\d{3,4})\/?$/.exec(value.url);
    const port=Number(match?.[1]);
    if(keys!=='id,password,pid,url,version'||typeof value.id!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(value.id)||
      value.version!=='2.6.6'||!Number.isSafeInteger(value.pid)||value.pid<=1||!match||port<1024||port>65535||
      typeof value.password!=='string'||!value.password||value.password.length>1024||
      [...value.password].some(c=>c.charCodeAt(0)<32||c.charCodeAt(0)===127)||
      !verifyProcess(value.pid,port,binary))throw invalid();
    const info=await query(port,value.password);
    const end=fstatSync(fd),current=lstatSync(path);
    if(!safeFile(end)||!safeFile(current)||end.ino!==initial.ino||current.ino!==initial.ino||
      end.dev!==initial.dev||current.dev!==initial.dev||end.size!==initial.size||end.mtimeMs!==initial.mtimeMs||
      end.ctimeMs!==initial.ctimeMs||info?.pid!==value.pid||info?.version!==value.version||
      !verifyProcess(value.pid,port,binary))throw invalid();
    return {pid:value.pid,port,credential:value.password,id:value.id,public:{version:value.version}};
  }catch{throw invalid();}finally{if(fd!==undefined)closeSync(fd);}
}
