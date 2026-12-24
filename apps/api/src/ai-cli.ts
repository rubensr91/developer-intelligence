import { runAiRadar } from './ai/runner';

void runAiRadar(process.argv.slice(2)).then(result => {
  console.log(JSON.stringify(result, null, 2));
  if (!['ok', 'not-configured', 'preview', 'no-evidence'].includes(result.status)) process.exitCode = 1;
}).catch(() => {
  // Do not leak credentials, paths, input, raw provider errors or response bodies.
  console.error('AI report failed; verify local provider configuration and command arguments.');
  process.exitCode = 1;
});
