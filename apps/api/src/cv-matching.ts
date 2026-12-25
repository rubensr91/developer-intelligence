import { parseCvProfile, type CvProfile } from './cv-profile';
import { detectSkills, type SkillId } from './skill-taxonomy';

/** Pure structural contract: safe to use in the browser, no provider or storage. */
export type MatchableJob = {
  id:string; source:string; url:string; title:string; requirements?:readonly string[];
  country?:string; workplaceType?:'on-site'|'hybrid'|'remote';
  remoteEligibility?:{kind:string;label:string;countries?:readonly string[]};
};
export type MatchPreferences = { country?:string; region?:'EU'; workplaceType?:'on-site'|'hybrid'|'remote'; eligibleFrom?:string };
export type PreferenceMatch = 'match'|'different'|'unknown'|'not-selected';
export type RankingMode = 'matches'|'gaps';
export type CvJobMatch = { matched:SkillId[]; gaps:SkillId[]; unknown:SkillId[]; recognized:number; hasRequirements:boolean; requirementsWithNoRecognizedSkills:number;
  location:PreferenceMatch; modality:PreferenceMatch; eligibility:PreferenceMatch; experience:'unknown'; language:'unknown' };
const eu = new Set(['AT','BE','BG','HR','CY','CZ','DK','EE','FI','FR','DE','GR','HU','IE','IT','LV','LT','LU','MT','NL','PL','PT','RO','SK','SI','ES','SE']);
export function recognizedJobSkills(job:Pick<MatchableJob,'requirements'>): { skills:SkillId[]; unrecognized:number; hasRequirements:boolean } {
  const values=(job.requirements??[]).filter(value=>typeof value==='string'&&value.trim());
  const ids=new Set<SkillId>();let unrecognized=0;
  for(const value of values){const detected=detectSkills(value);if(!detected.size)unrecognized++;for(const id of detected)ids.add(id);}
  return {skills:[...ids].sort(),unrecognized,hasRequirements:values.length>0};
}
function location(job:MatchableJob,p:MatchPreferences):PreferenceMatch{
  if(!p.country&&!p.region)return 'not-selected';
  if(!job.country)return 'unknown';
  return (p.country?job.country===p.country:eu.has(job.country))?'match':'different';
}
function modality(job:MatchableJob,p:MatchPreferences):PreferenceMatch{
  if(!p.workplaceType)return 'not-selected';
  return !job.workplaceType?'unknown':job.workplaceType===p.workplaceType?'match':'different';
}
function eligibility(job:MatchableJob,p:MatchPreferences):PreferenceMatch{
  if(!p.eligibleFrom)return 'not-selected';
  if(job.workplaceType!=='remote')return job.workplaceType?'different':'unknown';
  const e=job.remoteEligibility;if(!e)return 'unknown';
  if(e.kind==='worldwide')return 'match';
  if(e.kind==='eu')return eu.has(p.eligibleFrom)?'match':'different';
  if(e.kind==='countries'&&e.countries?.length)return e.countries.includes(p.eligibleFrom)?'match':'different';
  return 'unknown';
}
/** Stable attribution to one source for every unique offer; shared with the learning plan. */
export function uniqueMatchableJobs<T extends MatchableJob>(jobs:readonly T[]):T[]{
  const seenUrls=new Set<string>(),seenIds=new Set<string>();
  return [...jobs].sort((a,b)=>a.source<b.source?-1:a.source>b.source?1:a.id<b.id?-1:a.id>b.id?1:a.url<b.url?-1:a.url>b.url?1:0).filter(job=>{
    const identity=job.source+'\u0000'+job.id;
    if(seenUrls.has(job.url)||seenIds.has(identity))return false;
    seenUrls.add(job.url);seenIds.add(identity);return true;
  });
}
export type JobEvidenceCounts = { totalJobs:number; eligibleFromSpain:number; withRequirements:number; withRecognizedSkills:number };
export type JobEvidenceCoverage = JobEvidenceCounts & { bySource:Array<JobEvidenceCounts & {source:string}> };
const emptyCounts=():JobEvidenceCounts=>({totalJobs:0,eligibleFromSpain:0,withRequirements:0,withRecognizedSkills:0});
/** Receives the filtered response, not the pre-filter provider counts. Missing eligibility is not proof of exclusion. */
export function jobEvidenceCoverage(jobs:readonly MatchableJob[]):JobEvidenceCoverage{
  const total=emptyCounts(), bySource=new Map<string,JobEvidenceCounts>();
  for(const job of uniqueMatchableJobs(jobs)){
    const found=recognizedJobSkills(job), eligible=eligibility(job,{eligibleFrom:'ES'})==='match';
    const source=bySource.get(job.source)??emptyCounts();
    for(const counts of [total,source]){
      counts.totalJobs++;if(eligible)counts.eligibleFromSpain++;
      if(found.hasRequirements)counts.withRequirements++;if(found.skills.length)counts.withRecognizedSkills++;
    }
    bySource.set(job.source,source);
  }
  return {...total,bySource:[...bySource].map(([source,counts])=>({source,...counts}))};
}
export function explainCvMatch(job:MatchableJob,profile:CvProfile,p:MatchPreferences={}):CvJobMatch{
  const c=parseCvProfile(profile), found=recognizedJobSkills(job);
  return {matched:found.skills.filter(id=>c.skills.includes(id)),gaps:found.skills.filter(id=>c.notSkills.includes(id)),unknown:found.skills.filter(id=>!c.skills.includes(id)&&!c.notSkills.includes(id)),
    recognized:found.skills.length,hasRequirements:found.hasRequirements,requirementsWithNoRecognizedSkills:found.unrecognized,location:location(job,p),modality:modality(job,p),eligibility:eligibility(job,p),experience:'unknown',language:'unknown'};
}
/** Stable local ranking: no-facts rows last, no unknown counted as confirmed gap.
 * No scores as probability and no use of title/identity or free text from profile.
 */
export function rankCvJobs<T extends MatchableJob>(jobs:readonly T[],profile:CvProfile|null,mode:RankingMode='matches',p:MatchPreferences={}):Array<{job:T;match:CvJobMatch|null}>{
  if(!profile)return jobs.map(job=>({job,match:null}));
  return jobs.map((job,index)=>({job,index,match:explainCvMatch(job,profile,p)})).sort((a,b)=>{
    const x=a.match,y=b.match;
    if(Boolean(x.recognized)!==Boolean(y.recognized))return Number(Boolean(y.recognized))-Number(Boolean(x.recognized));
    const withKnownX=x.matched.length+x.gaps.length, withKnownY=y.matched.length+y.gaps.length;
    if(Boolean(withKnownX)!==Boolean(withKnownY))return Number(Boolean(withKnownY))-Number(Boolean(withKnownX));
    return (mode==='gaps'?x.gaps.length-y.gaps.length:y.matched.length-x.matched.length)
      || (mode==='gaps'?y.matched.length-x.matched.length:x.gaps.length-y.gaps.length)
      || x.unknown.length-y.unknown.length || a.index-b.index;
  }).map(({job,match})=>({job,match}));
}
