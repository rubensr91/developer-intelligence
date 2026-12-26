import type { AgentRegistry } from './agent-registry';
import type { RelayHistoryReader } from './relay-conversation-history-http';

type RegistrySnapshot = ReturnType<AgentRegistry['snapshot']>;
const states = ['active','idle','waiting-for-human','paused','stop-requested','stopped','failed','unknown','stale'] as const;
type State = typeof states[number];

function counts(sessions:RegistrySnapshot['sessions']) {
  const byState = Object.fromEntries(states.map(state=>[state,0])) as Record<State,number>;
  for(const session of sessions) {
    // Only the effective state counts. Stale/unknown must not inflate active.
    const state = states.find(s=>s===session.effectiveState) ?? 'unknown';
    byState[state]++;
  }
  return {total:sessions.length,byState};
}

/** Bounded, locally-scoped projection of existing validated readers. The
 * diagnostic summary neither observes an engine nor establishes delivery or
 * authority; it never includes IDs, prompts, models, credentials or paths. */
export class AgentConsoleHealth {
  constructor(private readonly registry:Pick<AgentRegistry,'snapshot'>,
              private readonly history:RelayHistoryReader,private readonly local:boolean) {}

  snapshot() {
    const base={schemaVersion:1,readOnly:true,executionAuthorized:false} as const;
    // Do not even read the underlying snapshots in an HTTPS remote deployment.
    if(!this.local)return {...base,status:'remote-disabled',registry:null,history:null} as const;
    const registry=this.registry.snapshot();
    const history=this.history.snapshot();
    const sources=registry.sources;
    const snapshot=history.snapshot;
    return {...base,status:'local',registry:{
      status:registry.status,checkedAt:registry.checkedAt,
      sources:{total:sources.length,observed:sources.filter(s=>s.status==='observed').length,
        stale:sources.filter(s=>s.status==='stale').length,unknown:sources.filter(s=>s.status==='unknown').length},
      external:counts(registry.sessions.filter(s=>s.mode==='external')),
      fixture:counts(registry.sessions.filter(s=>s.mode==='fixture')),
    },history:{
      status:history.status,checkedAt:history.checkedAt,
      source:snapshot?.reportedSource??null,observedAt:snapshot?.history?.checkedAt??null,
      messageCount:snapshot?.history?.entries.length??null,
    }} as const;
  }
}
