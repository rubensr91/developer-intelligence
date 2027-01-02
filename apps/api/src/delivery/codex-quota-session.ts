import { randomUUID } from 'node:crypto';
import type { Readable, Writable } from 'node:stream';
import { decodeDeliveryJson } from './snapshots';
import { codexQuotaResult,type CodexQuotaBinding,type CodexQuotaReason,type CodexQuotaResult } from './codex-quota-reader';

const MAX_FRAME=65_536,MAX_TOTAL=131_072,MAX_FRAMES=32,DEADLINE=10_000;
const object=(o:unknown):o is Record<string,unknown>=>typeof o==='object'&&o!==null&&!Array.isArray(o);
type Request={id:string;phase:'initialize'|'account'|'account-ready'|'read';started:number;readSent:boolean;invalidated:boolean;replyObserved:boolean;resolve:(r:CodexQuotaResult)=>void;timer:ReturnType<typeof setTimeout>};
type Change='quota-changed'|'account-changed'|'transport-lost';

/** One dedicated stdio connection, initialized at most once. Notifications
 * invalidate, never supply capacity or trigger their own network request.
 * No server request is answered. All request/idle input is bounded. */
export function createCodexQuotaSession(binding:CodexQuotaBinding,source:Readable,destination:Writable,
  changed:(reason:Change)=>void,clock:()=>number=Date.now,permitRead:()=>boolean=()=>true){
  if(!/^ACCOUNT-[A-Z0-9][A-Z0-9_-]{0,62}$/.test(binding.accountId)||!/^POOL-[A-Z0-9][A-Z0-9_-]{0,62}$/.test(binding.poolId))throw new Error('Invalid quota binding');
  let active:Request|null=null,initialized=false,closed:CodexQuotaReason|null=null,hadRead=false;
  let buffer=Buffer.alloc(0),frames=0,total=0,period=clock();
  function make(reason:CodexQuotaReason,r:Request|null,payload:unknown=null){
    return codexQuotaResult(binding,reason,clock(),r?.readSent??false,r?.replyObserved??false,payload);
  }
  function finish(reason:CodexQuotaReason,payload:unknown=null){
    const r=active;if(!r)return;active=null;clearTimeout(r.timer);
    if(clock()<r.started)reason='clock-regression';
    try{r.resolve(make(reason,r,reason==='observed'?payload:null));}catch{r.resolve(make('source-unavailable',r));}
  }
  function emitChange(reason:Change){try{changed(reason);}catch{terminate('source-unavailable',false);}}
  function terminate(reason:CodexQuotaReason,notify=true){
    if(closed)return;closed=reason;buffer=Buffer.alloc(0);finish(reason);
    source.off('data',onData);source.off('end',onEnd);source.off('close',onEnd);
    // Keep error listeners until owned child closes, avoiding unhandled EPIPE.
    if(notify&&hadRead)emitChange('transport-lost');
  }
  function send(value:unknown){
    if(closed)return;
    try{destination.write(JSON.stringify(value)+'\n',error=>{if(error)terminate('disconnected');});}
    catch{terminate('disconnected');}
  }
  function startRead(r:Request){
    if(!permitRead()){terminate('source-unavailable');return;}
    r.phase='read';r.id=randomUUID();r.readSent=true;hadRead=true;
    send({method:'account/rateLimits/read',id:r.id,params:{excludeResetCreditDetails:true,supportsLunaReserve:false}});
  }
  function onEnd(){terminate('disconnected');}
  function onData(chunk:Buffer|string){
    if(closed)return;
    const now=clock();
    if(now<period){terminate('clock-regression');return;}
    if(!active&&now-period>=60_000){period=now;frames=0;total=buffer.length;}
    if(!Buffer.isBuffer(chunk)||chunk.length>MAX_TOTAL-total){terminate('protocol-error');return;}
    total+=chunk.length;buffer=Buffer.concat([buffer,chunk]);
    let index:number,pending:Record<string,unknown>|null=null;
    while((index=buffer.indexOf(10))>=0){
      if(++frames>MAX_FRAMES||index===0||index>MAX_FRAME){terminate('protocol-error');return;}
      const line=buffer.subarray(0,index);buffer=buffer.subarray(index+1);
      let msg:unknown;try{msg=decodeDeliveryJson(line,MAX_FRAME);}catch{terminate('protocol-error');return;}
      if(!object(msg)||msg.jsonrpc!==undefined&&msg.jsonrpc!=='2.0'){terminate('protocol-error');return;}
      if(typeof msg.method==='string'){
        if(Object.hasOwn(msg,'id')){terminate('server-request');return;}
        if(Object.hasOwn(msg,'result')||Object.hasOwn(msg,'error')){terminate('protocol-error');return;}
        if((hadRead||active?.phase==='account-ready')&&msg.method==='account/updated'){
          emitChange('account-changed');terminate('refresh-required',false);return;
        }
        if(hadRead&&msg.method==='account/rateLimits/updated'){
          if(active?.readSent)active.invalidated=true;
          emitChange('quota-changed');if(closed)return;
        }
        continue;
      }
      const r=active;
      if(!r||msg.id!==r.id||Object.hasOwn(msg,'result')===Object.hasOwn(msg,'error')||pending!==null){terminate('protocol-error');return;}
      if(Object.hasOwn(msg,'error')){terminate('server-error');return;}
      if(!object(msg.result)){terminate('protocol-error');return;}
      if(r.phase==='initialize'){
        if(typeof msg.result.userAgent!=='string'||msg.result.userAgent.length<1||msg.result.userAgent.length>1024){terminate('protocol-error');return;}
        send({method:'initialized',params:{}});if(closed)return;
        if(!permitRead()){terminate('source-unavailable');return;}
        r.phase='account';r.id=randomUUID();
        send({method:'account/read',id:r.id,params:{refreshToken:false}});if(closed)return;
      }else if(r.phase==='account'){
        if(!object(msg.result.account)||msg.result.account.type!=='chatgpt'){terminate('source-unavailable');return;}
        r.phase='account-ready';
      }else if(r.phase==='account-ready'){
        terminate('protocol-error');return;
      }else{r.replyObserved=true;pending=msg.result;}
    }
    if(buffer.length>MAX_FRAME){terminate('protocol-error');return;}
    if(active?.phase==='account-ready'&&buffer.length===0){
      initialized=true;
      startRead(active);
      return;
    }
    if(pending!==null&&active){
      if(active.invalidated||buffer.length!==0){finish('refresh-required');return;}
      try{
        const q=make('observed',active,pending).quota.pools[0];
        if(q?.state!=='fresh-complete'&&q?.state!=='fresh-partial'&&!(q?.state==='stale'&&q.windows.length>0)){finish('source-unavailable');return;}
        finish('observed',pending);
      }catch{finish('source-unavailable');}
    }
  }
  source.on('data',onData);source.on('end',onEnd);source.on('close',onEnd);source.on('error',onEnd);destination.on('error',onEnd);
  return {
    get closed(){return closed;},
    read():Promise<CodexQuotaResult>{
      if(closed)return Promise.resolve(make(closed,null));
      if(active)throw new Error('Quota request already active');
      const started=clock();
      if(started<period){terminate('clock-regression');return Promise.resolve(make('clock-regression',null));}
      // A partial frame from the old observation must not cross a read boundary.
      if(buffer.length){terminate('refresh-required');return Promise.resolve(make('refresh-required',null));}
      frames=0;total=0;period=started;
      return new Promise(resolve=>{
        const r:Request={id:randomUUID(),phase:'initialize',started,resolve,readSent:false,invalidated:false,replyObserved:false,timer:setTimeout(()=>terminate('timeout'),DEADLINE)};
        active=r;
        if(initialized)startRead(r);
        else send({method:'initialize',id:r.id,params:{clientInfo:{name:'developer_intelligence_quota',title:'Developer Intelligence quota',version:'0.1.0'},capabilities:{experimentalApi:false}}});
      });
    },
    close(){terminate('disconnected');},
  };
}
