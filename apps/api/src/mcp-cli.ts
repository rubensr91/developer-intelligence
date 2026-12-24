import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { boundedStdin } from './mcp/private-read';
import { prepareLearningPlan } from './mcp/learning';
import { createReadOnlyMcp } from './mcp/server';

async function main(args: string[]) {
  if (args.length === 1 && args[0] === '--prepare-learning-plan') {
    const plan = prepareLearningPlan(JSON.parse(await boundedStdin(process.stdin)));
    process.stdout.write(`${JSON.stringify(plan)}\n`);
    return;
  }
  if (args.length !== 1 || args[0] !== '--serve') throw new Error('Invalid MCP command');
  const server = await createReadOnlyMcp(process.env);
  await server.connect(new StdioServerTransport());
}
main(process.argv.slice(2)).catch(() => {
  process.stderr.write('Developer Intelligence MCP disabled, invalid configuration or input.\n');
  process.exitCode = 1;
});
