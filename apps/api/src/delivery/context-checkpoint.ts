import { z } from 'zod';
import { DELIVERY_MAX_BYTES, GitRevisionV1Schema, sha256 } from './contracts';
import { CONTEXT_OUTPUT_MAX_BYTES } from './context-pack';
import { canonicalDeliveryJson, decodeDeliveryJson, deliveryDigest } from './snapshots';

export const CHECKPOINT_INPUT_MAX_BYTES=DELIVERY_MAX_BYTES;
export const CHECKPOINT_OUTPUT_MAX_BYTES=CONTEXT_OUTPUT_MAX_BYTES;

export class ContextCheckpointError extends Error {
  constructor(readonly code:'invalid-input'|'conflicting-evidence'|'invalid-reference'|'stale-revision'|'task-mismatch'|'over-budget'|'integrity-failed'){
    super(code);
    this.name='ContextCheckpointError';
  }
}
function fail(code:ContextCheckpointError['code']):never {throw new ContextCheckpointError(code);}
const id=(prefix:string)=>z.string().regex(new RegExp('^'+prefix+'-[A-Z0-9][A-Z0-9_-]{0,62}$'));
const evidenceId=id('EV'), requirementId=id('REQ'), taskId=id('TASK');
const bytes=(text:string)=>Buffer.byteLength(text,'utf8');
// Conservative local input policy: no complete secret detector or redactor.
const privateKeyMarker=/-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/i;
const credentialAssignment=/\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|client[_-]?secret)\s*[:=]\s*(['"])[^"'\r\n]{8,}\1/i;
const credentialLine=/^\s*(?:password|passwd|secret|api[_-]?key|access[_-]?token|client[_-]?secret)\s*=\s*[A-Za-z0-9_.+/=-]{8,}\s*$/im;
const safeText=(limit:number)=>z.string().min(1).max(limit).refine(s=>
  s.trim().length>0&&bytes(s)<=limit&&Buffer.from(s,'utf8').toString('utf8')===s&&
  !/\r(?!\n)/.test(s)&&!/[\u202a-\u202e\u2066-\u2069]/u.test(s)&&
  [...s].every(c=>c==='\n'||c==='\r'||c==='\t'||c.codePointAt(0)!>=32&&!/^[\u007f-\u009f]$/u.test(c))&&
  !privateKeyMarker.test(s)&&!credentialAssignment.test(s)&&!credentialLine.test(s));
const uniqueRefs=(item:z.ZodType<string>)=>z.array(item).max(24).refine(rows=>new Set(rows).size===rows.length);
const uniqueRows=<T extends z.ZodType<{id:string}>>(item:T,min=0)=>z.array(item).min(min).max(32)
  .refine(rows=>new Set(rows.map(r=>r.id)).size===rows.length);
const assertion=(prefix:string)=>z.strictObject({id:id(prefix),text:safeText(2048),evidenceIds:uniqueRefs(evidenceId)});
const evidence=z.strictObject({
  id:evidenceId,
  reference:id('REF'),
  kind:z.enum(['test','build','review','artifact','other']),
  revision:GitRevisionV1Schema,
  contentSha256:sha256,
});
const fields={
  schemaVersion:z.literal(1),
  taskId,
  revision:GitRevisionV1Schema,
  maxOutputBytes:z.number().int().min(256).max(CHECKPOINT_OUTPUT_MAX_BYTES),
  objective:safeText(4096),
  requirements:uniqueRows(z.strictObject({id:requirementId,text:safeText(2048)}),1),
  restrictions:uniqueRows(z.strictObject({id:id('RES'),text:safeText(2048)})),
  decisions:uniqueRows(assertion('DEC')),
  evidence:uniqueRows(evidence),
  failures:uniqueRows(assertion('FAIL')),
  openQuestions:uniqueRows(z.strictObject({id:id('Q'),text:safeText(2048)})),
  nextStep:z.strictObject({text:safeText(2048),requirementIds:uniqueRefs(requirementId),evidenceIds:uniqueRefs(evidenceId)}),
};
export const ContextCheckpointInputV1Schema=z.strictObject(fields);
export type ContextCheckpointInputV1=z.infer<typeof ContextCheckpointInputV1Schema>;
export const ContextCheckpointV1Schema=z.strictObject({
  ...fields,
  mode:z.literal('offline-context-checkpoint'),
  trust:z.literal('caller-declared-unverified'),
  reviewStatus:z.literal('required'),
  executionAuthorized:z.literal(false),
  checkpointDigest:sha256,
});
export type ContextCheckpointV1=z.infer<typeof ContextCheckpointV1Schema>;
const expectedSchema=z.strictObject({taskId,revision:GitRevisionV1Schema});
const inspectionInput=z.strictObject({checkpoint:z.unknown(),expected:expectedSchema});
type Expected=z.infer<typeof expectedSchema>;

function copy(input:unknown):unknown {
  try{return decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(input),'utf8'));}
  catch{return fail('invalid-input');}
}
function parse<T>(schema:z.ZodType<T>,input:unknown):T {
  const result=schema.safeParse(copy(input));
  return result.success?result.data:fail('invalid-input');
}
function sameRevision(a:ContextCheckpointInputV1['revision'],b:ContextCheckpointInputV1['revision']){
  return a.algorithm===b.algorithm&&a.hash===b.hash;
}
function validateReferences(d:ContextCheckpointInputV1):void {
  const refs=new Set<string>();
  const evidenceIds=new Set(d.evidence.map(e=>e.id));
  const reqIds=new Set(d.requirements.map(r=>r.id));
  for(const item of d.evidence){
    // One opaque source reference has one identity; ambiguous/repeated
    // references are rejected rather than merged or later overwritten.
    if(refs.has(item.reference))return fail('conflicting-evidence');
    refs.add(item.reference);
    if(!sameRevision(item.revision,d.revision))return fail('stale-revision');
  }
  if([...d.decisions,...d.failures,d.nextStep].some(row=>row.evidenceIds.some(ref=>!evidenceIds.has(ref)))||
      d.nextStep.requirementIds.some(ref=>!reqIds.has(ref)))return fail('invalid-reference');
}
function freeze<T>(value:T):T {
  if(value&&typeof value==='object'){
    for(const child of Object.values(value))freeze(child);
    Object.freeze(value);
  }
  return value;
}
function digest(payload:Omit<ContextCheckpointV1,'checkpointDigest'>):string{
  return deliveryDigest('evidence',{contextCheckpoint:payload});
}
function serializeBounded(checkpoint:ContextCheckpointV1):string {
  const text=canonicalDeliveryJson(checkpoint)+'\n';
  if(bytes(text)>checkpoint.maxOutputBytes)return fail('over-budget');
  return text;
}

