import { readSync } from 'node:fs';
import { buildContextCheckpointFromJson, inspectContextCheckpointFromJson, serializeContextCheckpoint,
  ContextCheckpointError, CHECKPOINT_INPUT_MAX_BYTES } from './delivery/context-checkpoint';

function stdin():Buffer{
  const chunks:Buffer[]=[];
  let total=0;
  while(true){
    const chunk=Buffer.alloc(Math.min(4096,CHECKPOINT_INPUT_MAX_BYTES-total+1));
    const read=readSync(0,chunk,0,chunk.length,null);
    if(read===0)return Buffer.concat(chunks,total);
    total+=read;
    if(total>CHECKPOINT_INPUT_MAX_BYTES)throw new ContextCheckpointError('invalid-input');
    chunks.push(chunk.subarray(0,read));
  }
}
function main():void{
  const args=process.argv.slice(2);
  if(args.length===0||(args.length===1&&args[0]==='--help')){
    process.stdout.write(JSON.stringify({
      mode:'preview',usage:'context-checkpoint-cli --build | --inspect (explicit JSON stdin, private stdout)',
      executionAuthorized:false,
    })+'\n');
    return;
  }
  if(args.length!==1||!['--build','--inspect'].includes(args[0]))throw new ContextCheckpointError('invalid-input');
  const checkpoint=args[0]==='--build'?buildContextCheckpointFromJson(stdin()):inspectContextCheckpointFromJson(stdin());
  process.stdout.write(serializeContextCheckpoint(checkpoint));
}
try{main();}
catch(error){
  process.stderr.write(JSON.stringify({status:'blocked',code:error instanceof ContextCheckpointError?error.code:'invalid-input',executionAuthorized:false})+'\n');
  process.exitCode=1;
}
