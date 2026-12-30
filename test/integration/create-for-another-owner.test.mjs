import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel, serveHostfsPort } from '../../dist/node.js';
import { linkHost } from './hostfs-link-host.mjs';

const HOSTS = [
  ['with its glue', {}],
  ["with emscripten: 'kernel'", { emscripten: 'kernel' }],
];
const MAKES = [
  ['a redirection', ['bash', '-c', 'echo hi > new'], '644', 'hi\n'],
  ['a redirection that must make the file', ['bash', '-c', 'set -C; echo hi > new'], '644', 'hi\n'],
  ['a redirection under umask 077', ['bash', '-c', 'umask 077; echo hi > new'], '600', 'hi\n'],
  ['cp', ['cp', '/etc/hostname', 'new'], '644', 'slicc\n'],
  ['dd', ['dd', 'if=/etc/hostname', 'of=new', 'status=none'], '644', 'slicc\n'],
];

async function install(kernel, name) {
  const base = fileURLToPath(new URL(`../../node_modules/@ai-ecoverse/${name}/`, import.meta.url));
  for (const e of fs.readdirSync(base, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const path = join(e.parentPath, e.name);
    const to = `/node_modules/@ai-ecoverse/${name}/${path.slice(base.length)}`;
    await kernel.writeFile(to, fs.readFileSync(path));
  }
}

for (const [how, options] of HOSTS)
  test(`an Emscripten program ${how} makes files with the mode it asks for in a folder where new files belong to another user (#3128)`, async (t) => {
    const host = linkHost(t, serveHostfsPort);
    fs.chmodSync(host.top, 0o777);
    const denied = [];
    const kernel = await createNodeKernel({
      users: 'enforce',
      onDenial: ({ op, path }) => denied.push([op, path]),
      hostfs: host.connect,
      ...options,
    });
    t.after(() => kernel.terminate());
    for (const name of ['wasm-bash', 'wasm-coreutils']) await install(kernel, name);
    for (const name of ['cone', 'guest']) await kernel.users.add({ name });
    await kernel.run(['mkdir', '-p', '/mnt/p'], { cwd: '/' });
    const owner = { uid: '1000', gid: '1000' };
    await kernel.mount({ type: 'hostfs', source: 'p', target: '/mnt/p', options: owner });
    const at = join(host.top, 'new');
    for (const [what, argv, mode, text] of MAKES)
      for (const user of ['guest', 'cone']) {
        host.calls.length = 0;
        if (user === 'cone') fs.chownSync(host.top, process.getuid(), process.getgid());
        const { status, stderr } = await kernel.run(argv, { user, cwd: '/mnt/p' });
        assert.deepEqual([status, stderr], [0, ''], `${what}, ${user}`);
        const made = [(fs.statSync(at).mode & 0o777).toString(8), fs.readFileSync(at, 'utf8')];
        assert.deepEqual(made, [mode, text], `${what}, ${user}`);
        const modes = host.calls.filter((call) => call.op === 'setattr' && call.mode !== undefined);
        assert.deepEqual(modes, [], `${what}, ${user}`);
        fs.rmSync(at);
        await new Promise((resolve) => setTimeout(resolve, 1100));
      }
    assert.deepEqual(denied, []);
  });
