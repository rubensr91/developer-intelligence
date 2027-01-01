import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { CAPACITY_JOURNAL_CANDIDATE as limit, encodeCapacityJournal, type CapacityJournal } from './delivery/diagnostic-capacity-journal';
import { capacityMonotonicSelectionDigest } from './delivery/diagnostic-capacity-pin';
import { createCapacityHttpPinAdapter } from './delivery/diagnostic-capacity-pin-http';
import { commitCapacityLive, inspectCapacityLive } from './delivery/diagnostic-capacity-store';
import { PinNodeStore, writePrivateCredentialFile } from './delivery/pin-node';

const digest = (v: string) => createHash('sha256').update(v).digest('hex');
const selection = { schemaVersion:1, profile:limit.profile, installationDigest:digest('installation'), firstBindingDigest:digest('binding') };
const selectionDigest = capacityMonotonicSelectionDigest(selection);
const initial: CapacityJournal = {schemaVersion:3,mode:'offline-capacity-journal',profile:limit.profile,bindingDigest:selection.firstBindingDigest,
  posts:0,requests:[],ancestors:[],lastPostAt:null,lastFingerprint:null};
const posted: CapacityJournal = {...initial,posts:1,requests:[{id:'MSG-A',digest:digest('request')}],lastPostAt:'2026-01-01T00:01:00.000Z',lastFingerprint:digest('state')};
const rotated: CapacityJournal = {...posted,bindingDigest:digest('second'),posts:0,requests:[],ancestors:posted.requests};

async function server(t: TestContext, source: string, args: string[]) {
  const child = spawn(process.execPath,['--import','tsx','--eval',source,...args],{cwd:join(__dirname,'..'),stdio:['ignore','pipe','ignore']});
  let alive: ChildProcess | null = child;
  t.after(async () => { if (alive && alive.exitCode === null && alive.signalCode === null) { alive.kill(); await once(alive,'exit'); } alive=null; });
  const port = await new Promise<number>((ok,fail) => {
    let output='';
    const timer=setTimeout(()=>fail(Error('fixture startup timeout')),10000);
    child.once('error',()=>{clearTimeout(timer);fail(Error('fixture failed'));});
    child.once('exit',()=>{clearTimeout(timer);fail(Error('fixture exited'));});
    child.stdout!.on('data',(b:Buffer)=>{
      output+=b.toString();
      if(output.length>100) {clearTimeout(timer);fail(Error('invalid fixture startup'));return;}
      if(output.includes('\n')) {clearTimeout(timer);const n=Number(output.trim()); if(Number.isInteger(n)&&n>0&&n<=65535)ok(n);else fail(Error('invalid fixture port'));}
    });
  });
  return {child,origin:'http://127.0.0.1:'+port};
}
function fixture(t: TestContext) {
  const parent=realpathSync(mkdtempSync(join(tmpdir(),'di-capacity-http-')));
  const root=join(parent,'checkout'),dir=join(parent,'local'),remote=join(parent,'remote'),credentials=join(parent,'credential');
  for(const p of [root,dir,remote,credentials])mkdirSync(p,{mode:0o700});
  const db=new PinNodeStore(remote);
  const writer=db.enroll({installationId:'fixture',role:'writer',selectionDigest});
  const reader=db.grantReader({installationId:writer.installationId});
  const path=join(credentials,'writer.json'),readerPath=join(credentials,'reader.json');
  writePrivateCredentialFile(path,JSON.stringify({schemaVersion:1,installationId:writer.installationId,role:'writer',credential:writer.credential}));
  writePrivateCredentialFile(readerPath,JSON.stringify({schemaVersion:1,installationId:writer.installationId,role:'reader',credential:reader.credential}));
  db.close();
  t.after(()=>rmSync(parent,{recursive:true,force:true}));
  return {parent,root,dir,remote,writer,readerPath,path,config:(origin:string)=>({schemaVersion:1,origin,installationId:writer.installationId,selectionDigest,credentialFile:path,checkoutRoot:root,storeDir:dir})};
}
const actualServer = `
const {PinNodeStore,createPinNodeHttpServer}=require('./src/delivery/pin-node');
const db=new PinNodeStore(process.argv[1]);
if(process.argv[2]==='lose'){
 const real=db.casPin.bind(db);db.casPin=(...args)=>{real(...args);process.exit(0)};
}
const server=createPinNodeHttpServer(db);
server.listen(0,'127.0.0.1',()=>console.log(server.address().port));
process.on('SIGTERM',()=>{server.close(()=>{db.close();process.exit(0)})});
`;
const blocked=/blocked/;

