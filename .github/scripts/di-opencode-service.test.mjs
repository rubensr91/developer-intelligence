import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chmod, mkdtemp, readFile, readlink, rm, symlink, realpath, writeFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, get } from 'node:http';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { isOpenCodeVersion, openCodeInfoContract, readSharedOpenCodeService, sharedOpenCodeIdentity, sharedOpenCodeAgent } from './di-opencode-service.mjs';
for (const ip of ['/usr/sbin/ip', '/sbin/ip', '/usr/bin/ip']) {
  const result = spawnSync(ip, ['link', 'set', 'lo', 'up'], { stdio: 'ignore' });
  if (!result.error && result.status === 0) break;
}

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

test('only a private exact loopback descriptor with matching process and contract is accepted',async t=>{
  const {file}=await fixture(t);
  const result=await readSharedOpenCodeService(file,'/trusted/opencode',ok);
  assert.equal(result.port,49100);assert.equal(result.pid,123);assert.equal(result.credential,sample.password);
  assert(!JSON.stringify(result.public).includes(sample.password));
  for(const entry of [
    {...sample,url:'http://localhost:49100'}, {...sample,url:'http://127.0.0.1:49100/path'},
    {...sample,url:'http://127.0.0.1:80'}, {...sample,version:'unsupported'}, {...sample,version:'2.7'},
    {...sample,version:'02.7.0'}, {...sample,version:2},
    {...sample,pid:1}, {...sample,password:''}, {...sample,extra:'private'}
  ]){
    await writeFile(file,JSON.stringify(entry));
    await assert.rejects(readSharedOpenCodeService(file,'/trusted/opencode',ok),/unavailable/);
  }
});

test('any syntactically valid version is accepted without an allowlist while descriptor/server mismatch fails closed',async t=>{
  const {file}=await fixture(t);
  for(const version of ['2.6.7','2.6.8','2.7.0','3.0.0-rc.1']){
    const next={...sample,version};
    await writeFile(file,JSON.stringify(next),{mode:0o600});
    const result=await readSharedOpenCodeService(file,'/trusted/opencode',{
      verifyProcess:()=>witness,probe:async()=>({version,pid:123})
    });
    assert.equal(result.public.version,version);
    assert.equal(result.credential,next.password);
  }
  await writeFile(file,JSON.stringify({...sample,version:'2.7.0'}),{mode:0o600});
  for(const info of [
    {version:'2.6.7',pid:123}, {version:'2.7.0',pid:124}, {version:'2.7.0'},
    {version:'unsupported',pid:123}, {version:2.7,pid:123}, {version:'2.7.0',pid:'123'},
    null, [], {version:'2.7.0',pid:123,extra:'allowed-contract-addition'}
  ]){
    const shouldAccept=info&&!Array.isArray(info)&&info.extra==='allowed-contract-addition';
    const call=readSharedOpenCodeService(file,'/trusted/opencode',{
      verifyProcess:()=>witness,probe:async()=>info
    });
    if(shouldAccept)assert.equal((await call).public.version,'2.7.0');
    else await assert.rejects(call,/unavailable/);
  }
});

