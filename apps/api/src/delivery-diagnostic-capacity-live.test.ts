import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, readdirSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { CAPACITY_JOURNAL_CANDIDATE as limit, encodeCapacityJournal, type CapacityJournal } from './delivery/diagnostic-capacity-journal';
import { capacityMonotonicSelectionDigest } from './delivery/diagnostic-capacity-pin';
import { PinNodeStore, type PinCasRequest } from './delivery/pin-node';
import { commitCapacityLive, inspectCapacityLive, type CapacityLivePinAdapter } from './delivery/diagnostic-capacity-store';

const digest = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const selection = { schemaVersion: 1, profile: limit.profile, installationDigest: digest('installation'), firstBindingDigest: digest('binding') };
const initial: CapacityJournal = { schemaVersion: 3, mode: 'offline-capacity-journal', profile: limit.profile,
  bindingDigest: selection.firstBindingDigest, posts: 0, requests: [], ancestors: [], lastPostAt: null, lastFingerprint: null };
const post = (v: CapacityJournal, n: number, reserved = true): CapacityJournal => ({ ...v, posts: v.posts + 1,
  requests: reserved ? [...v.requests, { id: 'MSG-' + n, digest: digest('request-' + n) }] : [...v.requests],
  lastPostAt: new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString(), lastFingerprint: digest('state-' + n) });
const encoded = encodeCapacityJournal;
function fixture(t: TestContext) {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'di-live-candidate-')));
  const dir = join(parent, 'local'), root = join(parent, 'checkout'), remote = join(parent, 'pin');
  for (const p of [dir, root, remote]) mkdirSync(p, { mode: 0o700 });
  const db = new PinNodeStore(remote);
  t.after(() => { db.close(); rmSync(parent, { recursive: true, force: true }); });
  const e = db.enroll({ installationId: 'live-fixture', role: 'writer', selectionDigest: capacityMonotonicSelectionDigest(selection) });
  const apply = (request: PinCasRequest) => db.casPin(e.credential, e.installationId, request);
  const adapter: CapacityLivePinAdapter = { installationId: e.installationId, readPin: () => db.readPin(e.credential, e.installationId), casPin: apply };
  const commit = (kind: 'anchor' | 'post', value: CapacityJournal, a = adapter) => commitCapacityLive(dir, root, selection, a, kind, encoded(value));
  const inspect = (a = adapter) => inspectCapacityLive(dir, root, selection, a);
  const read = (file: string) => readFileSync(join(dir, file));
  const files = () => readdirSync(dir).sort();
  const pin = () => adapter.readPin().pin;
  return { dir, root, remote, db, e, adapter, apply, commit, inspect, read, files, pin };
}
const preparedFiles = ['live.json', 'next-live.json', 'transition.json', 'writer.lock'];
const blocked = /blocked/;

test('durable candidate anchor and two posts verify intent before CAS and exact committed reread', t => {
  const f = fixture(t);
  let calls = 0;
  const adapter = { ...f.adapter, casPin: (request: PinCasRequest) => {
    calls++;
    const intent = JSON.parse(f.read('transition.json').toString());
    assert.equal(intent.state, 'prepared');
    assert.equal(intent.nextSha256, digest(f.read('next-live.json')));
    assert.deepEqual(intent.casRequest, request);
    assert.deepEqual(f.files(), calls === 1 ? preparedFiles.filter(x => x !== 'live.json') : preparedFiles);
    assert.throws(() => f.inspect(), blocked);
    assert.throws(() => f.commit('post', post(initial, 1)), blocked);
    return f.apply(request);
  } };
  const a = f.commit('anchor', initial, adapter);
  assert.equal(a.sequence, 1);
  assert.equal(a.localPublicationVerified, true);
  assert.equal(a.externalPinAuthenticated, false);
  assert.equal(a.relayPostAuthorized, false);
  assert.equal(a.executionAuthorized, false);
  assert.deepEqual(f.files(), ['live.json']);
  const j1 = post(initial, 1);
  assert.equal(f.commit('post', j1, adapter).sequence, 2);
  const j2 = post(j1, 2, false);
  assert.equal(f.commit('post', j2, adapter).sequence, 3);
  assert.deepEqual(f.read('live.json'), encoded(j2));
  assert.equal(f.inspect().currentReservedRequests, 1);
  assert.equal(calls, 3);
  assert.equal(f.pin().sequence, 3);
  assert.deepEqual(f.files(), ['live.json']);
});