test('candidate HTTP writer uses actual separate SQLite server and preserves exact durable state across rotation',async t=>{
  const f=fixture(t), net=await server(t,actualServer,[f.remote]);
  const start=performance.now();
  let current=true;
  const adapter=createCapacityHttpPinAdapter(f.config(net.origin),()=>{if(!current)throw Error('revoked local guard');});
  assert.equal(adapter.readPin().pin.sequence,0);
  assert.equal(commitCapacityLive(f.dir,f.root,selection,adapter,'anchor',encodeCapacityJournal(initial)).sequence,1);
  assert.equal(commitCapacityLive(f.dir,f.root,selection,adapter,'post',encodeCapacityJournal(posted)).sequence,2);
  assert.equal(commitCapacityLive(f.dir,f.root,selection,adapter,'rotation',encodeCapacityJournal(rotated)).sequence,3);
  assert.equal(inspectCapacityLive(f.dir,f.root,selection,adapter).sequence,3);
  assert.equal(adapter.readPin().pin.sequence,3);
  assert.deepEqual(readFileSync(join(f.dir,'live.json')),encodeCapacityJournal(rotated));
  current=false;assert.throws(()=>adapter.readPin(),blocked);current=true;
  // Restoring only the local live bytes cannot match the independent pin.
  writeFileSync(join(f.dir,'live.json'),encodeCapacityJournal(initial));
  assert.throws(()=>inspectCapacityLive(f.dir,f.root,selection,adapter),blocked);
  t.diagnostic('Three durable HTTP transactions, independent process, readbacks and rollback rejection: '+Math.round(performance.now()-start)+'ms');
});

test('wrong role, installation, selection, unsafe credential and nonloopback origin are blocked',async t=>{
  const f=fixture(t), net=await server(t,actualServer,[f.remote]);const cfg=f.config(net.origin);
  for(const config of [{...cfg,credentialFile:f.readerPath},{...cfg,installationId:'other'},{...cfg,selectionDigest:digest('other')}])
    assert.throws(()=>createCapacityHttpPinAdapter(config,()=>{}).readPin(),blocked);
  for(const origin of ['http://localhost:9000','http://127.0.0.1:9000/','http://127.0.0.1:9000@localhost','https://127.0.0.1:9000'])
    assert.throws(()=>createCapacityHttpPinAdapter({...cfg,origin},()=>{}),blocked);
  chmodSync(f.path,0o644);
  assert.throws(()=>createCapacityHttpPinAdapter(cfg,()=>{}).readPin(),blocked);
  chmodSync(f.path,0o600);
  assert.equal(createCapacityHttpPinAdapter(cfg,()=>{}).readPin().pin.sequence,0);
  assert.deepEqual(readdirSync(f.dir),[]);
});

test('actual committed CAS with disconnected HTTP response retains evidence, refuses replay',async t=>{
  const f=fixture(t), net=await server(t,actualServer,[f.remote,'lose']);
  const a=createCapacityHttpPinAdapter(f.config(net.origin),()=>{});
  assert.throws(()=>commitCapacityLive(f.dir,f.root,selection,a,'anchor',encodeCapacityJournal(initial)),blocked);
  assert.deepEqual(readdirSync(f.dir).sort(),['next-live.json','transition.json','writer.lock']);
  const replacement=await server(t,actualServer,[f.remote]);
  const b=createCapacityHttpPinAdapter(f.config(replacement.origin),()=>{});
  assert.equal(b.readPin().pin.sequence,1);
  // Deliberate direct test of the server's idempotent reply: the adapter
  // refuses it as proof of a new CAS. The durable store never calls it again.
  const intent=JSON.parse(readFileSync(join(f.dir,'transition.json'),'utf8'));
  assert.throws(()=>b.casPin(intent.casRequest),blocked);
  assert.throws(()=>commitCapacityLive(f.dir,f.root,selection,b,'anchor',encodeCapacityJournal(initial)),blocked);
  assert.throws(()=>inspectCapacityLive(f.dir,f.root,selection,b),blocked);
  assert.equal(b.readPin().pin.sequence,1);
});

const badServer=`
const {createServer}=require('node:http');const fs=require('node:fs');
const count=process.argv[1],mode=process.argv[2],selection=process.argv[3];
const server=createServer((req,res)=>{
 fs.appendFileSync(count,'request\\n');
 const body={schemaVersion:1,installationId:'fixture',role:'writer',pin:{selectionDigest:selection,sequence:0,head:null}};
 if(mode==='redirect'){res.writeHead(302,{location:'/other'});res.end();return}
 if(mode==='hang'){return}
 res.setHeader('content-type','application/json; charset=utf-8');
 if(mode==='large'){res.end('x'.repeat(4097));return}
 if(mode==='duplicate'){res.end(JSON.stringify(body).replace('"schemaVersion":1','"schemaVersion":1,"schemaVersion":1'));return}
 if(mode==='wrong'){body.pin.sequence=5;res.end(JSON.stringify(body));return}
 res.end(JSON.stringify(body));
});
server.listen(0,'127.0.0.1',()=>console.log(server.address().port));
`;
test('HTTP responses are bounded, never redirected or retried',async t=>{
  const f=fixture(t);
  for(const mode of ['redirect','large','duplicate','wrong','hang']){
    await t.test(mode,async st=>{
      const count=join(f.parent,mode); const net=await server(st,badServer,[count,mode,selectionDigest]);
      const a=createCapacityHttpPinAdapter(f.config(net.origin),()=>{});
      assert.throws(()=>a.readPin(),blocked);
      assert.equal(readFileSync(count,'utf8'),'request\n');
    });
  }
});
