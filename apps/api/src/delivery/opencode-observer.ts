import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fsyncSync, mkdirSync, openSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage, type Agent } from 'node:http';
import { join } from 'node:path';
import { z } from 'zod';
import {
  AGENT_SNAPSHOT_MAX_BYTES, agentBindingSchema, agentManifestSchema, agentModelSchema, agentObservedRoleSchema,
  applyAgentSnapshot, restoreAgentSnapshot, checkAgentRegistryRoot, openAgentRegistryRoot, readAgentRegistryFile,
  sanitizeObservedTitle, type AgentRegistry, type AgentSession
} from './agent-registry';
import { OpenCodeInterruptJournal, type InterruptJournalCandidate, type InterruptOutcome } from './opencode-interrupt-journal';
import { autoOpenCodeSessionKey } from './opencode-session-key';
import openCodeContract from './opencode-contract.js';
import { canonicalDeliveryJson } from './snapshots';
import { observeAgentWorkspace } from './agent-workspace';

const isOpenCodeVersion = openCodeContract.isOpenCodeVersion;
const maxDiscoveredSessions = 64;
const openCodeId = z.string().regex(/^ses_[A-Za-z0-9]{1,96}$/);
const localId = (prefix: string) => z.string().regex(new RegExp(`^${prefix}-[A-Z0-9][A-Z0-9_-]{0,62}$`));
const workspaceRoots = z.array(z.string().min(1).max(4096)).max(64).optional();
const explicitSelectionSchema = z.strictObject({
  instanceId: localId('INSTANCE'),
  includeTitle: z.boolean().optional(),
  workspaceRoots,
  sessions: z.array(z.strictObject({
    openCodeSessionId: openCodeId,
    agentId: localId('AGENT'),
    binding: agentBindingSchema.nullable(),
    allowInterrupt: z.boolean().optional()
  })).min(1).max(8)
}).refine(({sessions}) => new Set(sessions.map(s => s.openCodeSessionId)).size === sessions.length);
const autoSelectionSchema = z.strictObject({
  schemaVersion: z.literal(2),
  instanceId: localId('INSTANCE'),
  discovery: z.literal('active'),
  includeTitle: z.boolean().optional(),
  workspaceRoots
});
const selectionSchema = z.union([explicitSelectionSchema, autoSelectionSchema]);
const milliseconds = z.number().int().min(0).max(253402300799999);
const sessionSchema = z.object({
  id: openCodeId,
  parentID: openCodeId.nullable().optional(),
  agent: z.unknown().optional(),
  title: z.unknown().optional(),
  location: z.unknown().optional(),
  time: z.object({created: milliseconds, updated: milliseconds, busy: milliseconds.optional()}),
  model: z.unknown().optional(),
  tokens: z.unknown().optional()
});
const choicesSchema = z.object({providerID:z.string(), id:z.string()});
const workspaceLocation = z.object({directory:z.string()});
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const tokensSchema = z.object({input:count, output:count});
const activeSchema = z.record(z.string(), z.unknown());
const runningSchema = z.object({type:z.literal('running')});
const shellSchema = z.object({
  id:z.string().regex(/^sh_[A-Za-z0-9]{1,96}$/),
  status:z.literal('running'), metadata:z.object({sessionID:openCodeId}), time:z.object({started:milliseconds})
});
const requestSchema = z.strictObject({
  instanceId:localId('INSTANCE'), sessionId:localId('SESSION'), executionRef:localId('REF'),
  revision:z.number().int().min(1).max(Number.MAX_SAFE_INTEGER), confirmed:z.literal(true)
});
const absentMetric = {knownSubtotal:null, knownObservations:0, missingObservations:1};
// These typed failures are only isolated at a selected session read. Auth,
// redirects, unexpected HTTP status, transport and byte limits remain global
// in explicit mode; auto discovery isolates per-session data failures.
class MissingOpenCodeSession extends Error {
  constructor() {super('OpenCode session unavailable');}
}
class MalformedOpenCodeObservation extends Error {
  constructor() {super('Invalid OpenCode session observation');}
}
class OpenCodeRequestError extends Error {
  constructor(readonly reason:'authentication'|'redirect'|'http'|'oversized'|'transport') {
    super(reason==='oversized'?'OpenCode response too large':'OpenCode observation unavailable');
    this.name='OpenCodeRequestError';
  }
}
export class OpenCodeUnsupportedVersionError extends Error {
  readonly reason='unsupported-opencode-version';
  constructor() {super('Unsupported OpenCode version');this.name='OpenCodeUnsupportedVersionError';}
}
export class OpenCodeActiveSessionLimitExceeded extends Error {
  readonly code='active-session-limit';
  constructor() {super('OpenCode active session limit exceeded');this.name='OpenCodeActiveSessionLimitExceeded';}
}
export class OpenCodeSnapshotSizeLimitExceeded extends Error {
  readonly code='snapshot-size-limit';
  constructor(readonly reason:'minimal-payload-exceeds-limit'|'encoded-payload-exceeds-limit') {
    super('OpenCode snapshot too large');this.name='OpenCodeSnapshotSizeLimitExceeded';
  }
}
export class OpenCodeParentConflictError extends Error {
  readonly code='parent-conflict';
  constructor() {super('OpenCode parent relation conflict');this.name='OpenCodeParentConflictError';}
}
export const OPENCODE_SNAPSHOT_BUDGET_BYTES=Math.floor(AGENT_SNAPSHOT_MAX_BYTES*99/100);

