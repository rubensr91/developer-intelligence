import { createHash } from 'node:crypto';

// An aggregate of explicit metadata, not a Git client, path grant or diff
// reader. The caller selects the range and verifies the producer's exit code.
const MAX_BYTES=64*1024,MAX_FILES=1024,MAX_PATH_BYTES=1024;
const invalid=()=>new Error('Invalid Git change report');
const categories=['ci-policy','dependencies','tests','documentation','source','configuration','other'];
const dependencyNames=new Set(['package.json','package-lock.json','pnpm-lock.yaml','pnpm-workspace.yaml',
  'yarn.lock','bun.lock','bun.lockb','pom.xml','build.gradle','build.gradle.kts','gradle.lockfile',
  'composer.json','composer.lock','requirements.txt','pyproject.toml','poetry.lock','cargo.toml','cargo.lock','go.mod','go.sum']);
const bucket=()=>({files:0,binaryFiles:0,addedTextLines:0,deletedTextLines:0});
function classify(path){
  const parts=path.toLowerCase().split('/'),name=parts.at(-1);
  if(parts[0]==='.github'||['.gitlab-ci.yml','jenkinsfile','azure-pipelines.yml'].includes(name))return 'ci-policy';
  if(dependencyNames.has(name))return 'dependencies';
  if(parts.some(p=>['test','tests','e2e','__tests__'].includes(p))||/\.(?:test|spec)\.[^.]+$/.test(name))return 'tests';
  if(parts[0]==='docs'||/\.(?:md|rst|adoc)$/.test(name))return 'documentation';
  if(/\.(?:ts|tsx|js|jsx|mjs|cjs|java|kt|php|py|rb|go|rs|c|cpp|h|cs|sh|html|css|scss)$/.test(name))return 'source';
  if(/\.(?:json|yaml|yml|toml|xml|ini)$/.test(name))return 'configuration';
  return 'other';
}
function validPath(path){
  return path.length>0&&Buffer.byteLength(path)<=MAX_PATH_BYTES&&
    !Array.from(path).some(c=>{const code=c.charCodeAt(0);return code<32||(code>=127&&code<=159)||c==='\\';})&&!(/^[A-Za-z]:/.test(path))&&
    path.split('/').every(part=>part!==''&&part!=='.'&&part!=='..');
}
const lineCount=v=>/^(?:0|[1-9]\d{0,8})$/.test(v)?Number(v):null;
export async function readChangeAnalysisStdin(){
  if(process.stdin.isTTY)throw invalid();
  const chunks=[];let size=0;
  for await(const chunk of process.stdin){
    size+=chunk.length;
    if(size>MAX_BYTES)throw invalid();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks,size);
}
export function analyzeChanges(input){
  if(!Buffer.isBuffer(input)||input.length>MAX_BYTES)throw invalid();
  if(input.length>0&&input.at(-1)!==0)throw invalid();
  const raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(input);
  const records=raw.length===0?[]:raw.slice(0,-1).split('\0');
  if(records.length>MAX_FILES)throw invalid();
  const seen=new Set(),total=bucket(),byCategory=Object.fromEntries(categories.map(k=>[k,bucket()]));
  for(const record of records){
    const first=record.indexOf('\t'),second=record.indexOf('\t',first+1);
    if(first<1||second<=first+1)throw invalid();
    const add=record.slice(0,first),del=record.slice(first+1,second),path=record.slice(second+1);
    // A rename/copy record has an empty pathname before the NUL; reject it,
    // instead of miscounting extra records. No normalization or path access.
    if(!validPath(path)||seen.has(path))throw invalid();
    const binary=add==='-'&&del==='-';
    const added=binary?0:lineCount(add),deleted=binary?0:lineCount(del);
    if(added===null||deleted===null)throw invalid();
    seen.add(path);
    for(const summary of [total,byCategory[classify(path)]]){
      summary.files++;
      summary.binaryFiles+=Number(binary);
      summary.addedTextLines+=added;
      summary.deletedTextLines+=deleted;
    }
  }
  return {mode:'read-only-git-change-analysis',source:'caller-declared-numstat',
    status:records.length?'reported-changes':'reported-empty',inputBytes:input.length,
    inputSha256:createHash('sha256').update(input).digest('hex'),
    totals:total,categories:categories.filter(k=>byCategory[k].files>0).map(k=>({kind:k,...byCategory[k]})),
    classification:'filename-heuristic-only',pathsIncluded:false,checkoutVerified:false,
    repositoryCoverage:'unknown',untracked:'not-observed',dependencyGraph:'not-observed',
    testsRun:false,testCoverage:'not-observed',executionAuthorized:false,networkUsed:false,modelCalls:0};
}
export function renderChangeAnalysis(r){
  const count=x=>`${x.files} archivos, +${x.addedTextLines}/-${x.deletedTextLines} líneas de texto, ${x.binaryFiles} binarios`;
  return [`Cambios declarados: ${count(r.totals)}`,
    ...r.categories.map(x=>`${x.kind}: ${count(x)}`),
    'Sólo metadatos declarados; rutas omitidas. Repo, cambios sin seguimiento, dependencias y cobertura no verificados.'].join('\n');
}
