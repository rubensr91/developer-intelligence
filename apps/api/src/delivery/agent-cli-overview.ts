import { createHash } from 'node:crypto';
import type { AgentRegistry } from './agent-registry';
import { isContextGatewayFragmentAllowed } from './context-gateway';

type Snapshot=ReturnType<AgentRegistry['snapshot']>;
const rank:Record<string,number>={'waiting-for-human':0,active:1,'stop-requested':2,paused:3,idle:4,unknown:5,stale:6,failed:7,stopped:8};
const MAX=16;
const safe=(value:string|undefined|null)=>value&&isContextGatewayFragmentAllowed(value,2048)?value:null;
const reference=(instanceId:string,sessionId:string)=>createHash('sha256').update(JSON.stringify([instanceId,sessionId])).digest('hex').slice(0,20);
/** Same effective registry state as the UI, deliberately smaller local view.
 * No question content, bindings, raw IDs or implied execution capabilities. */
export function agentCliOverview(registry:Pick<AgentRegistry,'snapshot'>,local:boolean){
  const base={schemaVersion:1,readOnly:true,executionAuthorized:false,identityVerified:false,capacityVerified:false} as const;
  if(!local)return {...base,status:'remote-disabled' as const,checkedAt:null,registry:null};
  const s:Snapshot=registry.snapshot();
  const items=s.sessions.map(row=>({ref:reference(row.instanceId,row.sessionId),mode:row.mode,adapter:safe(row.adapter),state:row.effectiveState,
    heartbeatAt:row.heartbeatAt,role:safe(row.observedRole),model:safe(row.model),title:safe(row.observedTitle),workspace:row.observedWorkspace?{
      folder:safe(row.observedWorkspace.folder),name:safe(row.observedWorkspace.name),version:safe(row.observedWorkspace.version)}:null}));
  items.sort((a,b)=>a.mode===b.mode?((rank[a.state]??99)-(rank[b.state]??99)||b.heartbeatAt.localeCompare(a.heartbeatAt)||a.ref.localeCompare(b.ref)):a.mode==='external'?-1:1);
  const shown=items.slice(0,MAX);
  const counts=(mode:'external'|'fixture')=>{const total=items.filter(x=>x.mode===mode).length;return {total,omitted:total-shown.filter(x=>x.mode===mode).length};};
  return {...base,status:'local' as const,checkedAt:s.checkedAt,registry:{status:s.status,external:counts('external'),fixture:counts('fixture'),items:shown}};
}
