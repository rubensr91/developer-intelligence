import { createHash } from 'node:crypto';
import { z } from 'zod';

// Read-only projection, not a sensor or controller. The input is the validated
// registry snapshot, projected again through a small bounded metadata schema.
const id = (prefix:string) => z.string().regex(new RegExp(`^${prefix}-[A-Z0-9][A-Z0-9_-]{0,62}$`));
const utc = z.string().refine(value => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
const revision = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const mode = z.enum(['external','fixture']);
const rawState = z.enum(['active','idle','waiting-for-human','paused','stop-requested','stopped','failed','unknown']);
const effectiveState = z.enum([...rawState.options,'stale']);
const source = z.object({instanceId:id('INSTANCE'),mode,status:z.enum(['observed','stale','unknown']),observedAt:utc.nullable()});
const question = z.object({id:id('QUESTION'),revision,kind:z.enum(['ordinary','permission']),createdAt:utc,expiresAt:utc,
  state:z.enum(['pending','answered','denied','unknown'])});
const event = z.object({revision,at:utc,state:rawState,kind:z.enum(['registered','heartbeat','state-changed','milestone','evidence'])});
const session = z.object({instanceId:id('INSTANCE'),sessionId:id('SESSION'),agentId:id('AGENT'),mode,revision,
  state:rawState,effectiveState,startedAt:utc,heartbeatAt:utc,readOnly:z.literal(true),
  binding:z.object({taskId:id('TASK'),runId:id('RUN'),attempt:revision}).nullable(),
  questions:z.array(question).max(8).optional(),events:z.array(event).min(1).max(32)});
const registryStatus = z.enum(['ok','partial','unavailable','not-configured']);
const snapshotSchema = z.object({schemaVersion:z.literal(1),checkedAt:utc,readOnly:z.literal(true),status:registryStatus,
  sources:z.array(source).max(16),sessions:z.array(session).max(16*64)});
type Snapshot = z.infer<typeof snapshotSchema>;
type Source = z.infer<typeof source>;
type Session = z.infer<typeof session>;
type Mode = z.infer<typeof mode>;
type Question = z.infer<typeof question>;
const sessionKey = (row:Session) => `${row.instanceId}:${row.sessionId}`;
export const ATTENTION_MAX_ALERTS = 64;
export const ATTENTION_MAX_RESOLUTIONS = 64;

// Key deliberately excludes heartbeat, revision, timestamps, severity and
// changing display state. A reopened question or gap keeps its prior key.
const key = (kind:string, rowMode:Mode, instanceId:string, sessionId:string|null = null, questionId:string|null = null) =>
  'alert-'+createHash('sha256').update(JSON.stringify([kind,rowMode,instanceId,sessionId,questionId])).digest('hex');

type AlertKind = 'question'|'human-wait'|'source-gap'|'session-gap'|'terminal-failure';
type AlertState = 'pending'|'expired'|'unknown'|'stale'|'waiting'|'reported-failure';
type Priority = 'high'|'normal';
type Alert = {
  id:string; kind:AlertKind; state:AlertState; priority:Priority; mode:Mode; instanceId:string; sessionId:string|null;
  agentId:string|null; taskId:string|null; questionId:string|null; questionKind:Question['kind']|null;
  revision:number|null; evidenceAt:string|null; expiresAt:string|null;
  // Historical last evidence does not establish a current connection or work.
  evidence:'observed'|'last-reported'|'unavailable';
};
type Resolution = {id:string;mode:Mode;instanceId:string;sessionId:string;questionId:string;state:'answered'|'denied';revision:number};

function consistent(data:Snapshot):boolean {
  const sources = new Map(data.sources.map(s=>[s.instanceId,s]));
  if (sources.size !== data.sources.length || new Set(data.sessions.map(sessionKey)).size !== data.sessions.length) return false;
  if (data.sources.some(s=>s.observedAt !== null && s.observedAt > data.checkedAt || s.status !== 'unknown' && s.observedAt === null)) return false;
  if (data.status==='not-configured' && (data.sources.length || data.sessions.length)) return false;
  const countBySource = new Map<string,number>();
  for (const row of data.sessions) {
    const count = (countBySource.get(row.instanceId)??0)+1;
    if (count>64) return false;
    countBySource.set(row.instanceId,count);
    const origin = sources.get(row.instanceId);
    if (!origin || origin.mode !== row.mode || origin.observedAt===null || row.heartbeatAt > origin.observedAt ||
      row.heartbeatAt > data.checkedAt || row.startedAt > row.heartbeatAt) return false;
    if (row.events.some((e,i)=>e.at<row.startedAt || e.at>row.heartbeatAt || i>0 &&
      (e.revision!==row.events[i-1].revision+1 || e.at<row.events[i-1].at))) return false;
    const last = row.events.at(-1)!;
    if (last.revision!==row.revision || last.state!==row.state) return false;
    const terminal = row.state==='failed' || row.state==='stopped';
    if (terminal && row.effectiveState!==row.state || !terminal && row.effectiveState!==row.state &&
      row.effectiveState!=='stale' && row.effectiveState!=='unknown') return false;
    if (!terminal && origin.status==='unknown' && row.effectiveState!=='unknown' ||
      !terminal && origin.status==='stale' && row.effectiveState!=='stale') return false;
    const questions = row.questions ?? [];
    if (questions.length && !row.binding || new Set(questions.map(q=>q.id)).size!==questions.length ||
      questions.some(q=>q.createdAt>row.heartbeatAt || q.expiresAt<=q.createdAt ||
        Date.parse(q.expiresAt)-Date.parse(q.createdAt)>3_600_000)) return false;
  }
  return true;
}
function forSession(row:Session, kind:AlertKind, state:AlertState, fields:Partial<Pick<Alert,'priority'|'evidence'|'evidenceAt'|'questionId'|'questionKind'|'revision'|'expiresAt'>> = {}):Alert {
  return {id:key(kind,row.mode,row.instanceId,row.sessionId,fields.questionId),kind,state,priority:'normal',mode:row.mode,
    instanceId:row.instanceId,sessionId:row.sessionId,agentId:row.agentId,taskId:row.binding?.taskId??null,
    questionId:null,questionKind:null,revision:row.revision,evidenceAt:row.events.at(-1)!.at,expiresAt:null,
    evidence:'observed',...fields};
}
function forSource(row:Source):Alert {
  return {id:key('source-gap',row.mode,row.instanceId),kind:'source-gap',state:row.status==='stale'?'stale':'unknown',priority:'high',
    mode:row.mode,instanceId:row.instanceId,sessionId:null,agentId:null,taskId:null,questionId:null,questionKind:null,revision:null,
    evidenceAt:row.observedAt,expiresAt:null,evidence:row.observedAt?'last-reported':'unavailable'};
}
function orderMode(a:{mode:Mode},b:{mode:Mode}) { return a.mode===b.mode?0:a.mode==='external'?-1:1; }
function orderId(a:{id:string},b:{id:string}) { return a.id<b.id?-1:a.id>b.id?1:0; }
function orderAlert(a:Alert,b:Alert) { return orderMode(a,b) || (a.priority===b.priority?0:a.priority==='high'?-1:1) || orderId(a,b); }
function counts<T extends {mode:Mode}>(rows:readonly T[],visible:readonly T[]) {
  return Object.fromEntries((['external','fixture'] as const).map(mode=>{
    const total = rows.filter(r=>r.mode===mode).length;
    const count = visible.filter(r=>r.mode===mode).length;
    return [mode,{total,visible:count,omitted:total-count}];
  })) as Record<Mode,{total:number;visible:number;omitted:number}>;
}
function result(data:Snapshot|null, alerts:Alert[], resolved:Resolution[]) {
  const visible = alerts.sort(orderAlert).slice(0,ATTENTION_MAX_ALERTS);
  const resolutions = resolved.sort((a,b)=>orderMode(a,b)||orderId(a,b)).slice(0,ATTENTION_MAX_RESOLUTIONS);
  return {schemaVersion:1 as const, readOnly:true as const, executionAuthorized:false as const,
    status:data?'projected' as const:'unavailable' as const, registryStatus:data?.status??'unavailable', checkedAt:data?.checkedAt??null,
    alerts:visible, resolutions, coverage:{alerts:counts(alerts,visible),resolutions:counts(resolved,resolutions)}};
}

export function projectAgentAttention(value:unknown) {
  const parsed = snapshotSchema.safeParse(value);
  if (!parsed.success || !consistent(parsed.data)) return result(null,[],[]);
  const data = parsed.data;
  const bySource = new Map(data.sources.map(row=>[row.instanceId,row]));
  const alerts:Alert[] = [], resolutions:Resolution[] = [];
  for (const row of data.sources) if (row.status!=='observed') alerts.push(forSource(row));
  for (const row of data.sessions) {
    const origin = bySource.get(row.instanceId)!;
    // Historical terminal state is explicit evidence even after observation is
    // lost. It is not inferred from absence, wait or a failed connection.
    if (row.state==='failed' && row.effectiveState==='failed') {
      alerts.push(forSession(row,'terminal-failure','reported-failure',{priority:'high',evidence:'last-reported'}));
    }
    if (origin.status!=='observed') continue; // One source gap, not N duplicates.
    if (row.effectiveState==='unknown' || row.effectiveState==='stale') {
      alerts.push(forSession(row,'session-gap',row.effectiveState,{priority:'high',evidence:'last-reported'}));
      continue;
    }
    // Terminal sessions cannot have a current question needing an action.
    // An explicitly recorded answer/denial remains evidence of resolution.
    const terminal = row.state==='stopped'||row.state==='failed';
    let unresolvedQuestion = false;
    for (const q of row.questions??[]) {
      if (q.state==='answered' || q.state==='denied') {
        resolutions.push({id:key('question',row.mode,row.instanceId,row.sessionId,q.id),mode:row.mode,instanceId:row.instanceId,
          sessionId:row.sessionId,questionId:q.id,state:q.state,revision:q.revision});
        continue;
      }
      if (terminal) continue;
      unresolvedQuestion = true;
      const state = q.state==='unknown'?'unknown':data.checkedAt>=q.expiresAt?'expired':'pending';
      alerts.push(forSession(row,'question',state,{priority:q.kind==='permission'||state!=='pending'?'high':'normal',
        questionId:q.id,questionKind:q.kind,revision:q.revision,evidenceAt:q.createdAt,expiresAt:q.expiresAt}));
    }
    if (row.effectiveState==='waiting-for-human' && !unresolvedQuestion) alerts.push(forSession(row,'human-wait','waiting'));
  }
  return result(data,alerts,resolutions);
}
