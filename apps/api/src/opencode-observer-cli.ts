import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import type { Agent } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { observeOpenCode, OpenCodeActiveSessionLimitExceeded, OpenCodeParentConflictError, OpenCodeSnapshotSizeLimitExceeded, OpenCodeUnsupportedVersionError } from './delivery/opencode-observer';
import { initializeOpenCodeInterruptJournal } from './delivery/opencode-interrupt-journal';

async function main(args: string[]) {
  if (!args.length || args.length === 1 && args[0] === '--help') {
    console.log('opencode-observer-cli --execute --port PORT [--watch] (requires DI_AGENT_REGISTRY_DIR and OPENCODE_SERVER_PASSWORD)');
    console.log('opencode-observer-cli --initialize-interrupt-journal --execute (explicit local setup; requires DI_AGENT_REGISTRY_DIR only)');
    return;
  }
  const [execute, portFlag, portValue, watch] = args;
  const directory = process.env.DI_AGENT_REGISTRY_DIR;
  if (args.length===2 && args[0]==='--initialize-interrupt-journal' && args[1]==='--execute' && directory) {
    initializeOpenCodeInterruptJournal(directory);
    console.log(JSON.stringify({status:'interrupt-journal-initialized',executionAuthorized:false}));
    return;
  }
  const credential = process.env.OPENCODE_SERVER_PASSWORD;
  if (execute !== '--execute' || portFlag !== '--port' || !/^[1-9]\d{0,4}$/.test(portValue ?? '') ||
      args.length > 4 || watch !== undefined && watch !== '--watch' || !directory || !credential || Number(portValue) > 65535) {
    throw new Error('Invalid observer configuration');
  }

  const stop = new AbortController();
  if (watch) {
    process.once('SIGINT', () => stop.abort());
    process.once('SIGTERM', () => stop.abort());
  }
  const peer = process.env.DI_OPENCODE_OBSERVER_PEER;
  const sharedAgent = peer === undefined ? undefined : (() => {
    const identity = JSON.parse(peer);
    if (!identity || identity.port !== Number(portValue)) throw new Error('Invalid shared observer identity');
    const module = createRequire(__filename)(resolve(__dirname, '../../../.github/scripts/di-opencode-service.mjs')) as { sharedOpenCodeAgent(identity:unknown):Agent };
    return () => module.sharedOpenCodeAgent(identity);
  })();
  do {
    let agent:Agent|undefined;
    try {
      agent=sharedAgent?.();
      const sessions = await observeOpenCode(directory, Number(portValue), credential, agent);
      console.log(JSON.stringify({status:'observed', sessions}));
    } catch (error) {
      const reason = error instanceof OpenCodeActiveSessionLimitExceeded ? 'active-session-limit' :
        error instanceof OpenCodeSnapshotSizeLimitExceeded ? 'snapshot-size-limit' :
        error instanceof OpenCodeParentConflictError ? 'parent-conflict' :
        error instanceof OpenCodeUnsupportedVersionError ? error.reason : undefined;
      if (!watch) {
        if (reason) {
          console.error(JSON.stringify({status:'unavailable',reason}));
          process.exitCode=1;
          return;
        }
        throw new Error('Observation unavailable', { cause: error });
      }
      console.error(JSON.stringify({status:'unavailable',...(reason?{reason}:{})}));
    } finally {agent?.destroy();}
    if (watch) await delay(15_000, undefined, {signal:stop.signal}).catch(error => {
      if (!stop.signal.aborted) throw error;
    });
  } while (watch && !stop.signal.aborted);
}

void main(process.argv.slice(2)).catch(() => {
  console.error(JSON.stringify({status:'unavailable'}));
  process.exitCode = 1;
});
