import 'reflect-metadata';
import { BadRequestException, Controller, DynamicModule, Get, Header, Inject, Injectable, Module, Req, UseGuards, type CanActivate, type ExecutionContext } from '@nestjs/common';
import type { IncomingMessage } from 'node:http';
import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { ApiSecurityGuard, securityConfig } from '../security';
import {
  emptyTaskUsageLinkInventoryView, readTaskUsageLinkInventory,
} from '../delivery/task-usage-link-inventory';
import type { MetricsAdapterV1, MetricsImportV1, ObservedMetricV1, TaskMetricsV1, UsageStreamV1 } from './contract';
import { opencodeMetricsAdapter } from './opencode';
import {
  projectTaskLinkDeclaration, taskUsageLinkDeclarationsSummary,
} from './task-usage-link-projection';

const READER=Symbol('task-usage-reader');
const GUARD=Symbol('task-usage-guard');
const MAX_TASKS=100;
const CACHE_MS=60_000;

@Injectable()
class TaskUsageGuard implements CanActivate {
  constructor(@Inject(GUARD) private readonly delegate:ApiSecurityGuard){}
  canActivate(ctx:ExecutionContext){return this.delegate.canActivate(ctx);}
}

function metric(m:ObservedMetricV1) {
  return {knownSubtotal:m.knownSubtotal,observedValue:m.observedValue,knownObservations:m.knownObservations,missingObservations:m.missingObservations};
}
function stream(s:UsageStreamV1) {
  // No model labels, raw adapter fields, or cross-stream sums are exported.
  return {id:s.id,observations:s.observations,tokens:{
    uncachedInput:metric(s.tokens.uncachedInput),outputIncludingReasoning:metric(s.tokens.outputIncludingReasoning),
    reasoningIncludedInOutput:metric(s.tokens.reasoningIncludedInOutput),cacheRead:metric(s.tokens.cacheRead),
    cacheWrite:metric(s.tokens.cacheWrite),totalExcludingDoubleCount:metric(s.tokens.totalExcludingDoubleCount),
  },money:{currency:'USD' as const,estimatedCost:metric(s.money.estimatedCost),listPrice:metric(s.money.listPrice),
    balanceCharge:metric(s.money.balanceCharge),allowanceConsumption:metric(s.money.allowanceConsumption)}};
}
function task(t:TaskMetricsV1) {
  return {taskId:t.taskId,startedAt:t.startedAt,finishedAt:t.finishedAt,durationMs:t.durationMs,outcome:t.outcome,
    usageCoverage:t.usageCoverage,binding:'unlinked-task' as const,streams:t.streams.map(stream)};
}
function recent(t:TaskMetricsV1) {return t.finishedAt && (!t.startedAt||t.finishedAt>t.startedAt)?t.finishedAt:t.startedAt??'';}
function project(report:MetricsImportV1){
  const totalTasks=report.tasks.length;
  const tasks=[...report.tasks].sort((a,b)=>recent(b).localeCompare(recent(a))||a.taskId.localeCompare(b.taskId))
    .slice(0,MAX_TASKS).map(task);
  return {adapter:{id:report.adapter.id,version:report.adapter.version},coverage:report.coverage,
    omittedEvents:report.omittedEvents,totalTasks,returnedTasks:tasks.length,omittedTasks:totalTasks-tasks.length,tasks};
}
type Projection=ReturnType<typeof project>;
function inside(parent:string,child:string) {
  const r=relative(parent,child);
  return r===''||(!isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+sep));
}
function checkDirectory(dir:string,root:string){
  const canonicalRoot=realpathSync(root);
  if(!isAbsolute(dir)||resolve(dir)!==dir||inside(canonicalRoot,dir)||inside(dir,canonicalRoot))throw Error('Invalid local metrics directory');
  // The adapter additionally checks canonicality, ownership, private modes,
  // entry count, schema and regular-file reads; it never receives query data.
}

const common={schemaVersion:1,readOnly:true,executionAuthorized:false,attribution:'source-task-only',
  crossStreamTotal:null,ledgerEnforced:false,sourceFreshness:'not-observed'} as const;

