import { readSync } from 'node:fs';
import { DELIVERY_MAX_BYTES } from './delivery/contracts';
import { decodeDeliveryJson } from './delivery/snapshots';
import { observeBudget } from './delivery/budget-observation';

function main() {
  const args=process.argv.slice(2);
  if(args.length===0||(args.length===1&&args[0]==='--help')){
    console.log(JSON.stringify({status:'preview',usage:'--observe < private-budget-input.json',executionAuthorized:false}));
    return;
  }
  try{
    if(args.length!==1||args[0]!=='--observe')throw new Error('Invalid budget options');
    const buffer=Buffer.alloc(DELIVERY_MAX_BYTES+1);
    let offset=0;
    while(offset<buffer.length){
      const size=readSync(0,buffer,offset,buffer.length-offset,null);
      if(!size)break;
      offset+=size;
    }
    const result=observeBudget(decodeDeliveryJson(buffer.subarray(0,offset)));
    console.log(JSON.stringify(result));
  }catch{
    console.error('Budget observation failed: invalid or unavailable local input.');
    process.exitCode=1;
  }
}
main();
