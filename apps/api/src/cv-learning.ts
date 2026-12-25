import { parseCvProfile, type CvProfile } from './cv-profile';
import { recognizedJobSkills, uniqueMatchableJobs, type MatchableJob } from './cv-matching';
import { SKILL_TAXONOMY, type SkillId } from './skill-taxonomy';

const groups: readonly (readonly SkillId[])[] = [
  ['angular','angularjs','react','vue','typescript','javascript','rxjs','html','css','accessibility','playwright','jest'],
  ['nodejs','nestjs','java','spring','php','python','elixir','go','csharp','cpp','dotnet','rest','graphql','sql','postgresql','mysql','redis'],
  ['docker','kubernetes','aws','azure','gcp','cicd','terraform','git'],
  ['llm','rag','mcp','agent-orchestration','prompt-engineering','model-evaluation','ai-cost-optimization','python','typescript','nodejs'],
];
const exercises: Record<SkillId,string> = {
 angular:'Construye un listado standalone con signals, filtros, loading/error y pruebas de navegación.',
 angularjs:'Migra un componente AngularJS aislado a Angular moderno y comprueba paridad con pruebas.',
 react:'Construye un formulario con estado controlado y prueba validación y errores.',
 vue:'Implementa un listado Vue con composables y estados de carga y error.',
 typescript:'Modela un contrato con unión discriminada y valida casos válidos, inválidos y exhaustividad.',
 javascript:'Implementa un lector asíncrono de datos con cancelación y pruebas de errores.',
 rxjs:'Implementa una búsqueda reactiva con debounce, switchMap y prueba de cancelación.',
 html:'Diseña un formulario semántico con navegación por teclado y etiquetas explícitas.',
 css:'Crea una rejilla responsive que no desborde a 320 px y comprueba foco visible.',
 accessibility:'Audita un formulario con axe y teclado, corrige el foco y añade una regresión.',
 nodejs:'Construye un endpoint HTTP con validación, timeout y pruebas de entradas malformadas.',
 nestjs:'Implementa un módulo con DTO validado, servicio y pruebas HTTP positivas y negativas.',
 python:'Implementa un lector JSON acotado y añade tests de errores y deduplicación.',
 java:'Implementa un servicio de dominio con validación y pruebas unitarias de sus invariantes.',
 spring:'Crea un endpoint Spring con validación, persistencia de prueba y casos negativos.',
 php:'Implementa una API pequeña con validación de parámetros y pruebas HTTP.',
 elixir:'Implementa un GenServer con estado, supervisión y pruebas de mensajes inválidos.',
 go:'Crea una API Go con context cancellation y pruebas de tiempo límite.',
 csharp:'Implementa un servicio C# tipado con pruebas de validación y errores.',
 cpp:'Crea un parser acotado con RAII y pruebas de entradas límite.',
 dotnet:'Crea una API ASP.NET con contrato validado y pruebas de integración.',
 sql:'Diseña consultas de agregación y valida sus resultados y planes de ejecución.',
 postgresql:'Crea una migración con índice y compara EXPLAIN antes y después en datos sintéticos.',
 mysql:'Modela tablas y transacciones e inspecciona el plan de una consulta indexada.',
 redis:'Implementa una caché local de prueba con TTL, invalidación y fallo de conexión simulado.',
 git:'Practica una rama, rebase y resolución de conflicto en un repositorio desechable.',
 docker:'Escribe un Dockerfile reproducible y un Compose local con healthcheck.',
 kubernetes:'Prepara manifiestos locales con probes, límites y rollback en un entorno desechable.',
 aws:'Diseña un despliegue de prueba con mínimo privilegio y simula costes sin crear recursos.',
 azure:'Diseña un entorno de prueba con identidad y presupuesto; valida infraestructura sin desplegar.',
 gcp:'Modela una arquitectura de prueba con IAM mínimo y presupuesto, sin crear recursos.',
 cicd:'Configura una pipeline que falle ante regresión y publique evidencia de tests.',
 terraform:'Define infraestructura de prueba y valida un plan offline, sin aplicar recursos.',
 playwright:'Escribe pruebas E2E de éxito, error y teclado con datos sintéticos.',
 jest:'Prueba un servicio aislado: éxito, excepción, timeout y aserción de llamadas.',
 rest:'Diseña un contrato REST con paginación y validación y prueba respuestas 400/404.',
 graphql:'Define un esquema y resolvers con validación y pruebas de not-found y autorización.',
 llm:'Evalúa salidas JSON simuladas con un conjunto de casos y mide aciertos sin llamadas de pago.',
 rag:'Construye un buscador sobre documentos ficticios y evalúa citas y respuestas sin evidencia.',
 mcp:'Crea una herramienta MCP de solo lectura y prueba schema, límites y denegación de escritura.',
 'agent-orchestration':'Diseña un coordinador offline con cola de tareas, roles y límites; prueba duplicados, fallos y verificación independiente.',
 'prompt-engineering':'Prepara tres prompts con salidas estructuradas y datos ficticios; prueba límites, entradas no confiables y comparación de respuestas simuladas.',
 'model-evaluation':'Crea un conjunto de casos con respuestas esperadas, mide aciertos y regresiones con salidas simuladas y documenta los fallos.',
 'ai-cost-optimization':'Simula tokens de entrada, salida y caché con tarifas ficticias; compara coste por tarea y calidad y prueba un límite de presupuesto sin gasto real.',
};
type Evidence = Pick<MatchableJob,'id'|'source'|'title'|'url'>;
export type CvLearningItem = { id:SkillId; label:string; jobCount:number; frequency:number; state:'confirmed'|'gap'|'unknown'; nearby:boolean; goal:boolean; exercise:string; evidence:Evidence[] };
export type CvLearningResult = { totalJobs:number; withRequirements:number; withRecognizedSkills:number; items:CvLearningItem[]; goalObserved:boolean|null };
/** Same count basis as legacy #6: unique jobs with requirement text, not total postings or occurrences. */
export function cvLearningPlan(jobs:readonly MatchableJob[],profile:CvProfile|null,goal:SkillId|null=null):CvLearningResult|null{
  if(!profile)return null;
  const c=parseCvProfile(profile);
  const sample=uniqueMatchableJobs(jobs);
  const counts=new Map<SkillId,{jobCount:number;evidence:Evidence[]}>();
  let withRequirements=0,withRecognizedSkills=0;
  for(const job of sample){
    const found=recognizedJobSkills(job);if(!found.hasRequirements)continue;
    withRequirements++;if(found.skills.length)withRecognizedSkills++;
    for(const id of found.skills){const entry=counts.get(id)??{jobCount:0,evidence:[]};entry.jobCount++;
      if(entry.evidence.length<3)entry.evidence.push({id:job.id,source:job.source,title:job.title,url:job.url});counts.set(id,entry);}
  }
  const items:CvLearningItem[]=SKILL_TAXONOMY.flatMap(({id,label})=>{
    const entry=counts.get(id);if(!entry)return [];
    const state=c.skills.includes(id)?'confirmed':c.notSkills.includes(id)?'gap':'unknown';
    const nearby=state!=='confirmed'&&groups.some(group=>group.includes(id)&&group.some(skill=>c.skills.includes(skill)));
    return [{id,label,...entry,frequency:entry.jobCount/withRequirements,state,nearby,goal:id===goal,exercise:exercises[id]}];
  });
  const priority={gap:0,unknown:1,confirmed:2};
  items.sort((a,b)=>priority[a.state]-priority[b.state]||Number(b.goal)-Number(a.goal)||b.jobCount-a.jobCount||Number(b.nearby)-Number(a.nearby)||(a.id<b.id?-1:a.id>b.id?1:0));
  return {totalJobs:sample.length,withRequirements,withRecognizedSkills,items,goalObserved:goal===null?null:counts.has(goal)};
}
