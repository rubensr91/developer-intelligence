import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, opendirSync, readSync, realpathSync, writeFileSync, type BigIntStats } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { acquireDirectoryLocks } from './directory-lock.js';
import { assertDiagnosticRuntimeHandoff, assertDiagnosticRuntimeNotRetired, verifyDiagnosticRuntimeActivation } from './diagnostic-rotation-activation';
import { capturePinnedDiagnosticRotationRecords } from './diagnostic-rotation-store';
import { prepareDiagnosticCapacityMigration } from './diagnostic-rotation-transaction';
import { capacityMigrationSelection } from './diagnostic-capacity-seal';
import { createCapacityHttpPinAdapter } from './diagnostic-capacity-pin-http';
import { commitCapacityMigrationAnchor, inspectCapacityMigratedLive } from './diagnostic-capacity-store';
import { rotationPendingRaw, rotationPendingPath } from './diagnostic-rotation-markers';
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
function withCapacitySource<T>(input:unknown, use:(source:MatchedSource)=>T):T{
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
        return {configuration,live,records,proposal,selectionDigest,handoff,selection,binding:cfg.binding};
      };
      const first=read(),last=read();
      if(!first.configuration.equals(last.configuration)||!first.live.equals(last.live)||
         first.records.length!==last.records.length||first.records.some((r,n)=>!r.equals(last.records[n]))||
         first.proposal.manifestDigest!==last.proposal.manifestDigest||first.selectionDigest!==last.selectionDigest||
         canonicalDeliveryJson(first.handoff)!==canonicalDeliveryJson(last.handoff))return blocked();
      assertHeld();
      const report=Object.freeze({schemaVersion:1,mode:'capacity-migration-local-preflight' as const,
        state:'source-matched' as const,lineage:i.source.lineage,
        sourceManifestDigest:last.proposal.manifestDigest,selectionDigest:last.selectionDigest,
        historicalEpochs:last.proposal.manifest.historicalEpochs.length,historicalPosts:last.proposal.manifest.historicalPosts,
        historicalReservations:last.proposal.manifest.historicalReservations,livePosts:last.proposal.manifest.livePosts,
        liveReservations:last.proposal.manifest.liveReservations,candidateBytes:last.proposal.manifest.candidateBytes,
        sourceExclusionVerified:true,sourceExclusionRetained:false,sourceCommitmentTrust:'caller-declared-only' as const,
        sourceRetired:false,supervisorStopVerified:false,externalPinAuthenticated:false,
        readOnly:true,executionAuthorized:false,automaticReplay:false,automaticActivation:false,externalNetworkUsed:false});
      return use({input:i,dirs,assertHeld,report,configuration:last.configuration,live:last.live,records:last.records,
        binding:last.binding,selection:last.selection});
    }finally{gate.releaseAll();}
  }catch{return blocked();}
}

