import { test } from 'node:test';
import assert from 'node:assert/strict';
import { skillGap } from './domain';
test('normalizes, deduplicates and excludes known skills', () => {
 assert.deepEqual(skillGap([' Angular ', 'MCP', 'mcp', ''], ['angular']), ['mcp']);
});
test('empty input', () => assert.deepEqual(skillGap([], []), []));
