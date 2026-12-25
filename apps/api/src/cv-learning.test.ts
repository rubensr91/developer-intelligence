import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cvLearningPlan } from './cv-learning';
import { emptyCvProfile,parseCvProfile } from './cv-profile';
import { jobEvidenceCoverage, type MatchableJob } from './cv-matching';
const job=(id:string,requirements?:string[]):MatchableJob=>({id,source:'fixture',title:'Angular title ignored',url:'https://example.invalid/'+id,requirements});
test('deduplicates observed offers, denominator is jobs with requirement text and separates confirmed gaps from unknown',()=>{
 const a=job('a',['Angular TypeScript','Angular','RxJS']),b=job('b',['Angular Docker','Docker']),c=job('c',['Communication']);
 const p=parseCvProfile({...emptyCvProfile(),skills:['angular','typescript'],notSkills:['rxjs']});
 const plan=cvLearningPlan([a,b,c,job('d'),{...a,id:'x'},{...b,url:'https://example.invalid/duplicate-id'}],p)!;
 assert.equal(plan.totalJobs,4);assert.equal(plan.withRequirements,3);assert.equal(plan.withRecognizedSkills,2);
 const angular=plan.items.find(x=>x.id==='angular')!;assert.equal(angular.jobCount,2);assert.equal(angular.frequency,2/3);assert.equal(angular.state,'confirmed');
 assert.equal(plan.items[0].id,'rxjs');assert.equal(plan.items[0].state,'gap');assert.equal(plan.items[0].nearby,true);
 const docker=plan.items.find(x=>x.id==='docker')!;assert.equal(docker.state,'unknown');assert.equal(docker.nearby,false);
 assert.equal(angular.evidence.length,2);assert.ok(plan.items.every(x=>x.exercise.length>20));
});
test('backend profile and editable goal order same-priority items, not invent missing demand',()=>{
 const p=parseCvProfile({...emptyCvProfile(),skills:['nodejs'],notSkills:['docker','postgresql']});
 const sample=[job('a',['Docker PostgreSQL Node.js']),job('b',['Docker Redis'])];
 assert.equal(cvLearningPlan(sample,p)!.items[0].id,'docker');
 const goal=cvLearningPlan(sample,p,'postgresql')!;assert.equal(goal.items[0].id,'postgresql');assert.equal(goal.goalObserved,true);
 assert.equal(cvLearningPlan(sample,p,'angular')!.goalObserved,false);
 assert.equal(goal.items.find(x=>x.id==='postgresql')?.nearby,true);
 assert.equal(cvLearningPlan(sample,null),null);
 assert.deepEqual(cvLearningPlan([job('c')],p)?.items,[]);
});
test('evidence bounded, counts unique jobs rather than repeated terms',()=>{
 const p=emptyCvProfile();const plan=cvLearningPlan(Array.from({length:5},(_,i)=>job(String(i),['Java Java Java'])),p)!;
 assert.equal(plan.items[0].jobCount,5);assert.equal(plan.items[0].frequency,1);assert.equal(plan.items[0].evidence.length,3);assert.equal(plan.items[0].state,'unknown');
});

test('same deduplication and requirement denominators as coverage, never title-derived demand',()=>{
 const rows=[{...job('rss'),source:'Sevilla fixture'},{...job('remote'),source:'Remote fixture',workplaceType:'remote' as const,remoteEligibility:{kind:'worldwide',label:'Worldwide'}},{...job('employer',['Node.js']),source:'Employer fixture'}];
 const coverage=jobEvidenceCoverage(rows), plan=cvLearningPlan([...rows,rows[0]],emptyCvProfile())!;
 assert.equal(plan.totalJobs,coverage.totalJobs);assert.equal(plan.withRequirements,coverage.withRequirements);assert.equal(plan.withRecognizedSkills,coverage.withRecognizedSkills);
 assert.deepEqual(plan.items.map(x=>x.id),['nodejs']);
 assert.equal(cvLearningPlan(rows.slice(0,2),emptyCvProfile())!.withRequirements,0);
});

test('AI plan only recognizes explicit requirements, separates declared, unknown and gap, offers offline exercises',()=>{
 const profile=parseCvProfile({...emptyCvProfile(),skills:['agent-orchestration'],notSkills:['model-evaluation']});
 const sample=[job('one',['orquestación multiagente, evaluación de modelos, prompt engineering, optimización de tokens']),{...job('two'),title:'Prompt Engineering and model evaluation'},job('three',['No se requiere prompt engineering'])];
 const plan=cvLearningPlan(sample,profile,'ai-cost-optimization')!;
 assert.equal(plan.totalJobs,3);assert.equal(plan.withRequirements,2);assert.equal(plan.withRecognizedSkills,1);assert.equal(plan.items.length,4);
 assert.equal(plan.items[0].id,'model-evaluation');assert.equal(plan.items[0].state,'gap');assert.equal(plan.items[1].id,'ai-cost-optimization');assert.equal(plan.items[1].state,'unknown');assert.match(plan.items[1].exercise,/sin gasto real/);assert.equal(plan.items.find(x=>x.id==='agent-orchestration')?.state,'confirmed');assert.equal(plan.goalObserved,true);
});
