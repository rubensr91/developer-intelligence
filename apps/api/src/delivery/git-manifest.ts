import { spawnSync } from 'node:child_process';
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, opendirSync, realpathSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { GitRevisionV1Schema, RelativePrefixV1Schema, sha256, type GitRevisionV1 } from './contracts';
import { candidatePathAllowed, withinPrefix } from './policy-scope';
import { canonicalDeliveryJson, decodeDeliveryJson, deliveryDigest, verifyPlanBundle, type VerifiedPlanBundleV1 } from './snapshots';
import { isScopeNamespace, validScopeChange } from './dogfood-scope-path.js';

const MAX_OUTPUT = 1024 * 1024;
const MAX_CHANGES = 256;
const objectHash = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const mode = z.enum(['100644','100755']);
const blob = z.strictObject({ mode, oid: objectHash });
const changeSchema = z.strictObject({
  id: z.string().regex(/^CH-[A-F0-9]{64}$/), path: RelativePrefixV1Schema,
  status: z.enum(['A','M','D','T']), category: z.enum(['code','test','docs','config','migration','other']),
  before: blob.nullable(), after: blob.nullable(),
}).superRefine((c,ctx) => {
  if ((c.status === 'A') !== (c.before === null) || (c.status === 'D') !== (c.after === null))
    ctx.addIssue({ code:'custom', message:'Inconsistent change modes' });
});
export const GitManifestV1Schema = z.strictObject({
  schemaVersion: z.literal(1), taskId: z.string().regex(/^TASK-[A-Z0-9][A-Z0-9_-]{0,62}$/),
  projectId: z.string().regex(/^PROJECT-[A-Z0-9][A-Z0-9_-]{0,62}$/),
  specDigest: sha256, planDigest: sha256, policyDigest: sha256,
  base: GitRevisionV1Schema, candidate: GitRevisionV1Schema,
  baseTree: objectHash, candidateTree: objectHash,
  changes: z.array(changeSchema).max(MAX_CHANGES),
  manifestDigest: sha256,
});
export type GitManifestV1 = z.infer<typeof GitManifestV1Schema>;
export type ChangeRefV1 = z.infer<typeof changeSchema>;
const invalid = (): never => { throw new Error('Git manifest or scope verification failed'); };
const equal = (a: unknown,b: unknown) => canonicalDeliveryJson(a) === canonicalDeliveryJson(b);
function freeze<T>(value:T):T {
  if(value && typeof value === 'object'){for(const v of Object.values(value)) freeze(v);Object.freeze(value);}
  return value;
}
function category(path: string): ChangeRefV1['category'] {
  const part = path.toLowerCase();
  if (/(?:^|\/)migrations\//.test(part)) return 'migration';
  if (/(?:^|\/)(?:test|tests|__tests__)\//.test(part) || /\.(?:test|spec)\./.test(part)) return 'test';
  if (part.endsWith('.md') || part.endsWith('.rst')) return 'docs';
  if (part.startsWith('.github/') || /(?:\.json|\.ya?ml|\.toml|\.lock|\.config\.[a-z]+)$/.test(part)) return 'config';
  if (/\.(?:ts|js|mjs|cjs|html|css|scss|py|java|go|rs|ex|exs|php|rb|sh|cs|kt)$/.test(part)) return 'code';
  return 'other';
}
function changeId(value: Omit<ChangeRefV1, 'id'>): string {
  return 'CH-' + deliveryDigest('evidence', { change: value }).toUpperCase();
}
function checkPath(bundle: VerifiedPlanBundleV1, path: string): void {
  if (!candidatePathAllowed(bundle.policy.scope, bundle.plan.scope, path) ||
      (bundle.policy.risks.includes('documentation-only') && !path.endsWith('.md')) ||
      !bundle.policy.roleScopes.some((r) => bundle.plan.roleIds.includes(r.roleId) &&
        r.writePrefixes.some((p) => withinPrefix(path,p)))) invalid();
}
function parseOid(oid: string, alg: GitRevisionV1['algorithm']): string {
  if (!objectHash.safeParse(oid).success || oid.length !== (alg === 'sha1' ? 40 : 64) || !/[1-9a-f]/.test(oid)) return invalid();
  return oid;
}
function privateGitRoot(path: string): string {
  try {
    if (!isAbsolute(path) || path !== resolve(path) || realpathSync(path) !== path || !lstatSync(path).isDirectory()) return invalid();
    const gitDir = join(path,'.git');
    if (!lstatSync(gitDir).isDirectory() || realpathSync(gitDir) !== gitDir) return invalid();
    const config = join(gitDir,'config'), st = lstatSync(config);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 64*1024 || realpathSync(config) !== config) return invalid();
    // In v1 accept only a disposable, standalone local checkout. Do not
    // consult external configs, object alternates, grafts, filter processes,
    // promisor/lazy-fetch configuration or worktree indirection.
    const fd=openSync(config,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    let configText:string;
    try{
      const current=fstatSync(fd);
      if(!current.isFile()||current.ino!==st.ino||current.dev!==st.dev||current.size!==st.size)return invalid();
      const bytes=Buffer.alloc(64*1024+1);
      let offset=0;
      while(offset<bytes.length){const n=readSync(fd,bytes,offset,bytes.length-offset,offset);if(!n)break;offset+=n;}
      if(offset!==st.size||offset>64*1024)return invalid();
      configText=text(bytes.subarray(0,offset));
    }finally{closeSync(fd);}

    if (/^\s*\[\s*(?:include|includeif|filter)\b/im.test(configText) ||
        /^\s*(?:worktree|promisor|partialclone|fsmonitor|hookspath|attributesfile|excludesfile|alternaterefscommand|worktreeconfig|sshcommand)\s*=/im.test(configText) ||
        ['objects/info/alternates','info/grafts','commondir','config.worktree'].some((p)=>existsSync(join(gitDir,p)))) return invalid();
    for(const dir of ['objects','refs']) {
      const entry=join(gitDir,dir);
      if(!lstatSync(entry).isDirectory() || realpathSync(entry)!==entry) return invalid();
    }
    return path;
  } catch { return invalid(); }
}
// Only examine Git registration metadata in the explicitly selected main checkout.
// A registration is not a live process, ownership, a clean tree, or free capacity.
// In particular, never dereference gitdir pointers into other worktree roots.
const WORKTREE_MAX = 128;
const WORKTREE_META_MAX = 4096;
function ownDirectory(path:string):void {
  const st=lstatSync(path);
  if(!st.isDirectory()||realpathSync(path)!==path||process.getuid===undefined||st.uid!==process.getuid()||(st.mode&0o022)!==0) invalid();
}
function metaFile(path:string,optional=false) {
  try {
    const st=lstatSync(path);
    if(!st.isFile()||realpathSync(path)!==path||st.nlink!==1||process.getuid===undefined||st.uid!==process.getuid()||(st.mode&0o022)!==0||st.size>WORKTREE_META_MAX)return invalid();
    return st;
  } catch(e) { if(optional&&(e as NodeJS.ErrnoException).code==='ENOENT') return null;return invalid(); }
}
const stamp=(st:Stats)=>[st.dev,st.ino,st.size,st.mtimeMs,st.ctimeMs];
function metaText(path:string):string {
  const st=metaFile(path);if(!st)return invalid();
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const now=fstatSync(fd);
    if(!now.isFile()||now.nlink!==1||now.uid!==st.uid||(now.mode&0o022)!==0||JSON.stringify(stamp(now))!==JSON.stringify(stamp(st)))return invalid();
    const bytes=Buffer.alloc(WORKTREE_META_MAX+1);let offset=0;
    while(offset<bytes.length){const n=readSync(fd,bytes,offset,bytes.length-offset,offset);if(!n)break;offset+=n;}
    if(offset!==st.size||JSON.stringify(stamp(fstatSync(fd)))!==JSON.stringify(stamp(st)))return invalid();
    return text(bytes.subarray(0,offset));
  }finally{closeSync(fd);}
}
function headForm(raw:string) {
  const h=raw.endsWith('\n')?raw.slice(0,-1):raw;
  if(/^ref: refs\/heads\/[A-Za-z0-9._/@-]{1,256}$/.test(h)&&!h.includes('..')&&!h.includes('//')&&!h.includes('@{'))return {kind:'symbolic' as const,ref:h.slice(5)};
  if(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(h)&&/[1-9a-f]/.test(h))return {kind:'detached' as const,ref:null};
  return invalid();
}
function registrationSnapshot(root:string) {
  const dir=join(root,'.git'),registered=join(dir,'worktrees');ownDirectory(root);ownDirectory(dir);
  const main={id:'primary',head:headForm(metaText(join(dir,'HEAD'))),lock:false,marker:null};
  try{lstatSync(registered);}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return [main];return invalid();}
  ownDirectory(registered);
  // Stop before opening individual records if over capacity. No recursive scan.
  const names:string[]=[];const listing=opendirSync(registered);
  try{for(let entry=listing.readSync();entry!==null;entry=listing.readSync()){if(names.length+1>=WORKTREE_MAX)return invalid();names.push(entry.name);}}finally{listing.closeSync();}
  names.sort();
  const linked=names.map(id=>{
    if(!/^[A-Za-z0-9._-]{1,128}$/.test(id)||id==='.'||id==='..')return invalid();
    const entry=join(registered,id);ownDirectory(entry);
    const marker=metaFile(join(entry,'gitdir'));if(!marker||marker.size===0)return invalid();
    const common=metaText(join(entry,'commondir'));if(common!=='../..\n'&&common!=='../..')return invalid();
    const lock=metaFile(join(entry,'locked'),true);
    return {id,head:headForm(metaText(join(entry,'HEAD'))),lock:lock!==null,marker:[stamp(marker),lock?stamp(lock):null]};
  });
  return [main,...linked];
}
/** Local observation only; do not emit paths, ref names, commits or lock reasons. */
export function observeRegisteredWorktrees(checkout:string) {
  const basis={schemaVersion:1,mode:'read-only-registered-worktree-inventory',globalCoverage:'partial',liveness:'unknown',ownership:'unknown',capacity:null,worktreesCreated:false,executionAuthorized:false,networkUsed:false,modelCalls:0} as const;
  try {
    ownDirectory(checkout);const root=privateGitRoot(checkout),first=registrationSnapshot(root),second=registrationSnapshot(root);
    if(JSON.stringify(first)!==JSON.stringify(second))return invalid();
    const refs=first.flatMap(r=>r.head.ref===null?[]:[r.head.ref]);
    return {...basis,status:'observed',registeredWorktrees:first.length,linkedRegistrations:first.length-1,symbolicHeads:refs.length,detachedHeads:first.length-refs.length,lockedLinkedRegistrations:first.filter(r=>r.lock).length,duplicateSymbolicRefs:refs.length-new Set(refs).size} as const;
  }catch{return {...basis,status:'unavailable',registeredWorktrees:null,linkedRegistrations:null,symbolicHeads:null,detachedHeads:null,lockedLinkedRegistrations:null,duplicateSymbolicRefs:null} as const;}
}

/** Bind the worktree observation to a caller-declared revision without
 * emitting branch names or asserting repository identity, cleanliness or liveness. */
export function observePlannerCheckout(checkout:string,expected:unknown) {
  const unknown=()=>({baseStatus:'unavailable' as const,worktrees:null,repositoryIdentityVerified:false});
  try{
    const revision=GitRevisionV1Schema.parse(expected);ownDirectory(checkout);const root=privateGitRoot(checkout);
    const format=text(git(root,['rev-parse','--show-object-format'])).trim();
    if(format!==revision.algorithm)return unknown();
    const before=parseOid(text(git(root,['rev-parse','--verify','HEAD'])).trim(),revision.algorithm);
    const worktrees=observeRegisteredWorktrees(root);
    const after=parseOid(text(git(root,['rev-parse','--verify','HEAD'])).trim(),revision.algorithm);
    if(before!==after||worktrees.status!=='observed')return unknown();
    return {baseStatus:before===revision.hash?'matches' as const:'mismatch' as const,worktrees,repositoryIdentityVerified:false};
  }catch{return unknown();}
}

// Only fixed read-only Git commands over a caller-selected standalone local
// checkout. No shell, external diff, textconv, hooks, remote fetch, inherited
// credentials or arbitrary command strings. No code from the candidate runs.
function git(repo: string, args: string[]): Buffer {
  const r = spawnSync('/usr/bin/git', ['--no-optional-locks','-c','core.fsmonitor=false','-c','core.hooksPath=/dev/null',
    '-c','core.untrackedCache=false','-c','core.pager=cat','-c','core.excludesFile=/dev/null','-c','core.attributesFile=/dev/null',...args], {
    cwd:repo, encoding:'buffer', timeout:10_000, maxBuffer:MAX_OUTPUT,
    env:{ PATH:'/usr/bin:/bin', LC_ALL:'C', GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:'/dev/null',
      GIT_CONFIG_SYSTEM:'/dev/null', GIT_ATTR_NOSYSTEM:'1', GIT_TERMINAL_PROMPT:'0', GIT_NO_REPLACE_OBJECTS:'1',
      GIT_NO_LAZY_FETCH:'1', GIT_OPTIONAL_LOCKS:'0', GIT_PROTOCOL_FROM_USER:'0', GIT_ALLOW_PROTOCOL:'' },
  });
  if(r.error || r.status !== 0 || !Buffer.isBuffer(r.stdout) || r.stdout.byteLength > MAX_OUTPUT) return invalid();
  return r.stdout;
}
function text(bytes: Buffer): string {
  try { return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes); } catch { return invalid(); }
}
function chunks(bytes: Buffer): string[] {
  const s = text(bytes);
  if (!s) return [];
  if (!s.endsWith('\0')) return invalid();
  return s.slice(0,-1).split('\0');
}
function clean(repo: string, candidate: GitRevisionV1): void {
  if (text(git(repo,['rev-parse','--verify','HEAD'])).trim() !== candidate.hash ||
      git(repo,['status','--porcelain=v1','-z','--untracked-files=all','--ignored=matching','--ignore-submodules=none']).length !== 0)
    invalid();
}
function regularTree(repo:string, commit:GitRevisionV1): void {
  for (const entry of chunks(git(repo,['ls-tree','-r','--full-tree','-z',commit.hash]))) {
    const parsed=/^(100644|100755) blob ([0-9a-f]+)\t(.+)$/.exec(entry);
    if(!parsed || !RelativePrefixV1Schema.safeParse(parsed[3]).success) invalid();
    parseOid(parsed![2],commit.algorithm);
  }
}
export function captureGitManifest(input:VerifiedPlanBundleV1, localProject:{id:string;checkout:string}, candidateInput:unknown):GitManifestV1 {
  const bundle=verifyPlanBundle(input.specification,input.policy,input.plan);
  const c=GitRevisionV1Schema.safeParse(candidateInput);
  if(!c.success || localProject.id!==bundle.plan.projectId || c.data.algorithm!==bundle.plan.base.algorithm) return invalid();
  const candidate=c.data, base=bundle.plan.base, repo=privateGitRoot(localProject.checkout);
  if(text(git(repo,['rev-parse','--show-toplevel'])).trim()!==repo ||
     text(git(repo,['rev-parse','--show-object-format'])).trim()!==base.algorithm ||
     text(git(repo,['cat-file','-t',base.hash])).trim()!=='commit' ||
     text(git(repo,['cat-file','-t',candidate.hash])).trim()!=='commit') return invalid();
  git(repo,['merge-base','--is-ancestor',base.hash,candidate.hash]);
  clean(repo,candidate); regularTree(repo,base); regularTree(repo,candidate);
  const baseTree=parseOid(text(git(repo,['rev-parse',base.hash+'^{tree}'])).trim(),base.algorithm);
  const candidateTree=parseOid(text(git(repo,['rev-parse',candidate.hash+'^{tree}'])).trim(),candidate.algorithm);
  const raw=chunks(git(repo,['diff','--raw','--no-renames','--no-ext-diff','--no-textconv',
    '--abbrev='+base.hash.length,'-z',base.hash,candidate.hash,'--']));
  if(raw.length%2!==0 || raw.length/2>MAX_CHANGES) return invalid();
  const changes:ChangeRefV1[]=[];
  for(let i=0;i<raw.length;i+=2){
    const header=/^:(000000|100644|100755) (000000|100644|100755) ([0-9a-f]+) ([0-9a-f]+) ([AMDT])$/.exec(raw[i]);
    if(!header) return invalid();
    const path=raw[i+1];checkPath(bundle,path);
    const [,oldMode,newMode,oldOid,newOid,status]=header;
    const side=(m:string,oid:string)=>{
      if(m==='000000'){if(oid!=='0'.repeat(base.hash.length)) return invalid();return null;}
      return {mode:mode.parse(m),oid:parseOid(oid,base.algorithm)};
    };
    const value={path,status:status as ChangeRefV1['status'],category:category(path),before:side(oldMode,oldOid),after:side(newMode,newOid)};
    changes.push({id:changeId(value),...value});
  }
  clean(repo,candidate);
  changes.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
  const payload={schemaVersion:1,taskId:bundle.plan.taskId,projectId:bundle.plan.projectId,
    specDigest:bundle.plan.specDigest,planDigest:bundle.plan.planDigest,policyDigest:bundle.plan.policy.digest,
    base,candidate,baseTree,candidateTree,changes};
  return verifyManifest(bundle,{...payload,manifestDigest:deliveryDigest('evidence',{manifest:payload})});
}
export function verifyManifest(bundleInput:VerifiedPlanBundleV1,input:unknown):GitManifestV1 {
  const bundle=verifyPlanBundle(bundleInput.specification,bundleInput.policy,bundleInput.plan);
  const parsed=GitManifestV1Schema.safeParse(decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(input),'utf8')));
  if(!parsed.success) return invalid();
  const m=parsed.data,p=bundle.plan;
  const {manifestDigest:actual,...payload}=m;
  if(m.taskId!==p.taskId||m.projectId!==p.projectId||m.specDigest!==p.specDigest||m.planDigest!==p.planDigest||
    m.policyDigest!==p.policy.digest||!equal(m.base,p.base)||m.candidate.algorithm!==m.base.algorithm||
    actual!==deliveryDigest('evidence',{manifest:payload})||new Set(m.changes.map(c=>c.id)).size!==m.changes.length) return invalid();
  parseOid(m.baseTree,m.base.algorithm);parseOid(m.candidateTree,m.base.algorithm);
  for(const [i,c] of m.changes.entries()){
    if(i>0&&m.changes[i-1].path>=c.path) return invalid();
    checkPath(bundle,c.path);
    const {id,...v}=c;
    if(changeId(v)!==id||category(c.path)!==c.category) return invalid();
    if(c.before)parseOid(c.before.oid,m.base.algorithm);
    if(c.after)parseOid(c.after.oid,m.base.algorithm);
  }
  return freeze(m);
}

