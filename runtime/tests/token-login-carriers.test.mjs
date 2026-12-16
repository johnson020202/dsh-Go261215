import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const prefix = process.env.DSH_TEST_PREFIX ?? process.env.DSH_PREFIX;
function fixture() {
  const source = readFileSync(join(prefix, 'node_modules/@deepseek-ai/dsh-host-authentication-token/lib/index.js'), 'utf8');
  const start = source.indexOf('var TokenLoginPeers = class {');
  const end = source.indexOf('\n};', start);
  assert(start >= 0 && end > start);
  const Peers = runInNewContext(source.slice(start, end + 3) + '\nTokenLoginPeers', {
    setTimeout, clearTimeout,
  });
  const peers = new Peers({
    effect() {},
    connection: {
      createPeer() {
        const controller = new AbortController();
        return {
          signal: controller.signal,
          disposals: 0,
          async dispose() { this.disposals++; controller.abort(); },
        };
      },
    },
  }, 1000);
  const login = id => peers.create(id, {}, Date.now() + 60000);
  return { peers, login };
}

test('many logins share one close listener; other carriers still keep peers alive', () => {
  const { peers, login } = fixture();
  const socket = new EventEmitter(), other = new EventEmitter();
  const logins = Array.from({ length: 13 }, (_, i) => login(String(i)));
  for (const entry of logins) {
    peers.hold(entry, socket);
    peers.hold(entry, socket);
  }
  peers.hold(logins[0], other);
  assert.equal(socket.listenerCount('close'), 1);
  socket.emit('close');
  assert.equal(socket.listenerCount('close'), 0);
  assert.equal(peers.logins.size, 1);
  assert.equal(logins[0].peer.disposals, 0);
  for (const entry of logins.slice(1)) {
    assert.equal(entry.carriers.size, 0);
    assert.equal(entry.peer.disposals, 1);
  }
  other.emit('close');
  assert.equal(peers.logins.size, 0);
  assert.equal(logins[0].peer.disposals, 1);
});

test('disconnect detaches only that login and the last one removes the shared listener', async () => {
  const { peers, login } = fixture();
  const socket = new EventEmitter();
  const unrelated = () => {};
  socket.on('close', unrelated);
  const a = login('a'), b = login('b');
  peers.hold(a, socket);
  peers.hold(b, socket);
  await peers.disconnect('a');
  assert.equal(socket.listenerCount('close'), 2);
  assert.equal(a.carriers.size, 0);
  assert.equal(b.carriers.size, 1);
  await peers.disconnect('b');
  assert.deepEqual(socket.listeners('close'), [unrelated]);
  const c = login('c');
  peers.hold(c, socket);
  socket.emit('close');
  assert.equal(c.peer.disposals, 1);
  assert.equal(peers.logins.size, 0);
  assert.deepEqual(socket.listeners('close'), [unrelated]);
});
