import { AgentRegistry, agentManifestSchema, openAgentRegistryRoot, readAgentRegistryFile } from '../delivery/agent-registry';

export function openAgentRegistryGrant(directory:string) {
  const root=openAgentRegistryRoot(directory);
  const manifest=agentManifestSchema.parse(readAgentRegistryFile(root,'registry.json'));
  if(new Set(manifest.sources.map(source=>source.instanceId)).size!==manifest.sources.length) {
    throw new Error('Invalid local agent registry grant');
  }
  return new AgentRegistry(directory);
}

export function agentRegistryView(registry:Pick<AgentRegistry,'snapshot'>,limit:number) {
  if(!Number.isInteger(limit)||limit<1||limit>20)throw new Error('Invalid local agent registry limit');
  const snapshot=registry.snapshot();
  // Surface real work before fixtures/history without guessing task identity.
  const rank=(row:{mode:'external'|'fixture';state:string})=>
    (row.mode==='external'?0:4)+(row.state==='active'||row.state==='waiting-for-human'?0:
      row.state==='idle'||row.state==='paused'||row.state==='stop-requested'?1:2);
  const entries=snapshot.sessions.map(session=>({
    instanceId:session.instanceId,sessionId:session.sessionId,agentId:session.agentId,
    adapter:session.adapter,mode:session.mode,state:session.effectiveState,
    binding:session.binding,startedAt:session.startedAt,heartbeatAt:session.heartbeatAt,
    lastActivityAt:session.lastActivityAt
  })).sort((a,b)=>rank(a)-rank(b)||a.instanceId.localeCompare(b.instanceId)||a.sessionId.localeCompare(b.sessionId));
  return {
    schemaVersion:1,status:snapshot.status,checkedAt:snapshot.checkedAt,
    sources:snapshot.sources.map(source=>({instanceId:source.instanceId,adapter:source.adapter,
      mode:source.mode,status:source.status,observedAt:source.observedAt,coverage:source.coverage??null})),
    items:entries.slice(0,limit),total:entries.length,omitted:Math.max(0,entries.length-limit),
    readOnly:true,executionAuthorized:false
  } as const;
}
