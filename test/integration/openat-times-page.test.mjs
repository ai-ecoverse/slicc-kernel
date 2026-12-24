import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, installPackage, ok } from './kernel.mjs';
import { KEPT, ROWS } from './openat-times.mjs';

const chrome = await launch();
after(() => chrome.close());

for (const { name, script, packages } of ROWS)
  test(`${name} keeps the file's own time in a page (#2904)`, async (t) => {
    const { page, bash } = await booted(chrome, t);
    for (const pkg of packages) await installPackage(page, pkg);
    assert.deepEqual(await bash(`rm -rf t; ${script}`), ok(KEPT));
  });
