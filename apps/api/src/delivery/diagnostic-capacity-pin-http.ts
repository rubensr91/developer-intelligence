import { spawnSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { request as httpRequest, type ClientRequest } from 'node:http';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { CAPACITY_JOURNAL_CANDIDATE as limit } from './diagnostic-capacity-journal';
import type { CapacityLivePinAdapter } from './diagnostic-capacity-store';
import { PinCasRequestSchema, readPrivateCredentialFile, type PinCasRequest, type PinCasResult, type PinRecord } from './pin-node';
import { canonicalDeliveryJson, decodeDeliveryJson } from './snapshots';

const blocked = (): never => { throw new Error('Capacity pin HTTP blocked; do not retry an uncertain CAS'); };
const maxResponse = 4096, deadlineMs = 2500, childDeadlineMs = 10000, maxInput = 24576;
const maximum = 1 + limit.retainedEpochs * (limit.maxPosts + 1) + limit.maxPosts;
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const installation = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
const path = z.string().min(1).max(4096);
const configSchema = z.strictObject({
  schemaVersion: z.literal(1), origin: z.string().max(128), installationId: installation,
  selectionDigest: hash, credentialFile: path, checkoutRoot: path, storeDir: path,
});
const pin = z.strictObject({ selectionDigest: hash, sequence: z.number().int().min(0).max(maximum), head: hash.nullable() })
  .refine(p => (p.sequence === 0) === (p.head === null));
const readSchema = z.strictObject({ schemaVersion: z.literal(1), installationId: installation, role: z.literal('writer'), pin });
const casSchema = z.strictObject({ schemaVersion: z.literal(1), installationId: installation, applied: z.literal(true), idempotent: z.literal(false), pin });
const operation = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('read'), config: configSchema }),
  z.strictObject({ kind: z.literal('cas'), config: configSchema, request: PinCasRequestSchema }),
]);
type Config = z.infer<typeof configSchema>;
type Operation = z.infer<typeof operation>;
const repository = resolve(__dirname, '../../../..');
const contains = (parent: string, child: string) => {
  const r = relative(parent, child);
  return r === '' || (!isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
};
const overlaps = (a: string, b: string) => contains(a,b) || contains(b,a);
function canonical(value: string) {
  if ([...value].some(c => c.codePointAt(0)! < 32 || c.codePointAt(0) === 127) ||
      !isAbsolute(value) || resolve(value) !== value || realpathSync(value) !== value) return blocked();
}
function parseOrigin(raw: string) {
  const match = /^http:\/\/(127\.0\.0\.1|\[::1\]):([1-9][0-9]{0,4})$/.exec(raw);
  if (!match || Number(match[2]) > 65535) return blocked();
  return { host: match[1] === '[::1]' ? '::1' : '127.0.0.1', port: Number(match[2]) };
}
function validateConfig(config: Config) {
  const origin = parseOrigin(config.origin);
  for (const p of [config.checkoutRoot, config.storeDir, config.credentialFile]) canonical(p);
  const credentials = dirname(config.credentialFile);
  if (!lstatSync(config.checkoutRoot).isDirectory() || !lstatSync(config.storeDir).isDirectory() ||
    overlaps(config.checkoutRoot,config.storeDir) || overlaps(repository,credentials) ||
    overlaps(config.checkoutRoot,credentials) || overlaps(config.storeDir,credentials)) return blocked();
  return origin;
}
function validateRequest(config: Config, input: PinCasRequest) {
  const r = PinCasRequestSchema.parse(input);
  if (r.selectionDigest !== config.selectionDigest || r.next.sequence !== r.expected.sequence + 1 || r.next.sequence > maximum) return blocked();
  return r;
}
function parseReply(op: Operation, input: unknown): PinRecord | PinCasResult {
  const row = op.kind === 'read' ? readSchema.parse(input) : casSchema.parse(input);
  if (row.installationId !== op.config.installationId || row.pin.selectionDigest !== op.config.selectionDigest) return blocked();
  if (op.kind === 'read') return { installationId: row.installationId, role: 'writer', pin: row.pin };
  if (row.pin.sequence !== op.request.next.sequence || row.pin.head !== op.request.next.head) return blocked();
  return { applied: true, idempotent: false, pin: row.pin };
}

/** Internal worker operation. A literal loopback endpoint must already be
 * controlled/authenticated by the operator's private tunnel. HTTP authenticates
 * the installation credential to the service, not the service to the client. */
export async function capacityPinHttpWorker(input: Uint8Array): Promise<unknown> {
  try {
    const op = operation.parse(decodeDeliveryJson(input,maxInput)), config = op.config;
    const origin = validateConfig(config);
    const credential = readPrivateCredentialFile(config.credentialFile);
    if (credential.installationId !== config.installationId || credential.role !== 'writer') return blocked();
    const body = op.kind === 'cas' ? Buffer.from(canonicalDeliveryJson(validateRequest(config,op.request))) : null;
    return await new Promise<unknown>((ok, fail) => {
      let request: ClientRequest | undefined, settled = false;
      const finish = (value?: unknown) => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        request?.destroy();
        if (value === undefined) fail(new Error('Capacity pin HTTP blocked')); else ok(value);
      };
      const timer = setTimeout(() => finish(),deadlineMs);
      try {
        request = httpRequest({ ...origin, method: body === null ? 'GET' : 'POST',
          path: '/v1/installations/' + config.installationId + '/pin' + (body === null ? '' : '/cas'),
          agent: false, maxHeaderSize: 8192,
          headers: { authorization: 'Bearer ' + credential.credential, accept: 'application/json',
            connection: 'close', 'accept-encoding': 'identity',
            ...(body === null ? {} : { 'content-type':'application/json', 'content-length':body.length }) },
        }, response => {
          if (response.statusCode !== 200 || response.headers['content-type'] !== 'application/json; charset=utf-8' ||
              response.headers['content-encoding'] !== undefined) { response.destroy(); finish(); return; }
          const chunks: Buffer[] = []; let size = 0;
          response.on('data', (chunk: Buffer) => {
            if (settled) return;
            size += chunk.length;
            if (size > maxResponse) { response.destroy(); finish(); return; }
            chunks.push(chunk);
          });
          response.on('end', () => {
            if (settled) return;
            try {
              if (!response.complete) return finish();
              const value = decodeDeliveryJson(Buffer.concat(chunks,size),maxResponse);
              parseReply(op,value); finish(value);
            } catch { finish(); }
          });
          response.on('aborted', () => finish());
          response.on('error', () => finish());
          response.on('close', () => { if (!response.complete) finish(); });
        });
        request.on('error', () => finish());
        request.end(body ?? undefined);
      } catch { finish(); }
    });
  } catch { return blocked(); }
}

