import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePilotArgs,pilotStopVerified,readyEvidence,stoppedEvidence,supervisorPilotArgs } from './di-release-pilot.mjs';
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


test('pilot provisions explicit mandatory anchor/control/relay supervisor flags',()=>{
 const base={configPath:'/p/r.json',stateDir:'/p/state',diagnosticDir:'/p/diag',controlDir:'/p/control',
  relayConfig:'/p/relay/relay.json',rotationAnchor:'/p/rotation-anchor',pnpmPath:'/bin/pnpm'};
 const args=supervisorPilotArgs(base);
 assert.equal(args[0],new URL('./di-release-supervisor.mjs',import.meta.url).pathname);
 for(const [flag,value] of [['--config',base.configPath],['--state-dir',base.stateDir],
  ['--diagnostic-dir',base.diagnosticDir],['--relay-config',base.relayConfig],
  ['--control-dir',base.controlDir],['--rotation-anchor',base.rotationAnchor],['--pnpm',base.pnpmPath]]){
  assert.equal(args[args.indexOf(flag)+1],value);
 }
 for(const missing of ['controlDir','relayConfig','rotationAnchor']){
  assert.throws(()=>supervisorPilotArgs({...base,[missing]:'relative/path'}));
 }
});


test('pilot stop confirmation rejects uncertain closure and stopUnconfirmed outcomes',()=>{
 const base={finished:true,code:0,signal:null,gateReleased:true,gateReleaseFailed:false,stopUnconfirmed:false};
 assert.equal(pilotStopVerified(base,true),true);
 assert.equal(pilotStopVerified({...base,stopUnconfirmed:true},true),false);
 assert.equal(pilotStopVerified({...base,gateReleased:false},true),false);
 assert.equal(pilotStopVerified({...base,gateReleaseFailed:true},true),false);
 assert.equal(pilotStopVerified({...base,code:1},true),false);
 assert.equal(pilotStopVerified(base,false),false);
});
