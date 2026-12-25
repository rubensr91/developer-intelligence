import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { localRelayConfig, privateRelayFile, withLocalRelaySendLock } from './delivery/relay-local-config';
import { createGitHubRelayTransport } from './delivery/relay-github';
import { createLocalRelayMcp, type RelayMcpSend } from './delivery/relay-mcp-server';

function parseArgs(args:string[]){
  if(args[0]!=='--serve')throw new Error('Explicit serve required');
  const flags=new Map<string,string>();
  for(let i=1;i<args.length;i++){
    const flag=args[i];if(flags.has(flag))throw new Error('Invalid relay MCP arguments');
    if(flag==='--allow-send'){flags.set(flag,'true');continue;}
    if(flag!=='--spool'&&flag!=='--config')throw new Error('Invalid relay MCP arguments');
    const value=args[++i];if(!value||value.startsWith('--')||value.length>4096)throw new Error('Invalid relay MCP argument');
    flags.set(flag,value);
  }
  if(!flags.has('--spool')||!flags.has('--config'))throw new Error('Explicit binding and inbox required');
  return flags;
}
async function main(){
  const flags=parseArgs(process.argv.slice(2)),config=localRelayConfig(flags.get('--config')!);
  // No key or network on startup, regardless of enabled tool set.
  const send:RelayMcpSend|undefined=flags.has('--allow-send')?async(body,confirmation)=>{
    const key=privateRelayFile(config.privateKeyPath);
    try{return await withLocalRelaySendLock(flags.get('--config')!,()=>createGitHubRelayTransport(config.github,key).send(body,confirmation));}
    finally{key.fill(0);}
  }:undefined;
  const server=createLocalRelayMcp({spool:flags.get('--spool')!,binding:config.github.binding,send});
  await server.connect(new StdioServerTransport());
}
main().catch(()=>{process.stderr.write('Local relay MCP disabled or invalid configuration.\n');process.exitCode=1;});