// Select the only changed declaration from the exact materialized commit.
// No arbitrary path or ref syntax may be supplied. A PR merge candidate must
// have precisely the declared base and head as parents; pushes use head=SHA.
export function readDogfoodDeclaration(checkout:string,baseInput:unknown,candidateInput:unknown,headInput:unknown):{path:string;declaration:unknown} {
  const base=GitRevisionV1Schema.parse(baseInput),candidate=GitRevisionV1Schema.parse(candidateInput),head=GitRevisionV1Schema.parse(headInput);
  if(base.algorithm!==candidate.algorithm||head.algorithm!==candidate.algorithm||base.hash===candidate.hash)return invalid();
  const repo=privateGitRoot(checkout);
  clean(repo,candidate);regularTree(repo,candidate);
  if(head.hash!==candidate.hash){
    const parents=text(git(repo,['rev-list','--parents','-n','1',candidate.hash])).trim().split(' ');
    if(!equal(parents,[candidate.hash,base.hash,head.hash]))return invalid();
  }
  git(repo,['merge-base','--is-ancestor',base.hash,candidate.hash]);
  // Use the same literal no-rename diff and revision identities as capture.
  // A legacy or new declaration must actually occur in this delivery.
  // Historical v2 declarations are immutable on develop.
  const raw=chunks(git(repo,['diff','--name-status','--no-renames','--no-ext-diff','--no-textconv',
    '-z',base.hash,candidate.hash,'--']));
  if(raw.length%2!==0||raw.length/2>MAX_CHANGES)return invalid();
  const matches:{status:string;path:string}[]=[];
  for(let i=0;i<raw.length;i+=2){
    if(!['A','M','D','T'].includes(raw[i])||!RelativePrefixV1Schema.safeParse(raw[i+1]).success)return invalid();
    if(isScopeNamespace(raw[i+1]))matches.push({status:raw[i],path:raw[i+1]});
  }
  if(matches.length!==1||!validScopeChange(matches[0].path,matches[0].status))return invalid();
  const {path}=matches[0];
  const bytes=git(repo,['cat-file','blob',candidate.hash+':'+path]);
  if(bytes.length>32*1024)return invalid();
  // Check that the selected declaration belongs to the tested PR head.
  // A merge candidate may not substitute a declaration from develop.
  if(head.hash!==candidate.hash&&!bytes.equals(git(repo,['cat-file','blob',head.hash+':'+path])))return invalid();
  return {path,declaration:decodeDeliveryJson(bytes)};
}
