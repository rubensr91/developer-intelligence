import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePilotArgs,readyEvidence,stoppedEvidence } from './di-release-pilot.mjs';
const a='a'.repeat(40),b='b'.repeat(40);
test('integration pilot requires an exact SHA and explicit execution, no arbitrary command',()=>{
 assert.equal(parsePilotArgs([]),null);
 assert.deepEqual(parsePilotArgs(['--expected-sha',a,'--pnpm','/bin/pnpm','--execute']),{expectedSha:a,pnpmPath:'/bin/pnpm'});
 for(const args of [['--expected-sha',a,'--pnpm','/bin/pnpm'],['--expected-sha','develop','--pnpm','/bin/pnpm','--execute'],['--expected-sha',a,'--pnpm','pnpm','--execute'],['--expected-sha',a,'--pnpm','/bin/pnpm','--execute','--command','bad']])assert.throws(()=>parsePilotArgs(args));
});
test('ready and terminal evidence only matches exact SHA/new observed attempt',()=>{
 const r={status:'observed',record:{checkoutSha:a,attempt:'attempt-1',stage:'running',logs:{counts:{'ready-marker':1}}}};
 assert(readyEvidence(r,a));assert(!readyEvidence(r,b));assert(!readyEvidence({...r,status:'historical'},a));
 assert(!readyEvidence({...r,record:{...r.record,logs:{counts:{'ready-marker':0}}}},a));
 assert(!stoppedEvidence(r,a,'attempt-1'));
 const ended={...r,record:{...r.record,stage:'stopped'}};
 assert(stoppedEvidence(ended,a,'attempt-1'));assert(!stoppedEvidence(ended,a,'attempt-2'));assert(!stoppedEvidence(ended,b,'attempt-1'));
});