/** Pure preview from explicit structured notes. No prompt compaction, repo
 * reads, model invocation or authority granted. All supplied entries retained. */
export function buildContextCheckpoint(input:unknown):Readonly<ContextCheckpointV1>{
  const data=parse(ContextCheckpointInputV1Schema,input);
  validateReferences(data);
  const payload:Omit<ContextCheckpointV1,'checkpointDigest'>={...data,
    mode:'offline-context-checkpoint',trust:'caller-declared-unverified',reviewStatus:'required',executionAuthorized:false};
  const checkpoint={...payload,checkpointDigest:digest(payload)};
  serializeBounded(checkpoint);
  return freeze(checkpoint);
}
function validatedCheckpoint(input:unknown):ContextCheckpointV1{
  const checkpoint=parse(ContextCheckpointV1Schema,input);
  const {checkpointDigest,...payload}=checkpoint;
  if(checkpointDigest!==digest(payload))return fail('integrity-failed');
  validateReferences(checkpoint);
  serializeBounded(checkpoint);
  return checkpoint;
}
function checkExpected(checkpoint:ContextCheckpointV1,expected:Expected):void {
  if(checkpoint.taskId!==expected.taskId)return fail('task-mismatch');
  if(!sameRevision(checkpoint.revision,expected.revision))return fail('stale-revision');
}
/** Explicitly scope a checkpoint to the caller's expected task and Git SHA.
 * Integrity and matching declarations still require independent human review. */
export function inspectContextCheckpoint(input:unknown,expectedInput:unknown):Readonly<ContextCheckpointV1>{
  const expected=parse(expectedSchema,expectedInput);
  const checkpoint=validatedCheckpoint(input);
  checkExpected(checkpoint,expected);
  return freeze(checkpoint);
}
function decode(input:Uint8Array):unknown {
  try{return decodeDeliveryJson(input);}
  catch{return fail('invalid-input');}
}
export function buildContextCheckpointFromJson(input:Uint8Array):Readonly<ContextCheckpointV1>{
  return buildContextCheckpoint(decode(input));
}
export function inspectContextCheckpointFromJson(input:Uint8Array):Readonly<ContextCheckpointV1>{
  const request=parse(inspectionInput,decode(input));
  return inspectContextCheckpoint(request.checkpoint,request.expected);
}
export function serializeContextCheckpoint(checkpoint:unknown):string{
  return serializeBounded(validatedCheckpoint(checkpoint));
}
