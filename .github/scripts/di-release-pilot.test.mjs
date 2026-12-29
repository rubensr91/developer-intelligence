import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePilotArgs,pilotFailureStopUnconfirmed,pilotStopVerified,readyEvidence,stoppedEvidence,stopPilot,supervisorPilotArgs } from './di-release-pilot.mjs';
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


test('pilot provisions explicit mandatory anchor/control/relay/journal supervisor flags',()=>{
 const base={configPath:'/p/r.json',stateDir:'/p/state',diagnosticDir:'/p/doctor',
  journalDir:'/p/journal',controlDir:'/p/control',
  relayConfig:'/p/relay/relay.json',rotationAnchor:'/p/rotation-anchor',pnpmPath:'/bin/pnpm'};
 const args=supervisorPilotArgs(base);
 assert.equal(args[0],new URL('./di-release-supervisor.mjs',import.meta.url).pathname);
 for(const [flag,value] of [['--config',base.configPath],['--state-dir',base.stateDir],
  ['--diagnostic-dir',base.diagnosticDir],['--journal-dir',base.journalDir],
  ['--relay-config',base.relayConfig],['--control-dir',base.controlDir],
  ['--rotation-anchor',base.rotationAnchor],['--pnpm',base.pnpmPath]]){
  assert.equal(args[args.indexOf(flag)+1],value);
 }
 assert.equal(supervisorPilotArgs({...base,journalDir:undefined})[args.indexOf('--journal-dir')+1],base.diagnosticDir);
 for(const missing of ['controlDir','relayConfig','rotationAnchor','journalDir']){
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

test('pilot never reports stop confirmed when signal or wait failed or stop was already requested', async()=>{
 const base={finished:false,code:null,signal:null,errored:false,stopRequested:false,
  gate:null,gateReleased:false,gateReleaseFailed:false,stopUnconfirmed:false};
 const refused={...base,child:{kill:()=>false}};
 assert.equal(await stopPilot(refused),false);
 assert.equal(refused.stopRequested,true);
 assert.equal(refused.stopUnconfirmed,true);
 assert.equal(pilotFailureStopUnconfirmed(refused,false),true);
 const thrown={...base,child:{kill:()=>{throw new Error('signal failed');}}};
 assert.equal(await stopPilot(thrown),false);
 assert.equal(pilotFailureStopUnconfirmed(thrown,false),true);
 const timedOut={...base,child:{kill:()=>true}};
 assert.equal(await stopPilot(timedOut,async()=>false),false);
 assert.equal(timedOut.stopRequested,true);
 assert.equal(pilotFailureStopUnconfirmed(timedOut,false),true);
 const alreadyRequested={...base,stopRequested:true,child:{kill:()=>{throw new Error('must not re-signal');}}};
 assert.equal(pilotFailureStopUnconfirmed(alreadyRequested,undefined),true);
 assert.equal(pilotFailureStopUnconfirmed({...alreadyRequested,finished:true},undefined),true);
 const confirmed={...base,finished:true,code:0,signal:null,stopRequested:true,gateReleased:true};
 assert.equal(pilotFailureStopUnconfirmed(confirmed,undefined),false);
 assert.equal(pilotFailureStopUnconfirmed({...confirmed,finished:false},undefined),true);
 assert.equal(pilotFailureStopUnconfirmed({...confirmed,code:1},undefined),true);
 assert.equal(pilotFailureStopUnconfirmed({...confirmed,gateReleaseFailed:true},undefined),true);
 assert.equal(pilotFailureStopUnconfirmed(null,false),false);
});