async function exchange(port: number, path: string, signal: AbortSignal, authorization: string,
                       method: 'GET'|'POST'|'DELETE' = 'GET', agent?:Agent): Promise<unknown> {
  let response:IncomingMessage;
  try {
    response = await new Promise<IncomingMessage>((resolve, reject) => {
      httpRequest({host:'127.0.0.1', port, path, method, agent:agent??false, signal, headers:{authorization}}, resolve).once('error', reject).end();
    });
  } catch {
    throw new OpenCodeRequestError('transport');
  }
  if (method === 'DELETE' && response.statusCode === 204) {
    response.resume();
    return null;
  }
  if (method === 'GET' && response.statusCode === 404) {
    response.destroy();
    throw new MissingOpenCodeSession();
  }
  if (response.statusCode === 401 || response.statusCode === 403) {
    response.destroy();
    throw new OpenCodeRequestError('authentication');
  }
  if (response.statusCode !== undefined && response.statusCode >= 300 && response.statusCode < 400) {
    response.destroy();
    throw new OpenCodeRequestError('redirect');
  }
  if (response.statusCode !== 200 || !response.headers['content-type']?.startsWith('application/json')) {
    response.destroy();
    throw new OpenCodeRequestError('http');
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of response as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > 256 * 1024) throw new OpenCodeRequestError('oversized');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new MalformedOpenCodeObservation();
  }
}

function connect(port: number, credential: string, agent?:Agent) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid loopback port');
  if (!credential || credential.length > 1024) throw new Error('Invalid OpenCode credentials');
  const authorization = `Basic ${Buffer.from(`opencode:${credential}`).toString('base64')}`;
  return (path:string, method?:'GET'|'POST'|'DELETE') => exchange(port, path, AbortSignal.timeout(8_000), authorization, method, agent);
}

function sessionKey(instanceId:string, openCodeSessionId:string) {
  const digest = createHash('sha256').update(`${instanceId}:${openCodeSessionId}`).digest('hex');
  return `SESSION-${digest.slice(0, 40).toUpperCase()}`;
}
function autoSessionKey(instanceId:string, openCodeSessionId:string) {
  return autoOpenCodeSessionKey(instanceId, openCodeSessionId);
}
function autoAgentKey(instanceId:string, openCodeSessionId:string) {
  const digest = createHash('sha256').update(`di-opencode-auto-agent-v1\0${instanceId}:${openCodeSessionId}`).digest('hex');
  return `AGENT-${digest.slice(0, 40).toUpperCase()}`;
}

