import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, delimiter } from 'node:path';
import { pathToFileURL } from 'node:url';

// Inventory only. No child processes, network, configuration files, HOME,
// session data, credentials, or model calls. Output deliberately omits paths.
const commands = ['opencode', 'bwrap', 'unshare', 'timeout', 'systemd-run'];
function available(name, entries) {
  return entries.some(dir => {
    try {
      const file = join(dir, name);
      if (!statSync(file).isFile()) return false;
      accessSync(file, constants.X_OK);
      return true;
    } catch { return false; }
  });
}
function readUnsigned(file) {
  try {
    const raw = readFileSync(file, 'utf8').trim();
    if (!/^\d{1,15}$/.test(raw)) return null;
    const value = Number(raw);
    return Number.isSafeInteger(value) ? value : null;
  } catch { return null; }
}
function exists(file) {
  try { return statSync(file).isFile(); } catch { return false; }
}

export function localAgentCheck({ path = process.env.PATH ?? '', platform = process.platform,
  arch = process.arch, node = process.versions.node, readLinuxNumber = readUnsigned,
  linuxFileExists = exists } = {}) {
  const linux = platform === 'linux';
  const entries = [...new Set(path.split(delimiter).filter(p => p.length <= 4096 && isAbsolute(p)))];
  const bounded = entries.slice(0, 128);
  const detected = linux ? Object.fromEntries(commands.map(name => [name, available(name, bounded)])) : null;
  return {
    schemaVersion: 1,
    mode: 'inventory-only',
    platform,
    arch,
    node,
    pathSearchComplete: linux ? entries.length <= bounded.length : null,
    executablesOnAbsolutePath: detected,
    linuxHints: linux ? {
      unprivilegedUsernsClone: readLinuxNumber('/proc/sys/kernel/unprivileged_userns_clone'),
      maxUserNamespaces: readLinuxNumber('/proc/sys/user/max_user_namespaces'),
      cgroupV2Present: linuxFileExists('/sys/fs/cgroup/cgroup.controllers'),
    } : null,
    engineVersion: null,
    engineInvoked: false,
    configurationRead: false,
    credentialsRead: false,
    networkApiUsed: false,
    inferencePerformed: false,
    sandboxVerified: false,
    cancellationVerified: false,
    decision: 'no-go-until-explicit-isolated-probe',
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 2) {
    console.error('Uso: node .github/scripts/local-agent-check.mjs (inventario de solo lectura; no ejecuta agentes)');
    process.exitCode = 2;
  } else console.log(JSON.stringify(localAgentCheck(), null, 2));
}
