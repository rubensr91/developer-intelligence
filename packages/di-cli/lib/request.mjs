// A portable request compiler, not a reader, grant or transport. The actual
// runtime checks the full request, scope, snapshot, digest and revocation.
export const requestCommands=Object.freeze([
  {name:'project search --request',description:'Emite una petición de búsqueda literal para el Gateway.'},
  {name:'context skeleton --request',description:'Emite una petición de estructura de un archivo concedido.'},
  {name:'context slice --request',description:'Emite una petición de rango exacto de líneas.'},
  {name:'tests summarize --request',description:'Emite una petición de resumen de captura de pruebas concedida.'},
]);
const verbs=new Map([['project search','search'],['context skeleton','skeleton'],['context slice','slice'],['tests summarize','output']]);
const types={search:{required:['--query'],optional:['--path-filter']},skeleton:{required:['--path'],optional:['--include-docs']},slice:{required:['--path','--start','--end'],optional:[]},output:{required:['--output'],optional:[]}};
const invalid=()=>new Error('Petición de contexto no admitida.');
const text=(v,max)=>typeof v==='string'&&v.length>0&&v.length<=max&&v.trim().length>0&&Buffer.from(v,'utf8').toString('utf8')===v&&!/[\x00-\x1f\x7f-\x9f]/u.test(v);
const opaque=(v,prefix)=>typeof v==='string'&&new RegExp('^'+prefix+'-[A-Z0-9][A-Z0-9_-]{0,62}$').test(v);
const decimal=(v,min,max)=>typeof v==='string'&&/^[1-9]\d{0,6}$/.test(v)&&Number(v)>=min&&Number(v)<=max?Number(v):null;
// Only a lexical subset of ContextPathV1; it is not the path policy. The
// Gateway independently applies exclusions, scope and snapshot validation.
const path=v=>typeof v==='string'&&v.length<=240&&v.split('/').every(part=>/^[A-Za-z0-9_.-]+(?: +[A-Za-z0-9_.-]+)*$/.test(part)&&!['.','..','.git'].includes(part.toLowerCase()));
export const isRequestCommand=args=>Array.isArray(args)&&verbs.has(`${args[0]} ${args[1]}`);
export function compileGatewayRequest(args){
  if(!isRequestCommand(args)||args[2]!=='--request'||args.length>17||args.slice(3).length%2!==0)throw invalid();
  const operation=verbs.get(`${args[0]} ${args[1]}`),spec=types[operation];
  const required=['--context','--budget',...spec.required],allowed=new Set([...required,...spec.optional]),values=new Map();
  for(let i=3;i<args.length;i+=2){const flag=args[i],value=args[i+1];if(!allowed.has(flag)||values.has(flag)||!text(value,256)||value.startsWith('--'))throw invalid();values.set(flag,value);}
  if(required.some(flag=>!values.has(flag)))throw invalid();
  const contextRef=values.get('--context'),maxResponseBytes=decimal(values.get('--budget'),1024,16384);
  if(!opaque(contextRef,'CTX')||maxResponseBytes===null)throw invalid();
  const base={schemaVersion:1,contextRef,operation,budget:{maxResponseBytes}};
  if(operation==='search'){
    const query=values.get('--query'),pathFilter=values.get('--path-filter');
    if(!text(query,256)||pathFilter!==undefined&&!path(pathFilter))throw invalid();
    return {...base,query,mode:'literal',...(pathFilter===undefined?{}:{pathFilter})};
  }
  if(operation==='output'){
    const outputRef=values.get('--output');if(!opaque(outputRef,'OUT'))throw invalid();return {...base,outputRef,kind:'test'};
  }
  const sourcePath=values.get('--path');if(!path(sourcePath))throw invalid();
  if(operation==='skeleton'){
    const docs=values.get('--include-docs');if(docs!==undefined&&!['true','false'].includes(docs))throw invalid();
    return {...base,path:sourcePath,includeDocs:docs==='true'};
  }
  const startLine=decimal(values.get('--start'),1,1000000),endLine=decimal(values.get('--end'),1,1000000);
  if(startLine===null||endLine===null||startLine>endLine||endLine-startLine+1>1000)throw invalid();
  return {...base,path:sourcePath,startLine,endLine};
}
