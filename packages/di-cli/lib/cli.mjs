import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { collectLocalStatus } from './status.mjs';
import { collectLocalQuota } from './quota.mjs';
import { collectLocalMetrics } from './metrics.mjs';
import { collectLocalAgents } from './agents.mjs';
import { projectInfo, projectMap } from './project.mjs';
import { projectPackageImpact, readPackageImpactStdin, renderPackageImpact } from './package-impact.mjs';
import { analyzeChanges, readChangeAnalysisStdin, renderChangeAnalysis } from './change-analysis.mjs';
import { requestCommands, isRequestCommand, compileGatewayRequest } from './request.mjs';
import { projectTap, readTapStdin, renderTap } from './flat-tap.mjs';
import { projectDiagnosis, readDiagnosisStdin, renderDiagnosis } from './diagnose.mjs';
import { isTaskPlanCommand,readTaskPlanStdin,projectTaskPlan,renderTaskPlan } from './task-plan.mjs';

export const VERSION_SCHEMA=1;
const commands=Object.freeze([
  {name:'help',description:'Muestra los comandos disponibles.'},
  {name:'version',description:'Muestra la versión instalada de DI CLI.'},
  {name:'paths',description:'Muestra la ubicación propuesta de estado local, sin crearla.'},
  {name:'status',description:'Consulta salud local de API/proxy, sin ejecutar tareas.'},
  {name:'quota',description:'Consulta cuotas reportadas en caché local, sin contactar proveedores.'},
  {name:'agents list',description:'Lista agentes observados, proyectos y estados efectivos.'},
  {name:'metrics',description:'Consulta tokens y coste observados por tarea y fuente.'},
  {name:'project info',description:'Muestra metadatos directos del proyecto actual.'},
  {name:'project map',description:'Muestra estructura inmediata sin leer contenido.'},
  {name:'project impact --stdin',description:'Proyecta impacto entre paquetes declarados, sin resolución de dependencias.'},
  {name:'project analyze --stdin',description:'Resume metadatos Git declarados, sin ejecutar Git.'},
  {name:'diagnose --stdin',description:'Resume un informe de supervisor explícito, sin repararlo.'},
  {name:'tasks plan --stdin',description:'Muestra la inspección de tareas del runtime DI, sin ejecución.'},
  {name:'tests summarize --stdin',description:'Resume un TAP plano explícito sin mostrar texto original.'},
  ...requestCommands,
]);
/** @typedef {{command:'help'|'version'|'paths'|'status'|'quota'|'metrics'|'agents-list'|'project-info'|'project-map',json:boolean}} Command */
const usageError=()=>new Error('Argumentos no admitidos.');
/** @param {string} v */
const hasControl=v=>Array.from(v).some(c=>{const code=c.charCodeAt(0);return code<32||code===127;});
/** Strict, bounded and non-executing; never echo an unrecognized argument.
 * @param {unknown[]} args
 * @returns {Command}
 */
export function parseArgs(args){
  if(!Array.isArray(args)||args.length>3||args.some(a=>typeof a!=='string'||a.length>80||hasControl(a)))throw usageError();
  const copy=[...args],json=copy.at(-1)==='--json';if(json)copy.pop();
  if(copy.length===2&&copy[0]==='agents'&&copy[1]==='list')return {command:'agents-list',json};
  if(copy.length===2&&copy[0]==='project'&&copy[1]==='info')return {command:'project-info',json};
  if(copy.length===2&&copy[0]==='project'&&copy[1]==='map')return {command:'project-map',json};
  if(copy.length>1)throw usageError();
  const verb=copy[0];
  const command=verb===undefined||verb==='--help'||verb==='help'?'help':verb==='--version'||verb==='version'?'version':verb==='paths'?'paths':verb==='status'?'status':verb==='quota'?'quota':verb==='metrics'?'metrics':null;
  if(command===null)throw usageError();
  return {command,json};
}
/** @param {unknown} value */
const clean=(value)=>typeof value==='string'&&value.length<=2048&&!hasControl(value);
/** @param {string|undefined} value @param {string} platform */
function nativeAbsolute(value,platform){
  if(!clean(value))return false;
  const path=platform==='win32'?win32:posix;
  // Do not propose a remote UNC or device path for private state.
  if(platform==='win32'&&!/^[A-Za-z]:[\\/]/.test(value))return false;
  if(!path.isAbsolute(value))return false;
  return path.normalize(value)!==path.parse(value).root;
}
/** Only proposes a location. Does not mkdir, stat, read credentials, trust
 * existing permissions or relocate any existing DI supervisor state.
 * @param {string} platform @param {NodeJS.ProcessEnv} env @param {string} home
 */
