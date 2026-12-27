import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNodeKernel } from '../../dist/node.js';
import { HOSTS, install, program } from './packages.mjs';

const JS = `export default async (ctx) => {
  const names = await ctx.fs.readdir('.');
  const comm = new TextDecoder().decode(await ctx.fs.readFile('comm'));
  await ctx.write(1, ctx.cwd + ' ' + names.includes('status') + ' ' + comm);
}`;
const PYTHON = `import os, threading
def look():
    print(os.getcwd(), 'status' in os.listdir('.'), open('comm').read(), end='')
look()
t = threading.Thread(target=look)
t.start()
t.join()`;

for (const { name, options, js, skip } of HOSTS)
  for (const user of ['root', 'cone'])
    test(`a program starts in /proc/<pid> and finds its files there, as ${user} (${name}, #2892)`, {
      timeout: 120_000,
      skip,
    }, async (t) => {
      const kernel = await createNodeKernel({ users: 'enforce', ...options });
      t.after(() => kernel.terminate());
      await install(kernel, 'wasm-bash', 'wasm-coreutils', 'wasi-ripgrep', 'wasix-python');
      await kernel.users.add({ name: 'cone' });
      if (js) await program(kernel, 'jslook', JS);
      const sh = async (script) => {
        const r = await kernel.run(['bash', '-c', script], { cwd: '/', user });
        assert.equal(r.stderr, '', script);
        return r.stdout;
      };
      const same = 'if [ "$out" = "$want" ]; then echo same; else echo "$out"; fi';
      assert.match(await sh('cd /proc/self && ls'), /^cmdline\ncomm\n(.*\n)*status\n$/);
      assert.match(await sh('cd /proc/$$ && cat status; true'), /^Name:\tbash\n/);
      assert.equal(
        await sh('cd /proc/$$ && cat < comm && cat ./comm ../$$/comm; true'),
        'bash\n'.repeat(3)
      );
      assert.equal(await sh(`cd /proc/$$; out=$(/bin/pwd) want=/proc/$$; ${same}`), 'same\n');
      assert.equal(
        await sh(`cd /proc/$$; out=$(stat -c %i .) want=$(stat -c %i ../$$); ${same}`),
        'same\n'
      );
      assert.equal(await sh(`cd /proc/$$; out=$(cd ..; /bin/pwd) want=/proc; ${same}`), 'same\n');
      assert.equal(
        await sh(`cd /proc/sys/kernel; /bin/pwd; cat ostype`),
        '/proc/sys/kernel\nLinux\n'
      );
      assert.equal(await sh('cd /proc/$$; rg --no-filename . comm; true'), 'bash\n');
      assert.equal(
        await sh(
          `cd /proc/$$; out=$(python3 -c "${PYTHON}") want="/proc/$$ True bash"$'\\n'"/proc/$$ True bash"; ${same}`
        ),
        'same\n'
      );
      if (js)
        assert.equal(
          await sh(`cd /proc/$$; out=$(jslook) want="/proc/$$ true bash"; ${same}`),
          'same\n'
        );
      assert.equal(
        await sh('cd /dev/pts; /bin/pwd; cd /sys/class; /bin/pwd'),
        '/dev/pts\n/sys/class\n'
      );
    });
