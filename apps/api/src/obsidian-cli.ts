import { runObsidianExport } from './obsidian';

void runObsidianExport(process.argv.slice(2), process.env, process.stdin).then(result => {
  console.log(JSON.stringify(result, null, 2));
}).catch(() => {
  console.error('Obsidian export failed; verify vault, report and existing notes.');
  process.exitCode = 1;
});
