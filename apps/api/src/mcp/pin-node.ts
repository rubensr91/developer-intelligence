import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { request as httpRequest, type ClientRequest } from 'node:http';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { decodeDeliveryJson } from '../delivery/snapshots';

export type PinNodeStatusErrorCode = 'revoked' | 'unavailable';
export type PinNodeStatus = { status: 'verified'; sequence: number };

export class PinNodeStatusError extends Error {
  constructor(readonly code: PinNodeStatusErrorCode) {
    super(code);
    this.name = 'PinNodeStatusError';
  }
}

const MAX_CREDENTIAL_BYTES = 2048;
const MAX_RESPONSE_BYTES = 4096;
const PIN_NODE_TIMEOUT_MS = 1500;
const repository = resolve(__dirname, '../../../..');
const installationIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
const credentialSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const credentialFileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  installationId: installationIdSchema,
  role: z.literal('reader'),
  credential: credentialSchema,
});
const pinResponseSchema = z.strictObject({
  schemaVersion: z.literal(1),
  installationId: installationIdSchema,
  role: z.literal('reader'),
  pin: z.strictObject({
    selectionDigest: digestSchema,
    sequence: z.number().int().min(0).max(1_000_000),
    head: digestSchema.nullable(),
  }).refine(pin => (pin.sequence === 0) === (pin.head === null)),
});
const errorResponseSchema = z.strictObject({ error: z.string().min(1).max(64) });

type Origin = { host: '127.0.0.1' | '::1'; port: number };
type Credential = { installationId: string; credential: string };
type CredentialLocation = { directory: string; path: string };

const unavailable = (): PinNodeStatusError => new PinNodeStatusError('unavailable');
function inside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}
const hasControl = (value: string): boolean =>
  [...value].some(char => char.codePointAt(0)! < 32 || char.codePointAt(0) === 127);

function parseOrigin(raw: unknown): Origin {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 128 || hasControl(raw)) throw unavailable();
  const match = /^http:\/\/(127\.0\.0\.1|\[::1\]):([1-9][0-9]{0,4})$/.exec(raw);
  if (!match) throw unavailable();
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw unavailable();
  return { host: match[1] === '[::1]' ? '::1' : '127.0.0.1', port };
}

function parseCredentialLocation(raw: unknown): CredentialLocation {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 4096 || hasControl(raw)) throw unavailable();
  if (!isAbsolute(raw) || raw !== resolve(raw) || raw.includes('\\')) throw unavailable();
  const name = basename(raw);
  if (name.length === 0 || name === '.' || name === '..' || name.includes('/')) throw unavailable();
  return { directory: dirname(raw), path: join(dirname(raw), name) };
}

function privateFileOwner(info: { uid: number; mode: number; nlink: number; isFile(): boolean; isSymbolicLink(): boolean }): boolean {
  return info.isFile() && !info.isSymbolicLink() && typeof process.getuid === 'function' &&
    info.uid === process.getuid() && (info.mode & 0o7777) === 0o600 && info.nlink === 1;
}

function currentUid(): number {
  const uid = process.getuid?.();
  if (uid === undefined) throw unavailable();
  return uid;
}

function trustedDirectory(info: { uid: number; mode: number; isDirectory(): boolean; isSymbolicLink(): boolean }, uid: number): boolean {
  if (!info.isDirectory() || info.isSymbolicLink()) return false;
  if (info.uid !== uid && info.uid !== 0) return false;
  const rootSticky = info.uid === 0 && (info.mode & 0o1000) !== 0;
  return rootSticky || (info.mode & 0o022) === 0;
}

async function assertTrustedAncestors(path: string): Promise<void> {
  const uid = currentUid();
  let current = '/';
  try {
    const root = await lstat(current);
    if (!trustedDirectory(root, uid)) throw unavailable();
    for (const part of path.split('/').filter(Boolean)) {
      current = current === '/' ? `/${part}` : `${current}/${part}`;
      let info;
      try { info = await lstat(current); }
      catch { throw unavailable(); }
      if (!trustedDirectory(info, uid)) throw unavailable();
    }
  } catch (error) {
    if (error instanceof PinNodeStatusError) throw error;
    throw unavailable();
  }
}

async function privateCredentialDirectory(path: string): Promise<void> {
  if (!isAbsolute(path) || resolve(path) !== path || inside(repository, path) || inside(path, repository)) throw unavailable();
  await assertTrustedAncestors(path);
  try {
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== currentUid() ||
      (info.mode & 0o7777) !== 0o700) {
      throw unavailable();
    }
    if (await realpath(path) !== path) throw unavailable();
  } catch (error) {
    if (error instanceof PinNodeStatusError) throw error;
    throw unavailable();
  }
}

