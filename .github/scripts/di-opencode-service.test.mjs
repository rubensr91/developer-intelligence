import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { readSharedOpenCodeService } from './di-opencode-service.mjs';

const key = createHash('sha256').update('shared service fixture').digest('hex');
const sample = { id: 'service-fixture', version: '2.6.6', url: 'http://127.0.0.1:49100', pid: 123, password: key };
const ok = { verifyProcess: () => true, probe: async () => ({ version: '2.6.6', pid: 123 }) };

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
    {...sample,url:'http://127.0.0.1:80'}, {...sample,version:'2.6.7'},
    {...sample,pid:1}, {...sample,password:''}, {...sample,extra:'private'}
  ]){
    await writeFile(file,JSON.stringify(entry));
    await assert.rejects(readSharedOpenCodeService(file,'/trusted/opencode',ok),/unavailable/);
  }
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
  let allowAnonymous=false;
  const server=createServer((req,res)=>{
    if(!req.headers.authorization&&!allowAnonymous){res.writeHead(401);res.end();return;}
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({version:sample.version,pid:sample.pid}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  await writeFile(file,JSON.stringify({...sample,url:`http://127.0.0.1:${server.address().port}`}));
  const options={verifyProcess:()=>true};
  assert.equal((await readSharedOpenCodeService(file,'/trusted/opencode',options)).pid,sample.pid);
  allowAnonymous=true;
  await assert.rejects(readSharedOpenCodeService(file,'/trusted/opencode',options),/unavailable/);
});

test('descriptor replacement during a probe fails closed and later reads pick up new credentials',async t=>{
  const {file}=await fixture(t);
  const key=createHash('sha256').update('second fixture').digest('hex');
  const next={...sample,password:key};
  await assert.rejects(readSharedOpenCodeService(file,'/trusted/opencode',{
    verifyProcess:()=>true,
    probe:async()=>{await writeFile(file,JSON.stringify(next));return {pid:sample.pid,version:sample.version};}
  }),/unavailable/);
  const result=await readSharedOpenCodeService(file,'/trusted/opencode',ok);
  assert.equal(result.credential,next.password);
});
