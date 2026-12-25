import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyCvProfile,parseCvProfile } from './cv-profile';
import { explainCvMatch,rankCvJobs,recognizedJobSkills,type MatchableJob } from './cv-matching';
const job=(id:string,title:string,requirements?:string[]):MatchableJob=>({id,title,source:'fixture',url:'https://example.invalid/'+id,requirements});
const front=job('a','Frontend fixture',['Angular and TypeScript','Angular','WCAG','Communication']);
const back=job('b','Backend fixture',['Node.js PostgreSQL Docker']);
const unknown=job('c','React TypeScript title only');
const partial=job('d','Other fixture',['TypeScript','Java','React']);
test('matching uses only declared requirement mentions, separates explicit gaps and unknown',()=>{
 const profile=parseCvProfile({...emptyCvProfile(),skills:['angular','typescript'],notSkills:['react']});
 const f=explainCvMatch(front,profile);
 assert.deepEqual(f.matched,['angular','typescript']);assert.deepEqual(f.gaps,[]);assert.deepEqual(f.unknown,['accessibility']);
 assert.equal(f.recognized,3);assert.equal(f.requirementsWithNoRecognizedSkills,1);
 const p=explainCvMatch(partial,profile);assert.deepEqual(p.gaps,['react']);assert.deepEqual(p.unknown,['java']);
 assert.equal(explainCvMatch(unknown,profile).recognized,0);assert.equal(explainCvMatch(unknown,profile).experience,'unknown');
 assert.equal(explainCvMatch(unknown,profile).language,'unknown');
 assert.equal(recognizedJobSkills(front).hasRequirements,true);
});
test('ranking is configurable and stable; lack of evidence cannot win; no profile preserves order',()=>{
 const profile=parseCvProfile({...emptyCvProfile(),skills:['angular','typescript','nodejs','postgresql'],notSkills:['docker']});
 const rows=[unknown,back,front,partial];assert.deepEqual(rankCvJobs(rows,null).map(r=>r.job.id),['c','b','a','d']);
 assert.deepEqual(rankCvJobs(rows,profile,'matches').map(r=>r.job.id),['a','b','d','c']);
 assert.deepEqual(rankCvJobs(rows,profile,'gaps').map(r=>r.job.id),['a','d','b','c']);
 const backend=parseCvProfile({...emptyCvProfile(),skills:['nodejs','postgresql','docker']});
 assert.equal(rankCvJobs(rows,backend)[0].job.id,'b');
});
test('published country and confirmed remote eligibility are not interchangeable',()=>{
 const profile=emptyCvProfile();
 const remote={...back,workplaceType:'remote' as const,remoteEligibility:{kind:'countries',label:'Spain',countries:['ES']}};
 const r=explainCvMatch(remote,profile,{country:'ES',workplaceType:'remote',eligibleFrom:'ES'});
 assert.equal(r.location,'unknown');assert.equal(r.modality,'match');assert.equal(r.eligibility,'match');
 assert.equal(explainCvMatch(remote,profile,{eligibleFrom:'US'}).eligibility,'different');
 assert.equal(explainCvMatch({...remote,remoteEligibility:{kind:'restricted',label:'Europe'}},profile,{eligibleFrom:'ES'}).eligibility,'unknown');
 assert.equal(explainCvMatch({...front,country:'ES'},profile,{region:'EU'}).location,'match');
 assert.equal(explainCvMatch(front,profile).location,'not-selected');
});
