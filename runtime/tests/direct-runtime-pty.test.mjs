import test from 'node:test';
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { createPaths } from '../direct/paths.mjs';
import { createCommands } from '../direct/processes.mjs';

assert.ok(process.env.DSH_PREFIX, 'DSH_PREFIX must name the complete runtime prefix');
const prefix = resolve(process.env.DSH_PREFIX);
const load = (name) => import(pathToFileURL(join(prefix, 'node_modules/@deepseek-ai', name, 'lib/index.js')));
const { Context } = await load('cordis');
const { LocalSubprocessRuntime } = await load('dsh-subprocess-local');
const key = Symbol.for('dsh.go.direct');

for (const direct of [false, true]) test(`native PTY preserves argv and cwd with Direct=${direct}`, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'direct-native-pty-'));
  const rootfs = join(root, 'rootfs');
  const cwd = join(rootfs, 'work');
  const bin = join(rootfs, 'direct/bin');
  const executable = join(rootfs, 'usr/bin/direct-pty-fixture');
  await Promise.all([mkdir(cwd, { recursive: true }), mkdir(bin, { recursive: true }), mkdir(join(rootfs, 'usr/bin'), { recursive: true })]);
  // This native exec wrapper is the explicit guest boundary; no PRoot or Android claim.
  await writeFile(join(bin, 'guest'), '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
  await writeFile(executable, '#!/bin/sh\nprintf "cwd=%s\\narg=%s\\nvalue=%s\\n" "$PWD" "$1" "$DIRECT_PTY_VALUE"\n', { mode: 0o755 });
  const ctx = new Context();
  const previous = globalThis[key];
  let handle;
  t.after(async () => {
    try {
      if (handle) await handle.terminate();
      await ctx.fiber.dispose();
    } finally {
      if (previous === undefined) delete globalThis[key];
      else globalThis[key] = previous;
      await rm(root, { recursive: true, force: true });
    }
  });
  if (direct) {
    const paths = createPaths(rootfs);
    const commands = createCommands({ rootfs, bin, node: process.execPath, hostShell: '/bin/sh' }, paths);
    globalThis[key] = { ...paths, ...commands };
  } else delete globalThis[key];
  await ctx.plugin(LocalSubprocessRuntime);
  const literal = 'keep /root $HOME ; single\' double" text';
  handle = await ctx.subprocess.spawnTerminal({
    argv: [direct ? '/usr/bin/direct-pty-fixture' : executable, literal],
    cwd: direct ? '/work' : cwd,
    env: { PATH: '/usr/bin:/bin', DIRECT_PTY_VALUE: 'kept' },
    cols: 120, rows: 24, terminalType: 'xterm', signal: AbortSignal.timeout(5000),
  });
  let output = '';
  const collect = (async () => { for await (const chunk of handle.output) output += chunk.toString(); })();
  const result = await handle.done;
  await collect;
  assert.equal(result.exitCode, 0);
  assert.equal(output.replaceAll('\r\n', '\n'), `cwd=${cwd}\narg=${literal}\nvalue=kept\n`);
});

// Force the scope branch even on hosts without user-systemd. Stop at the native
// PTY boundary, after the real bootstrap request has been written.
test('Direct plans the PTY target, not the Linux scope runner', async (t) => {
  const previous = globalThis[key];
  t.after(() => {
    if (previous === undefined) delete globalThis[key];
    else globalThis[key] = previous;
  });
  const rootfs = join(tmpdir(), 'direct-scope-rootfs');
  const bin = join(rootfs, 'direct/bin');
  const paths = createPaths(rootfs);
  globalThis[key] = { ...paths, ...createCommands({ rootfs, bin, node: process.execPath, hostShell: '/bin/sh' }, paths) };
  const require = createRequire(join(prefix, 'node_modules/@deepseek-ai/dsh-subprocess-local/lib/index.js'));
  const stop = new Error('stop before native launch');
  let requestPath;
  t.mock.method(require('node-pty'), 'spawn', (file, args, options) => {
    assert.equal(file, 'systemd-run');
    assert.equal(options.cwd, process.cwd());
    assert.deepEqual(args.slice(-3), [join(bin, 'guest'), join(rootfs, 'usr/bin/fixture'), 'literal /work']);
    requestPath = options.env.DSH_SUBPROCESS_RUNNER;
    const request = JSON.parse(readFileSync(requestPath, 'utf8'));
    assert.equal(request.cwd, join(rootfs, 'work'));
    assert.equal(request.env.PWD, request.cwd);
    assert.equal(request.env.TERM, 'xterm');
    assert.equal(request.env.DSH_GO_GUEST_PATH, '/usr/bin:/bin');
    throw stop;
  });
  const runtime = {
    terminalInspector: {}, internals: { platform: 'linux' },
    selectContainmentMode: () => 'linux-scope', linuxScopeDecision: { literalArgv: [] },
  };
  await assert.rejects(LocalSubprocessRuntime.prototype.spawnTerminal.call(runtime, {
    argv: ['/usr/bin/fixture', 'literal /work'], cwd: '/work',
    env: { PATH: '/usr/bin:/bin' }, cols: 80, rows: 24, terminalType: 'xterm',
  }), (error) => error === stop);
  assert.ok(requestPath);
  assert.equal(existsSync(requestPath), false);
});
