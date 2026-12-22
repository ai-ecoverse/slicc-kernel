import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createNodeKernel } from '../../dist/node.js';
import { setTestSyscallHook } from '../../dist/testing.js';

test('trace of the reported script in both kinds of directory (#2817)', async (t) => {
  const kernel = await createNodeKernel({});
  t.after(() => kernel.terminate());
  for (const name of ['wasm-bash', 'wasm-coreutils']) {
    const base = fileURLToPath(
      new URL(`../../node_modules/@ai-ecoverse/${name}/`, import.meta.url)
    );
    for (const e of await readdir(base, { recursive: true, withFileTypes: true })) {
      const path = join(e.parentPath, e.name);
      if (e.isFile())
        await kernel.writeFile(
          `/node_modules/@ai-ecoverse/${name}/${relative(base, path)}`,
          await readFile(path)
        );
    }
  }
  await kernel.run(['mkdir', '-p', '/tmp/made'], { cwd: '/' });
  t.after(() => setTestSyscallHook(undefined));
  for (const cwd of ['/tmp', '/tmp/made']) {
    const ids = await kernel.run(
      [
        'bash',
        '-c',
        'printf A > i; stat -c %i i; mv i j; stat -c %i j; printf B > i; stat -c %i i; rm i j',
      ],
      { cwd }
    );
    console.log(`TRACE ${cwd} inodes ${ids.stdout.trim().replaceAll('\n', ' ')}`);
    setTestSyscallHook(({ pid, op, request, path }) => {
      if (/\/[fg]$/.test(path ?? '') || /rename|unlink/.test(request ?? ''))
        console.log(`TRACE ${cwd} ${pid} ${op} ${request ?? ''} ${path ?? ''}`);
    });
    const r = await kernel.run(
      ['bash', '-c', 'printf OLD > f; exec 3<f; mv f g; printf NEW > f; echo rc $?'],
      { cwd }
    );
    setTestSyscallHook(undefined);
    console.log(`TRACE ${cwd} says ${JSON.stringify(r)}`);
  }
});