/** Explicit, synchronous adapter for the existing durable store. A bounded,
 * fixed child avoids blocking its HTTP event loop while the parent retains the
 * store lock. Never inherit provider credentials, proxy or Node loader options.
 * No retry, implicit enrollment, host discovery, or operational authorization. */
export function createCapacityHttpPinAdapter(input: unknown, assertCurrent: () => void): CapacityLivePinAdapter {
  try {
    if (typeof assertCurrent !== 'function') return blocked();
    const config = configSchema.parse(input);
    validateConfig(config);
    const run = (op: Operation) => {
      try {
        assertCurrent();
        const script = require.resolve('./diagnostic-capacity-pin-http-worker');
        const args = script.endsWith('.ts') ? ['--import',require.resolve('tsx'),script] : [script];
        const bytes = Buffer.from(canonicalDeliveryJson(op));
        if (bytes.length > maxInput) return blocked();
        const child = spawnSync(process.execPath,args,{ cwd: dirname(script), env:{ PATH: dirname(process.execPath) },
          input:bytes, stdio:['pipe','pipe','ignore'], timeout:childDeadlineMs, killSignal:'SIGKILL', maxBuffer:maxResponse });
        if (child.error || child.signal || child.status !== 0) return blocked();
        const parsed = parseReply(op,decodeDeliveryJson(child.stdout,maxResponse));
        assertCurrent();
        return parsed;
      } catch { return blocked(); }
    };
    return Object.freeze({ installationId: config.installationId,
      readPin: () => run({kind:'read',config}) as PinRecord,
      casPin: (r: PinCasRequest) => {
        try { return run({kind:'cas',config,request:validateRequest(config,r)}) as PinCasResult; }
        catch { return blocked(); }
      },
    });
  } catch { return blocked(); }
}