test('wrong identity, reader, nonempty genesis, stale or invalid post never calls CAS', t => {
  const f = fixture(t);
  let calls = 0;
  const reject = { ...f.adapter, casPin: (request: PinCasRequest) => { calls++; return f.apply(request); } };
  const reader = f.db.grantReader({ installationId: f.e.installationId });
  assert.throws(() => f.commit('anchor', initial, { ...reject, installationId: 'wrong-installation' }), blocked);
  assert.throws(() => f.commit('anchor', initial, { ...reject, readPin: () => f.db.readPin(reader.credential, f.e.installationId) }), blocked);
  assert.throws(() => f.commit('anchor', post(initial, 1), reject), blocked);
  assert.deepEqual(f.files(), []);
  f.commit('anchor', initial);
  const old = f.pin();
  const j1 = post(initial, 1);
  f.commit('post', j1);
  assert.throws(() => f.commit('post', post(j1, 2), { ...reject, readPin: () => ({ ...f.adapter.readPin(), pin: old }) }), blocked);
  assert.throws(() => f.commit('anchor', initial, reject), blocked);
  assert.throws(() => f.commit('post', post(initial, 2), reject), blocked);
  assert.equal(calls, 0);
  assert.deepEqual(f.files(), ['live.json']);
  assert.throws(() => { writeFileSync(join(f.dir, 'live.json'), encoded(initial)); f.inspect(); }, blocked);
});

test('pre-CAS pin read failure preserves prepared bytes and prevents retry', t => {
  const f = fixture(t);
  f.commit('anchor', initial);
  let reads = 0, calls = 0;
  const a = { ...f.adapter, readPin: () => {
    reads++;
    if (reads === 2) throw Error('fixture read interrupted');
    return f.adapter.readPin();
  }, casPin: (r: PinCasRequest) => { calls++; return f.apply(r); } };
  assert.throws(() => f.commit('post', post(initial, 1), a), blocked);
  assert.equal(calls, 0);
  assert.deepEqual(f.files(), preparedFiles);
  assert.equal(f.pin().sequence, 1);
  assert.deepEqual(f.read('live.json'), encoded(initial));
  assert.throws(() => f.commit('post', post(initial, 1)), blocked);
  assert.throws(() => f.inspect(), blocked);
});

test('CAS conflict, lost response and idempotent result preserve lock and prepared evidence', async t => {
  for (const kind of ['conflict', 'lost-response', 'idempotent'] as const) {
    await t.test(kind, t => {
      const f = fixture(t);
      f.commit('anchor', initial);
      let calls = 0;
      const a = { ...f.adapter, casPin: (r: PinCasRequest) => {
        calls++;
        if (kind === 'conflict') {
          f.apply({ ...r, next: { ...r.next, head: digest('different-commitment') } });
          return f.apply(r);
        }
        f.apply(r);
        if (kind === 'lost-response') throw Error('fixture response lost');
        return { applied: false, idempotent: true, pin: f.pin() };
      } };
      assert.throws(() => f.commit('post', post(initial, 1), a), blocked);
      assert.equal(calls, 1);
      assert.equal(f.pin().sequence, 2);
      assert.deepEqual(f.files(), preparedFiles);
      assert.deepEqual(f.read('live.json'), encoded(initial));
      assert.throws(() => f.commit('post', post(initial, 1), a), blocked);
      assert.throws(() => f.inspect(), blocked);
      assert.equal(calls, 1);
    });
  }
});

test('post-CAS mutation of staged bytes or final reread failure fails closed', async t => {
  for (const kind of ['tampered-stage', 'final-read'] as const) {
    await t.test(kind, t => {
      const f = fixture(t);
      f.commit('anchor', initial);
      let reads = 0;
      const a = { ...f.adapter, readPin: () => {
        if (++reads === 4 && kind === 'final-read') throw Error('fixture final read failure');
        return f.adapter.readPin();
      }, casPin: (r: PinCasRequest) => {
        const result = f.apply(r);
        if (kind === 'tampered-stage') writeFileSync(join(f.dir, 'next-live.json'), encoded(post(initial, 2)));
        return result;
      } };
      assert.throws(() => f.commit('post', post(initial, 1), a), blocked);
      assert.equal(f.pin().sequence, 2);
      assert(f.files().includes('writer.lock'));
      assert(f.files().includes('transition.json'));
      assert.throws(() => f.inspect(), blocked);
      assert.throws(() => f.commit('post', post(initial, 2)), blocked);
    });
  }
});

test('unsafe files, foreign pending marker and unexpected sealed history are rejected', t => {
  const f = fixture(t);
  f.commit('anchor', initial);
  chmodSync(join(f.dir, 'live.json'), 0o644);
  assert.throws(() => f.inspect(), blocked);
  chmodSync(join(f.dir, 'live.json'), 0o600);
  writeFileSync(join(f.dir, 'transition.json'), '{}', { mode: 0o600 });
  assert.throws(() => f.commit('post', post(initial, 1)), blocked);
  assert.equal(f.read('transition.json').toString(), '{}');
  rmSync(join(f.dir, 'transition.json'));
  symlinkSync(join(f.dir, 'live.json'), join(f.dir, 'next-live.json'));
  assert.throws(() => f.inspect(), blocked);
  rmSync(join(f.dir, 'next-live.json'));
  writeFileSync(join(f.dir, 'seal-0001.json'), '{}', { mode: 0o600 });
  assert.throws(() => f.inspect(), blocked);
  assert.equal(f.pin().sequence, 1);
});