async function workloads(read: ReturnType<typeof connect>) {
  const active = z.object({data:activeSchema}).parse(await read('/api/session/active')).data;
  const rows = z.object({data:z.array(z.unknown()).max(1024)}).parse(await read('/api/shell')).data;
  const shells = rows.flatMap(row => {
    const status = z.object({status:z.enum(['running','exited','timeout','killed'])}).parse(row).status;
    if (status !== 'running') return [];
    const parsed = shellSchema.safeParse(row);
    if (!parsed.success) throw new Error('Invalid running shell observation');
    return [parsed.data];
  });
  return {active, shells};
}

async function readSession(read: ReturnType<typeof connect>, id:string) {
  const parsed = z.object({data:sessionSchema}).safeParse(await read(`/api/session/${id}`));
  if (!parsed.success || parsed.data.data.id !== id) throw new MalformedOpenCodeObservation();
  const data = parsed.data.data;
  if (data.parentID === data.id || data.time.created > data.time.updated || data.time.updated > Date.now()) throw new MalformedOpenCodeObservation();
  return data;
}

function runningWork(data:z.infer<typeof sessionSchema>, {active,shells}:Awaited<ReturnType<typeof workloads>>) {
  if (active[data.id] !== undefined) {
    runningSchema.parse(active[data.id]);
    return {running:true, start:data.time.busy, shell:null};
  }
  const own = shells.filter(shell => shell.metadata.sessionID === data.id);
  return {running:own.length > 0, start:own.length === 1 ? own[0].time.started : undefined, shell:own.length === 1 ? own[0].id : null};
}

function evidence(data:z.infer<typeof sessionSchema>, work:ReturnType<typeof runningWork>, now:number) {
  if (work.start === undefined || work.start < data.time.created || work.start > now) return {};
  const digest = createHash('sha256').update(`${data.id}:${work.shell ?? 'turn'}:${work.start}`).digest('hex');
  return {executionStartedAt:new Date(work.start).toISOString(), executionRef:`REF-${digest.slice(0,40).toUpperCase()}`};
}

function sessionUsage(tokens: unknown) {
  if (tokens === undefined || tokens === null) return null;
  const parsed = tokensSchema.safeParse(tokens);
  if (!parsed.success) throw new MalformedOpenCodeObservation();
  const subtotal = parsed.data.input + parsed.data.output;
  if (!Number.isSafeInteger(subtotal)) throw new MalformedOpenCodeObservation();
  return [{
    id:'opencode-input-output',
    tokens:{knownSubtotal:subtotal, knownObservations:1, missingObservations:0},
    estimatedCostUsd:absentMetric, listPriceUsd:absentMetric, balanceChargeUsd:absentMetric,
    allowanceConsumptionUsd:absentMetric
  }];
}

