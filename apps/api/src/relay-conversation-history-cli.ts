import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { localRelayConfig,privateRelayFile } from './delivery/relay-local-config';
import { collectRelayConversationHistory,createRelayConversationObserver } from './delivery/relay-conversation-history-observer';

const invalid=():never=>{throw new Error('Relay conversation history: explicit scope and local opt-in required');};
export function parseConversationHistoryArgs(args:string[]){
 if(args.length===0||(args.length===1&&args[0]==='--help'))return null;
 const values=new Map<string,string|true>();
 for(let i=0;i<args.length;i++){
  const flag=args[i];if(values.has(flag))return invalid();
  if(flag==='--execute'||flag==='--watch'){values.set(flag,true);continue;}
  if(!['--config','--history-dir','--base-ref','--head-ref'].includes(flag)||!args[i+1]||args[i+1].startsWith('--'))return invalid();
  values.set(flag,args[++i]);
 }
 if(!['--execute','--config','--history-dir','--base-ref','--head-ref'].every(k=>values.has(k)))return invalid();
 return {configPath:String(values.get('--config')),historyDir:String(values.get('--history-dir')),baseRef:String(values.get('--base-ref')),headRef:String(values.get('--head-ref')),watch:values.has('--watch')};
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===pathToFileURL(__filename).href){
 (async()=>{
  let pem:Buffer|undefined;const stop=new AbortController(),cancel=()=>stop.abort();
  try{
   const args=parseConversationHistoryArgs(process.argv.slice(2));
   if(!args){console.log(JSON.stringify({mode:'preview',usage:'--config PATH --history-dir DIR --base-ref REF --head-ref REF [--watch] --execute',readOnly:true,executionAuthorized:false}));return;}
   process.on('SIGINT',cancel);process.on('SIGTERM',cancel);
   const config=localRelayConfig(args.configPath);pem=privateRelayFile(config.privateKeyPath);
   const observer=createRelayConversationObserver(config.github,{baseRef:args.baseRef,headRef:args.headRef},pem);
   const result=await collectRelayConversationHistory(args.historyDir,resolve(__dirname,'../../..'),observer,stop.signal,{watch:args.watch});
   console.log(JSON.stringify(result));
  }catch{console.error('Relay conversation history unavailable or blocked; no mailbox writes.');process.exitCode=1;}
  finally{process.off('SIGINT',cancel);process.off('SIGTERM',cancel);pem?.fill(0);}
 })();
}
