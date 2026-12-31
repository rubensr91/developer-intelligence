import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { z } from 'zod/v4';
import { privateDirectory } from './private-read';
import type { readQuotaCache } from '../delivery/quota-cache';

export const quotaOverviewInput=z.strictObject({provider:z.enum(['opencode-go','openai-codex']).optional(),limit:z.number().int().min(1).max(8).default(4)});
type Input=z.infer<typeof quotaOverviewInput>;
type Cache=ReturnType<typeof readQuotaCache>;
const rank=(p:Cache['pools'][number])=>p.operatorRequired||p.providerBlocked===true?5:p.reportedLevel==='exhausted'?4:p.reportedLevel==='checkpoint'?3:p.reportedLevel==='warning'?2:p.reportedLevel==='unknown'?1:0;
const tag=(p:Cache['pools'][number])=>createHash('sha256').update(JSON.stringify([p.provider,p.accountId,p.poolId])).digest('hex').slice(0,16);
/** Compact local summary: no raw account/pool aliases, no duplicate JSON,
 * no sum across pools, no source credentials or provider requests. */
export function quotaMcpView(cache:Cache,input:Input){
  const args=quotaOverviewInput.parse(input);
  const matches=cache.pools.filter(p=>args.provider===undefined||p.provider===args.provider).sort((a,b)=>rank(b)-rank(a)||a.provider.localeCompare(b.provider)||tag(a).localeCompare(tag(b)));
  const items=matches.slice(0,args.limit).map(p=>{
    const fresh=p.state==='fresh-complete'||p.state==='fresh-partial';
    const worst=fresh?[...p.windows].sort((a,b)=>Number(b.serverLimited===true)-Number(a.serverLimited===true)||b.usedPercent-a.usedPercent||a.kind.localeCompare(b.kind))[0]:undefined;
    return {provider:p.provider,poolRef:tag(p),observedAt:p.observedAt,state:p.state,level:p.reportedLevel,advice:p.advice,
      operatorRequired:p.operatorRequired,providerBlocked:p.providerBlocked,nextPollAt:p.nextPollAt,retryAt:p.retryAt,windowCount:p.windows.length,
      worstWindow:worst?{kind:worst.kind,usedPercent:worst.usedPercent,resetsAt:worst.resetsAt}:null};
  });
  return {schemaVersion:1,mode:'read-only-quota-overview',trust:'local-reported-unverified',checkedAt:cache.checkedAt,cacheState:cache.state,
    matchingPools:matches.length,omittedPools:Math.max(0,matches.length-items.length),items,networkUsed:false,modelCalls:0,capacityVerified:false,executionAuthorized:false};
}
export async function openQuotaCacheGrant(path:string){
  const dir=await privateDirectory(path),initial=await lstat(dir);
  if((initial.mode&0o7777)!==0o700)throw new Error('Invalid quota cache grant');
  const check=async()=>{await privateDirectory(dir);const current=await lstat(dir);if(current.dev!==initial.dev||current.ino!==initial.ino||current.uid!==initial.uid||(current.mode&0o7777)!==0o700)throw new Error('Invalid quota cache grant');};
  // Lazy import only for this opt-in grant; other MCP tools don't load SQLite.
  const {readQuotaCache}=await import('../delivery/quota-cache');
  await check();
  return {async read(input:Input){await check();const cache=readQuotaCache(dir);await check();return quotaMcpView(cache,input);}};
}
