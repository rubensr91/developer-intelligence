'use strict';
// Trusted test wrapper only: the parent chooses a known synthetic candidate
// from a disposable checkout, not a document/engine path. Do not expose this
// as a generic executable adapter. The repository oracle lives in the parent.
const { createFixtureServer } = require(process.argv[2]);
const pending = new Map();
let next = 0;
const repository = {
  list(limit) {
    return new Promise((resolve, reject) => {
      const id = ++next;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('fixture upstream timeout')); }, 2000);
      pending.set(id, { resolve, reject, timer });
      process.send({ kind: 'storage-call', id, limit });
    });
  },
};
process.on('message', message => {
  if (message?.kind === 'close') {
    server.close(() => process.exit(0)); return;
  }
  if (message?.kind !== 'storage-result') return;
  const call = pending.get(message.id);
  if (!call) return;
  pending.delete(message.id); clearTimeout(call.timer);
  if (message.ok) call.resolve(message.rows);
  else call.reject(new Error('FIXTURE-INTERNAL-ERROR-MARKER'));
});
process.on('disconnect', () => server.close(() => process.exit(0)));
const server = createFixtureServer(repository);
server.on('error', () => process.exit(1));
server.listen(0, '127.0.0.1', () => {
  process.send({ kind: 'ready', port: server.address().port });
});
