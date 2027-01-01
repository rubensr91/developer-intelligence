import { readSync } from 'node:fs';
import { prepareCapacityLocalPreflight } from './delivery/diagnostic-capacity-preflight';
import { decodeDeliveryJson } from './delivery/snapshots';

try {
  if(process.argv.length!==2||process.stdin.isTTY)throw Error('blocked');
  const bytes=Buffer.alloc(32769);let used=0;
  while(used<bytes.length){
    const n=readSync(0,bytes,used,bytes.length-used,null);
    if(n===0)break;
    used+=n;
  }
  if(used===0||used===bytes.length)throw Error('blocked');
  process.stdout.write(JSON.stringify(prepareCapacityLocalPreflight(decodeDeliveryJson(bytes.subarray(0,used),32768)))+'\n');
}catch{
  process.stdout.write(JSON.stringify({schemaVersion:1,mode:'capacity-migration-local-preflight',state:'blocked',
    readOnly:true,executionAuthorized:false,automaticActivation:false})+'\n');
  process.exitCode=1;
}
