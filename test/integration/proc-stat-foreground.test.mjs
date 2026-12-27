import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';
import { HOSTS, install, program } from './packages.mjs';

const JS = `export default async (ctx) => {
  await ctx.write(1, await ctx.fs.readFile('/proc/self/stat'));
}`;
const PYTHON = `print(open('/proc/self/stat').read(), end='')`;
const THREAD = `import threading
t = threading.Thread(target=lambda: print(open('/proc/self/stat').read(), end=''))
t.start()
t.join()`;
const SPAWN = `import os
stat = [(os.POSIX_SPAWN_OPEN, 0, '/proc/self/stat', os.O_RDONLY, 0)]
for how in [{}, {'setpgroup': 0}]:
    os.waitpid(os.posix_spawn('/usr/bin/cat', ['cat'], dict(os.environ), file_actions=stat, **how), 0)`;

const jobs = (text) =>
  text
    .trim()
    .split('\n')
    .map((line) => {
      const [, , group, , , foreground] = line.slice(line.lastIndexOf(') ') + 2).split(' ');
      return { group: Number(group), foreground: Number(foreground) };
    });

for (const { name, options, js, skip } of HOSTS)
  describe(`field 8 of /proc/<pid>/stat (${name}, #3005)`, { timeout: 120_000, skip }, () => {
    let kernel;
    const readers = {
      cat: ['cat', '/proc/self/stat'],
      python: ['python3', '/tmp/look.py'],
      'a python thread': ['python3', '/tmp/thread.py'],
      ...(js && { js: ['jsstat'] }),
    };

    before(async () => {
      kernel = await createNodeKernel({ users: 'enforce', ...options });
      await install(kernel, 'wasm-bash', 'wasm-coreutils', 'wasm-procps', 'wasix-python');
      await kernel.writeFile('/tmp/look.py', PYTHON);
      await kernel.writeFile('/tmp/thread.py', THREAD);
      await kernel.writeFile('/tmp/spawn.py', SPAWN);
      if (js) await program(kernel, 'jsstat', JS);
    });
    after(() => kernel?.terminate());

    const screen = async (argv) => {
      let shown = '';
      const term = await kernel.openTerminal(argv, {
        cwd: '/',
        onData: (bytes) => {
          shown += new TextDecoder().decode(bytes);
        },
      });
      assert.equal(await term.exited, 0, shown);
      return { pid: term.pid, shown: shown.replaceAll('\r\n', '\n') };
    };

    test('a background job of a shell sees the group of the shell, and a foreground job its own', async () => {
      for (const [reader, argv] of Object.entries(readers)) {
        const run = argv.join(' ');
        const { pid, shown } = await screen(['bash', '-c', `set -m; ${run} & wait; ${run}`]);
        const [background, foreground, ...more] = jobs(shown);
        assert.deepEqual(more, [], shown);
        assert.notEqual(background.group, pid, reader);
        assert.equal(background.foreground, pid, reader);
        assert.notEqual(foreground.group, pid, reader);
        assert.equal(foreground.foreground, foreground.group, reader);
      }
    });

    test('ps marks the foreground job + and not the background job', async () => {
      const { shown } = await screen([
        'bash',
        '-c',
        'set -m; sleep 100 & ps -o stat=,comm=; kill $!',
      ]);
      assert.match(shown, /^S\S* +bash$/m);
      assert.match(shown, /^[^+\s]+ +sleep$/m);
      assert.match(shown, /^\S+\+ +ps$/m);
    });

    test('a program started on a terminal by itself sees its own group', async () => {
      for (const [reader, argv] of Object.entries(readers)) {
        const { pid, shown } = await screen(argv);
        assert.deepEqual(jobs(shown), [{ group: pid, foreground: pid }], reader);
      }
    });

    test('a program without a terminal sees -1', async () => {
      for (const [reader, argv] of Object.entries(readers)) {
        const { stdout } = await kernel.run(argv, { cwd: '/' });
        assert.equal(jobs(stdout)[0].foreground, -1, reader);
      }
    });

    test('a spawn action that opens /proc/self/stat reads the group the child starts in', async () => {
      const { pid, shown } = await screen(['python3', '/tmp/spawn.py']);
      const [same, own] = jobs(shown);
      assert.deepEqual(same, { group: pid, foreground: pid });
      assert.notEqual(own.group, pid);
      assert.equal(own.foreground, pid);
    });
  });
