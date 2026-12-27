import { readSync } from 'node:fs';
import { DELIVERY_MAX_BYTES } from './delivery/contracts';
import { pairedComparison } from './delivery/paired-comparison';
import { canonicalDeliveryJson, decodeDeliveryJson } from './delivery/snapshots';

function stdin():Buffer{
  // Exactly one bounded JSON document, including all whitespace. Read one
  // extra byte to detect oversize instead of accepting a truncated prefix.
  const chunks:Buffer[]=[];let total=0;
  while(true){
    const chunk=Buffer.alloc(Math.min(4096,DELIVERY_MAX_BYTES-total+1));
    const read=readSync(0,chunk,0,chunk.length,null);
    if(read===0)return Buffer.concat(chunks,total);
    total+=read;
    if(total>DELIVERY_MAX_BYTES)throw new Error('Invalid comparison input');
    chunks.push(chunk.subarray(0,read));
  }
}
function main(){
  const args=process.argv.slice(2);
  if(args.length===0||(args.length===1&&args[0]==='--help')){
    process.stdout.write(JSON.stringify({
      mode:'preview',usage:'paired-comparison-cli --stdin (explicit bounded JSON manifest on stdin, private aggregate stdout)',
      executionAuthorized:false,causalInference:false,
    })+'\n');
    return;
  }
  if(args.length!==1||args[0]!=='--stdin')throw new Error('Invalid comparison input');
  const input=decodeDeliveryJson(stdin());
  const report=pairedComparison(input);
  // Serialize only the pure aggregate report. Never echo the source
  // manifest, task/attempt IDs or evidence refs/digests in errors.
  process.stdout.write(canonicalDeliveryJson(report)+'\n');
}
try{main();}
catch{
  process.stderr.write(JSON.stringify({status:'blocked',code:'invalid-input',executionAuthorized:false,causalInference:false})+'\n');
  process.exitCode=1;
}
