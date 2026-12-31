import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from 'node:fs';
import { basename, extname, join, normalize } from 'node:path';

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

/** Shared direct working-directory identity; not a grant to any child. */
function currentRoot(){
  const root=process.cwd();
  if(root.length>4096||normalize(root)!==normalize(realpathSync('.'))||root===normalize(join(root,'..'))||
     (process.platform==='win32'&&!/^[A-Za-z]:[\\/]/.test(root)))return null;
  const folder=basename(root).normalize('NFC');
  if(!folderPattern.test(folder))return null;
  const rootStat=lstatSync('.', {bigint:true});
  if(!rootStat.isDirectory()||rootStat.isSymbolicLink()||rootStat.ino===0n)return null;
  const sameRoot=()=>normalize(process.cwd())===normalize(root)&&normalize(realpathSync('.'))===normalize(root)&&identical(rootStat,lstatSync('.',{bigint:true}));
  return {root,folder,rootStat,sameRoot};
}

/** Metadata only. Mirrors the name/version vocabulary of the agent workspace
 * observer, but the authority is the operator's current directory, not an
 * observer registry or a path received from another agent. Never returns raw
 * manifest, dependencies, scripts, URLs, full paths or inferred authorization.
 */
export function projectInfo(){
  let folder=null,fd;
  try{
    const current=currentRoot();if(!current)return absent(null,'unavailable');
    const {root,sameRoot}=current;folder=current.folder;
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


const MAP_ENTRY_LIMIT=512,MAP_DIRECTORY_LIMIT=64;
const generated=/^(?:node_modules|dist|build|coverage|target|vendor|__pycache__|cache|out|tmp|temp)$/i;
const sensitive=/(?:^|[_. -])(?:secrets?|credentials?|tokens?|passwords?|private|keys?|auth|id_rsa)(?:[_. -]|$)|\.(?:pem|key|p12|pfx|kdbx)$/i;
const classOf=name=>{
  const ext=extname(name).toLowerCase();
  if(/^\.(?:ts|tsx|js|jsx|mjs|cjs|py|java|php|go|rs|c|cpp|h|cs|rb|kt|sh)$/.test(ext))return 'code';
  if(/^\.(?:html|css|scss|svg)$/.test(ext))return 'markup';
  if(/^\.(?:json|yaml|yml|toml|xml)$/.test(ext))return 'data-config';
  if(/^\.(?:md|rst|txt)$/.test(ext))return 'docs';
  return 'other';
};
const noMap=(folder,status,reason,scanned)=>({folder,status,reason,coverage:'direct-metadata-only',directories:null,filesByKind:null,
  entriesScanned:scanned,excluded:null,contentsRead:false,recursive:false,identityVerified:false});

/** A bounded first-level map, NOT a source tree / AST or evidence of
 * repository completeness. Never recurses, opens file contents, or emits
 * file names. The current directory is explicit local operator input.
 */
export function projectMap(){
  let folder=null,handle,scanned=0;
  try{
    const current=currentRoot();if(!current)return noMap(null,'unavailable','root-unverified',0);
    folder=current.folder;
    const directories=new Set(),filesByKind={'code':0,'markup':0,'data-config':0,'docs':0,'other':0};
    let excluded=0;
    handle=opendirSync('.');
    for(let entry=handle.readSync();entry!==null;entry=handle.readSync()){
      if(scanned===MAP_ENTRY_LIMIT)return noMap(folder,'bounded-partial','entry-limit',scanned);
      scanned++;
      const name=entry.name,display=name.normalize('NFC');
      if(!folderPattern.test(display)||generated.test(display)||sensitive.test(display)||
         entry.isSymbolicLink()||(!entry.isDirectory()&&!entry.isFile())){excluded++;continue;}
      // Do not dereference an entry or enumerate a child. lstat only.
      let st;
      try{st=lstatSync(name,{bigint:true});}
      catch{return noMap(folder,'unavailable','directory-changed',scanned);}
      if(st.isSymbolicLink()||entry.isDirectory()!==st.isDirectory()||entry.isFile()!==st.isFile()||
         (st.isFile()&&st.nlink!==1n)){excluded++;continue;}
      if(st.isDirectory()){
        if(directories.has(display))return noMap(folder,'unavailable','ambiguous-name',scanned);
        if(directories.size===MAP_DIRECTORY_LIMIT)return noMap(folder,'bounded-partial','directory-limit',scanned);
        directories.add(display);
      }else filesByKind[classOf(display)]++;
    }
    const after=lstatSync('.',{bigint:true});
    if(!current.sameRoot()||current.rootStat.mtimeNs!==after.mtimeNs||current.rootStat.ctimeNs!==after.ctimeNs)
      return noMap(folder,'unavailable','directory-changed',scanned);
    return {folder,status:'observed',reason:null,coverage:'direct-metadata-only',directories:[...directories].sort(),filesByKind,
      entriesScanned:scanned,excluded,contentsRead:false,recursive:false,identityVerified:false};
  }catch{return noMap(folder,'unavailable','root-unverified',scanned);}
  finally{if(handle!==undefined)handle.closeSync();}
}
