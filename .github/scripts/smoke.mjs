import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

function findRoot(start) {
  let current = start;
  while (true) {
    if (existsSync(join(current, 'pnpm-workspace.yaml'))) return current;
    const parent = dirname(current);
    if (parent === current) throw new Error('No se encontró la raíz del monorepo');
    current = parent;
  }
}

const root = findRoot(dirname(fileURLToPath(import.meta.url)));
const children = [];
let logs = '';

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

function checkPortFree(port, label) {
  return new Promise((resolveFree, reject) => {
    const server = createServer();
    server.unref();
    server.once('error', (error) => reject(new Error(`${label}: puerto ${port} no disponible (${error.code ?? error.message})`)));
    server.listen(port, '127.0.0.1', () => {
      server.close((error) => (error ? reject(error) : resolveFree()));
    });
  });
}

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : null;
      server.close((error) => {
        if (error) reject(error);
        else if (!port) reject(new Error('No se obtuvo un puerto libre para web'));
        else resolvePort(port);
      });
    });
  });
}

function startProcess(name, args) {
  const command = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  const child = spawn(command, args, {
    cwd: root,
    env: { ...process.env, CI: 'true', NG_CLI_ANALYTICS: 'false' },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
  children.push(child);
  const collect = (chunk) => {
    logs += `[${name}] ${chunk.toString()}`;
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  child.on('error', (error) => {
    logs += `[${name}] spawn error: ${error.message}\n`;
  });
  return child;
}

async function waitFor(url, label, timeoutMs, child) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`${label} exited with code ${child.exitCode}`);
    }
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (response.ok) return response;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await sleep(500);
  }
  throw new Error(`${label} no respondió a tiempo: ${lastError?.message ?? 'timeout'}`);
}

async function fetchJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error(`${url} devolvió HTTP ${response.status}`);
  return response.json();
}

let stopPromise;

function stopAll() {
  if (!stopPromise) {
    stopPromise = Promise.all(children.map((child) => new Promise((resolveStop) => {
      if (!child.pid || child.exitCode !== null || child.signalCode) {
        resolveStop();
        return;
      }
      const timer = setTimeout(() => {
        if (process.platform === 'win32') child.kill('SIGKILL');
        else {
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch {
            child.kill('SIGKILL');
          }
        }
        resolveStop();
      }, 5000);
      child.once('close', () => {
        clearTimeout(timer);
        resolveStop();
      });
      if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
      } else {
        try {
          process.kill(-child.pid, 'SIGTERM');
        } catch {
          child.kill('SIGTERM');
        }
      }
    })));
  }
  return stopPromise;
}

function installSignalHandlers() {
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    process.once(signal, () => {
      stopAll().finally(() => process.exit(code));
    });
  }
}

async function main() {
  const apiPort = 3000;
  await checkPortFree(apiPort, 'API');
  const webPort = await getFreePort();
  const webBase = `http://127.0.0.1:${webPort}`;

  const api = startProcess('api', ['--filter', '@di/api', 'dev']);
  const web = startProcess('web', ['--filter', '@di/web', 'start', '--host', '127.0.0.1', '--port', String(webPort)]);

  await waitFor(`http://127.0.0.1:${apiPort}/api/health`, 'API', 60000, api);
  const health = await fetchJson(`http://127.0.0.1:${apiPort}/api/health`);
  if (health.status !== 'ok') throw new Error(`API health inválido: ${JSON.stringify(health)}`);

  await waitFor(`${webBase}/`, 'web', 120000, web);
  const page = await fetch(`${webBase}/`, { signal: AbortSignal.timeout(10000) });
  if (!page.ok) throw new Error(`Web devolvió HTTP ${page.status}`);
  const html = await page.text();
  if (!html.includes('Developer Intelligence')) throw new Error('La web no contiene el título esperado');

  for (const path of ['/api/health', '/api/jobs', '/api/skills']) {
    const proxied = await fetchJson(`${webBase}${path}`);
    if (path === '/api/health' && proxied.status !== 'ok') {
      throw new Error(`Proxy health inválido: ${JSON.stringify(proxied)}`);
    }
    if (path !== '/api/health' && proxied.status !== 'not-configured') {
      throw new Error(`Respuesta inesperada en ${path}: ${JSON.stringify(proxied)}`);
    }
  }

  console.log(`Smoke OK: API, web (${webBase}) y proxy /api verificados sin llamadas externas.`);
}

installSignalHandlers();
try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  if (logs) console.error(logs);
  process.exitCode = 1;
} finally {
  await stopAll();
}
