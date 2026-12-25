import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app';
import { parseCvProfile, extractCvDraft, emptyCvProfile, CV_MAX_TEXT, cvSkillsProjection } from './cv-profile';
import { CvStore } from './cv-store';
import { parseSkillsProfile } from './skills-profile';

test('CV text yields only unconfirmed vocabulary mentions and explicit experience, never identity or raw text',()=>{
  const draft=extractCvDraft('Synthetic Candidate\nContact: fixture@example.invalid\nFrontend Developer\nAngular TypeScript and RxJS\n5 years of experience\nGrado universitario');
  assert.deepEqual(draft.skills,['angular','rxjs','typescript']);
  assert.deepEqual(draft.roles,['frontend']);
  assert.equal(draft.experienceYears,5);
  assert.deepEqual(draft.education,['degree']);
  assert.deepEqual(draft.notSkills,[]);
  assert.doesNotMatch(JSON.stringify(draft),/Synthetic Candidate|fixture@example|Contact/);
  const backend=extractCvDraft('Backend Engineer, Node.js NestJS PostgreSQL Docker. 3 years of experience. 6 years of experience.');
  assert.deepEqual(backend.skills,['docker','nestjs','nodejs','postgresql']);
  assert.deepEqual(backend.roles,['backend']);
  assert.equal(backend.experienceYears,null);
  assert.equal(extractCvDraft('Backend Developer, Node.js, 8+ years of experience').experienceYears,null);
  assert.equal(extractCvDraft('Java developer since 2015').experienceYears,null);
  assert.throws(()=>extractCvDraft('  '));
  assert.throws(()=>extractCvDraft('x'.repeat(CV_MAX_TEXT+1)));
});
test('confirmed projection is closed, conflict-free and compatible with existing skill profile',()=>{
  const profile=parseCvProfile({...emptyCvProfile(),skills:['typescript','angular'],notSkills:['java']});
  assert.deepEqual(profile.skills,['angular','typescript']);
  assert.deepEqual([...parseSkillsProfile(cvSkillsProjection(profile))],['angular','typescript']);
  for(const payload of [
    {...profile,name:'Synthetic Candidate'},
    {...profile,original:'pdf'},
    {...profile,skills:['new unknown skill']},
    {...profile,notSkills:['angular']},
    {...profile,skills:['angular','angular']},
    {...profile,experienceYears:-1},
    {...profile,experienceYears:2.5},
    {...profile,roles:['secret-role']},
  ])assert.throws(()=>parseCvProfile(payload));
});

test('owner-only optional store validates revision, private mode, projection and symlinks',()=>{
  const dir=mkdtempSync(join(tmpdir(),'di-cv-test-'));
  const other=mkdtempSync(join(tmpdir(),'di-cv-other-'));
  const file=join(dir,'cv-profile.json');
  try{
    chmodSync(dir,0o700);assert.deepEqual(new CvStore(dir,false).snapshot(),{status:'disabled'});
    const store=new CvStore(dir,true);assert.deepEqual(store.snapshot(),{status:'ready',revision:null,profile:null});
    const profile=parseCvProfile({...emptyCvProfile(),skills:['java']});
    const save={action:'save',confirmation:'save-confirmed-profile',expectedRevision:null,profile};
    assert.throws(()=>store.apply({...save,confirmation:'other'}));
    assert.throws(()=>store.apply({...save,profile:{...profile,document:'raw'}}));
    const first=store.apply(save);assert.equal(first.status,'ready');if(first.status!=='ready')throw Error();
    assert.equal(lstatSync(file).mode&0o777,0o600);assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),profile);
    assert.throws(()=>store.apply(save));
    const second=store.apply({...save,expectedRevision:first.revision,profile:{...profile,skills:['docker']}});
    assert.equal(second.status,'ready');if(second.status!=='ready')throw Error();
    assert.throws(()=>store.apply({action:'delete',confirmation:'delete-profile',expectedRevision:first.revision}));
    assert.deepEqual(store.apply({action:'delete',confirmation:'delete-profile',expectedRevision:second.revision}),{status:'ready',revision:null,profile:null});
    chmodSync(dir,0o755);assert.deepEqual(store.snapshot(),{status:'unavailable'});chmodSync(dir,0o700);
    const external=join(other,'secret');writeFileSync(external,'unchanged',{mode:0o600});symlinkSync(external,file);
    assert.deepEqual(store.snapshot(),{status:'unavailable'});assert.throws(()=>store.apply(save));assert.equal(readFileSync(external,'utf8'),'unchanged');
  }finally{rmSync(dir,{recursive:true,force:true});rmSync(other,{recursive:true,force:true});}
});

