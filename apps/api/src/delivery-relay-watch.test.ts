import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, writeFileSync, mkdirSync, symlinkSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { watchRelayInbox, readRelaySpool } from './delivery/relay-watch';
import { GitHubRelayTransientError } from './delivery/relay-github';
const now=new Date('2026-01-01T10:00:00.000Z');
test('passive watcher writes a private spool, reports fresh data and marks stop stale',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'di-relay-watch-')), path=join(dir,'relay-inbox.json');
  const controller=new AbortController();let polls=0;
  try{
    await watchRelayInbox(path,async()=>({messages:[{messageId:'MSG-ONE'}],mode:'synthetic'}),controller.signal,
      {clock:()=>now,delay:async()=>{
        polls++;
        const value=readRelaySpool(path,now);
        assert.equal(value.stale,false);assert.equal(value.state,'observed');
        assert.equal(value.executionAuthorized,false);
        assert.equal(readRelaySpool(path,new Date(now.getTime()+121_000)).currentSnapshot,null);
        assert.equal(statSync(path).mode&0o777,0o600);
        controller.abort();
      }});
    assert.equal(polls,1);
    const stopped=readRelaySpool(path,now);assert.equal(stopped.state,'stopped');assert.equal(stopped.stale,true);assert.equal(stopped.currentSnapshot,null);
    assert.equal(existsSync(path+'.lock'),false);
  }finally{rmSync(dir,{recursive:true,force:true});}
});
test('failed poll keeps last snapshot untrusted, refuses another watcher and symlink destinations',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'di-relay-watch-')),path=join(dir,'relay-inbox.json');
  const c=new AbortController();let n=0;
  try{
    await assert.rejects(watchRelayInbox(path,async()=>{if(n++)throw Error('offline');return{messages:[]};},c.signal,{clock:()=>now,delay:async()=>{}}),/unknown/);
    const unknown=readRelaySpool(path,now);assert.equal(unknown.state,'unknown');assert.equal(unknown.currentSnapshot,null);
    writeFileSync(path+'.lock','fixture',{mode:0o600});await assert.rejects(watchRelayInbox(path,async()=>({}),c.signal));
    rmSync(path+'.lock');rmSync(path);const target=join(dir,'target');writeFileSync(target,'fixture');symlinkSync(target,path);
    await assert.rejects(watchRelayInbox(path,async()=>({}),c.signal));
    const broad=join(dir,'broad');mkdirSync(broad,{mode:0o755});
    await assert.rejects(watchRelayInbox(join(broad,'relay-inbox.json'),async()=>({}),c.signal));
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('read-only watcher backs off only on explicit transient provider errors and recovers without stale authorization',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'di-relay-backoff-')),path=join(dir,'relay-inbox.json'),c=new AbortController();
  const waits:number[]=[];let polls=0;
  try{
    await watchRelayInbox(path,async()=>{if(polls++===0)throw new GitHubRelayTransientError(90_000);return{messages:[]};},c.signal,{
      clock:()=>now,delay:async(_signal,ms)=>{waits.push(ms);
        if(waits.length===1){assert.equal(readRelaySpool(path,now).state,'unknown');assert.equal(readRelaySpool(path,now).currentSnapshot,null);}
        else{assert.equal(readRelaySpool(path,now).state,'observed');c.abort();}
      }
    });
    assert.deepEqual(waits,[90_000,60_000]);assert.equal(polls,2);
  }finally{rmSync(dir,{recursive:true,force:true});}
});
