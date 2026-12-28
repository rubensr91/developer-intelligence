import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, symlink, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, get } from 'node:http';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { readSharedOpenCodeService, sharedOpenCodeIdentity, sharedOpenCodeAgent } from './di-opencode-service.mjs';

const key = createHash('sha256').update('shared service fixture').digest('hex');
const sample = { id: 'service-fixture', version: '2.6.6', url: 'http://127.0.0.1:49100', pid: 123, password: key };
const witness={pid:123,port:49100,binary:'/trusted/opencode',started:'1',boot:'fixture',listener:'2'};
const ok = { verifyProcess: () => witness, probe: async () => ({ version: '2.6.6', pid: 123 }) };

async function fixture(t) {
  const dir=await mkdtemp(join(tmpdir(),'di-shared-service-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=join(dir,'service.json');
  await writeFile(file,JSON.stringify(sample),{mode:0o600});
  return {dir,file};
}

test('only a private exact loopback descriptor with matching process and version is accepted',async t=>{
  const {file}=await fixture(t);
  const result=await readSharedOpenCodeService(file,'/trusted/opencode',ok);
  assert.equal(result.port,49100);assert.equal(result.pid,123);assert.equal(result.credential,sample.password);
  assert(!JSON.stringify(result.public).includes(sample.password));
  for(const entry of [
    {...sample,url:'http://localhost:49100'}, {...sample,url:'http://127.0.0.1:49100/path'},
    {...sample,url:'http://127.0.0.1:80'}, {...sample,version:'2.6.8'},
    {...sample,pid:1}, {...sample,password:''}, {...sample,extra:'private'}
  ]){
    await writeFile(file,JSON.stringify(entry));
    await assert.rejects(readSharedOpenCodeService(file,'/trusted/opencode',ok),/unavailable/);
  }
});

test('exact supported 2.6.7 descriptor and matching authenticated server version are accepted',async t=>{
  const {file}=await fixture(t);
  const next={...sample,version:'2.6.7'};
  await writeFile(file,JSON.stringify(next),{mode:0o600});
  const result=await readSharedOpenCodeService(file,'/trusted/opencode',{
    verifyProcess:()=>witness,probe:async()=>({version:'2.6.7',pid:123})
  });
  assert.equal(result.public.version,'2.6.7');
  assert.equal(result.credential,next.password);
  await assert.rejects(readSharedOpenCodeService(file,'/trusted/opencode',{
    verifyProcess:()=>witness,probe:async()=>({version:'2.6.6',pid:123})
  }),/unavailable/);
});

test('unsafe file, process or server mismatch blocks without exposing credentials',async t=>{
  const {dir,file}=await fixture(t);
  await chmod(file,0o644);
  await assert.rejects(readSharedOpenCodeService(file,'/trusted/opencode',ok),/unavailable/);
  await chmod(file,0o600);
  await assert.rejects(readSharedOpenCodeService(file,'/trusted/opencode',{...ok,verifyProcess:()=>false}),/unavailable/);
  await assert.rejects(readSharedOpenCodeService(file,'/trusted/opencode',{...ok,probe:async()=>({version:'2.6.6',pid:999})}),/unavailable/);
  await assert.rejects(readSharedOpenCodeService(file,'/trusted/opencode',{...ok,probe:async()=>{throw Error(sample.password);}}),
    error=>{assert(!error.message.includes(sample.password));return true;});
  const alias=join(dir,'alias');await symlink(file,alias);
  await assert.rejects(readSharedOpenCodeService(alias,'/trusted/opencode',ok),/unavailable/);
});

test('real HTTP probe requires authentication and matching server identity',async t=>{
  const {file}=await fixture(t);
  let allowAnonymous=false, authenticated=0;
  const server=createServer((req,res)=>{
    if(!req.headers.authorization&&!allowAnonymous){res.writeHead(401);res.end();return;}
    if(req.headers.authorization)authenticated++;
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({version:sample.version,pid:process.pid}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const binary=await realpath(process.execPath), port=server.address().port;
  await writeFile(file,JSON.stringify({...sample,pid:process.pid,url:`http://127.0.0.1:${port}`}));
  const target=await readSharedOpenCodeService(file,binary);
  assert.equal(target.pid,process.pid);assert.equal(authenticated,1);
  assert.throws(()=>sharedOpenCodeAgent({...target.identity,started:'0'}),/unverified/);
  const agent=sharedOpenCodeAgent(target.identity);
  t.after(()=>agent.destroy());
  await new Promise((resolve,reject)=>get({host:'127.0.0.1',port,path:'/api/info',agent,headers:{authorization:'Basic fixture'}},res=>{res.resume();res.on('end',resolve);}).on('error',reject));
  assert.equal(authenticated,2);
  allowAnonymous=true;
  await assert.rejects(readSharedOpenCodeService(file,binary),/unavailable/);
  assert.equal(authenticated,2);
});

test('descriptor replacement during a probe fails closed and later reads pick up new credentials',async t=>{
  const {file}=await fixture(t);
  const key=createHash('sha256').update('second fixture').digest('hex');
  const next={...sample,password:key};
  await assert.rejects(readSharedOpenCodeService(file,'/trusted/opencode',{
    verifyProcess:()=>witness,
    probe:async()=>{await writeFile(file,JSON.stringify(next));return {pid:sample.pid,version:sample.version};}
  }),/unavailable/);
  const result=await readSharedOpenCodeService(file,'/trusted/opencode',ok);
  assert.equal(result.credential,next.password);
});

test('same PID with a changed process lifetime fails closed',async t=>{
  const {file}=await fixture(t);let calls=0;
  await assert.rejects(readSharedOpenCodeService(file,'/trusted/opencode',{
    verifyProcess:()=>({...witness,started:String(++calls)}),probe:ok.probe
  }),/unavailable/);
});

test('guard refuses reused listener before any credential can be sent',async t=>{
  const binary=await realpath(process.execPath);
  const old=createServer((req,res)=>{res.end();});
  await new Promise(resolve=>old.listen(0,'127.0.0.1',resolve));
  const port=old.address().port, identity=sharedOpenCodeIdentity(process.pid,port,binary);
  assert(identity);
  const agent=sharedOpenCodeAgent(identity);
  t.after(()=>agent.destroy());
  await new Promise(resolve=>old.close(resolve));
  let received=0;
  const replacement=createServer((req,res)=>{received++;res.end();});
  await new Promise(resolve=>replacement.listen(port,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>replacement.close(resolve)));
  await assert.rejects(new Promise((resolve,reject)=>get({host:'127.0.0.1',port,path:'/api/info',agent,headers:{authorization:'Basic fixture'}},resolve).on('error',reject)),/unverified/);
  assert.equal(received,0);
});