export function stateLocation(platform=process.platform,env=process.env,home=homedir()){
  const unavailable={platform,stateDirectory:null,configured:false,privateVerified:false,filesCreated:false};
  if(!['linux','darwin','win32'].includes(platform))return {...unavailable,source:'unsupported-platform'};
  const path=platform==='win32'?win32:posix;
  let root=null,source='home';
  if(platform==='win32'&&nativeAbsolute(env.LOCALAPPDATA,platform)){root=env.LOCALAPPDATA;source='local-app-data';}
  else if(platform==='linux'&&nativeAbsolute(env.XDG_STATE_HOME,platform)){root=env.XDG_STATE_HOME;source='xdg-state-home';}
  else if(nativeAbsolute(home,platform)){
    root=platform==='win32'?path.join(home,'AppData','Local'):platform==='darwin'?path.join(home,'Library','Application Support'):path.join(home,'.local','state');
  }
  if(root===null)return {...unavailable,source:'home-unavailable'};
  const directory=path.join(path.normalize(root),'developer-intelligence','cli');
  return {...unavailable,stateDirectory:directory,source};
}
const envelope=(command,result)=>({schemaVersion:VERSION_SCHEMA,command,ok:true,result,executionAuthorized:false,modelCalls:0});
const helpText=()=>['Developer Intelligence CLI','Uso: di [help|version|paths|status|quota|metrics|agents list|project info|project map] [--json]','',...commands.map(c=>`  ${c.name.padEnd(10)} ${c.description}`),'','--request requiere --context CTX-ID y --budget BYTES (1024–16384); emite JSON, no consulta ni autoriza. Consulta README para opciones.','tasks plan --stdin [--json] recibe la inspección de tareas de DI.', '--help y --version funcionan también. Ningún comando usa un modelo.'].join('\n');
/** @param {string[]} args @param {unknown} version
 * @param {{platform?:string,env?:NodeJS.ProcessEnv,home?:string,statusProbe?:typeof collectLocalStatus,quotaProbe?:typeof collectLocalQuota,metricsProbe?:typeof collectLocalMetrics,agentsProbe?:typeof collectLocalAgents,taskPlanInput?:()=>Buffer,changeAnalysisInput?:()=>Buffer|Promise<Buffer>,diagnoseInput?:()=>Buffer|Promise<Buffer>,tapInput?:()=>Buffer|Promise<Buffer>,packageImpactInput?:()=>Buffer|Promise<Buffer>}} system
 * @returns {Promise<{code:number,stdout:string,stderr:string}>} */