export function createTaskUsageReader(env:NodeJS.ProcessEnv,root:string,clock=()=>new Date(),adapter:MetricsAdapterV1<string>=opencodeMetricsAdapter){
  const config=securityConfig(env);
  const remote=config.mode==='single-user'&&config.origin!==null;
  const authenticated=config.mode==='single-user'&&config.origin===null;
  const directory=env.DI_TASK_METRICS_DIR;
  const linkDirectory=authenticated?env.DI_TASK_USAGE_LINK_DIR:undefined;
  let cache:{at:string;millis:number;projection:Projection|null}|undefined;
  return {snapshot(){
    const now=clock(),checkedAt=now.toISOString();
    const link=remote?emptyTaskUsageLinkInventoryView('remote-disabled')
      :readTaskUsageLinkInventory(linkDirectory,root,checkedAt);
    const linkDeclarations=taskUsageLinkDeclarationsSummary(link);
    if(remote)return {...common,linkDeclarations,checkedAt,status:'remote-disabled',readAt:null,cached:false,snapshot:null} as const;
    if(directory===undefined)return {...common,linkDeclarations,checkedAt,status:'not-configured',readAt:null,cached:false,snapshot:null} as const;
    const cached=cache!==undefined&&now.getTime()-cache.millis<CACHE_MS;
    // Cache failures too; clock rollback must not allow repeated sync import.
    if(!cached){
      let projection:Projection|null=null;
      try{checkDirectory(directory,root);projection=project(adapter.import(directory));}catch{/* No source paths/errors or prior data on failure. */}
      cache={at:checkedAt,millis:now.getTime(),projection};
    }
    const current=cache!;
    if(!current.projection)return {...common,linkDeclarations,checkedAt,status:'unavailable',readAt:current.at,cached,snapshot:null} as const;
    const snapshot=structuredClone(current.projection);
    const tasks=snapshot.tasks.map(row=>({...row,declaration:projectTaskLinkDeclaration(link,snapshot.adapter,row.taskId)}));
    return {...common,linkDeclarations,checkedAt,status:'ok',readAt:current.at,cached,snapshot:{...snapshot,tasks}} as const;
  }};
}
type Reader=ReturnType<typeof createTaskUsageReader>;

const MAX_METRIC_TASKS = 8;
/** Compact local summary of the same already-admitted reader snapshot.
 * No extra import or full task/agent totals; native and Go may overlap. */
export function taskUsageSummary(view:ReturnType<Reader['snapshot']>){
  const base={schemaVersion:1,readOnly:true,executionAuthorized:false,attribution:'source-task-only',crossStreamTotal:null,sourceFreshness:'not-observed',coverage:'partial',checkedAt:view.checkedAt,readAt:view.readAt,cached:view.cached} as const;
  if(view.status!=='ok'||view.snapshot===null)return {...base,status:view.status,snapshot:null};
  const source=view.snapshot;
  const tasks=source.tasks.slice(0,MAX_METRIC_TASKS).map(t=>{
    const supported=t.streams.filter(s=>s.id==='native'||s.id==='go').slice(0,2);
    return {taskId:t.taskId,startedAt:t.startedAt,finishedAt:t.finishedAt,durationMs:t.durationMs,outcome:t.outcome,usageCoverage:t.usageCoverage,
      omittedStreams:t.streams.length-supported.length,streams:supported.map(s=>({id:s.id,observations:s.observations,tokens:s.tokens.totalExcludingDoubleCount,money:s.money}))};
  });
  return {...base,status:'ok' as const,snapshot:{totalTasks:source.totalTasks,omittedTasks:source.totalTasks-tasks.length,omittedEvents:source.omittedEvents,tasks}};
}

@Controller('api/agents')
@UseGuards(TaskUsageGuard)
class TaskUsageController {
  constructor(@Inject(READER) private readonly reader:Reader){}
  @Get('task-usage')
  @Header('Cache-Control','no-store')
  usage(@Req() req:IncomingMessage){
    if(req.url?.includes('?'))throw new BadRequestException('Query parameters not supported');
    return this.reader.snapshot();
  }
  @Get('task-usage-summary')
  @Header('Cache-Control','no-store')
  summary(@Req() req:IncomingMessage){
    if(req.url?.includes('?'))throw new BadRequestException('Query parameters not supported');
    return taskUsageSummary(this.reader.snapshot());
  }
}

@Module({})
export class TaskUsageModule {
  static register(env:NodeJS.ProcessEnv=process.env,root=resolve(__dirname,'../../../..'),clock=()=>new Date()):DynamicModule{
    return {module:TaskUsageModule,controllers:[TaskUsageController],providers:[
      {provide:READER,useValue:createTaskUsageReader(env,root,clock)},
      {provide:GUARD,useValue:new ApiSecurityGuard(securityConfig(env))},TaskUsageGuard
    ]};
  }
}
