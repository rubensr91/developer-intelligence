import { unlinkSync } from 'node:fs';
import {
  assertLoopbackHost, createPinNodeHttpServer, ensurePrivateStateDir,
  generateInstallationCredential, PIN_NODE_DEFAULT_HOST, PIN_NODE_DEFAULT_PORT,
  PinNodeError, PinNodeStore, PIN_NODE_ROLES, readPrivateCredentialFile,
  resolveInstallationStateDir, writePrivateCredentialFile,
} from './delivery/pin-node';

const help = {
  status: 'preview',
  mode: 'operator-local-only',
  adminApi: false,
  executionAuthorized: false,
  networkAuthorized: false,
  commands: {
    enroll: 'enroll --id ID --role reader|writer --selection-digest HEX --credential-file ABS [--state-dir DIR]',
    'grant-reader': 'grant-reader --id ID --credential-file ABS [--state-dir DIR]',
    'revoke-reader': 'revoke-reader --id ID --credential-file ABS [--state-dir DIR]',
    revoke: 'revoke --id ID [--state-dir DIR]',
    serve: 'serve [--state-dir DIR] [--host 127.0.0.1] [--port 8787]',
  },
  properties: {
    host: 'loopback-only (127.0.0.1 or ::1); never a public interface',
    state: 'HOME/XDG private directory (0700) unless --state-dir is supplied',
    credential: 'random per-installation or reader-grant value written only to an exclusive 0600 file',
    authority: 'local operator CLI; no auto-start, no shell, no DI data, no mailboxes',
  },
};

function parseFlags(args: string[], required: string[], optional: string[] = []): Map<string, string> {
  const allowed = new Set([...required, ...optional]);
  const flags = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const token = args[index];
    if (typeof token !== 'string' || !token.startsWith('--') || token.length <= 2) {
      throw new PinNodeError('invalid-input');
    }
    const key = token.slice(2);
    if (!allowed.has(key) || flags.has(key)) throw new PinNodeError('invalid-input');
    const value = args[index + 1];
    if (typeof value !== 'string' || value.length === 0 || value.length > 4096 ||
      [...value].some(char => char.codePointAt(0)! < 32 || char.codePointAt(0) === 127)) {
      throw new PinNodeError('invalid-input');
    }
    flags.set(key, value);
  }
  for (const key of required) {
    if (!flags.has(key)) throw new PinNodeError('invalid-input');
  }
  return flags;
}

const stateDirFrom = (flags: Map<string, string>): string => {
  const supplied = flags.get('state-dir');
  return supplied === undefined ? resolveInstallationStateDir() : ensurePrivateStateDir(supplied);
};

const emit = (payload: unknown): void => {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
};

function enroll(args: string[]): void {
  const flags = parseFlags(args, ['id', 'role', 'selection-digest', 'credential-file'], ['state-dir']);
  const installationId = flags.get('id')!;
  const role = flags.get('role')!;
  if (!PIN_NODE_ROLES.includes(role as typeof PIN_NODE_ROLES[number])) {
    throw new PinNodeError('invalid-input');
  }
  const selectionDigest = flags.get('selection-digest')!;
  const credentialFile = flags.get('credential-file')!;
  const stateDir = stateDirFrom(flags);
  const store = new PinNodeStore(stateDir);
  try {
    const credential = generateInstallationCredential();
    const payload = `${JSON.stringify({
      schemaVersion: 1,
      installationId,
      role,
      credential,
    })}\n`;
    writePrivateCredentialFile(credentialFile, payload);
    try {
      const result = store.enroll({
        installationId,
        role: role as typeof PIN_NODE_ROLES[number],
        selectionDigest,
      }, credential);
      emit({
        status: 'enrolled',
        installationId: result.installationId,
        role: result.role,
        selectionDigest: result.pin.selectionDigest,
        pin: result.pin,
        credentialFileWritten: true,
      });
    } catch (error) {
      try { unlinkSync(credentialFile); } catch { /* keep original failure */ }
      throw error;
    }
  } finally {
    store.close();
  }
}

