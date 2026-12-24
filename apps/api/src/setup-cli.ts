import { setupCheck } from './setup-check';

if (process.argv.length > 2) {
  console.error('Usage: setup:check');
  process.exitCode = 1;
} else {
  const result = setupCheck();
  console.log(JSON.stringify(result, null, 2));
  if (result.status !== 'ready') process.exitCode = 1;
}
