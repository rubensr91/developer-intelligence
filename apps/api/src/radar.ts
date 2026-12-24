export const sources = ['angular/angular','microsoft/TypeScript','modelcontextprotocol/specification','openai/openai-node'] as const;
export type RadarItem = { title:string; url:string; publishedAt:string; source:string };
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
export async function collectRadar(fetcher:typeof fetch=fetch) {
 const results=await Promise.all(sources.map(async source=>{
  try {
   const response=await fetcher('https://api.github.com/repos/'+source+'/releases?per_page=5',{headers:{Accept:'application/vnd.github+json'},signal:AbortSignal.timeout(8000),redirect:'error'});
   if(!response.ok) throw new Error('HTTP '+response.status);
   return {source,items:normalizeReleases(source,await response.json()),ok:true};
  } catch {return {source,items:[] as RadarItem[],ok:false};}
 }));
 return {items:results.flatMap(r=>r.items).sort((a,b)=>Date.parse(b.publishedAt)-Date.parse(a.publishedAt)),status:results.every(r=>r.ok)?'ok':results.some(r=>r.ok)?'partial':'unavailable',failedSources:results.filter(r=>!r.ok).map(r=>r.source),checkedAt:new Date().toISOString()};
}
let cache: {expires:number; value:Awaited<ReturnType<typeof collectRadar>>}|undefined;
let pending:ReturnType<typeof collectRadar>|undefined;
export async function getRadar(){
 if(cache && cache.expires>Date.now()) return cache.value;
 if(!pending) pending=collectRadar().then(value=>{cache={expires:Date.now()+(value.status==='ok'?900000:60000),value};return value;}).finally(()=>{pending=undefined;});
 return pending;
}
