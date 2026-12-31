import { importOpencodeTaskInventory, opencodeMetricsAdapter } from './metrics/opencode';
import { observedWeek,weeklyObservedUsage } from './metrics/weekly-observed';

function main() {
  const args = process.argv.slice(2);
  if (!args.length) {
    console.log(JSON.stringify({ status: 'preview', usage: '--opencode-events|--opencode-inventory /absolute/private/events; --opencode-weekly /absolute/private/events YYYY-MM-DD' }));
    return;
  }
  try {
    if(args.length===3&&args[0]==='--opencode-weekly'){
      observedWeek(args[2]);
      const report=weeklyObservedUsage(importOpencodeTaskInventory(args[1]),args[2]);
      console.log(JSON.stringify({status:'ok',...report}));return;
    }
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
