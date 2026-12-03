import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inProcessMount } from '../../dist/driver.js';
import { createNodeKernel, memoryRoot } from '../../dist/node.js';
import { OpfsFs } from '../../src/fs/opfs.ts';
import { kernelFsHandlers } from '../../src/mount/fsa.ts';
import { tmpfs } from '../../src/mount/tmpfs.ts';
import { install } from './cf/sqlite-root-helpers.mjs';

for (const medium of ['no driver inode', 'local-folder']) {
  test(`a mounted ${medium} log remains readable and writable through its original descriptor after rotation`, async (t) => {
    const kernel = await createNodeKernel({ users: 'enforce' });
    t.after(() => kernel.terminate());
    await install(kernel);
    await kernel.root.getDirectoryHandle('logs', { create: true });
    const store = medium === 'local-folder' ? kernelFsHandlers(new OpfsFs(memoryRoot())) : tmpfs();
    const handlers = {
      ...store,
      getattr: async (path) => {
        const attr = await store.getattr(path);
        if (medium === 'local-folder') return attr;
        const { ino: _, ...other } = attr;
        return other;
      },
    };
    await kernel.mount(
      inProcessMount(
        { type: 'log-store', source: 'log', target: '/logs' },
        { handlers, capabilities: { ranges: true, sessions: true, attrTtl: 0 } }
      )
    );
    const run = await kernel.run(
      [
        'bash',
        '-c',
        'set -e; mkdir dir; printf "first\\n" > dir/log; exec 3<>dir/log; mv dir rotated; exec 4<rotated/log; IFS= read -r line <&3; printf "%s\\n" "$line"; printf "second\\n" >&3; exec 3>&- 4<&-; cat rotated/log',
      ],
      { cwd: '/logs' }
    );
    assert.deepEqual([run.status, run.stdout, run.stderr], [0, 'first\nfirst\nsecond\n', '']);
  });
}
