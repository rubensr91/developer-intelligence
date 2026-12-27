import { readSync } from 'node:fs';
import { decodeDeliveryJson } from './delivery/snapshots';
import { OPEN_CODE_USAGE_FIXTURE_MAX_BYTES,openCodeUsageProbePlan,reviewOpenCodeUsageFixture } from './delivery/opencode-usage-contract';

function main(){
  const args=process.argv.slice(2);
  if(!args.length||args.length===1&&args[0]==='--help'){
    console.log(JSON.stringify({status:'preview',usage:'--review-fixture < synthetic-metadata.json | --probe-plan',executionAuthorized:false}));
    return;
  }
  try{
    if(args.length!==1)throw Error('Invalid options');
    if(args[0]==='--probe-plan'){console.log(JSON.stringify(openCodeUsageProbePlan()));return;}
    if(args[0]!=='--review-fixture')throw Error('Invalid options');
    const buffer=Buffer.alloc(OPEN_CODE_USAGE_FIXTURE_MAX_BYTES+1);
    let offset=0;
    while(offset<buffer.length){
      const size=readSync(0,buffer,offset,buffer.length-offset,null);
      if(!size)break;offset+=size;
    }
    if(offset>OPEN_CODE_USAGE_FIXTURE_MAX_BYTES)throw Error('Invalid fixture size');
    console.log(JSON.stringify(reviewOpenCodeUsageFixture(decodeDeliveryJson(buffer.subarray(0,offset)))));
  }catch{
    console.error('OpenCode usage fixture review failed: invalid or unavailable synthetic metadata.');
    process.exitCode=1;
  }
}
main();
