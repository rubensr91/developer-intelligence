import { readSync } from 'node:fs';
import {
  CONTEXT_GATEWAY_OUTPUT_LIMITS, executeContextGatewayOutputFixture,
  serializeContextGatewayOutputResponse, nativeTapSummary,
} from './delivery/context-gateway-output';
import { CONTEXT_GATEWAY_INPUT_MAX_BYTES, ContextGatewayError } from './delivery/context-gateway';
import { decodeDeliveryJson } from './delivery/snapshots';

function stdin(): Buffer {
  const chunks: Buffer[] = [];
  let total = 0;
  while (true) {
    const chunk = Buffer.alloc(Math.min(4096, CONTEXT_GATEWAY_INPUT_MAX_BYTES - total + 1));
    const size = readSync(0, chunk, 0, chunk.length, null);
    if (!size) return Buffer.concat(chunks, total);
    total += size;
    if (total > CONTEXT_GATEWAY_INPUT_MAX_BYTES) throw new ContextGatewayError('invalid-input');
    chunks.push(chunk.subarray(0, size));
  }
}

try {
  const args = process.argv.slice(2);
  if (!args.length || args.length === 1 && args[0] === '--help') {
    process.stdout.write(JSON.stringify({
      mode: 'fixture-preview',
      usage: 'context-gateway-output-cli --stdin (single-request preview: captured fixture output; no continuation; private local output)',
      nativeTapUsage: 'context-gateway-output-cli --tap-stdin (raw flat Node TAP report; no model, no shell; reported counts only)',
      continuationSupported: false,
      shellAuthorized: false,
      executionAuthorized: false,
      networkAuthorized: false,
      limits: CONTEXT_GATEWAY_OUTPUT_LIMITS,
    }) + '\n');
  } else if (args.length === 1 && args[0] === '--stdin') {
    let decoded: unknown;
    try { decoded = decodeDeliveryJson(stdin()); }
    catch { throw new ContextGatewayError('invalid-input'); }
    const response = executeContextGatewayOutputFixture(decoded);
    process.stdout.write(serializeContextGatewayOutputResponse(response));
  } else if (args.length === 1 && args[0] === '--tap-stdin') {
    const result = nativeTapSummary(stdin());
    process.stdout.write(JSON.stringify(result) + '\n');
    if (result.status === 'unavailable') process.exitCode = 1;
  } else {
    throw new ContextGatewayError('invalid-input');
  }
} catch (error) {
  process.stderr.write(JSON.stringify({
    status: 'blocked',
    code: error instanceof ContextGatewayError ? error.code : 'invalid-input',
    executionAuthorized: false,
    networkAuthorized: false,
  }) + '\n');
  process.exitCode = 1;
}