// Real abrupt child exit against an isolated SQLite fixture; no production
// crash hook, network, credential file or external service. Disposable
// enrollment credential is delivered only over the child's private stdin.
const moduleUrl = (file: string) => pathToFileURL(join(__dirname, 'delivery', file)).href;
const childScript = `
import fs from 'node:fs';
const i=JSON.parse(fs.readFileSync(0,'utf8'));
const {PinNodeStore}=await import(${JSON.stringify(moduleUrl('pin-node.ts'))});
const {commitCapacityLive}=await import(${JSON.stringify(moduleUrl('diagnostic-capacity-store.ts'))});
const db=new PinNodeStore(i.remote);
let reads=0;
try {
  const result=commitCapacityLive(i.dir,i.root,i.selection,{
    installationId:i.installationId,
    readPin:()=>{if(++reads===2&&i.fault==='prepared')process.exit(77);return db.readPin(i.fixtureIdentity,i.installationId);},
    casPin:r=>{const result=db.casPin(i.fixtureIdentity,i.installationId,r);if(i.fault==='committed-cas')process.exit(77);return result;}
  },'post',Buffer.from(i.next,'base64'));
  console.log(result.sequence);
} catch { process.exitCode=2; }
finally { db.close(); }
`;
const childInput = (f: ReturnType<typeof fixture>, fault: string | null) => JSON.stringify({
  dir: f.dir, root: f.root, remote: f.remote, selection, installationId: f.e.installationId,
  fixtureIdentity: f.e.credential, next: encoded(post(initial, 1)).toString('base64'), fault,
});
for (const fault of ['prepared', 'committed-cas']) {
  test('abrupt child exit at ' + fault + ' preserves exact evidence and never retries CAS', t => {
    const f = fixture(t);
    f.commit('anchor', initial);
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', childScript],
      { input: childInput(f, fault), encoding: 'utf8', timeout: 10000 });
    assert.equal(child.status, 77);
    assert.deepEqual(f.files(), preparedFiles);
    const snapshot = () => Object.fromEntries(f.files().map(n => [n, digest(f.read(n))]));
    const before = snapshot();
    assert.equal(f.pin().sequence, fault === 'prepared' ? 1 : 2);
    assert.throws(() => f.inspect(), blocked);
    assert.throws(() => f.commit('post', post(initial, 1)), blocked);
    assert.deepEqual(snapshot(), before);
  });
}

test('two actual competing processes commit a single candidate post, never repeat CAS', async t => {
  const f = fixture(t);
  f.commit('anchor', initial);
  const run = () => new Promise<number | null>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', childScript], { stdio: ['pipe', 'ignore', 'ignore'] });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('fixture process timeout')); }, 10000);
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => { clearTimeout(timer); resolve(code); });
    child.stdin.end(childInput(f, null));
  });
  assert.deepEqual((await Promise.all([run(), run()])).sort(), [0, 2]);
  assert.equal(f.pin().sequence, 2);
  assert.deepEqual(f.read('live.json'), encoded(post(initial, 1)));
  assert.deepEqual(f.files(), ['live.json']);
  assert.equal(f.inspect().currentReservedRequests, 1);
});

test('all 500 first-epoch reservations commit durably with exact independent fixture pin', t => {
  const f = fixture(t);
  const started = performance.now();
  f.commit('anchor', initial);
  let live = initial;
  for (let n = 1; n <= limit.maxPosts; n++) {
    live = post(live, n);
    live.requests[live.requests.length - 1].id = 'MSG-' + n.toString(36).toUpperCase().padStart(59, '0');
    assert.equal(f.commit('post', live).sequence, n + 1);
  }
  assert.equal(f.inspect().currentReservedRequests, 500);
  assert.deepEqual(f.read('live.json'), encoded(live));
  assert.equal(f.pin().sequence, 501);
  const overLimit = Buffer.from(encoded(live).toString('utf8').replace('"posts":500', '"posts":501'), 'utf8');
  assert.throws(() => commitCapacityLive(f.dir, f.root, selection, f.adapter, 'post', overLimit), blocked);
  assert.equal(f.pin().sequence, 501);
  assert.deepEqual(f.files(), ['live.json']);
  t.diagnostic('500 durable candidate posts with fixture SQLite ms: ' + Math.round(performance.now() - started));
});
