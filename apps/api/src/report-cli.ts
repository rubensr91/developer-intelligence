import { runReportTick } from './report-scheduler';

void runReportTick(process.argv.slice(2)).then(result => {
  console.log(JSON.stringify(result));
  if (result.status === 'completed' && result.daily === 'exhausted') process.exitCode = 1;
}).catch(() => {
  console.error(JSON.stringify({ status: 'error', message: 'Report scheduler failed; verify configuration and local state.' }));
  process.exitCode = 1;
});