type PreflightReport = Readonly<{
  schemaVersion:number;mode:'capacity-migration-local-preflight';state:'source-matched';
  lineage:'initial-v1'|'activated-v2';sourceManifestDigest:string;selectionDigest:string;
  historicalEpochs:number;historicalPosts:number;historicalReservations:number;
  livePosts:number;liveReservations:number;candidateBytes:number;sourceExclusionVerified:boolean;
  sourceExclusionRetained:boolean;sourceCommitmentTrust:'caller-declared-only';sourceRetired:boolean;
  supervisorStopVerified:boolean;externalPinAuthenticated:boolean;readOnly:boolean;
  executionAuthorized:boolean;automaticReplay:boolean;automaticActivation:boolean;externalNetworkUsed:boolean;
}>;
type MatchedSource={
  input:z.infer<typeof inputSchema>;dirs:readonly string[];assertHeld:()=>void;
  report:PreflightReport;configuration:Buffer;live:Buffer;records:readonly Buffer[];
  binding:unknown;selection:unknown;
};
export function prepareCapacityLocalPreflight(input:unknown){
  return withCapacitySource(input,s=>s.report);
}
const stageSchema=z.strictObject({
  schemaVersion:z.literal(1),mode:z.literal('offline-capacity-migration-stage'),
  preflight:inputSchema,destination:path,expectedManifestDigest:hash,expectedSelectionDigest:hash,
  consentDigest:hash,
  pin:z.strictObject({origin:z.string().max(128),installationId:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/),credentialFile:path}),
});
function emptyDirectory(dir:string){
  const handle=opendirSync(dir);try{return handle.readSync()===null;}finally{handle.closeSync();}
}
function missing(file:string){
  try{lstatSync(file);}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return;}
  return blocked();
}
function exclusiveMarker(file:string,raw:Buffer,s:MatchedSource){
  s.assertHeld();
  const dir=dirname(file),before=lstatSync(dir,{bigint:true});
  if(!s.dirs.includes(dir))return blocked();
  const fd=openSync(file,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
  try{
    writeFileSync(fd,raw);fsyncSync(fd);
    if(!readPrivate(file,4096).equals(raw))return blocked();
    const d=openSync(dir,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
    try{
      const actual=fstatSync(d,{bigint:true});
      if(actual.dev!==before.dev||actual.ino!==before.ino)return blocked();
      fsyncSync(d);
    }finally{closeSync(d);}
    s.assertHeld();
  }finally{closeSync(fd);}
}
/** Explicit offline V1 retirement and stage. Internal building block, not a
 * launch command. Must be called only after an operator has verified stop,
 * selected the independent authenticated tunnel and approved this exact source.
 * Local exclusion proves cooperating writers are excluded, not that all
 * processes are stopped or a restored old credential is revoked. Neither
 * this operation nor its report grants an operational send.
 *
 * The old source is deliberately blocked before the external CAS. Any error
 * after the first marker leaves it in place; never retry or remove it to
 * recover. V2 has a prior completed handoff and needs a separate transition.
 */
export function stageCapacityLocalMigration(input:unknown){
  try{
    const options=stageSchema.parse(decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(input))));
    if(options.preflight.source.lineage!=='initial-v1')return blocked();
    return withCapacitySource(options.preflight,s=>{
      const i=s.input;
      if(s.report.sourceManifestDigest!==options.expectedManifestDigest||
        s.report.selectionDigest!==options.expectedSelectionDigest||s.records.length!==0)return blocked();
      const dest=options.destination,credentialParent=dirname(options.pin.credentialFile);
      directory(dest);directory(credentialParent);
      for(const dir of [dest,credentialParent]){
        if(overlaps(i.checkoutRoot,dir)||overlaps(repository,dir)||s.dirs.some(source=>overlaps(source,dir)))return blocked();
      }
      if(overlaps(dest,credentialParent)||!emptyDirectory(dest))return blocked();
      const pending=rotationPendingPath(i.configPath),retired=join(i.journalDir,'di-relay-diagnostic-retired.json');
      missing(pending);missing(retired);
      const transitionId=randomUUID();
      const intent=Buffer.from(rotationPendingRaw({schemaVersion:1,mode:'offline-diagnostic-rotation-pending',
        transitionId,planDigest:s.report.sourceManifestDigest,consentDigest:options.consentDigest,
        role:'source',configSha256:i.expectedConfigSha256}));
      const retirement=Buffer.from(canonicalDeliveryJson({schemaVersion:1,mode:'offline-capacity-source-retired',
        transitionId,sourceManifestDigest:s.report.sourceManifestDigest,selectionDigest:s.report.selectionDigest,
        priorConfigSha256:i.expectedConfigSha256,priorJournalSha256:i.source.liveSha256,
        consentDigest:options.consentDigest})+'\n');
      let marked=false;
      const assertCurrent=()=>{
        s.assertHeld();
        if(!readPrivate(i.configPath,32768).equals(s.configuration)||
          !readPrivate(join(i.journalDir,'di-relay-diagnostic-journal.json'),16384).equals(s.live))return blocked();
        if(marked){
          if(!readPrivate(pending,4096).equals(intent)||!readPrivate(retired,4096).equals(retirement))return blocked();
        }else{missing(pending);missing(retired);}
      };
      const adapter=createCapacityHttpPinAdapter({schemaVersion:1,...options.pin,selectionDigest:s.report.selectionDigest,
        checkoutRoot:i.checkoutRoot,storeDir:dest},assertCurrent);
      const initial=adapter.readPin();
      if(initial.pin.sequence!==0||initial.pin.head!==null||initial.pin.selectionDigest!==s.report.selectionDigest||
        !emptyDirectory(dest))return blocked();
      assertCurrent();
      // The first persisted marker blocks legacy protected config sends and
      // startup even if power is lost before journal retirement/CAS.
      exclusiveMarker(pending,intent,s);
      exclusiveMarker(retired,retirement,s);
      marked=true;assertCurrent();
      const anchored=commitCapacityMigrationAnchor(dest,i.checkoutRoot,s.selection,adapter,{
        records:s.records,binding:s.binding,live:s.live,source:i.source});
      const verified=inspectCapacityMigratedLive(dest,i.checkoutRoot,s.selection,adapter);
      if(anchored.sequence!==1||verified.sequence!==1)return blocked();
      assertCurrent();
      return Object.freeze({schemaVersion:1,mode:'offline-capacity-migration-stage' as const,state:'anchor-staged' as const,
        sourceManifestDigest:s.report.sourceManifestDigest,selectionDigest:s.report.selectionDigest,sequence:1,
        sourceRetiredLocally:true,sourceRetirementRetained:true,sourceBytesPreserved:true,sourceExclusionRetained:false,
        supervisorStopVerified:false,oldProviderCredentialRevocationVerified:false,externalHostIndependenceVerified:false,
        operationalActivation:false,executionAuthorized:false,automaticReplay:false});
    });
  }catch{return blocked();}
}
