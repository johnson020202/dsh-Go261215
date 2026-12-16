// Real dsh web HTTP + remote.mux authorization, isolated HOME, no model requests.
// DSH_PREFIX=<patched prefix> node runtime/tests/session-deletion-events-live.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { on, once } from 'node:events';
import net from 'node:net';

if (!process.env.DSH_PREFIX) throw Error('Set DSH_PREFIX to an isolated patched runtime');
const prefix = resolve(process.env.DSH_PREFIX);
const { default: WebSocket } = await import(pathToFileURL(join(prefix, 'node_modules/ws/wrapper.mjs')));
const home = await mkdtemp(join(tmpdir(), 'dsh-deletion-live-'));
const patch = join(home, 'bridge.yml');
try {
  await writeFile(patch, `- insert:
    - id: dsh-go-bridge
      name: ${JSON.stringify(resolve('runtime/bridge/dsh-go-bridge/lib/index.js'))}
    - id: diagnostic
      name: ${JSON.stringify(resolve('runtime/tests/fixtures/session-deletion-observer.mjs'))}
`);
  await run(true);
  await run(false);
} finally {
  await rm(home, { recursive: true, force: true });
}

async function run(first) {
  const reservation = net.createServer();
  reservation.listen(0, '127.0.0.1'); await once(reservation, 'listening');
  const port = reservation.address().port; await new Promise(done => reservation.close(done));
  const origin = `http://127.0.0.1:${port}`;
  const processHandle = spawn(process.execPath, [join(prefix, 'node_modules/@deepseek-ai/dsh/lib/bin.js'), 'web', '--patch', patch, '--host', '127.0.0.1', '--port', String(port), '--no-open'], {
    env: { ...process.env, HOME: home, DSH_HOME: join(home, 'dsh'), DSH_TELEMETRY_DISABLED: '1', TZ: 'UTC' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let socket;
  const lifetime = AbortSignal.timeout(30000);
  try {
    const token = await new Promise((done, fail) => {
      let output = '';
      const abort = () => fail(Error('Isolated dsh web startup timed out'));
      lifetime.addEventListener('abort', abort, { once: true });
      processHandle.on('error', fail);
      processHandle.on('exit', code => fail(Error(`Isolated dsh web exited before startup (${code})`)));
      const consume = chunk => {
        output += chunk.toString();
        const match = output.match(/token=([\w-]+)/);
        if (!match) return;
        lifetime.removeEventListener('abort', abort);
        processHandle.stdout.off('data', consume).resume();
        processHandle.stderr.off('data', consume).resume();
        done(match[1]);
      };
      processHandle.stdout.on('data', consume);
      processHandle.stderr.on('data', consume);
    });
    const login = await fetch(`${origin}/?token=${token}`, { redirect: 'manual', signal: lifetime });
    const cookie = login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
    assert(cookie, 'isolated login establishes a cookie');
    let sequence = 0;
    async function rpc(method, args = {}) {
      const response = await fetch(`${origin}/api/${method}`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: `deletion-live-${++sequence}`, method, payload: { args } }), signal: lifetime });
      assert.equal(response.status, 200);
      const body = await response.json();
      return body.result;
    }
    socket = new WebSocket(origin.replace('http:', 'ws:') + '/api/remote.mux', { headers: { cookie } });
    await once(socket, 'open', { signal: lifetime });
    const frames = on(socket, 'message', { signal: lifetime, close: ['close'] });
    const removed = [];
    async function next(match) {
      for (;;) {
        const { value, done } = await frames.next();
        assert(!done, 'Mux closed before the expected event');
        const frame = JSON.parse(String(value[0]));
        if (frame.type !== 'item' || frame.streamId !== 'events') continue;
        if (frame.value.event === 'api-session/removed') removed.push(frame.value.args);
        if (match(frame.value)) return;
      }
    }
    socket.send(JSON.stringify({ type: 'open', streamId: 'events', endpoint: '$events', payload: { args: {} } }));
    await next(frame => frame.type === 'ready');

    async function call(path, data) {
      const response = await fetch(origin + path, {
        headers: { cookie, 'content-type': 'application/json' }, method: data ? 'POST' : 'GET',
        body: JSON.stringify(data), signal: lifetime,
      });
      return [response.status, await response.json()];
    }
    const observe = async (id, action = 'snapshot') => (await call('/local-deletion-test/' + action + '?id=' + id))[1];
    const rows = async () => (await rpc('session/list', { _request: {} })).value.items;
    async function seed(sessionId) {
      assert((await rpc('session/create', { request: { sessionId, cwd: home } })).ok);
      assert((await rpc('session/rename', { request: { sessionId, title: 'Synthetic title' } })).ok);
      assert((await observe(sessionId, 'flush')).flushed);
    }
    assert.deepEqual(await call('/dsh-go/v1/sessions/deletion'), [200, { supported: true, version: 1 }]);
    if (first) {
      await seed('cold');
      await seed('retry');
      return;
    }
    await seed('hot');
    const local = new Set((await rows()).map(row => row.sessionId));
    for (const id of ['cold', 'retry', 'hot']) {
      assert(local.has(id));
      const { agent, session, writer, deleted } = (await observe(id)).current;
      const live = id === 'hot';
      assert.deepEqual([agent, session, writer, deleted], [live, live, live, false]);
    }
    let sequenceId = 0;
    async function drop(id, expected, status = 200) {
      const result = await call('/dsh-go/v1/sessions/delete', { sessionId: id });
      assert.equal(result[0], status);
      if (status === 200) assert.deepEqual(result[1], { deleted: true, sessionId: id });
      assert.equal((await observe(id)).current.deleted, true);
      // A later added frame on the same stream bounds the negative and duplicate checks.
      const fence = 'barrier-' + ++sequenceId;
      await seed(fence);
      await next(v => v.event === 'api-session/added' && v.args[0].sessionId === fence);
      const received = removed.splice(0);
      assert.deepEqual(received, expected.map(key => [key]), id);
      for (const [key] of received) local.delete(key);
      assert.equal(local.has(id), status !== 200);
      if (status === 200) assert.equal((await rows()).some(row => row.sessionId === id), false);
    }
    await drop('hot', ['hot']);
    await drop('cold', ['cold']);
    await drop('cold', []);
    await drop('hot', []);
    assert((await observe('retry', 'fail-cleanup')).armed);
    await drop('retry', [], 500);
    await drop('retry', ['retry']);
    await drop('retry', []);
    console.log('PASS: restarted Host, Mux client: hot/cold, cleanup failure, recovery and retries');
  } finally {
    socket?.terminate();
    if (processHandle.pid && processHandle.exitCode === null && processHandle.signalCode === null) {
      const exit = once(processHandle, 'exit');
      processHandle.kill();
      const timer = setTimeout(() => processHandle.kill('SIGKILL'), 5000);
      try { await exit; } finally { clearTimeout(timer); }
    }
  }
}