export async function runCli(args,version,system={}){
  const json=Array.isArray(args)&&args.includes('--json');
  const error=(code,message)=>({code,stdout:'',stderr:json?JSON.stringify({schemaVersion:VERSION_SCHEMA,ok:false,error:{code,message},executionAuthorized:false,modelCalls:0})+'\n':message+'\n'});
  try{
    if(typeof version!=='string'||!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)||version.length>80)return error(1,'Versión instalada no verificable.');
    if(args[0]==='tests'&&args[1]==='summarize'&&args[2]!=='--request'){
      if(args.length!==(json?4:3)||args[2]!=='--stdin'||json&&args[3]!=='--json')return error(2,'Uso: di tests summarize --stdin [--json].');
      try{const result=projectTap(await (system.tapInput??readTapStdin)());return {code:result.status==='unavailable'?1:0,stdout:(json?JSON.stringify(envelope('tests-summarize',result)):renderTap(result))+'\n',stderr:''};}
      catch{return error(1,'Informe TAP no disponible o inválido.');}
    }
    // Explicit request output is a raw single JSON document, not a query result.
    if(isRequestCommand(args)){
      try{return {code:0,stdout:JSON.stringify(compileGatewayRequest(args))+'\n',stderr:''};}
      catch{return error(2,'Petición de contexto no admitida. Ejecuta di help.');}
    }
    if(args[0]==='project'&&args[1]==='impact'){
      if(args.length!==(json?4:3)||args[2]!=='--stdin'||json&&args[3]!=='--json')return error(2,'Uso: di project impact --stdin [--json].');
      try{const result=projectPackageImpact(await (system.packageImpactInput??readPackageImpactStdin)());return {code:0,stdout:(json?JSON.stringify(envelope('project-impact',result)):renderPackageImpact(result))+'\n',stderr:''};}
      catch{return error(1,'Inventario de impacto no disponible o inválido.');}
    }
    if(args[0]==='project'&&args[1]==='analyze'){
      if(args.length!==(json?4:3)||args[2]!=='--stdin'||json&&args[3]!=='--json')return error(2,'Uso: di project analyze --stdin [--json].');
      try{const result=analyzeChanges(await (system.changeAnalysisInput??readChangeAnalysisStdin)());return {code:0,stdout:(json?JSON.stringify(envelope('project-analyze',result)):renderChangeAnalysis(result))+'\n',stderr:''};}
      catch{return error(1,'Informe de cambios Git no disponible o inválido.');}
    }
    if(args[0]==='diagnose'){
      if(args.length!==(json?3:2)||args[1]!=='--stdin'||json&&args[2]!=='--json')return error(2,'Uso: di diagnose --stdin [--json].');
      try{const result=projectDiagnosis(await (system.diagnoseInput??readDiagnosisStdin)());return {code:result.status==='reported-components-healthy'?0:1,stdout:(json?JSON.stringify(envelope('diagnose',result)):renderDiagnosis(result))+'\n',stderr:''};}
      catch{return error(1,'Informe de supervisor no disponible o inválido.');}
    }
    if(isTaskPlanCommand(args)){
      if(args.length!==(json?4:3)||args[2]!=='--stdin'||json&&args[3]!=='--json')return error(2,'Uso: di tasks plan --stdin [--json].');
      try{const result=projectTaskPlan((system.taskPlanInput??readTaskPlanStdin)());return {code:result.status==='stale'?1:0,stdout:(json?JSON.stringify(envelope('tasks-plan',result)):renderTaskPlan(result))+'\n',stderr:''};}
      catch{return error(1,'Informe de planificación no disponible o inválido.');}
    }
    let parsed;
    try{parsed=parseArgs(args);}catch{return error(2,'Argumentos no admitidos. Ejecuta di help.');}
    let result,text,code=0;
    switch(parsed.command){
      case 'help':result={commands,usage:'di [help|version|paths|status|quota|metrics|agents list|project info|project map] [--json]',requestUsage:'di <project search|context skeleton|context slice|tests summarize> --request --context CTX-ID --budget BYTES [opciones]'};text=helpText();break;
      case 'version':result={name:'Developer Intelligence CLI',version};text=version;break;
      case 'status':
        result=await (system.statusProbe??collectLocalStatus)();
        code=result.status==='unavailable'?1:0;
        {const line=(name,v)=>v.status==='reported-local'?
          `${name}: ${v.status}; registro ${v.registry.status}; agentes externos activos ${v.registry.external.byState.active}, idle ${v.registry.external.byState.idle}, esperando ${v.registry.external.byState['waiting-for-human']}; histórico ${v.history.status}`:`${name}: ${v.status}`;
          text=[line('API',result.api),line('Proxy',result.proxy),`Estado observado: ${result.status}; identidad y capacidad no verificadas.`].join('\n');}

        break;
      case 'quota':
        result=await (system.quotaProbe??collectLocalQuota)();
        code=result.status==='unavailable'?1:0;
        {const line=(name,v)=>v.status==='reported-local'?
          [name+': '+v.quota.status,...v.quota.items.map(p=>`${p.provider} ${p.state} ${p.level}: ${p.windows.map(w=>w.kind+' '+w.usedPercent+'%').join(', ')||'sin ventana fresca'}`),`Omitidos: ${v.quota.omitted}`].join('\n'):`${name}: ${v.status}`;
          text=[line('API',result.api),line('Proxy',result.proxy),'Observación reportada; identidad, capacidad y gasto no verificados.'].join('\n');}
        break;
      case 'agents-list':
        result=await (system.agentsProbe??collectLocalAgents)();
        code=result.status==='unavailable'?1:0;
        {const line=(name,v)=>v.status==='reported-local'? [name+': '+(v.agents.registry?.status??v.agents.status),...(v.agents.registry?.items??[]).map(a=>`${a.mode} ${a.ref}: ${a.state}; ${a.title??'sin título observado'}; ${a.workspace?.name??a.workspace?.folder??'sin proyecto observado'} ${a.workspace?.version??''}; ${a.role??'?'} / ${a.model??'?'}`),`Omitidos externos ${v.agents.registry?.external.omitted??'no observado'}, fixture ${v.agents.registry?.fixture.omitted??'no observado'}`].join('\n'):`${name}: ${v.status}`;
          text=[line('API',result.api),line('Proxy',result.proxy),'Observación reportada; disponibilidad, identidad y control no verificados.'].join('\n');}
        break;
      case 'metrics':
        result=await (system.metricsProbe??collectLocalMetrics)();
        code=result.status==='unavailable'?1:0;
        {const value=(m)=>m.knownSubtotal===null?'desconocido':`${m.knownSubtotal} (observaciones ${m.knownObservations}/${m.knownObservations+m.missingObservations})`;
          const line=(name,v)=>v.status==='reported-local'?[name+': '+v.metrics.status,...(v.metrics.snapshot?.tasks??[]).flatMap(t=>[
            `Tarea ${t.taskId.slice(0,12)} (${t.outcome}; cobertura ${t.usageCoverage})`,
            ...t.streams.map(s=>`  ${s.id}: tokens ${value(s.tokens)}; USD estimado ${value(s.money.estimatedCost)}; lista ${value(s.money.listPrice)}; cargo ${value(s.money.balanceCharge)}; allowance ${value(s.money.allowanceConsumption)}`),
            `  Fuentes omitidas: ${t.omittedStreams}`]),`Tareas omitidas: ${v.metrics.snapshot?.omittedTasks??'no observado'}`].join('\n'):`${name}: ${v.status}`;
          text=[line('API',result.api),line('Proxy',result.proxy),'Subtotales reportados, no totales completos; no sumar fuentes ni API/proxy.'].join('\n');}
        break;
      case 'project-info':
        result=projectInfo();
        code=['unavailable','invalid'].includes(result.manifest)?1:0;
        text=[`Proyecto: ${result.name??result.folder??'no observado'}`,`Versión: ${result.version??'sin versión declarada'}`,`Manifiesto: ${result.manifest}`,`Señales: ${result.stackSignals.join(', ')||'no observadas'}`].join('\n');
        break;
      case 'project-map':
        result=projectMap();code=result.status==='observed'?0:1;
        text=[`Mapa inmediato: ${result.folder??'no observado'} (${result.status})`,
          `Directorios: ${result.directories?.join(', ')??'no disponible'}`,
          `Archivos por clase: ${result.filesByKind?Object.entries(result.filesByKind).map(([k,v])=>k+': '+v).join(', '):'no disponible'}`,
          'Sólo metadatos directos; no lectura de código.'].join('\n');
        break;
      case 'paths':
        result=stateLocation(system.platform,system.env,system.home);
        text=result.stateDirectory?`Estado CLI propuesto: ${result.stateDirectory}\nSin verificar ni crear archivos.`:'No se pudo determinar una ubicación local compatible.';break;
    }
    return {code,stdout:(parsed.json?JSON.stringify(envelope(parsed.command,result)):text)+'\n',stderr:''};
  }catch{return error(1,'CLI local no disponible.');}
}
