import { readSync } from 'node:fs';
import { z } from 'zod';
import { DELIVERY_MAX_BYTES } from './delivery/contracts';
import { estimateCacheTariff } from './delivery/cache-tariff';
import { canonicalDeliveryJson, decodeDeliveryJson } from './delivery/snapshots';

const inputSchema=z.strictObject({
  schemaVersion:z.literal(1),
  history:z.array(z.unknown()).max(4096),
  presence:z.array(z.unknown()).max(1024),
  binding:z.unknown(),
  catalog:z.array(z.unknown()).max(64),
  conflictingSourceKeys:z.array(z.string().regex(/^[0-9a-f]{64}$/)).max(4096),
}).refine(value=>Object.hasOwn(value,'binding'));
function stdin():Buffer{
  // Reject over-limit documents including whitespace, never truncate.
  const chunks:Buffer[]=[];let total=0;
  while(true){
    const chunk=Buffer.alloc(Math.min(4096,DELIVERY_MAX_BYTES-total+1));
    const read=readSync(0,chunk,0,chunk.length,null);
    if(read===0)return Buffer.concat(chunks,total);
    total+=read;
    if(total>DELIVERY_MAX_BYTES)throw new Error('Invalid tariff input');
    chunks.push(chunk.subarray(0,read));
  }
}
function main(){
  const args=process.argv.slice(2);
  if(args.length===0||(args.length===1&&args[0]==='--help')){
    process.stdout.write(JSON.stringify({
      mode:'preview',usage:'cache-tariff-cli --stdin (explicit bounded JSON evidence on stdin; private estimate on stdout)',
      executionAuthorized:false,
    })+'\n');
    return;
  }
  if(args.length!==1||args[0]!=='--stdin')throw new Error('Invalid tariff input');
  const input=inputSchema.parse(decodeDeliveryJson(stdin()));
  const result=estimateCacheTariff(input.history,input.binding,input.catalog,input.presence,input.conflictingSourceKeys);
  // Invalid nested structures are diagnosed by the pure estimator, but
  // never echoed by the CLI. Valid unknown estimates remain reports.
  if(result.reason==='invalid-evidence')throw new Error('Invalid tariff input');
  process.stdout.write(canonicalDeliveryJson(result)+'\n');
}
try{main();}
catch{
  process.stderr.write(JSON.stringify({status:'blocked',code:'invalid-input',executionAuthorized:false})+'\n');
  process.exitCode=1;
}