test('API profile writes require configured authenticated same-origin bounded JSON; no provider call',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'di-cv-http-'));chmodSync(dir,0o700);
  let egress=0;
  const exampleCredential='c'.repeat(64);
  const app=await NestFactory.create(AppModule.register({pool:null,env:{DI_CV_PROFILE_DIR:dir,DI_AUTH_MODE:'single-user',DI_AUTH_PASSWORD:exampleCredential},fetcher:async()=>{egress++;throw Error('offline');}}),{logger:false,bodyParser:false});
  try{
    await app.listen(0,'127.0.0.1');const addr=app.getHttpServer().address();assert.ok(addr&&typeof addr!=='string');const base='http://127.0.0.1:'+addr.port;
    const authorization='Basic '+Buffer.from('operator:'+exampleCredential).toString('base64');
    assert.equal((await fetch(base+'/api/profile')).status,401);
    const initial=await fetch(base+'/api/profile',{headers:{authorization}});assert.equal(initial.headers.get('cache-control'),'no-store');assert.deepEqual(await initial.json(),{status:'ready',revision:null,profile:null});
    const body=JSON.stringify({action:'save',confirmation:'save-confirmed-profile',expectedRevision:null,profile:emptyCvProfile()});
    const headers={authorization,origin:base,'sec-fetch-site':'same-origin','content-type':'application/json','x-di-operator-action':'1'};
    assert.equal((await fetch(base+'/api/profile',{method:'POST',headers:{...headers,origin:'http://evil.invalid'},body})).status,403);
    assert.equal((await fetch(base+'/api/profile',{method:'POST',headers:{...headers,'x-di-operator-action':'0'},body})).status,403);
    const saved=await fetch(base+'/api/profile',{method:'POST',headers,body});assert.equal(saved.status,200);const state=await saved.json();assert.equal(state.status,'ready');
    assert.equal((await fetch(base+'/api/profile',{method:'POST',headers,body})).status,409);
    const deleted=await fetch(base+'/api/profile',{method:'POST',headers,body:JSON.stringify({action:'delete',confirmation:'delete-profile',expectedRevision:state.revision})});assert.equal(deleted.status,200);
    assert.deepEqual(await deleted.json(),{status:'ready',revision:null,profile:null});assert.equal(egress,0);
  }finally{await app.close();rmSync(dir,{recursive:true,force:true});}
});

test('v1 stored profile remains valid and new AI competencies are unconfirmed editable mentions',()=>{
 const old=parseCvProfile({version:1,skills:['typescript'],notSkills:[],roles:['frontend'],education:[],experienceYears:null});assert.deepEqual(old.skills,['typescript']);assert.equal(old.version,1);
 const draft=extractCvDraft('Senior AI Engineer. Orquestación multiagente, prompt engineering, model evaluation, optimización de tokens. No experience with inference cost optimization. OpenCode and Codex.');
 assert.deepEqual(draft.skills,['agent-orchestration','ai-cost-optimization','model-evaluation','prompt-engineering']);assert.deepEqual(draft.roles,['ai-engineering']);assert.deepEqual(draft.notSkills,[]);
 const corrected=parseCvProfile({...draft,skills:['agent-orchestration'],notSkills:['model-evaluation']});assert.deepEqual(corrected.skills,['agent-orchestration']);assert.deepEqual(corrected.notSkills,['model-evaluation']);assert.equal(corrected.version,1);
});
