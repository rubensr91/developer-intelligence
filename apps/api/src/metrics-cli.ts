import { importOpencodeTaskInventory, opencodeMetricsAdapter } from './metrics/opencode';

function main() {
  const args = process.argv.slice(2);
  if (!args.length) {
    console.log(JSON.stringify({ status: 'preview', usage: '--opencode-events|--opencode-inventory /absolute/private/events' }));
    return;
  }
  try {
    if (args.length !== 2 || !['--opencode-events', '--opencode-inventory'].includes(args[0])) throw new Error('invalid options');
    const result = args[0] === '--opencode-inventory' ? importOpencodeTaskInventory(args[1]) : opencodeMetricsAdapter.import(args[1]);
    console.log(JSON.stringify({ status: 'ok', ...result }));
  } catch {
    // Never print file names, paths, contents, caller arguments or stack traces.
    console.error('Metrics import failed: invalid or unavailable local source.');
    process.exitCode = 1;
  }
}
main();
