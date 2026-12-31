import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { basename, join, normalize } from 'node:path';

const MAX_BYTES=64*1024;
const folderPattern=/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,95}$/u;
const packageName=/^(?:@[a-z\d][a-z\d._-]*\/)?[a-z\d][a-z\d._-]*$/i;
const packageVersion=/^\d+\.\d+\.\d+(?:-[a-z\d.-]+)?(?:\+[a-z\d.-]+)?$/i;
const object=v=>!!v&&typeof v==='object'&&!Array.isArray(v);
const identical=(a,b)=>a.ino>0n&&a.dev===b.dev&&a.ino===b.ino;
const sameFile=(a,b)=>identical(a,b)&&a.isFile()&&b.isFile()&&a.nlink===1n&&b.nlink===1n&&a.size===b.size&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs;
const absent=(folder,manifest)=>({folder,name:null,version:null,manifest,stackSignals:[],source:'current-directory',identityVerified:false});
const allowedSignals=Object.freeze({
  typescript:'typescript', '@angular/core':'angular', react:'react', vue:'vue', '@nestjs/core':'nestjs'
});

/** Metadata only. Mirrors the name/version vocabulary of the agent workspace
 * observer, but the authority is the operator's current directory, not an
 * observer registry or a path received from another agent. Never returns raw
 * manifest, dependencies, scripts, URLs, full paths or inferred authorization.
 */
export function projectInfo(){
  let folder=null,fd;
  try{
    const root=process.cwd();
    if(root.length>4096||normalize(root)!==normalize(realpathSync('.'))||root===normalize(join(root,'..')))return absent(null,'unavailable');
    const candidate=basename(root).normalize('NFC');if(folderPattern.test(candidate))folder=candidate;
    if(folder===null)return absent(null,'unavailable');
    const rootStat=lstatSync('.', {bigint:true});
    if(!rootStat.isDirectory()||rootStat.isSymbolicLink()||rootStat.ino===0n)return absent(folder,'unavailable');
    const sameRoot=()=>normalize(process.cwd())===normalize(root)&&normalize(realpathSync('.'))===normalize(root)&&identical(rootStat,lstatSync('.',{bigint:true}));
    let initial;
    try{initial=lstatSync('package.json',{bigint:true});}
    catch(e){return absent(folder,e?.code==='ENOENT'&&sameRoot()?'absent':'unavailable');}
    if(!initial.isFile()||initial.isSymbolicLink()||initial.nlink!==1n||initial.size>BigInt(MAX_BYTES)||
      normalize(realpathSync('package.json'))!==normalize(join(root,'package.json'))||!sameRoot())return absent(folder,'unavailable');
    // Relative to the process cwd, not a supplied path. Unix flags prevent
    // following a replacement symlink or blocking on a replacement FIFO.
    // On Windows lstat/fstat identity and canonical path checks surround
    // the open and read; unsupported identities cause abstention.
    fd=openSync('package.json',constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
    const opened=fstatSync(fd,{bigint:true});
    if(!sameFile(initial,opened)||!sameRoot())return absent(folder,'unavailable');
    const bytes=Buffer.alloc(MAX_BYTES+1);
    let offset=0;
    while(offset<bytes.length){
      const size=readSync(fd,bytes,offset,bytes.length-offset,offset);
      if(!size)break;
      offset+=size;
    }
    if(offset>MAX_BYTES||BigInt(offset)!==initial.size||!sameFile(initial,fstatSync(fd,{bigint:true}))||
      !sameFile(initial,lstatSync('package.json',{bigint:true}))||normalize(realpathSync('package.json'))!==normalize(join(root,'package.json'))||!sameRoot())return absent(folder,'unavailable');
    let value;
    try{value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,offset)));}
    catch{return absent(folder,'invalid');}
    if(!object(value))return absent(folder,'invalid');
    const hasName=Object.hasOwn(value,'name'),hasVersion=Object.hasOwn(value,'version');
    const name=hasName?value.name:null,version=hasVersion?value.version:null;
    if(hasName&&(typeof name!=='string'||name.length>128||!packageName.test(name))||
       hasVersion&&(typeof version!=='string'||version.length>80||!packageVersion.test(version)))return absent(folder,'invalid');
    const stackSignals=['node-manifest'];
    for(const [key,signal] of Object.entries(allowedSignals)){
      if(['dependencies','devDependencies'].some(field=>Object.hasOwn(value,field)&&object(value[field])&&Object.hasOwn(value[field],key)&&typeof value[field][key]==='string'))stackSignals.push(signal);
    }
    return {folder,name,version,manifest:'observed',stackSignals,source:'current-directory',identityVerified:false};
  }catch{return absent(folder,'unavailable');}
  finally{if(fd!==undefined)closeSync(fd);}
}
