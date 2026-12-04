import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { launch } from './chrome.mjs';

const bundle = await build({
  stdin: {
    contents: "export {OpfsFs} from './src/fs/opfs.ts'; export {openMeta} from './src/fs/meta.ts';",
    resolveDir: fileURLToPath(new URL('../../', import.meta.url)),
  },
  bundle: true,
  format: 'esm',
  platform: 'browser',
  write: false,
});
const chrome = await launch();
after(() => chrome.close());

test('an explicit exclusive-create witness on shared browser OPFS identifies the acquired handle and the committed IndexedDB row', {
  timeout: 60_000,
}, async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const result = await page.evaluate(async (source) => {
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    const { OpfsFs, openMeta } = await import(url);
    URL.revokeObjectURL(url);
    const name = 'create-witness-' + crypto.randomUUID();
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle(name, {
      create: true,
    });
    const stores = await Promise.all([openMeta(name, indexedDB), openMeta(name, indexedDB)]);
    try {
      const roots = stores.map((meta) => new OpfsFs(root, meta, name));
      await Promise.all(roots.map((fs) => fs.peers().joined()));
      const claims = await Promise.allSettled(
        roots.map((fs) => fs.createExclusive('/new', undefined, undefined, 'witness'))
      );
      const files = claims.filter((r) => r.status === 'fulfilled').map((r) => r.value);
      const errors = claims.filter((r) => r.status === 'rejected').map((r) => r.reason.code);
      const actual = await root.getFileHandle('new'),
        [row] = await stores[1].fresh(['/new']);
      const unused = await roots[0].createExclusive('/ordinary');
      return {
        count: files.length,
        errors,
        same: files.length === 1 && (await actual.isSameEntry(files[0].heldFile)),
        committed: typeof row?.fid === 'string' && row.fid === files[0]?.fid,
        ordinary: unused === undefined && !(await stores[1].fresh(['/ordinary']))[0]?.fid,
      };
    } finally {
      for (const meta of stores) meta.close();
    }
  }, bundle.outputFiles[0].text);
  assert.deepEqual(result, {
    count: 1,
    errors: ['EEXIST'],
    same: true,
    committed: true,
    ordinary: true,
  });
});
