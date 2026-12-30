import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { boundedStdin } from './mcp/private-read';
import { prepareLearningPlan } from './mcp/learning';
import { formatCommitModelTrailers } from './mcp/commit-model';
import { createReadOnlyMcp } from './mcp/server';
import { ContextPackError } from './delivery/context-pack';
import { ContextRetrievalError } from './delivery/context-git';
import { ContextRenderError } from './delivery/context-render';
import { ContextCheckpointError } from './delivery/context-checkpoint';
import { prepareContextSelection, exportReviewedContext, previewCompactContext, exportReviewedCompactContext, ContextSelectionError } from './mcp/context-selection';

async function main(args: string[]) {
  if (args.length === 1 && args[0] === '--prepare-commit-model') {
    process.stdout.write(formatCommitModelTrailers(JSON.parse(await boundedStdin(process.stdin))));
    return;
  }
  if (args.length === 1 && args[0] === '--prepare-learning-plan') {
    const plan = prepareLearningPlan(JSON.parse(await boundedStdin(process.stdin)));
    process.stdout.write(`${JSON.stringify(plan)}\n`);
    return;
  }
  if (args.length === 1 && args[0] === '--prepare-context-selection') {
    process.stdout.write(prepareContextSelection(await boundedStdin(process.stdin)));
    return;
  }
  if (args.length === 2 && args[0] === '--export-reviewed-context') {
    process.stdout.write(exportReviewedContext(await boundedStdin(process.stdin), args[1]));
    return;
  }
  if (args.length === 1 && ['--prepare-compact-context','--preview-compact-context','--preview-compact-context-audit'].includes(args[0])) {
    const prepared = previewCompactContext(await boundedStdin(process.stdin));
    process.stdout.write(args[0] === '--prepare-compact-context' ? prepared.summary :
      args[0] === '--preview-compact-context' ? prepared.payload : prepared.audit);
    return;
  }
  if (args.length === 2 && args[0] === '--export-reviewed-compact-context') {
    process.stdout.write(exportReviewedCompactContext(await boundedStdin(process.stdin), args[1]));
    return;
  }
  if (args.length !== 1 || args[0] !== '--serve') throw new Error('Invalid MCP command');
  const server = await createReadOnlyMcp(process.env);
  await server.connect(new StdioServerTransport());
}
const cliArgs = process.argv.slice(2);
main(cliArgs).catch(error => {
  if (['--prepare-context-selection','--export-reviewed-context','--prepare-compact-context',
    '--preview-compact-context','--preview-compact-context-audit','--export-reviewed-compact-context'].includes(cliArgs[0])) {
    const code = error instanceof ContextSelectionError || error instanceof ContextPackError ||
      error instanceof ContextRetrievalError || error instanceof ContextRenderError || error instanceof ContextCheckpointError
      ? error.code : 'invalid-input';
    process.stderr.write(JSON.stringify({status:'blocked',code,executionAuthorized:false})+'\n');
  } else process.stderr.write('Developer Intelligence MCP disabled, invalid configuration or input.\n');
  process.exitCode = 1;
});
