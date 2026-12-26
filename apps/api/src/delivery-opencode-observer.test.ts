import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app';
import { AgentRegistry } from './delivery/agent-registry';
import { observeOpenCode } from './delivery/opencode-observer';

const source = {instanceId:'INSTANCE-OPENCODE', adapter:'opencode', version:'2.6.6', mode:'external'};
const first = 'ses_fixture1';
const second = 'ses_fixture2';
const binding = {projectId:'PROJECT-DEMO', taskId:'TASK-DEMO', runId:'RUN-DEMO', roleId:'ROLE-DEV', attempt:1};

test('real loopback HTTP publishes only selected agent observations and preserves them on failure', async () => {
  const root = mkdtempSync(join(tmpdir(), 'di-opencode-observer-'));
  const credential = randomUUID();
  const filename = join(root, `${source.instanceId}.json`);
  const requests: string[] = [];
  const start = Date.now() - 10_000;
  let running = true;
  let broken = false;
  let oversized = false;
  let version = source.version;
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (req.headers.authorization !== `Basic ${Buffer.from(`opencode:${credential}`).toString('base64')}`) {
      res.statusCode = 401;
      return res.end();
    }
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/info') return res.end(JSON.stringify({version, paths:{home:'/private/example'}}));
    if (req.url === '/api/session/active') return res.end(JSON.stringify({data:running ? {[first]:{type:'running'}, ses_foreign:{type:'running'}} : {}}));
    if (req.url === '/api/shell') return res.end(JSON.stringify({data:[]}));
    if (req.url === `/api/session/${second}` && broken) {
      res.writeHead(302, {location:'/unexpected'});
      return res.end();
    }
    if (req.url === `/api/session/${second}` && oversized) return res.end(' '.repeat(256 * 1024 + 1));
    const id = req.url?.split('/').at(-1);
    if (id !== first && id !== second) {
      res.statusCode = 404;
      return res.end();
    }
    res.end(JSON.stringify({data:{id, title:'private prompt', agent:'build', time:{created:start, updated:start},
      ...(id === first ? {model:{providerID:'fixture', id:'model'}, cost:99, tokens:{input:120, output:20, reasoning:15, cache:{read:10,write:0}}} : {})}}));
  });
  try {
    writeFileSync(join(root, 'registry.json'), JSON.stringify({schemaVersion:1,sources:[source]}), {mode:0o600});
    writeFileSync(join(root, 'opencode-observer.json'), JSON.stringify({instanceId:source.instanceId,sessions:[
      {openCodeSessionId:first,agentId:'AGENT-DEV',binding},
      {openCodeSessionId:second,agentId:'AGENT-QA',binding:null}
    ]}), {mode:0o600});
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const registry = new AgentRegistry(root);
    assert.equal(await observeOpenCode(root, address.port, credential), 2);
    const snapshot = registry.snapshot();
    assert.equal(snapshot.status, 'ok');
    const [dev, qa] = snapshot.sessions;
    assert.deepEqual(dev.binding, binding);
    assert.equal(dev.agentId, 'AGENT-DEV');
    assert.equal(dev.model, 'fixture/model');
    assert.equal(dev.effectiveState, 'active');
    assert.equal(dev.usage?.[0].tokens.knownSubtotal, 140);
    assert.equal(dev.usage?.[0].balanceChargeUsd.knownSubtotal, null);
    assert.equal(dev.readOnly, true);
    assert.equal(qa.effectiveState, 'idle');
    assert.equal(qa.usage, null);
    assert.equal(qa.binding, null);
    assert.notEqual(dev.sessionId, qa.sessionId);
    assert.equal(statSync(filename).mode & 0o777, 0o600);
    const published = readFileSync(filename, 'utf8');
    assert.doesNotMatch(published, /private prompt|ses_fixture|ses_foreign/);
    assert.equal(published.includes(credential), false);
    assert.deepEqual(new Set(requests), new Set(['GET /api/info','GET /api/session/active','GET /api/shell',`GET /api/session/${first}`,`GET /api/session/${second}`]));

    running = false;
    await observeOpenCode(root, address.port, credential);
    const updated = registry.snapshot();
    assert.equal(updated.sessions[0].effectiveState, 'idle');
    assert.equal(updated.sessions[0].events.at(-1)?.kind, 'state-changed');
    const previous = readFileSync(filename, 'utf8');

    broken = true;
    await assert.rejects(observeOpenCode(root, address.port, credential));
    assert.equal(readFileSync(filename, 'utf8'), previous);
    assert.equal(requests.includes('GET /unexpected'), false);

    requests.length = 0;
    version = '2.7.0';
    await assert.rejects(observeOpenCode(root, address.port, credential));
    assert.deepEqual(requests, ['GET /api/info']);
    assert.equal(readFileSync(filename, 'utf8'), previous);
    await assert.rejects(observeOpenCode(root, address.port, 'invalid'));
    assert.equal(readFileSync(filename, 'utf8'), previous);
    version = source.version;
    broken = false;
    oversized = true;
    await assert.rejects(observeOpenCode(root, address.port, credential), /response too large/);
    assert.equal(readFileSync(filename, 'utf8'), previous);

    requests.length = 0;
    mkdirSync(join(root, `${source.instanceId}.lock`), {mode:0o700});
    await assert.rejects(observeOpenCode(root, address.port, credential), {code:'EEXIST'});
    assert.deepEqual(requests, []);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(root, {recursive:true,force:true});
  }
});

