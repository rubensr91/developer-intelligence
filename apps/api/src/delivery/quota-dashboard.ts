import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { privateDirectory } from '../mcp/private-read';
import type { readQuotaCache } from './quota-cache';

type Cache=ReturnType<typeof readQuotaCache>;
const rank=(p:Cache['pools'][number])=>p.operatorRequired||p.providerBlocked===true?5:p.reportedLevel==='exhausted'?4:p.reportedLevel==='checkpoint'?3:p.reportedLevel==='warning'?2:p.reportedLevel==='unknown'?1:0;
const tag=(p:Cache['pools'][number])=>createHash('sha256').update(JSON.stringify([p.provider,p.accountId,p.poolId])).digest('hex').slice(0,16);
const base={schemaVersion:1,readOnly:true,executionAuthorized:false,capacityVerified:false,networkUsed:false,trust:'local-reported-unverified'} as const;
function empty(status:'not-configured'|'remote-disabled'|'unavailable',now:number){return {...base,status,checkedAt:new Date(now).toISOString(),total:0,omitted:0,items:[]};}
/** Local-only dashboard projection, deliberately bounded independently of
 * the cache. No real account IDs, aliases, filesystem paths or model calls. */
export async function quotaDashboardView(path:string|undefined,local:boolean,now=Date.now()){
  if(!local)return empty('remote-disabled',now);
  if(!path)return empty('not-configured',now);
  try{
    const dir=await privateDirectory(path);const before=await lstat(dir);if((before.mode&0o7777)!==0o700)throw new Error();
    const {readQuotaCache:read}=await import('./quota-cache');const cache=read(dir,now);
    await privateDirectory(dir);const after=await lstat(dir);if(after.ino!==before.ino||after.dev!==before.dev||after.uid!==before.uid||(after.mode&0o7777)!==0o700)throw new Error();
    if(cache.state!=='ok')return empty(cache.state==='not-configured'?'not-configured':'unavailable',now);
    const sorted=[...cache.pools].sort((a,b)=>rank(b)-rank(a)||a.provider.localeCompare(b.provider)||tag(a).localeCompare(tag(b)));
    const items=sorted.slice(0,8).map(p=>{
      const fresh=p.state==='fresh-complete'||p.state==='fresh-partial';
      const windows=fresh?[...p.windows].sort((a,b)=>Number(b.serverLimited===true)-Number(a.serverLimited===true)||b.usedPercent-a.usedPercent||a.kind.localeCompare(b.kind)).slice(0,6).map(w=>({bucketRef:w.bucketDigest.slice(0,12),kind:w.kind,usedPercent:w.usedPercent,resetsAt:w.resetsAt,serverLimited:w.serverLimited})):[];
      return {provider:p.provider,poolRef:tag(p),observedAt:p.observedAt,state:p.state,level:p.reportedLevel,advice:p.advice,
        operatorRequired:p.operatorRequired,providerBlocked:p.providerBlocked,nextPollAt:p.nextPollAt,retryAt:p.retryAt,pollState:p.poll?.state??null,
        windowCount:p.windows.length,omittedWindows:p.windows.length-windows.length,windows};
    });
    return {...base,status:'ok' as const,checkedAt:cache.checkedAt,total:sorted.length,omitted:sorted.length-items.length,items};
  }catch{return empty('unavailable',now);}
}
