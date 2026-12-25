import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { decodeDeliveryJson } from './delivery/snapshots';
import { readRelaySpool, watchRelayInbox } from './delivery/relay-watch';
import { createGitHubRelayTransport, parseGitHubRelayConfig, relayEnvelopeConfirmation } from './delivery/relay-github';

const MAX_FILE=32768, MAX_MESSAGE=4096;
const invalid=():never=>{throw new Error('Invalid local relay input');};
function privateFile(path:string):Buffer{
  if(!isAbsolute(path)||resolve(path)!==path||realpathSync(path)!==path||process.getuid===undefined)return invalid();
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const s=fstatSync(fd);
    if(!s.isFile()||s.uid!==process.getuid()||(s.mode&0o077)!==0||s.nlink!==1||s.size<=0||s.size>MAX_FILE)return invalid();
    const out=Buffer.alloc(s.size),n=readSync(fd,out,0,out.length,null);
    if(n!==out.length||fstatSync(fd).size!==s.size)return invalid();return out;
  }finally{closeSync(fd);}
}
function messageFromStdin():string{
  if(process.stdin.isTTY)return invalid();
  const bytes=Buffer.alloc(MAX_MESSAGE+1);let n=0;
  while(n<bytes.length){const count=readSync(0,bytes,n,bytes.length-n,null);if(!count)break;n+=count;}
  if(n<1||n>MAX_MESSAGE)return invalid();return new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,n)).trim();
}
function parseArgs(args:string[]){
  if(!args.length||(args.length===1&&args[0]==='--help'))return{command:'help',flags:new Map<string,string>()};
  const command=args[0],flags=new Map<string,string>();
  if(!['preview','check','inbox','hello','send','watch','read-spool'].includes(command))return invalid();
  for(let i=1;i<args.length;i++){
    const flag=args[i];if(flags.has(flag))return invalid();
    if(flag==='--execute'){flags.set(flag,'true');continue;}
    if(flag!=='--config'&&flag!=='--confirm'&&flag!=='--spool')return invalid();
    const value=args[++i];if(!value||value.startsWith('--')||value.length>4096)return invalid();flags.set(flag,value);
  }
  if(command==='preview'){if(flags.size)return invalid();}
  else if(command==='read-spool'){if(flags.size!==1||!flags.has('--spool'))return invalid();}
  else if(flags.get('--execute')!=='true'||!flags.has('--config')||(command==='send')!==flags.has('--confirm')||
    (command==='watch')!==flags.has('--spool'))return invalid();
  return {command,flags};
}
async function main(){
  const {command,flags}=parseArgs(process.argv.slice(2));
  if(command==='help'){console.log(JSON.stringify({mode:'manual-opt-in',network:false,executionAuthorized:false,commands:[
    'preview < envelope.json','check --config /absolute/private/config.json --execute','inbox --config /absolute/private/config.json --execute',
    'hello --config /absolute/private/config.json --execute (one fixed heartbeat)',
    'watch --config /absolute/private/config.json --spool /absolute/private/relay-inbox.json --execute (passive poll until stopped)',
    'read-spool --spool /absolute/private/relay-inbox.json (no network)',
    'send --config /absolute/private/config.json --execute --confirm DIGEST < envelope.json',
  ]},null,2));return;}
  if(command==='preview'){console.log(JSON.stringify({digest:relayEnvelopeConfirmation(messageFromStdin()),network:false,executionAuthorized:false}));return;}
  if(command==='read-spool'){console.log(JSON.stringify(readRelaySpool(flags.get('--spool')!),null,2));return;}
  const raw=z.strictObject({github:z.unknown(),privateKeyPath:z.string().min(1).max(4096)}).parse(decodeDeliveryJson(privateFile(flags.get('--config')!)));
  const config=parseGitHubRelayConfig(raw.github), key=privateFile(raw.privateKeyPath);
  try{
    const transport=createGitHubRelayTransport(config,key);
    let result:unknown;
    if(command==='check')result=await transport.check();
    else if(command==='inbox')result=await transport.inbox();
    else if(command==='watch'){
      const controller=new AbortController(),stop=()=>controller.abort();
      process.once('SIGINT',stop);process.once('SIGTERM',stop);
      try{result=await watchRelayInbox(flags.get('--spool')!,()=>transport.inbox(),controller.signal);}
      finally{process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);}
    }else if(command==='hello'){
      const b=config.binding,t=Date.now();
      const body=JSON.stringify({schemaVersion:1,mailboxId:b.mailboxId,sessionId:b.sessionId,taskId:b.taskId,runId:b.runId,attempt:b.attempt,
        messageId:'MSG-'+randomUUID().toUpperCase(),sender:'agent',receiver:'dot',kind:'heartbeat',
        createdAt:new Date(t).toISOString(),expiresAt:new Date(t+5*60_000).toISOString()});
      result=await transport.send(body,relayEnvelopeConfirmation(body));
    }else result=await transport.send(messageFromStdin(),flags.get('--confirm')!);
    console.log(JSON.stringify(result,null,2));
  }finally{key.fill(0);}
}
main().catch(e=>{
  // Do not leak provider response, secret, configuration or local paths.
  const reason=e instanceof Error&&e.message.startsWith('GitHub relay: ')?e.message:'Local relay: invalid configuration, credentials or provider response';
  console.error(JSON.stringify({status:'blocked-or-unknown',reason,executionAuthorized:false}));process.exitCode=1;
});
