import { readSync } from 'node:fs';
import { ContextPackError, CONTEXT_INPUT_MAX_BYTES, serializeContextPack } from './delivery/context-pack';
import { ContextRetrievalError } from './delivery/context-git';
import { retrieveCommittedContextFromJson } from './delivery/context-retrieval';

function stdin(): Buffer {
  const chunks: Buffer[] = [];
  let total = 0;
  while (true) {
    const chunk = Buffer.alloc(Math.min(4096, CONTEXT_INPUT_MAX_BYTES - total + 1));
    const size = readSync(0, chunk, 0, chunk.length, null);
    if (!size) return Buffer.concat(chunks, total);
    total += size;
    if (total > CONTEXT_INPUT_MAX_BYTES) throw new ContextRetrievalError('invalid-input');
    chunks.push(chunk.subarray(0, size));
  }
}
try {
  const args = process.argv.slice(2);
  if (!args.length || args.length === 1 && args[0] === '--help') {
    process.stdout.write(JSON.stringify({
      mode: 'preview', usage: 'context-retrieval-cli --stdin [--summary] (explicit local committed checkout; private output)',
      executionAuthorized: false,
    }) + '\n');
  } else {
    if (args[0] !== '--stdin' || args.length > 2 || args.length === 2 && args[1] !== '--summary')
      throw new ContextRetrievalError('invalid-input');
    const result = retrieveCommittedContextFromJson(stdin());
    process.stdout.write(args[1] === '--summary' ? JSON.stringify(result.report) + '\n' : serializeContextPack(result.pack));
  }
} catch (error) {
  process.stderr.write(JSON.stringify({
    status: 'blocked',
    code: error instanceof ContextRetrievalError || error instanceof ContextPackError ? error.code : 'invalid-input',
    executionAuthorized: false,
  }) + '\n');
  process.exitCode = 1;
}