function optionalSnapshot(root: ReturnType<typeof openAgentRegistryRoot>, name: string) {
  try {
    return readAgentRegistryFile(root, name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function registeredSelection(directory:string) {
  const root = openAgentRegistryRoot(directory);
  const selection = selectionSchema.parse(readAgentRegistryFile(root, 'opencode-observer.json'));
  const {sources} = agentManifestSchema.parse(readAgentRegistryFile(root, 'registry.json'));
  const matches = sources.filter(s => s.instanceId === selection.instanceId);
  const [source] = matches;
  if (matches.length !== 1 || source.adapter !== 'opencode' || source.mode !== 'external') {
    throw new Error('Unsupported or unregistered OpenCode source');
  }
  if (!isOpenCodeVersion(source.version)) throw new OpenCodeUnsupportedVersionError();
  const auto = !('sessions' in selection);
  if ((auto && source.retention !== 'live') || (!auto && source.retention === 'live')) {
    throw new Error('Unsupported OpenCode retention mode');
  }
  return {root, selection, source};
}

export function isAuthorizedOpenCodeAutoSource(manifestInput: unknown, selectionInput: unknown, instanceId: string): boolean {
  try {
    const { sources } = agentManifestSchema.parse(manifestInput);
    const selection = selectionSchema.parse(selectionInput);
    if ('sessions' in selection || selection.instanceId !== instanceId) return false;
    const matches = sources.filter(source => source.instanceId === instanceId);
    if (matches.length !== 1) return false;
    const [source] = matches;
    return source.adapter === 'opencode' && source.mode === 'external' && source.retention === 'live' &&
      isOpenCodeVersion(source.version);
  } catch { return false; }
}

// Local grant projection; no provider session ID leaves this boundary. The
// digest binds even omitted options and selection edits to the exact config.
export function readOpenCodeObservationSelection(directory:string) {
  const {selection,source}=registeredSelection(directory);
  const digest=createHash('sha256').update('di-opencode-observer-selection-v1\0').update(canonicalDeliveryJson(selection)).digest('hex');
  if(!('sessions' in selection))return {instanceId:source.instanceId,digest,discovery:'active' as const,rows:null};
  return {instanceId:source.instanceId,digest,discovery:'explicit' as const,
    rows:selection.sessions.map(s=>({sessionId:sessionKey(source.instanceId,s.openCodeSessionId),
      agentId:s.agentId,binding:s.binding}))};
}

const serverInfo = z.object({version:z.string().refine(isOpenCodeVersion),
  pid:z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional()});
type SnapshotDraft = {
  schemaVersion:1; instanceId:string; adapter:string; version:string; observedVersion:string; sequence:number; observedAt:string;
  kind:'snapshot'; sessions:AgentSession[]; discovery?:'active'; history?:AgentSession[];
  coverage?:{selected:number;unavailable:number;omittedSessionIds:string[]};
  parentCoverage?:{candidates:number;observed:number;unavailable:number;omitted:number};
};
type FitEntry = {
  row:AgentSession;
  candidates:Array<{event:AgentSession['events'][number];cost:number}>;
};
function fitSnapshotSize(next:SnapshotDraft):{snapshot:SnapshotDraft;encoded:Buffer} {
  const hasHistory=Array.isArray(next.history)&&next.history.length>0;
  const rest:Record<string,unknown>={...next};
  delete rest.sessions;delete rest.history;
  const current:FitEntry[]=next.sessions.map(row=>{
    const events=[...row.events];
    const last=events[events.length-1]!;
    return {
      row:{...row,events:[last]},
      candidates:events.slice(0,-1).reverse().map(event=>({event,cost:Buffer.byteLength(JSON.stringify(event))+1}))
    };
  });
  const hidden:AgentSession[]=hasHistory?next.history!.map(row=>({...row,events:[...row.events]})):[];
  const encode=(currentRows:AgentSession[],hiddenRows:AgentSession[])=>Buffer.from(JSON.stringify({
    ...rest,sessions:currentRows,...(hasHistory?{history:hiddenRows}:{})
  }));
  let encoded=encode(current.map(entry=>entry.row),hidden);
  if(encoded.length>OPENCODE_SNAPSHOT_BUDGET_BYTES)throw new OpenCodeSnapshotSizeLimitExceeded('minimal-payload-exceeds-limit');
  let remaining=OPENCODE_SNAPSHOT_BUDGET_BYTES-encoded.length;
  let progress=true;
  while(remaining>0&&progress){
    progress=false;
    for(const entry of current){
      const candidate=entry.candidates[0];
      if(candidate&&candidate.cost<=remaining){
        entry.row.events.unshift(candidate.event);
        entry.candidates.shift();
        remaining-=candidate.cost;
        progress=true;
      }
    }
  }
  const snapshot:SnapshotDraft={
    schemaVersion:next.schemaVersion,instanceId:next.instanceId,adapter:next.adapter,version:next.version,
    observedVersion:next.observedVersion,sequence:next.sequence,observedAt:next.observedAt,kind:next.kind,
    sessions:current.map(entry=>entry.row),
    ...(next.discovery?{discovery:next.discovery}:{}),
    ...(hasHistory?{history:hidden}:{}),
    ...(next.coverage?{coverage:next.coverage}:{}),
    ...(next.parentCoverage?{parentCoverage:next.parentCoverage}:{})
  };
  encoded=encode(snapshot.sessions,snapshot.history??[]);
  if(encoded.length>OPENCODE_SNAPSHOT_BUDGET_BYTES)throw new OpenCodeSnapshotSizeLimitExceeded('encoded-payload-exceeds-limit');
  return {snapshot,encoded};
}

export async function observeOpenCode(directory: string, port: number, credential: string, agent?:Agent): Promise<number> {
  const {root, selection, source} = registeredSelection(directory);
  const explicit = 'sessions' in selection ? selection.sessions : null;
  const includeTitle = selection.includeTitle === true;
  const allowedRoots = new Set(selection.workspaceRoots);
  const name = `${source.instanceId}.json`;
  const lock = join(directory, `${source.instanceId}.lock`);
  mkdirSync(lock, {mode:0o700});
  try {
    const saved = optionalSnapshot(root, name);
    const previous = saved === undefined ? undefined : restoreAgentSnapshot(saved, new Date());
    if (previous && (previous.last.instanceId !== source.instanceId || previous.last.adapter !== source.adapter ||
        !isOpenCodeVersion(previous.last.version))) {
      throw new Error('OpenCode snapshot source mismatch');
    }
    const read = connect(port, credential, agent);
    const info = serverInfo.parse(await read('/api/info'));
    const observedVersion = info.version;
    const current = await workloads(read);
    const opaqueSessionId = (openCodeSessionId:string) =>
      explicit === null ? autoSessionKey(source.instanceId, openCodeSessionId) : sessionKey(source.instanceId, openCodeSessionId);
    type Target = {openCodeSessionId:string;sessionId:string;agentId:string;binding:AgentSession['binding'];unavailable:boolean;parentOnly:boolean};
    let targets:Target[];
    const ids = new Set<string>();
    if (explicit === null) {
      const invalidActive = new Set<string>();
      for (const key of Object.keys(current.active)) {
        if (!openCodeId.safeParse(key).success) throw new MalformedOpenCodeObservation();
        ids.add(key);
        if (!runningSchema.safeParse(current.active[key]).success) invalidActive.add(key);
      }
      for (const shell of current.shells) ids.add(shell.metadata.sessionID);
      if (ids.size > maxDiscoveredSessions) throw new OpenCodeActiveSessionLimitExceeded();
      targets = [...ids].sort().map(id => ({openCodeSessionId:id,
        sessionId:autoSessionKey(source.instanceId,id),agentId:autoAgentKey(source.instanceId,id),
        binding:null,unavailable:invalidActive.has(id),parentOnly:false}));
    } else {
      // A selected session may disappear entirely, but a malformed global active
      // entry for it is still a workload failure. Do not mask it with omission.
      for (const selected of explicit) {
        const active = current.active[selected.openCodeSessionId];
        if (active !== undefined) runningSchema.parse(active);
      }
      targets = explicit.map(selected => ({openCodeSessionId:selected.openCodeSessionId,
        sessionId:sessionKey(source.instanceId,selected.openCodeSessionId),
        agentId:selected.agentId,binding:selected.binding,unavailable:false,parentOnly:false}));
    }
    const activeTargets = targets;
    const readTargets = async (pending:Target[]) => {
      const settled = await Promise.allSettled(pending.map(async selected => {
        if (selected.unavailable) return null;
        try {
          const data = await readSession(read, selected.openCodeSessionId);
          return {selected, data, work:runningWork(data,current)};
        } catch (error) {
          if (error instanceof MissingOpenCodeSession || error instanceof MalformedOpenCodeObservation) return null;
          if (explicit === null) {
            if (error instanceof OpenCodeRequestError && (error.reason==='authentication'||error.reason==='redirect')) throw error;
            return null;
          }
          throw error;
        }
      }));
      // Wait for every read while holding the lock. A global failure in any
      // result aborts the poll, even if a sibling happened to be healthy.
      const found:Array<{selected:Target;data:z.infer<typeof sessionSchema>;work:ReturnType<typeof runningWork>}> = [];
      const failed = new Set<string>();
      settled.forEach((result, index) => {
        if (result.status === 'rejected') throw result.reason;
        if (result.value) found.push(result.value);
        else failed.add(pending[index].sessionId);
      });
      return {found, failed};
    };
    const activeRead = await readTargets(activeTargets);
    let observations = activeRead.found;
    const unavailable = new Set(activeRead.failed);
    const conflicted = new Set<string>();
    for (const {selected, data} of observations) {
      const old = previous?.sessions.get(selected.sessionId) ?? previous?.history.get(selected.sessionId);
      const observedParent = data.parentID ? opaqueSessionId(data.parentID) : undefined;
      if (observedParent !== undefined && old?.parentSessionId !== undefined && observedParent !== old.parentSessionId)
        conflicted.add(selected.sessionId);
    }
    // Every active target conflicting keeps the typed fail-closed outcome and
    // the last valid snapshot; otherwise the conflict is isolated per session.
    if (activeTargets.length && conflicted.size === activeTargets.length) throw new OpenCodeParentConflictError();
    for (const id of conflicted) unavailable.add(id);
    observations = observations.filter(({selected}) => !conflicted.has(selected.sessionId));
    let parentCoverage:{candidates:number;observed:number;unavailable:number;omitted:number}|undefined;
    if (explicit === null) {
      const parents = new Set<string>();
      for (const {data} of observations) if (data.parentID && !ids.has(data.parentID)) parents.add(data.parentID);
      const candidates = [...parents].sort();
      if (candidates.length) {
        const slots = Math.max(0, maxDiscoveredSessions - activeTargets.length);
        const attempted = candidates.slice(0, slots);
        const parentTargets:Target[] = attempted.map(id => ({openCodeSessionId:id,
          sessionId:opaqueSessionId(id),agentId:autoAgentKey(source.instanceId,id),binding:null,unavailable:false,parentOnly:true}));
        const parentRead = await readTargets(parentTargets);
        observations.push(...parentRead.found);
        parentCoverage = {candidates:candidates.length,observed:parentRead.found.length,
          unavailable:parentRead.failed.size,omitted:candidates.length-attempted.length};
      }
      observations.sort((left, right) => left.selected.openCodeSessionId.localeCompare(right.selected.openCodeSessionId));
    }

    const now = new Date();
    const at = now.toISOString();
    const sessions:AgentSession[] = observations.map(({selected, data, work}):AgentSession => {
      const sessionId = selected.sessionId;
      const old = previous?.sessions.get(sessionId) ?? previous?.history.get(sessionId);
      const state:'active'|'idle' = work.running ? 'active' : 'idle';
      const revision = (old?.revision ?? 0) + 1;
      const choice = choicesSchema.safeParse(data.model);
      let model: string | null = null;
      if (!selected.parentOnly && data.model !== undefined && data.model !== null) {
        if (!choice.success) throw new MalformedOpenCodeObservation();
        const parsedModel = agentModelSchema.safeParse(`${choice.data.providerID}/${choice.data.id}`);
        if (!parsedModel.success) throw new MalformedOpenCodeObservation();
        model = parsedModel.data;
      }
      const kind:'registered'|'heartbeat'|'state-changed' = !old ? 'registered' : old.state === state ? 'heartbeat' : 'state-changed';
      const event = {revision, at, state, referenceId:null, kind};
      // A parent-only row only contributes the immediate link needed by an
      // active child; its own parentID is neither followed nor revalidated.
      const observedParent = !selected.parentOnly && data.parentID ? opaqueSessionId(data.parentID) : undefined;
      if (!selected.parentOnly && observedParent !== undefined && old?.parentSessionId !== undefined && observedParent !== old.parentSessionId)
        throw new OpenCodeParentConflictError();
      // A previously observed parent relation is an immutable fact; an omitted
      // field keeps it instead of invalidating the whole registry snapshot.
      // Inactive linked parents never add a further ancestor or expose their
      // model/consumption; only immediate parents of active sessions are read.
      const parentSessionId = selected.parentOnly ? old?.parentSessionId : observedParent ?? old?.parentSessionId;
      const observedRole = agentObservedRoleSchema.safeParse(data.agent);
      const observedTitle = includeTitle ? sanitizeObservedTitle(data.title) : undefined;
      const location = workspaceLocation.safeParse(data.location);
      const observedWorkspace = location.success ? observeAgentWorkspace(location.data.directory, allowedRoots) : undefined;
      return {
        sessionId, agentId:selected.agentId, binding:selected.binding, model, observedVersion,
        ...(observedRole.success ? {observedRole:observedRole.data} : {}),
        ...(observedTitle ? {observedTitle} : {}),
        ...(observedWorkspace ? {observedWorkspace} : {}),
        ...(parentSessionId ? {parentSessionId} : {}),
        ...evidence(data, work, now.getTime()),
        startedAt:new Date(data.time.created).toISOString(), lastActivityAt:new Date(data.time.updated).toISOString(),
        heartbeatAt:at, state, revision, usage:selected.parentOnly ? null : sessionUsage(data.tokens),
        declaredCapabilities:['observe'], probedCapabilities:['observe'],
        events:[...(old?.events.slice(-31) ?? []), event]
      };
    });
    // The logical omission is explicit, rather than physically discarding the
    // row: a later observer/API restart must still have its last revision and
    // history. A never-observed failed session has no row to retain.
    const retained = [...unavailable].flatMap(id => {
      const prior = previous?.sessions.get(id) ?? previous?.history.get(id);
      return prior ? [prior] : [];
    });
    const explicitHistory = previous
      ? (previous.last.discovery === 'active' ? previous.history : previous.sessions)
      : new Map();
    const explicitHistoryRows = [...explicitHistory.values()]
      .sort((a, b) => a.sessionId.localeCompare(b.sessionId));
    const nextDraft:SnapshotDraft = {
      schemaVersion:1, instanceId:source.instanceId, adapter:source.adapter, version:source.version,
      observedVersion,
      sequence:(previous?.last.sequence ?? 0) + 1, observedAt:at, kind:'snapshot',
      sessions:[...sessions,...retained],
      ...(explicit===null ? {
        discovery:'active',
        ...(explicitHistory.size ? { history: explicitHistoryRows } : {}),
        ...(parentCoverage ? {parentCoverage} : {})
      } : {}),
      ...(unavailable.size ? {coverage:{selected:activeTargets.length,unavailable:unavailable.size,
        omittedSessionIds:retained.map(s=>s.sessionId)}} : {})
    };
    const {snapshot:next,encoded}=fitSnapshotSize(nextDraft);
    applyAgentSnapshot(source, previous, next, now);
    checkAgentRegistryRoot(root);
    const temporary = join(directory, `.${randomUUID()}.tmp`);
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      try {
        writeFileSync(fd, encoded);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, join(directory, name));
      const directoryFd=openSync(directory,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
      try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
      checkAgentRegistryRoot(root);
    } finally {
      rmSync(temporary, {force:true});
    }
    // Publish explicit unavailable coverage (and any old evidence) first, then
    // tell the CLI the poll observed no sessions. An auto poll with no active
    // sessions is a successful empty observation, not an unavailable source.
    if (!sessions.length && activeTargets.length) throw new Error('OpenCode observation unavailable');
    return sessions.length;
  } finally {
    rmdirSync(lock);
  }
}

type ObservedSession = ReturnType<AgentRegistry['snapshot']>['sessions'][number];

export class OpenCodeInterrupt {
  private readonly journal:OpenCodeInterruptJournal|undefined;
  private pending = false;

  constructor(private readonly directory:string|undefined, private readonly port:number, private readonly credential:string|undefined) {
    if (directory && credential && credential.length<=1024 && Number.isInteger(port) && port>=1 && port<=65535) {
      // Explicit operator initialization only; a missing/unsafe journal leaves
      // the pre-existing opt-in route disabled until local setup and restart.
      try { this.journal=new OpenCodeInterruptJournal(directory); } catch { /* Fail closed. */ }
    }
  }
  get enabled() { return this.journal!==undefined; }

  private targets(rows:ObservedSession[]) {
    if (!this.directory || !this.journal) return [];
    const {source, selection} = registeredSelection(this.directory);
    if (!('sessions' in selection)) return [];
    const journal=this.journal;
    return selection.sessions.flatMap(selected => {
      if (!selected.allowInterrupt) return [];
      const sessionId = sessionKey(source.instanceId, selected.openCodeSessionId);
      const row = rows.find(row => row.mode==='external' && row.instanceId===source.instanceId && row.sessionId===sessionId &&
        row.adapter===source.adapter && row.adapterVersion===source.version && row.agentId===selected.agentId &&
        canonicalDeliveryJson(row.binding)===canonicalDeliveryJson(selected.binding));
      if (!row || row.effectiveState!=='active' || !row.executionRef || !row.executionStartedAt) return [];
      const age=Date.now()-Date.parse(row.heartbeatAt);
      if (age<0 || age>30_000) return [];
      const candidate:InterruptJournalCandidate={instanceId:row.instanceId,sessionId:row.sessionId,executionRef:row.executionRef,
        executionStartedAt:row.executionStartedAt,revision:row.revision};
      return journal.canReserve(candidate)?[{row,id:selected.openCodeSessionId,candidate}]:[];
    });
  }

  available(rows:ObservedSession[]) {
    if (this.pending) return [];
    try { return this.targets(rows).map(({row}) => `${row.instanceId}:${row.sessionId}`); }
    catch { return []; }
  }

  async interrupt(value:unknown, registry:AgentRegistry) {
    const request = requestSchema.parse(value);
    const journal=this.journal;
    if (!this.credential || !journal || this.pending) throw new Error('Interruption unavailable');
    const resolveTarget=()=>this.targets(registry.snapshot().sessions).find(({candidate})=>candidate.instanceId===request.instanceId &&
      candidate.sessionId===request.sessionId && candidate.executionRef===request.executionRef && candidate.revision===request.revision);
    const target=resolveTarget();
    if (!target) throw new Error('Interruption target unavailable');
    this.pending = true;
    try {
      const transport = connect(this.port, this.credential);
      const info = serverInfo.parse(await transport('/api/info'));
      if (target.row.observedVersion === undefined || info.version !== target.row.observedVersion) {
        throw new Error('OpenCode version changed');
      }
      const data = await readSession(transport,target.id);
      const live = runningWork(data,await workloads(transport));
      const observed=evidence(data,live,Date.now());
      if (observed.executionRef!==target.candidate.executionRef || observed.executionStartedAt!==target.candidate.executionStartedAt)
        throw new Error('Execution changed');
      // Re-read selection, exact revision and effective observation after the
      // live HTTP preflight. There is no await between this check, durable
      // reservation, and initiating the sole mutating request. OpenCode itself
      // does not expose a native CAS for a turn, so this is not atomic there.
      const current=resolveTarget();
      if (!current || current.id!==target.id || canonicalDeliveryJson(current.candidate)!==canonicalDeliveryJson(target.candidate))
        throw new Error('Interruption target changed');
      const reservation=journal.reserve({...current.candidate,scope:live.shell?'shell':'turn'});
      let outcome:InterruptOutcome='unconfirmed';
      try {
        if (live.shell) {
          await transport(`/api/shell/${live.shell}`, 'DELETE');
        } else {
          const result = z.object({interrupted:z.boolean()}).parse(await transport(`/api/session/${target.id}/interrupt`, 'POST'));
          if (!result.interrupted) outcome='not-interrupted';
        }
        if (outcome!=='not-interrupted') {
          const remaining = await workloads(transport);
          const stillRunning = live.shell ? remaining.shells.some(shell => shell.id===live.shell) :
            remaining.active[target.id]!==undefined;
          // Narrow acknowledgment + no longer observed scoped workload, never
          // a proof of process-tree termination or a registry state mutation.
          outcome=stillRunning?'unconfirmed':'interrupted';
        }
      } catch { /* Lost response or post-check: preserve uncertainty. */ }
      try { journal.complete(reservation,outcome); }
      catch { return {status:'unconfirmed'}; } // Persisted reservation is never redispatched.
      return {status:outcome};
    } finally { this.pending=false; }
  }
}