test('version syntax and /api/info contract reject malformed shapes without rejecting innocuous metadata',()=>{
  for(const value of ['2.6.7','2.7.0','3.0.0-rc.1','2.6.7+build.5'])assert.equal(isOpenCodeVersion(value),true,value);
  for(const value of ['', '2.7', '02.7.0', 'v2.7.0', 'unsupported', '2.7.0/path', 2.7, null, undefined])assert.equal(isOpenCodeVersion(value),false,String(value));
  assert.equal(openCodeInfoContract({version:'2.7.0',pid:123,paths:{home:'/private'}},{version:'2.7.0',pid:123,requirePid:true}),true);
  for(const value of [null, [], {version:'unsupported'}, {version:2}, {version:'2.7.0',pid:0},
    {version:'2.7.0',pid:'123'}, {version:'2.7.0'}]) {
    assert.equal(openCodeInfoContract(value,{version:'2.7.0',pid:123,requirePid:true}),false);
  }
  assert.equal(openCodeInfoContract({version:'2.7.0',pid:999},{version:'2.7.0',pid:123,requirePid:true}),false);
  assert.equal(openCodeInfoContract({version:'2.7.0'},{version:'2.7.0',pid:123,requirePid:false}),true);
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

function firstLine(child) {
  return new Promise((resolve,reject)=>{
    let text='';
    const cleanup=()=>{clearTimeout(timer);child.stdout.off('data',onData);child.off('error',onError);child.off('exit',onExit);};
    const timer=setTimeout(()=>{cleanup();reject(new Error('child ready timeout'));},5000);
    const onData=chunk=>{text+=chunk;const end=text.indexOf('\n');if(end>=0){cleanup();resolve(text.slice(0,end).trim());}};
    const onError=error=>{cleanup();reject(error);};
    const onExit=()=>{cleanup();reject(new Error('child exited before ready'));};
    child.stdout.on('data',onData);child.once('error',onError);child.once('exit',onExit);
  });
}

async function stopChild(child) {
  if(!child||child.exitCode!==null||child.signalCode!==null)return;
  const closed=new Promise(resolve=>child.once('close',resolve));
  child.kill('SIGKILL');
  await Promise.race([closed,new Promise(resolve=>setTimeout(resolve,1000))]);
}

async function stopGroup(child) {
  if(!child||child.exitCode!==null||child.signalCode!==null)return;
  try{process.kill(-child.pid,'SIGKILL');}catch{child.kill('SIGKILL');}
  await Promise.race([new Promise(resolve=>child.once('close',resolve)),new Promise(resolve=>setTimeout(resolve,1000))]);
}

async function waitForFile(file,needle,timeout=2000) {
  const end=Date.now()+timeout;
  while(Date.now()<end){
    try{if((await readFile(file,'utf8')).includes(needle))return true;}catch{/* not created yet */}
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  return false;
}

async function waitForPendingConnection(port,timeout=1000) {
  const target='0100007F:'+port.toString(16).padStart(4,'0').toUpperCase();
  const end=Date.now()+timeout;
  while(Date.now()<end){
    const rows=readFileSync('/proc/net/tcp','utf8').trim().split('\n').slice(1).map(line=>line.trim().split(/\s+/));
    if(rows.some(row=>row[3]!=='0A'&&(row[1]===target||row[2]===target)))return true;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  return false;
}

function requestThroughAgent(agent,port,timeout=2500) {
  return new Promise(resolve=>{
    const started=Date.now();
    let settled=false,timer;
    const finish=value=>{
      if(settled)return;
      settled=true;clearTimeout(timer);resolve({...value,elapsedMs:Date.now()-started});
    };
    const req=get({hostname:'127.0.0.1',port,path:'/api/info',agent,headers:{
      authorization:'Basic '+Buffer.from('opencode:fixture-secret').toString('base64')
    }},res=>{res.resume();res.on('end',()=>finish({outcome:'response',status:res.statusCode}));});
    req.on('error',error=>finish({outcome:'error',message:error.message}));
    timer=setTimeout(()=>{finish({outcome:'test-timeout'});req.destroy();},timeout);
  });
}

test('real TCP_DEFER_ACCEPT server is accepted through verified listener',async t=>{
  const available=spawnSync('python3',['-c','import socket; socket.TCP_DEFER_ACCEPT'],{stdio:'ignore'});
  if(available.error||available.status!==0)return t.skip('python3 TCP_DEFER_ACCEPT unavailable');
  const script=`
import base64,json,os,socket,sys
key=sys.argv[1]
server=socket.socket(socket.AF_INET,socket.SOCK_STREAM)
server.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1)
server.setsockopt(socket.IPPROTO_TCP,socket.TCP_DEFER_ACCEPT,1)
server.bind(('127.0.0.1',0))
server.listen(16)
print(server.getsockname()[1],flush=True)
expected='Basic '+base64.b64encode(('opencode:'+key).encode()).decode()
while True:
    conn,_=server.accept()
    try:
        data=b''
        while b'\\r\\n\\r\\n' not in data and len(data)<16384:
            chunk=conn.recv(4096)
            if not chunk: break
            data+=chunk
        lines=data.decode('latin1').split('\\r\\n')
        while lines and lines[0]=='': lines.pop(0)
        authorization=''
        for line in lines[1:]:
            if ':' in line:
                name,value=line.split(':',1)
                if name.strip().lower()=='authorization': authorization=value.strip()
        if authorization==expected:
            body=json.dumps({'version':'2.6.6','pid':os.getpid()}).encode()
            conn.sendall(b'HTTP/1.1 200 OK\\r\\nContent-Type: application/json\\r\\nContent-Length: '+str(len(body)).encode()+b'\\r\\nConnection: close\\r\\n\\r\\n'+body)
        else:
            conn.sendall(b'HTTP/1.1 401 Unauthorized\\r\\nContent-Length: 0\\r\\nConnection: close\\r\\n\\r\\n')
    except Exception:
        pass
    finally:
        conn.close()
`;
  const child=spawn('python3',['-u','-c',script,key],{stdio:['ignore','pipe','ignore']});
  t.after(()=>stopChild(child));
  const port=Number(await firstLine(child));
  assert.ok(Number.isInteger(port)&&port>0);
  const {file}=await fixture(t);
  const binary=await readlink(`/proc/${child.pid}/exe`);
  await writeFile(file,JSON.stringify({...sample,pid:child.pid,url:`http://127.0.0.1:${port}`}),{mode:0o600});
  const target=await readSharedOpenCodeService(file,binary);
  assert.equal(target.pid,child.pid);assert.equal(target.port,port);
});

test('strict HTTP parser receives only a valid request line from the shared agent',async t=>{
  const {dir,file}=await fixture(t);
  const log=join(dir,'requests.log');
  const expected='Basic '+Buffer.from(`opencode:${key}`).toString('base64');
  const child=spawn(process.execPath,['-e',`
    const net=require('node:net'),fs=require('node:fs');
    const log=process.env.DI_TEST_LOG,expected=process.env.DI_TEST_AUTH;
    const mark=line=>fs.appendFileSync(log,line+'\\n');
    const server=net.createServer(socket=>{
      let data=Buffer.alloc(0);
      socket.on('data',chunk=>{
        data=Buffer.concat([data,chunk]);
        const end=data.indexOf('\\r\\n\\r\\n');
        if(end<0)return;
        const head=data.subarray(0,end).toString('latin1');
        if(!head.startsWith('GET /api/info HTTP/1.1\\r\\n'))mark('BAD_PREFIX');
        else mark('REQUEST');
        const match=/^authorization:\\s*(.+)$/im.exec(head);
        if(match&&match[1].trim()===expected){
          const body=JSON.stringify({version:'2.6.6',pid:process.pid});
          socket.end('HTTP/1.1 200 OK\\r\\nContent-Type: application/json\\r\\nContent-Length: '+Buffer.byteLength(body)+'\\r\\nConnection: close\\r\\n\\r\\n'+body);
        }else{
          socket.end('HTTP/1.1 401 Unauthorized\\r\\nContent-Length: 0\\r\\nConnection: close\\r\\n\\r\\n');
        }
      });
    });
    server.listen(0,'127.0.0.1',()=>process.stdout.write('READY '+server.address().port+'\\n'));
  `],{env:{...process.env,DI_TEST_LOG:log,DI_TEST_AUTH:expected},stdio:['ignore','pipe','ignore']});
  t.after(()=>stopChild(child));
  const ready=/^READY (\d+)$/.exec(await firstLine(child));
  assert.ok(ready);
  const port=Number(ready[1]);
  const binary=await readlink(`/proc/${child.pid}/exe`);
  await writeFile(file,JSON.stringify({...sample,pid:child.pid,url:`http://127.0.0.1:${port}`}),{mode:0o600});
  const target=await readSharedOpenCodeService(file,binary);
  assert.equal(target.pid,child.pid);assert.equal(target.port,port);
  const observed=await readFile(log,'utf8');
  assert.equal(observed.includes('BAD_PREFIX'),false);
  assert.equal(observed.includes('REQUEST'),true);
});

test('delayed accept inode 0 past verification deadline fails closed without Authorization',async t=>{
  const {dir}=await fixture(t);
  const log=join(dir,'pending.log');
  const child=spawn(process.execPath,['-e',`
    const http=require('node:http'),fs=require('node:fs');
    const log=process.env.DI_TEST_LOG;
    const mark=line=>fs.appendFileSync(log,line+'\\n');
    const server=http.createServer((req,res)=>{
      if(req.headers.authorization)mark('AUTH_LEAK');else mark('REQUEST');
      res.writeHead(401);res.end();
    });
    server.on('connection',socket=>socket.on('data',chunk=>{
      if(/authorization/i.test(chunk.toString('latin1')))mark('AUTH_LEAK');
    }));
    server.listen(0,'127.0.0.1',()=>{
      process.stdout.write('READY '+server.address().port+'\\n');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,1500);
      mark('UNBLOCKED');
      setTimeout(()=>{mark('DONE');process.exit(0);},300);
    });
  `],{env:{...process.env,DI_TEST_LOG:log},stdio:['ignore','pipe','ignore']});
  t.after(()=>stopChild(child));
  const ready=/^READY (\d+)$/.exec(await firstLine(child));
  assert.ok(ready);
  const port=Number(ready[1]);
  const identity=sharedOpenCodeIdentity(child.pid,port,await readlink(`/proc/${child.pid}/exe`));
  assert.ok(identity);
  const agent=sharedOpenCodeAgent(identity);
  t.after(()=>agent.destroy());
  const result=await requestThroughAgent(agent,port);
  assert.equal(result.outcome,'error');
  assert.match(result.message,/verification timeout/i);
  assert.doesNotMatch(result.message,/identity unverified/i);
  assert.equal(await waitForFile(log,'DONE',3000),true);
  const observed=await readFile(log,'utf8').catch(()=> '');
  assert.equal(observed.includes('AUTH_LEAK'),false);
  assert.equal(observed.includes('REQUEST'),false);
});

test('accepted socket owned by another PID fails closed without Authorization',async t=>{
  const available=spawnSync('python3',['-c','import os,socket'],{stdio:'ignore'});
  if(available.error||available.status!==0)return t.skip('python3 unavailable');
  const {dir}=await fixture(t);
  const log=join(dir,'peer.log');
  const script=`
import os,socket,sys,time
log=sys.argv[1]
server=socket.socket(socket.AF_INET,socket.SOCK_STREAM)
server.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1)
server.bind(('127.0.0.1',0))
server.listen(16)
print(server.getsockname()[1],flush=True)
pid=os.fork()
if pid==0:
    try:
        conn,_=server.accept()
        with open(log,'a') as f: f.write('ACCEPTED\\n')
        conn.settimeout(0.5)
        data=b''
        try:
            while True:
                chunk=conn.recv(4096)
                if not chunk: break
                data+=chunk
                if b'\\r\\n\\r\\n' in data: break
        except Exception:
            pass
        with open(log,'a') as f:
            f.write('AUTH_LEAK\\n' if b'authorization' in data.lower() else 'NO_AUTH\\n')
        conn.close()
    except Exception:
        with open(log,'a') as f: f.write('CHILD_ERR\\n')
    os._exit(0)
else:
    os.waitpid(pid,0)
    while True: time.sleep(1)
`;
  const child=spawn('python3',['-u','-c',script,log],{detached:true,stdio:['ignore','pipe','ignore']});
  t.after(()=>stopGroup(child));
  const port=Number(await firstLine(child));
  assert.ok(Number.isInteger(port)&&port>0);
  const identity=sharedOpenCodeIdentity(child.pid,port,await readlink(`/proc/${child.pid}/exe`));
  assert.ok(identity);
  const agent=sharedOpenCodeAgent(identity);
  t.after(()=>agent.destroy());
  const result=await requestThroughAgent(agent,port);
  assert.equal(result.outcome,'error');
  assert.match(result.message,/unavailable|verification timeout/i);
  assert.doesNotMatch(result.message,/identity unverified/i);
  assert.equal(await waitForFile(log,'NO_AUTH',2000),true);
  const observed=await readFile(log,'utf8');
  assert.equal(observed.includes('ACCEPTED'),true);
  assert.equal(observed.includes('AUTH_LEAK'),false);
});

test('listener identity change during accept wait fails closed without Authorization',async t=>{
  const {dir}=await fixture(t);
  const log=join(dir,'identity.log');
  const logA=join(dir,'identity-a.log');
  const releaseA=join(dir,'identity-a.release');
  const childA=spawn(process.execPath,['-e',`
    const http=require('node:http'),fs=require('node:fs');
    const log=process.env.DI_TEST_LOG,release=process.env.DI_TEST_RELEASE;
    const mark=line=>fs.appendFileSync(log,line+'\\n');
    let received='';
    const server=http.createServer((req,res)=>{res.writeHead(401);res.end();});
    server.on('connection',socket=>{
      mark('ACCEPTED');
      socket.on('data',chunk=>{received+=chunk.toString('latin1');});
      socket.on('close',()=>{
        mark('BYTES_'+received.length);
        if(/authorization/i.test(received))mark('AUTH_LEAK');
        mark('DRAINED');
      });
    });
    server.listen({port:0,host:'127.0.0.1',reusePort:true},()=>{
      process.stdout.write('READY '+server.address().port+'\\n');
      const end=Date.now()+5000;
      while(!fs.existsSync(release)&&Date.now()<end)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);
      if(!fs.existsSync(release)){mark('RELEASE_TIMEOUT');process.exit(1);}
    });
  `],{env:{...process.env,DI_TEST_LOG:logA,DI_TEST_RELEASE:releaseA},stdio:['ignore','pipe','ignore']});
  t.after(()=>stopChild(childA));
  const ready=/^READY (\d+)$/.exec(await firstLine(childA));
  assert.ok(ready);
  const port=Number(ready[1]);
  const identity=sharedOpenCodeIdentity(childA.pid,port,await readlink(`/proc/${childA.pid}/exe`));
  assert.ok(identity);
  const agent=sharedOpenCodeAgent(identity);
  t.after(()=>agent.destroy());
  const childB=spawn(process.execPath,['-e',`
    const http=require('node:http'),fs=require('node:fs');
    const port=Number(process.env.DI_TEST_PORT),log=process.env.DI_TEST_LOG;
    const mark=line=>fs.appendFileSync(log,line+'\\n');
    const server=http.createServer((req,res)=>{
      if(req.headers.authorization)mark('AUTH_LEAK');else mark('REQUEST');
      res.writeHead(401);res.end();
    });
    server.on('connection',socket=>socket.on('data',chunk=>{
      if(/authorization/i.test(chunk.toString('latin1')))mark('AUTH_LEAK');
    }));
    server.once('error',error=>{mark('ERROR_'+error.code);process.exit(1);});
    process.stdin.setEncoding('utf8');
    process.stdin.once('data',()=>{
      server.listen({port,host:'127.0.0.1',reusePort:true},()=>mark('LISTENING'));
    });
    process.stdout.write('READY\\n');
    setTimeout(()=>process.exit(0),5000);
  `],{env:{...process.env,DI_TEST_PORT:String(port),DI_TEST_LOG:log},stdio:['pipe','pipe','ignore']});
  t.after(()=>stopChild(childB));
  assert.equal(await firstLine(childB),'READY');
  const request=requestThroughAgent(agent,port);
  assert.equal(await waitForPendingConnection(port),true);
  childB.stdin.write('GO\n');
  assert.equal(await waitForFile(log,'LISTENING'),true);
  const result=await request;
  assert.equal(result.outcome,'error');
  assert.match(result.message,/identity unverified/i);
  assert.doesNotMatch(result.message,/timeout/i);
  await writeFile(releaseA,'GO');
  assert.equal(await waitForFile(logA,'DRAINED'),true);
  const observedA=await readFile(logA,'utf8');
  assert.match(observedA,/ACCEPTED\n/);
  assert.match(observedA,/BYTES_0\n/);
  assert.equal(observedA.includes('AUTH_LEAK'),false);
  assert.equal(observedA.includes('RELEASE_TIMEOUT'),false);
  const observed=await readFile(log,'utf8').catch(()=> '');
  assert.equal(observed.includes('AUTH_LEAK'),false);
});

test('listener substitution before connect fails closed without Authorization',async t=>{
  const {dir}=await fixture(t);
  const log=join(dir,'before-connect.log');
  const childA=spawn(process.execPath,['-e',`
    const http=require('node:http');
    const server=http.createServer((req,res)=>{res.writeHead(401);res.end();});
    server.listen(0,'127.0.0.1',()=>{
      process.stdout.write('READY '+server.address().port+'\\n');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5000);
    });
  `],{stdio:['ignore','pipe','ignore']});
  t.after(()=>stopChild(childA));
  const ready=/^READY (\d+)$/.exec(await firstLine(childA));
  assert.ok(ready);
  const port=Number(ready[1]);
  const identity=sharedOpenCodeIdentity(childA.pid,port,await readlink(`/proc/${childA.pid}/exe`));
  assert.ok(identity);
  const marker=join(dir,'swap.marker');
  const ack=join(dir,'swap.ack');
  const client=spawn(process.execPath,['--input-type=module','-e',`
    import net from 'node:net';
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const original=net.createConnection;
    let swapped=false;
    net.createConnection=function(...args){
      if(!swapped){
        swapped=true;
        fs.writeFileSync(process.env.DI_TEST_MARKER,'1');
        const end=Date.now()+3000;
        while(!fs.existsSync(process.env.DI_TEST_ACK)){
          if(Date.now()>end)throw new Error('ack timeout');
        }
      }
      return original.apply(this,args);
    };
    syncBuiltinESMExports();
    const {sharedOpenCodeAgent}=await import(process.env.DI_TEST_HELPER);
    const {get}=await import('node:http');
    const identity=JSON.parse(process.env.DI_TEST_IDENTITY);
    const agent=sharedOpenCodeAgent(identity);
    const started=Date.now();
    const outcome=await new Promise(resolve=>{
      const req=get({hostname:'127.0.0.1',port:identity.port,path:'/api/info',agent,headers:{
        authorization:'Basic '+Buffer.from('opencode:fixture-secret').toString('base64')
      }},res=>{res.resume();res.on('end',()=>resolve({outcome:'response',status:res.statusCode}));});
      req.on('error',error=>resolve({outcome:'error',message:error.message}));
      setTimeout(()=>resolve({outcome:'timeout'}),3000);
    });
    console.log(JSON.stringify({...outcome,elapsedMs:Date.now()-started}));
    process.exit(0);
  `],{env:{
    ...process.env,
    DI_TEST_IDENTITY:JSON.stringify(identity),
    DI_TEST_MARKER:marker,
    DI_TEST_ACK:ack,
    DI_TEST_HELPER:new URL('./di-opencode-service.mjs',import.meta.url).href
  },stdio:['ignore','pipe','ignore']});
  t.after(()=>stopChild(client));
  const clientLine=firstLine(client);
  assert.equal(await waitForFile(marker,'1'),true);
  await stopChild(childA);
  const replacement=spawn(process.execPath,['-e',`
    const http=require('node:http'),fs=require('node:fs');
    const port=Number(process.env.DI_TEST_PORT),log=process.env.DI_TEST_LOG;
    const mark=line=>fs.appendFileSync(log,line+'\\n');
    const server=http.createServer((req,res)=>{
      if(req.headers.authorization)mark('AUTH_LEAK');else mark('REQUEST');
      res.writeHead(401);res.end();
    });
    server.on('connection',socket=>{
      mark('CONNECTION');
      socket.on('data',chunk=>{
        if(/authorization/i.test(chunk.toString('latin1')))mark('AUTH_LEAK');
      });
    });
    server.once('error',error=>{mark('ERROR_'+error.code);process.exit(1);});
    server.listen(port,'127.0.0.1',()=>mark('LISTENING'));
    setTimeout(()=>process.exit(0),5000);
  `],{env:{...process.env,DI_TEST_PORT:String(port),DI_TEST_LOG:log},stdio:['ignore','pipe','ignore']});
  t.after(()=>stopChild(replacement));
  assert.equal(await waitForFile(log,'LISTENING'),true);
  await writeFile(ack,'1');
  const result=JSON.parse(await clientLine);
  assert.equal(result.outcome,'error');
  assert.match(result.message,/identity unverified/i);
  assert.doesNotMatch(result.message,/timeout/i);
  assert.equal(await waitForFile(log,'CONNECTION'),true);
  await new Promise(resolve=>setTimeout(resolve,80));
  const observed=await readFile(log,'utf8');
  assert.equal(observed.includes('AUTH_LEAK'),false);
});
