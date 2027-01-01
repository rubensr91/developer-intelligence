import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type BigIntStats } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { acquireDirectoryLocks } from './directory-lock.js';
import { assertDiagnosticRuntimeHandoff, assertDiagnosticRuntimeNotRetired, verifyDiagnosticRuntimeActivation } from './diagnostic-rotation-activation';
import { capturePinnedDiagnosticRotationRecords } from './diagnostic-rotation-store';
import { prepareDiagnosticCapacityMigration } from './diagnostic-rotation-transaction';
import { capacityMigrationSelection } from './diagnostic-capacity-seal';
import { capacityMonotonicSelectionDigest } from './diagnostic-capacity-pin';
import { parseGitHubRelayConfig } from './relay-github';
import { canonicalDeliveryJson, decodeDeliveryJson } from './snapshots';

const blocked=():never=>{throw new Error('Capacity migration preflight blocked; stop and inspect, never reset or replay');};
const hash=z.string().regex(/^[a-f0-9]{64}$/);
const path=z.string().min(1).max(4096);
const sourceSchema=z.strictObject({
  schemaVersion:z.literal(1),mode:z.literal('offline-capacity-migration-source'),
  lineage:z.enum(['initial-v1','activated-v2']),installationDigest:hash,
  rootBindingDigest:hash,currentBindingDigest:hash,
  historyHead:hash.nullable(),recordCount:z.number().int().min(0).max(32),liveSha256:hash,
});
const inputSchema=z.strictObject({
  schemaVersion:z.literal(1),checkoutRoot:path,configPath:path,journalDir:path,
  expectedConfigSha256:hash,source:sourceSchema,
  history:z.strictObject({directory:path,pin:z.unknown()}).nullable(),
});
const relaySchema=z.strictObject({github:z.unknown(),privateKeyPath:path});
const repository=resolve(__dirname,'../../../..');
const sha=(v:Uint8Array)=>createHash('sha256').update(v).digest('hex');
const inside=(root:string,child:string)=>{const r=relative(root,child);return r===''||(!isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+sep));};
const overlaps=(a:string,b:string)=>inside(a,b)||inside(b,a);
function canonical(value:string){
  if([...value].some(c=>c.codePointAt(0)!<32||c.codePointAt(0)===127)||
     !isAbsolute(value)||resolve(value)!==value||realpathSync(value)!==value)return blocked();
}
function directory(value:string){
  canonical(value);const s=lstatSync(value,{bigint:true});
  if(!s.isDirectory()||process.getuid===undefined||s.uid!==BigInt(process.getuid())||(s.mode&0o7777n)!==0o700n)return blocked();
}
function sameFile(a:BigIntStats,b:BigIntStats){
  return a.dev===b.dev&&a.ino===b.ino&&a.uid===b.uid&&a.mode===b.mode&&a.nlink===b.nlink&&
    a.size===b.size&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs;
}
function privateFile(s:BigIntStats,max:number){
  return s.isFile()&&process.getuid!==undefined&&s.uid===BigInt(process.getuid())&&
    (s.mode&0o7777n)===0o600n&&s.nlink===1n&&s.size>0n&&s.size<=BigInt(max);
}
function readPrivate(file:string,max:number){
  canonical(file);const before=lstatSync(file,{bigint:true});
  if(!privateFile(before,max))return blocked();
  const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const opened=fstatSync(fd,{bigint:true});if(!sameFile(before,opened)||!privateFile(opened,max))return blocked();
    const out=Buffer.alloc(Number(opened.size));let offset=0;
    while(offset<out.length){const n=readSync(fd,out,offset,out.length-offset,null);if(!n)return blocked();offset+=n;}
    if(!sameFile(opened,fstatSync(fd,{bigint:true}))||!sameFile(opened,lstatSync(file,{bigint:true})))return blocked();
    return out;
  }finally{closeSync(fd);}
}

/** Read-only, local operator preflight for an explicitly selected source.
 * Uses the actual directory exclusion shared by legacy writers and protected
 * config sends. No arbitrary callback/fixture lease. Acquiring it excludes
 * these cooperating writers only while held; it is not proof of supervisor
 * stop after release or authority to retire, enroll, migrate or send. */
