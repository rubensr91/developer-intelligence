import { z } from 'zod';

const utc=z.string().refine(s=>Number.isFinite(Date.parse(s))&&new Date(Date.parse(s)).toISOString()===s);
const version=z.string().regex(/^\d{1,3}\.\d{1,3}\.\d{1,3}$/).nullable();
const sha=z.string().regex(/^[a-f0-9]{40}$/).nullable();
const dep=z.enum(['present','missing','outside-scope','unknown']);
const health=z.enum(['healthy','authentication-required','unexpected-service-or-http-error','unexpected-response','timeout','not-listening','access-denied','unavailable','unknown']);
const count=z.number().int().min(0).max(10000);
const logs=z.strictObject({counts:z.strictObject({'missing-pdfjs':count,'missing-dependency':count,'unsupported-runtime':count,'ipc-permission':count,'port-in-use':count,'compilation-error':count,'api-startup-error':count,'proxy-error':count,'ready-marker':count,other:count}),total:count,truncated:z.boolean()}).refine(l=>Object.values(l.counts).reduce((a,b)=>a+b,0)===l.total);
const record=z.strictObject({schemaVersion:z.literal(1),service:z.enum(['api','web']),attempt:z.string().uuid(),checkoutSha:sha,startedAt:utc,observedAt:utc,stage:z.enum(['starting','running','exited','blocked','stopped']),exitCode:z.number().int().min(0).max(255).nullable(),signal:z.enum(['SIGINT','SIGTERM','SIGKILL','SIGHUP']).nullable(),logs}).refine(r=>r.startedAt<=r.observedAt);
const recorded=z.union([z.strictObject({status:z.enum(['not-configured','not-recorded','unavailable'])}),z.strictObject({status:z.enum(['observed','historical']),record})]);
// Closed projection of the DI-only doctor. No path, log text, arguments, URLs or arbitrary keys.
export const diagnosticReportSchema=z.strictObject({schemaVersion:z.literal(1),mode:z.literal('di-local-diagnostics'),observedAt:utc,node:version,nodeCompatible:z.boolean(),checkout:z.strictObject({sha,trackedChanges:z.enum(['clean','dirty','unknown'])}),dependencies:z.strictObject({managerExpected:version,managerInstalled:version,lock:z.enum(['match','different','missing','unknown']),files:z.strictObject({pdfjs:dep,angular:dep,angularCli:dep,nest:dep,tsx:dep})}),configurationPresence:z.strictObject({privateConfigSelected:z.boolean(),authModeConfigured:z.boolean(),databaseConfigured:z.boolean()}),loopback:z.strictObject({api:health,web:health,proxy:health}),logs:z.strictObject({api:recorded,web:recorded}),executionAuthorized:z.literal(false),externalNetworkUsed:z.literal(false),rawLogsIncluded:z.literal(false)}).refine(r=>['api','web'].every(s=>{
 const log=r.logs[s as 'api'|'web'];if(!('record' in log))return true;
 const age=Date.parse(r.observedAt)-Date.parse(log.record.observedAt);
 return log.record.service===s&&(log.status!=='observed'||(age>=0&&age<=120000));
}));
export const expectedServicesSchema=z.array(z.enum(['api','web'])).max(2).refine(v=>new Set(v).size===v.length);
export type DiagnosticReport=z.infer<typeof diagnosticReportSchema>;
export function parseDiagnosticReport(value:unknown):DiagnosticReport{return diagnosticReportSchema.parse(value);}
// Deliberately ignore clock, attempts and line counts when deciding whether health has changed.
export function diagnosticStatusProjection(value:unknown,expected:unknown){
 const r=parseDiagnosticReport(value), services=expectedServicesSchema.parse(expected).sort();
 const projectedLogs=Object.fromEntries((['api','web'] as const).map(s=>{const l=r.logs[s];return [s,'record' in l?{status:l.status,stage:l.record.stage,checkoutSha:l.record.checkoutSha,exitCode:l.record.exitCode,signal:l.record.signal,errors:Object.entries(l.record.logs.counts).filter(([k,v])=>v>0&&k!=='other'&&k!=='ready-marker').map(([k])=>k).sort()}:{status:l.status}];}));
 return {expectedServices:services,node:r.node,nodeCompatible:r.nodeCompatible,checkout:r.checkout,dependencies:r.dependencies,configurationPresence:r.configurationPresence,loopback:r.loopback,logs:projectedLogs};
}
