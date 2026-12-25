'use strict';
const { createServer } = require('node:http');
// The deliberately defective fixture toggles this one line.
const rejectZero = true;

function reply(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}
function createFixtureServer(repository) {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname !== '/example/items') return reply(res, 404, { error: 'not-found' });
      if (req.method !== 'GET') return reply(res, 405, { error: 'method-not-allowed' });
      if ([...url.searchParams.keys()].some(key => key !== 'limit')) return reply(res, 400, { error: 'invalid-limit' });
      const values = url.searchParams.getAll('limit');
      if (values.length > 1 || (values.length && !/^(?:0|[1-9][0-9]*)$/.test(values[0])))
        return reply(res, 400, { error: 'invalid-limit' });
      const limit = values.length ? Number(values[0]) : 20;
      if (!Number.isSafeInteger(limit) || (rejectZero && limit < 1) || limit > 100)
        return reply(res, 400, { error: 'invalid-limit' });
      const rows = await repository.list(limit);
      const items = rows.map(row => ({ id: row.id, label: row.label }));
      return reply(res, 200, { items });
    } catch {
      return reply(res, 503, { error: 'unavailable' });
    }
  });
}
module.exports = { createFixtureServer };
