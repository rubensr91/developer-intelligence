import { createHash } from 'node:crypto';

// Triage caller-selected package metadata, not dependency resolution or source
// analysis. No checkout access, no implicit project roots and no raw data in
// the result. Indexes are one-based positions in the declared input inventory.
const MAX_BYTES=64*1024,MAX_PACKAGES=32,MAX_CHANGES=1024,MAX_DEPS=1024;
const invalid=()=>new Error('Invalid declared package inventory');
const keys=(value,expected)=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&
  Object.keys(value).length===expected.length&&expected.every(k=>Object.hasOwn(value,k));
const packageName=value=>typeof value==='string'&&value.length<=128&&
  /^(?:@[a-z\d][a-z\d._-]*\/)?[a-z\d][a-z\d._-]*$/.test(value);
function relativePath(value){
  return typeof value==='string'&&value.length>0&&Buffer.byteLength(value)<=1024&&
    !/^[A-Za-z]:/.test(value)&&!Array.from(value).some(c=>{
      const n=c.charCodeAt(0);return n<32||n>=127&&n<=159||c==='\\';
    })&&value.split('/').every(part=>part!==''&&part!=='.'&&part!=='..');
}
const within=(root,path)=>path.startsWith(root+'/');
const folded=value=>value.normalize('NFC').toLowerCase();
export async function readPackageImpactStdin(){
  if(process.stdin.isTTY)throw invalid();
  const chunks=[];let total=0;
  for await(const chunk of process.stdin){
    total+=chunk.length;
    if(total>MAX_BYTES)throw invalid();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks,total);
}

export function projectPackageImpact(input){
  if(!Buffer.isBuffer(input)||input.length>MAX_BYTES)throw invalid();
  const raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(input).replace(/\r?\n$/,'');
  const report=JSON.parse(raw);
  // Compact literal JSON makes duplicate fields, alternate representations,
  // concatenated objects and hidden trailing material invalid.
  if(JSON.stringify(report)!==raw||!keys(report,['schemaVersion','packages','changes'])||report.schemaVersion!==1||
    !Array.isArray(report.packages)||report.packages.length<1||report.packages.length>MAX_PACKAGES||
    !Array.isArray(report.changes)||report.changes.length>MAX_CHANGES)throw invalid();

  const roots=[],names=new Map(),packages=report.packages;
  let dependencies=0;
  for(const [index,p] of packages.entries()){
    if(!keys(p,['root','name','dependencies'])||!relativePath(p.root)||!packageName(p.name)||names.has(p.name)||
      !Array.isArray(p.dependencies)||p.dependencies.length>MAX_DEPS||p.dependencies.some(n=>!packageName(n))||
      new Set(p.dependencies).size!==p.dependencies.length)throw invalid();
    const root=folded(p.root);
    if(roots.some(other=>other===root||within(other,root)||within(root,other)))throw invalid();
    roots.push(root);names.set(p.name,index);dependencies+=p.dependencies.length;
    if(dependencies>MAX_DEPS)throw invalid();
  }

  const direct=packages.map(()=>0),shared=new Set(),paths=new Set();
  for(const path of report.changes){
    if(!relativePath(path)||paths.has(path))throw invalid();
    paths.add(path);
    const index=packages.findIndex(p=>within(p.root,path));
    if(index<0)shared.add(path);else direct[index]++;
  }
  const consumers=packages.map(()=>[]),unknown=packages.map(()=>0);
  let nameMatchedEdges=0;
  for(const [i,p] of packages.entries()){
    for(const name of p.dependencies){
      const target=names.get(name);
      if(target===undefined){unknown[i]++;continue;}
      // A manifest self reference is ambiguous; reject rather than counting a
      // meaningless edge or silently promoting it into an impact claim.
      if(target===i)throw invalid();
      consumers[target].push(i);nameMatchedEdges++;
    }
  }

  // Multi-source BFS in reverse declaration direction. Cycles terminate and
  // a direct change always remains distance zero, including in a cycle.
  const distances=direct.map(n=>n>0?0:null),queue=[];
  for(const [i,n] of direct.entries())if(n>0)queue.push(i);
  for(let at=0;at<queue.length;at++){
    const from=queue[at];
    for(const to of consumers[from]){
      if(distances[to]!==null)continue;
      distances[to]=distances[from]+1;queue.push(to);
    }
  }
  const rows=packages.map((_,i)=>({packageIndex:i+1,directChanges:direct[i],distance:distances[i],
    state:direct[i]>0?'direct-change':distances[i]!==null?'possible-consumer':'no-declared-path',
    unmatchedDependencyNames:unknown[i]}));
  return {mode:'read-only-declared-package-impact',source:'caller-declared-name-graph',
    inputBytes:input.length,inputSha256:createHash('sha256').update(input).digest('hex'),
    packages:rows,changedPaths:paths.size,outsideSelectedRoots:shared.size,nameMatchedEdges,
    directPackages:direct.filter(n=>n>0).length,possibleConsumers:rows.filter(r=>r.state==='possible-consumer').length,
    coverage:'partial',rootMatching:'literal-case-sensitive',resolutionVerified:false,sourceImportsObserved:false,
    checkoutVerified:false,untracked:'not-observed',unaffectedVerified:false,testsSelected:false,rawNamesIncluded:false,
    executionAuthorized:false,networkUsed:false,modelCalls:0};
}

export function renderPackageImpact(r){
  return ['Impacto declarado: '+r.changedPaths+' rutas, '+r.directPackages+' paquetes directos, '+r.possibleConsumers+' posibles consumidores.',
    ...r.packages.map(p=>'Paquete #'+p.packageIndex+': '+p.state+(p.distance===null?'':', distancia '+p.distance)+
      ', '+p.directChanges+' cambios directos, '+p.unmatchedDependencyNames+' dependencias sin coincidencia'),
    'Fuera de raíces: '+r.outsideSelectedRoots+'; cobertura parcial. Imports, resolución, cambios sin seguimiento y ausencia de impacto no verificados.'].join('\n');
}