function grantReader(args: string[]): void {
  const flags = parseFlags(args, ['id', 'credential-file'], ['state-dir']);
  const installationId = flags.get('id')!;
  const credentialFile = flags.get('credential-file')!;
  const store = new PinNodeStore(stateDirFrom(flags));
  try {
    const credential = generateInstallationCredential();
    const payload = `${JSON.stringify({
      schemaVersion: 1,
      installationId,
      role: 'reader',
      credential,
    })}\n`;
    writePrivateCredentialFile(credentialFile, payload);
    try {
      const result = store.grantReader({ installationId }, credential);
      emit({
        status: 'granted',
        installationId: result.installationId,
        role: result.role,
        pin: result.pin,
        credentialFileWritten: true,
      });
    } catch (error) {
      try { unlinkSync(credentialFile); } catch { /* keep original failure */ }
      throw error;
    }
  } finally {
    store.close();
  }
}

function revokeReader(args: string[]): void {
  const flags = parseFlags(args, ['id', 'credential-file'], ['state-dir']);
  const installationId = flags.get('id')!;
  const credential = readPrivateCredentialFile(flags.get('credential-file')!);
  if (credential.installationId !== installationId || credential.role !== 'reader') {
    throw new PinNodeError('invalid-input');
  }
  const store = new PinNodeStore(stateDirFrom(flags));
  try {
    const result = store.revokeGrant(installationId, credential.credential);
    emit({
      status: 'reader-grant-revoked',
      installationId: result.installationId,
      alreadyRevoked: result.alreadyRevoked,
    });
  } finally {
    store.close();
  }
}

function revoke(args: string[]): void {
  const flags = parseFlags(args, ['id'], ['state-dir']);
  const store = new PinNodeStore(stateDirFrom(flags));
  try {
    const result = store.revoke(flags.get('id')!);
    emit({
      status: 'revoked',
      installationId: result.installationId,
      alreadyRevoked: result.alreadyRevoked,
    });
  } finally {
    store.close();
  }
}

async function serve(args: string[]): Promise<void> {
  const flags = parseFlags(args, [], ['state-dir', 'host', 'port']);
  const host = flags.get('host') ?? PIN_NODE_DEFAULT_HOST;
  assertLoopbackHost(host);
  const portText = flags.get('port') ?? String(PIN_NODE_DEFAULT_PORT);
  if (!/^(0|[1-9][0-9]{0,4})$/.test(portText)) throw new PinNodeError('invalid-input');
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new PinNodeError('invalid-input');
  const store = new PinNodeStore(stateDirFrom(flags));
  const server = createPinNodeHttpServer(store);
  let closing = false;
  const close = (code: number) => {
    if (closing) return;
    closing = true;
    server.close(() => {
      store.close();
      process.exitCode = code;
    });
    setTimeout(() => {
      store.close();
      process.exitCode = code;
    }, 2_000).unref();
  };
  process.on('SIGINT', () => close(0));
  process.on('SIGTERM', () => close(0));
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', () => rejectListen(new PinNodeError('storage')));
    server.listen(port, host, () => resolveListen());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    server.close();
    store.close();
    throw new PinNodeError('storage');
  }
  emit({
    status: 'listening',
    host,
    port: address.port,
    loopbackOnly: true,
    adminApi: false,
  });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.length === 1 && args[0] === '--help') {
    emit(help);
    return;
  }
  const command = args[0];
  if (command === 'enroll') {
    enroll(args.slice(1));
    return;
  }
  if (command === 'grant-reader') {
    grantReader(args.slice(1));
    return;
  }
  if (command === 'revoke-reader') {
    revokeReader(args.slice(1));
    return;
  }
  if (command === 'revoke') {
    revoke(args.slice(1));
    return;
  }
  if (command === 'serve') {
    await serve(args.slice(1));
    return;
  }
  throw new PinNodeError('invalid-input');
}

const failure = (error: unknown): string => {
  if (error instanceof PinNodeError) {
    return error.code === 'invalid-input' && error.reason ? `${error.code}:${error.reason}` : error.code;
  }
  return 'internal';
};

void main().catch((error: unknown) => {
  process.stderr.write(`${JSON.stringify({ status: 'error', error: failure(error) })}\n`);
  process.exitCode = 1;
});