test('only an authenticated operator can interrupt the selected active execution; another session remains active', async () => {
  const root = mkdtempSync(join(tmpdir(), 'di-opencode-interrupt-'));
  const credential = randomUUID();
  const auth = randomUUID().replaceAll('-', '').repeat(2);
  const started = Date.now() - 10_000;
  const active = new Set([first, second]);
  const shellTimes = new Map([['sh_foreign',started]]);
  let malformedAfterStop = false;
  const commands: string[] = [];
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/info') return res.end(JSON.stringify({version:source.version}));
    if (req.url === '/api/session/active') return res.end(JSON.stringify({data:Object.fromEntries([...active].map(id => [id, {type:'running'}]))}));
    if (req.url === '/api/shell') return res.end(JSON.stringify({data:malformedAfterStop?[{status:'running'}]:
      [...shellTimes].map(([id,started])=>({
      id,status:'running',metadata:{sessionID:id==='sh_demo'||id==='sh_demobad'?first:'ses_foreign'},time:{started},command:'private command'
      }))}));
    const id = req.url?.split('/')[3] ?? '';
    if (req.method === 'DELETE') {
      commands.push(req.url ?? '');
      if (malformedAfterStop) {
        shellTimes.delete(id);
      } else if (id === 'sh_demobad') {
        malformedAfterStop = true;
      } else {
        shellTimes.delete(id);
      }
      res.statusCode = 204;
      return res.end();
    }
    if (req.method === 'POST') {
      commands.push(req.url ?? '');
      return res.end(JSON.stringify({interrupted:active.delete(id)}));
    }
    return res.end(JSON.stringify({data:{id, time:{created:started, updated:started, busy:started}}}));
  });
  let app: Awaited<ReturnType<typeof NestFactory.create>> | undefined;
  try {
    writeFileSync(join(root, 'registry.json'), JSON.stringify({schemaVersion:1,sources:[source]}), {mode:0o600});
    writeFileSync(join(root, 'opencode-observer.json'), JSON.stringify({instanceId:source.instanceId,sessions:[
      {openCodeSessionId:first, agentId:'AGENT-DEV', binding, allowInterrupt:true},
      {openCodeSessionId:second, agentId:'AGENT-QA', binding:null}
    ]}), {mode:0o600});
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    await observeOpenCode(root, address.port, credential);
    const env:NodeJS.ProcessEnv = {DI_AGENT_REGISTRY_DIR:root, RADAR_SOURCES:'none', DI_AUTH_MODE:'single-user',
      DI_OPENCODE_INTERRUPT_PORT:String(address.port)};
    env['DI_AUTH_PASSWORD'] = auth;
    env['OPENCODE_SERVER_PASSWORD'] = credential;
    app = await NestFactory.create(AppModule.register({pool:null,env}), {logger:false,bodyParser:false});
    await app.listen(0, '127.0.0.1');
    const origin = await app.getUrl();
    const authorization = `Basic ${Buffer.from(`operator:${auth}`).toString('base64')}`;
    const headers = {authorization, origin, 'sec-fetch-site':'same-origin', 'content-type':'application/json', 'x-di-operator-action':'1'};
    const getFeed = async () => (await fetch(`${origin}/api/agents`, {headers:{authorization}})).json();
    const send = (body:unknown, override:Record<string,string> = {}) => fetch(`${origin}/api/agents/opencode/interrupt`, {
      method:'POST', headers:{...headers,...override}, body:JSON.stringify(body)
    });
    const {interruptible, sessions:[dev, qa]} = await getFeed();
    assert.deepEqual(interruptible, [`${source.instanceId}:${dev.sessionId}`]);
    const request = {instanceId:source.instanceId, sessionId:dev.sessionId, executionRef:dev.executionRef, confirmed:true};
    assert.equal((await send(request, {authorization:''})).status, 401);
    assert.equal((await send(request, {origin:'https://example.invalid'})).status, 403);
    assert.equal((await send({...request, sessionId:qa.sessionId})).status, 409);
    assert.equal((await send({...request, executionRef:'REF-OLD'})).status, 409);
    assert.equal((await send({...request, confirmed:false})).status, 409);
    assert.deepEqual(commands, []);
    const response = await send(request);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {status:'interrupted'});
    assert.equal((await send(request)).status, 409);
    assert.deepEqual(commands, [`/api/session/${first}/interrupt`]);
    assert.deepEqual([...active], [second]);
    await observeOpenCode(root, address.port, credential);
    assert.deepEqual((await getFeed()).sessions.map((s:{effectiveState:string}) => s.effectiveState), ['idle','active']);

    shellTimes.set('sh_demo', Date.now());
    await observeOpenCode(root, address.port, credential);
    const shellFeed = await getFeed();
    const shellRow = shellFeed.sessions[0];
    assert.equal(shellRow.effectiveState, 'active');
    assert.notEqual(shellRow.executionRef, request.executionRef);
    assert.doesNotMatch(JSON.stringify(shellFeed), /private command|sh_demo|sh_foreign/);
    const shellResponse = await send({...request,executionRef:shellRow.executionRef});
    assert.deepEqual(await shellResponse.json(), {status:'interrupted'});
    assert.deepEqual(commands, [`/api/session/${first}/interrupt`,'/api/shell/sh_demo']);
    assert.deepEqual([...shellTimes.keys()], ['sh_foreign']);
    assert.deepEqual([...active], [second]);

    shellTimes.set('sh_demobad', Date.now());
    await observeOpenCode(root, address.port, credential);
    const uncertain = (await getFeed()).sessions[0];
    const uncertainResponse = await send({...request,executionRef:uncertain.executionRef});
    assert.deepEqual(await uncertainResponse.json(), {status:'unconfirmed'});
  } finally {
    await app?.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(root, {recursive:true,force:true});
  }
});
