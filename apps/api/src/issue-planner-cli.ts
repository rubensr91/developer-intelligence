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
try{
  const args=process.argv.slice(2);
  if(!args.length||args.length===1&&args[0]==='--help'){
    process.stdout.write(JSON.stringify({mode:'offline-issue-planner-preview',usage:'issue-planner-cli --stdin (normalized local inventory JSON)',
      executionAuthorized:false,claimsCreated:false,dispatchAuthorized:false})+'\n');
  }else if(args.length===1&&args[0]==='--stdin'){
    const view=previewIssuePlanner(decodeDeliveryJson(stdin()));
    process.stdout.write(JSON.stringify(view)+'\n');
  }else throw new Error('Invalid issue planner arguments');
}catch{
  process.stderr.write(JSON.stringify({status:'blocked',reason:'invalid-inventory-or-arguments',executionAuthorized:false,claimsCreated:false,dispatchAuthorized:false})+'\n');
  process.exitCode=1;
}
