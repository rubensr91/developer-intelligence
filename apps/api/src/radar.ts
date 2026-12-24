export const sources = ['angular/angular','microsoft/TypeScript','modelcontextprotocol/specification','openai/openai-node'] as const;
export type RadarItem = { title:string; url:string; publishedAt:string; source:string };
export type RadarStatus = 'ok' | 'partial' | 'unavailable';

export type RadarSourceOutcome = {
 source:string;
 items:RadarItem[];
 ok:boolean;
 error?:string;
};

export type RadarCollection = {
 items:RadarItem[];
 status:RadarStatus;
 failedSources:string[];
 checkedAt:string;
 sources:RadarSourceOutcome[];
};

export type RadarResponse = {
 items:RadarItem[];
 status:RadarStatus;
 failedSources:string[];
 checkedAt:string;
};

export type RadarSourceState = {
 source:string;
 state:string;
 lastCheckedAt:string|null;
 lastSuccessAt:string|null;
};

export type StoredRadarResponse = RadarResponse & {
 sourceStatus:Record<string, 'ok'|'failed'>;
 persisted:boolean;
 storage:'postgres'|'error';
 sources:RadarSourceState[];
};

export type RadarApiResponse = RadarResponse | StoredRadarResponse;

export function sourceFeedUrl(source:string):string {
 return 'https://api.github.com/repos/'+source+'/releases?per_page=5';
}

export function normalizeReleases(source:string, data:unknown):RadarItem[] {
 if (!Array.isArray(data)) throw new Error('Invalid release response');
 const items = new Map<string,RadarItem>();
 for(const entry of data) {
  if (!entry || typeof entry !== 'object' || entry.draft !== false || entry.prerelease !== false) continue;
  const {html_url:url,published_at:publishedAt,tag_name:tag,name} = entry;
  if(typeof url !== 'string' || !url.startsWith('https://github.com/'+source+'/releases/tag/') || typeof publishedAt !== 'string' || !Number.isFinite(Date.parse(publishedAt)) || typeof tag !== 'string') continue;
  items.set(url,{title:typeof name==='string' && name.trim()?name:tag,url,publishedAt,source});
 }
 return [...items.values()].sort((a,b)=>Date.parse(b.publishedAt)-Date.parse(a.publishedAt));
}

function safeErrorCode(error:unknown):string {
 if (error instanceof Error) {
  if (/^HTTP \d+$/.test(error.message)) return error.message;
  if (error.name === 'TimeoutError' || error.name === 'AbortError') return 'timeout';
 }
 return 'request_failed';
}

export async function collectRadarDetailed(fetcher:typeof fetch=fetch):Promise<RadarCollection> {
 const results=await Promise.all(sources.map(async source=>{
  try {
   const response=await fetcher(sourceFeedUrl(source),{headers:{Accept:'application/vnd.github+json'},signal:AbortSignal.timeout(8000),redirect:'error'});
   if(!response.ok) throw new Error('HTTP '+response.status);
   const items=normalizeReleases(source,await response.json());
   return {source,items,ok:true} satisfies RadarSourceOutcome;
  } catch(error) {
   return {source,items:[] as RadarItem[],ok:false,error:safeErrorCode(error)} satisfies RadarSourceOutcome;
  }
 }));
 const checkedAt=new Date().toISOString();
 const status:RadarStatus=results.every(r=>r.ok)?'ok':results.some(r=>r.ok)?'partial':'unavailable';
 return {
  items:results.flatMap(r=>r.items).sort((a,b)=>Date.parse(b.publishedAt)-Date.parse(a.publishedAt)),
  status,
  failedSources:results.filter(r=>!r.ok).map(r=>r.source),
  checkedAt,
  sources:results,
 };
}

export async function collectRadar(fetcher:typeof fetch=fetch):Promise<RadarResponse> {
 const detailed=await collectRadarDetailed(fetcher);
 return {items:detailed.items,status:detailed.status,failedSources:detailed.failedSources,checkedAt:detailed.checkedAt};
}

let cache: {expires:number; value:RadarResponse}|undefined;
let pending:Promise<RadarResponse>|undefined;
export async function getRadar():Promise<RadarResponse>{
 if(cache && cache.expires>Date.now()) return cache.value;
 if(!pending) pending=collectRadar().then(value=>{cache={expires:Date.now()+(value.status==='ok'?900000:60000),value};return value;}).finally(()=>{pending=undefined;});
 return pending;
}
