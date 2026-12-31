import { summarizeCiTiming } from './metrics/ci-timing';

const LIMIT=64*1024;
async function main(){
  if(process.argv.length!==3||process.argv[2]!=='--stdin'){
    console.error('Usage: metrics-ci-timing --stdin');
    process.exitCode=1;return;
  }
  try{
    const chunks:Buffer[]=[];let total=0;
    for await(const part of process.stdin){
      const chunk=Buffer.isBuffer(part)?part:Buffer.from(part);
      total+=chunk.length;
      if(total>LIMIT)throw Error('limit');
      chunks.push(chunk);
    }
    const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,total)));
    console.log(JSON.stringify(summarizeCiTiming(value)));
  }catch{
    console.error('CI timing observation invalid or unavailable.');
    process.exitCode=1;
  }
}
void main();