export function prepareCapacityLocalPreflight(input:unknown){
  try{
    const i=inputSchema.parse(decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(input))));
    canonical(i.checkoutRoot);if(!lstatSync(i.checkoutRoot).isDirectory())return blocked();
    canonical(i.configPath);
    const dirs=[dirname(i.configPath),i.journalDir,...(i.history===null?[]:[i.history.directory])];
    for(const dir of dirs){
      directory(dir);
      if(overlaps(i.checkoutRoot,dir)||overlaps(repository,dir)||dirs.some(other=>other!==dir&&overlaps(dir,other)))return blocked();
    }
    if(new Set(dirs).size!==dirs.length||(i.source.lineage==='initial-v1')!==(i.history===null))return blocked();
    const gate=acquireDirectoryLocks(dirs);
    try{
      const assertHeld=()=>{for(const dir of dirs)if(!gate.assertHeld(dir))return blocked();};
      const read=()=>{
        assertHeld();assertDiagnosticRuntimeNotRetired(i.journalDir);
        const configuration=readPrivate(i.configPath,32768);
        if(sha(configuration)!==i.expectedConfigSha256)return blocked();
        const {github}=relaySchema.parse(decodeDeliveryJson(configuration));
        const cfg=parseGitHubRelayConfig(github);
        // Existing runtime handoff gate checks old pathname locks, markers,
        // exact config and activated journal lineage. Never read the PEM.
        const handoff=assertDiagnosticRuntimeHandoff(i.journalDir,i.configPath);
        const live=readPrivate(join(i.journalDir,'di-relay-diagnostic-journal.json'),16384);
        const records= i.history===null ? [] : capturePinnedDiagnosticRotationRecords(i.history.directory,i.checkoutRoot,i.history.pin).records;
        const decoded=records.map(record=>decodeDeliveryJson(record));
        const migration={records:decoded,binding:cfg.binding,live,source:i.source};
        const proposal=prepareDiagnosticCapacityMigration(decoded,cfg.binding,live,i.source);
        if(i.source.lineage==='activated-v2'){
          if(handoff.status!=='offline-runtime-handoff-verified')return blocked();
          const epoch=verifyDiagnosticRuntimeActivation(i.journalDir,i.source.currentBindingDigest,live,decodeDeliveryJson(live));
          if(epoch.activationDigest!==handoff.activationDigest)return blocked();
        }else if(handoff.status!=='offline-runtime-handoff-legacy')return blocked();
        const selection=capacityMigrationSelection(migration), selectionDigest=capacityMonotonicSelectionDigest(selection,migration);
        assertHeld();
        return {configuration,live,records,proposal,selectionDigest,handoff};
      };
      const first=read(),last=read();
      if(!first.configuration.equals(last.configuration)||!first.live.equals(last.live)||
         first.records.length!==last.records.length||first.records.some((r,n)=>!r.equals(last.records[n]))||
         first.proposal.manifestDigest!==last.proposal.manifestDigest||first.selectionDigest!==last.selectionDigest||
         canonicalDeliveryJson(first.handoff)!==canonicalDeliveryJson(last.handoff))return blocked();
      assertHeld();
      return Object.freeze({schemaVersion:1,mode:'capacity-migration-local-preflight' as const,
        state:'source-matched' as const,lineage:i.source.lineage,
        sourceManifestDigest:last.proposal.manifestDigest,selectionDigest:last.selectionDigest,
        historicalEpochs:last.proposal.manifest.historicalEpochs.length,historicalPosts:last.proposal.manifest.historicalPosts,
        historicalReservations:last.proposal.manifest.historicalReservations,livePosts:last.proposal.manifest.livePosts,
        liveReservations:last.proposal.manifest.liveReservations,candidateBytes:last.proposal.manifest.candidateBytes,
        sourceExclusionVerified:true,sourceExclusionRetained:false,sourceCommitmentTrust:'caller-declared-only' as const,
        sourceRetired:false,supervisorStopVerified:false,externalPinAuthenticated:false,
        readOnly:true,executionAuthorized:false,automaticReplay:false,automaticActivation:false,externalNetworkUsed:false});
    }finally{gate.releaseAll();}
  }catch{return blocked();}
}