async function readReaderCredential(location: CredentialLocation): Promise<Credential> {
  try {
    await privateCredentialDirectory(location.directory);
    const info = await lstat(location.path);
    if (!privateFileOwner(info) || info.size > MAX_CREDENTIAL_BYTES || await realpath(location.path) !== location.path) {
      throw unavailable();
    }
    const handle = await open(location.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await handle.stat();
      if (!privateFileOwner(opened) || opened.dev !== info.dev || opened.ino !== info.ino ||
        opened.size !== info.size || opened.mtimeMs !== info.mtimeMs) {
        throw unavailable();
      }
      const buffer = Buffer.alloc(info.size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      const after = await handle.stat();
      if (offset !== info.size || after.dev !== opened.dev || after.ino !== opened.ino ||
        after.size !== opened.size || after.mtimeMs !== opened.mtimeMs) {
        throw unavailable();
      }
      const parsed = credentialFileSchema.safeParse(decodeDeliveryJson(buffer.subarray(0, offset)));
      if (!parsed.success) throw unavailable();
      return { installationId: parsed.data.installationId, credential: parsed.data.credential };
    } finally { await handle.close(); }
  } catch (error) {
    if (error instanceof PinNodeStatusError) throw error;
    throw unavailable();
  }
}

function requestStatus(origin: Origin, credential: Credential): Promise<PinNodeStatus> {
  return new Promise((resolveStatus, rejectStatus) => {
    let settled = false;
    let request: ClientRequest | undefined;
    const finish = (error: PinNodeStatusError | null, status?: PinNodeStatus) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      try { request?.destroy(); } catch { /* close best effort */ }
      if (error) rejectStatus(error);
      else resolveStatus(status!);
    };
    const fail = (code: PinNodeStatusErrorCode = 'unavailable') => finish(new PinNodeStatusError(code));
    const deadline = setTimeout(() => fail(), PIN_NODE_TIMEOUT_MS);
    deadline.unref();
    try {
      request = httpRequest({
        host: origin.host,
        port: origin.port,
        method: 'GET',
        path: `/v1/installations/${credential.installationId}/pin`,
        headers: {
          authorization: `Bearer ${credential.credential}`,
          accept: 'application/json',
          connection: 'close',
        },
        agent: false,
      }, response => {
        const status = response.statusCode ?? 0;
        if (status !== 200 && status !== 403) {
          response.destroy();
          fail();
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        response.on('data', (chunk: Buffer) => {
          if (settled) return;
          total += chunk.length;
          if (total > MAX_RESPONSE_BYTES) {
            response.destroy();
            fail();
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => {
          if (settled) return;
          try {
            const body = decodeDeliveryJson(Buffer.concat(chunks, total));
            if (status === 403) {
              const parsed = errorResponseSchema.safeParse(body);
              if (parsed.success && parsed.data.error === 'revoked') fail('revoked');
              else fail();
              return;
            }
            const parsed = pinResponseSchema.safeParse(body);
            if (!parsed.success || parsed.data.installationId !== credential.installationId ||
              parsed.data.role !== 'reader') {
              fail();
              return;
            }
            finish(null, { status: 'verified', sequence: parsed.data.pin.sequence });
          } catch {
            fail();
          }
        });
        response.on('error', () => fail());
        response.on('aborted', () => fail());
        response.on('close', () => { if (!response.complete) fail(); });
      });
      request.on('error', () => fail());
      request.setTimeout(PIN_NODE_TIMEOUT_MS, () => fail());
      request.end();
    } catch {
      fail();
    }
  });
}

export function hasPinNodeConfig(env: NodeJS.ProcessEnv): boolean {
  return env.DI_MCP_PIN_NODE_ORIGIN !== undefined || env.DI_MCP_PIN_NODE_CREDENTIAL_FILE !== undefined;
}

export async function createPinNodeStatusReader(env: NodeJS.ProcessEnv): Promise<{ readStatus(): Promise<PinNodeStatus> }> {
  const origin = parseOrigin(env.DI_MCP_PIN_NODE_ORIGIN);
  const location = parseCredentialLocation(env.DI_MCP_PIN_NODE_CREDENTIAL_FILE);
  await readReaderCredential(location);
  return {
    async readStatus() {
      const credential = await readReaderCredential(location);
      return requestStatus(origin, credential);
    },
  };
}
