import { readSync } from 'node:fs';
import { z } from 'zod';
import {
  CONTEXT_GATEWAY_INPUT_MAX_BYTES, ContextGatewayError, ContextGatewayRequestV1Schema, serializeContextGatewayResponse,
} from './delivery/context-gateway';
import { executeContextGatewayFixture } from './delivery/context-gateway-reader';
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

const fixtureSchema = z.strictObject({
  schemaVersion: z.literal(1),
  config: z.unknown(),
  request: z.unknown(),
});

async function main() {
  const args = process.argv.slice(2);
  if (!args.length || args.length === 1 && args[0] === '--help') {
    process.stdout.write(JSON.stringify({
      mode: 'fixture-preview',
      usage: 'context-gateway-cli --stdin (single-request preview: new reader per invocation; no cursor continuation; private local output)',
      grantUsage: 'context-gateway-cli --grant-stdin (one request to operator-pinned local grant; no cursor continuation; private local output)',
      continuationSupported: false,
      executionAuthorized: false,
      networkAuthorized: false,
    }) + '\n');
  } else if (args.length === 1 && args[0] === '--stdin') {
    let decoded: unknown;
    try { decoded = decodeDeliveryJson(stdin()); }
    catch { throw new ContextGatewayError('invalid-input'); }
    const parsed = fixtureSchema.safeParse(decoded);
    if (!parsed.success) throw new ContextGatewayError('invalid-input');
    const response = executeContextGatewayFixture(parsed.data.config, parsed.data.request);
    process.stdout.write(serializeContextGatewayResponse(response));
  } else if (args.length === 1 && args[0] === '--grant-stdin') {
    // This is a separate, explicitly invoked operator command, never an
    // automatic fallback to fixture-config or the current checkout.
    if (process.env.DI_MCP_ENABLED !== 'true') throw new ContextGatewayError('invalid-input');
    let decoded: unknown;
    try { decoded = decodeDeliveryJson(stdin()); }
    catch { throw new ContextGatewayError('invalid-input'); }
    const parsed = ContextGatewayRequestV1Schema.safeParse(decoded);
    if (!parsed.success || parsed.data.cursor !== undefined) throw new ContextGatewayError('invalid-input');
    const { openContextGatewayGrant } = await import('./mcp/context-gateway');
    const grant = await openContextGatewayGrant(process.env);
    // Identical serialization, domain validation, grant revalidation and
    // optional local observations to the MCP tool, without a second copy.
    process.stdout.write(await grant.execute(parsed.data));
  } else {
    throw new ContextGatewayError('invalid-input');
  }
}

void main().catch(error => {
  process.stderr.write(JSON.stringify({
    status: 'blocked',
    code: error instanceof ContextGatewayError ? error.code : 'invalid-input',
    executionAuthorized: false,
    networkAuthorized: false,
  }) + '\n');
  process.exitCode = 1;
});
