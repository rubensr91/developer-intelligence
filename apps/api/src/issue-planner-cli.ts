import { readSync } from 'node:fs';
import { DELIVERY_MAX_BYTES } from './delivery/contracts';
import { decodeDeliveryJson } from './delivery/snapshots';
import { previewIssuePlanner } from './delivery/issue-planner';

function stdin() {
  const bytes=Buffer.alloc(DELIVERY_MAX_BYTES+1);
  let length=0;
  while(length<bytes.length){
    const n=readSync(0,bytes,length,bytes.length-length,null);
    if(!n)return bytes.subarray(0,length);
    length+=n;
  }
  throw new Error('Invalid issue planner input');
}
function inspectionArgs(args:string[]){
  if(args[0]!=='--inspect'||args.length<3||args.length>9||args.length%2!==1)throw new Error('Invalid issue planner arguments');
  const flags=new Map<string,string>();
  for(let i=1;i<args.length;i+=2){
    const flag=args[i],value=args[i+1];
    if(!['--checkout','--registry','--shadow','--quota-cache'].includes(flag)||flags.has(flag)||!value||value.startsWith('--'))throw new Error('Invalid issue planner arguments');
    flags.set(flag,value);
  }
  const checkout=flags.get('--checkout');if(!checkout)throw new Error('Invalid issue planner arguments');
  return {checkout,registry:flags.get('--registry'),shadow:flags.get('--shadow'),quotaCache:flags.get('--quota-cache')};
}
async function main(){
try{
  const args=process.argv.slice(2);
  if(!args.length||args.length===1&&args[0]==='--help'){
    process.stdout.write(JSON.stringify({mode:'offline-issue-planner-preview',usage:'issue-planner-cli --stdin (normalized local inventory JSON)',
      inspection:'issue-planner-cli --inspect --checkout ABS [--registry ABS] [--shadow ABS] [--quota-cache ABS] < normalized-provider-inventory.json',
      executionAuthorized:false,claimsCreated:false,dispatchAuthorized:false})+'\n');
  }else if(args.length===1&&args[0]==='--stdin'){
    const view=previewIssuePlanner(decodeDeliveryJson(stdin()));
    process.stdout.write(JSON.stringify(view)+'\n');
  }else if(args[0]==='--inspect'){
    const options=inspectionArgs(args),input=decodeDeliveryJson(stdin());
    const {inspectIssuePlanning}=await import('./delivery/issue-planner-readiness');
    process.stdout.write(JSON.stringify(inspectIssuePlanning(input,options))+'\n');
  }else throw new Error('Invalid issue planner arguments');
}catch{
  process.stderr.write(JSON.stringify({status:'blocked',reason:'invalid-inventory-or-arguments',executionAuthorized:false,claimsCreated:false,dispatchAuthorized:false})+'\n');
  process.exitCode=1;
}

}
void main();
