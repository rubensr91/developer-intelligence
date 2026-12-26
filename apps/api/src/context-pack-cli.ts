import { readSync } from 'node:fs';
import { buildContextPackFromJson, CONTEXT_INPUT_MAX_BYTES, ContextPackError, serializeContextPack } from './delivery/context-pack';

function stdin(): Buffer {
  const chunks: Buffer[] = [];
  let total = 0;
  while (true) {
    const chunk = Buffer.alloc(Math.min(4096, CONTEXT_INPUT_MAX_BYTES - total + 1));
    const read = readSync(0, chunk, 0, chunk.length, null);
    if (read === 0) return Buffer.concat(chunks, total);
    total += read;
    if (total > CONTEXT_INPUT_MAX_BYTES) throw new ContextPackError('invalid-input');
    chunks.push(chunk.subarray(0, read));
  }
}
function main(): void {
  const args = process.argv.slice(2);
  if (args.length === 0 || (args.length === 1 && args[0] === '--help')) {
    process.stdout.write(JSON.stringify({
      mode: 'preview', usage: 'context-pack-cli --stdin (explicit JSON input, private stdout)',
      executionAuthorized: false,
    }) + '\n');
    return;
  }
  if (args.length !== 1 || args[0] !== '--stdin') throw new ContextPackError('invalid-input');
  process.stdout.write(serializeContextPack(buildContextPackFromJson(stdin())));
}
try {
  main();
} catch (error) {
  // Never echo user-provided content, paths or parse exceptions.
  process.stderr.write(JSON.stringify({
    status: 'blocked', code: error instanceof ContextPackError ? error.code : 'invalid-input', executionAuthorized: false,
  }) + '\n');
  process.exitCode = 1;
}
