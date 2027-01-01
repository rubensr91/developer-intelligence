import { readSync } from 'node:fs';
import { capacityPinHttpWorker } from './diagnostic-capacity-pin-http';

// Fixed internal executable, no argv/env configuration or raw error output.
async function main() {
  const buffer = Buffer.alloc(24577);
  let length = 0;
  while (length < buffer.length) {
    const n = readSync(0, buffer, length, buffer.length - length, null);
    if (n === 0) break;
    length += n;
  }
  if (length === 0 || length === buffer.length) throw Error('blocked');
  const response = await capacityPinHttpWorker(buffer.subarray(0,length));
  process.stdout.write(JSON.stringify(response) + '\n');
}
void main().catch(() => { process.exitCode = 1; });
