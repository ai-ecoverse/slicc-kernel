import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, ok } from './kernel.mjs';

const chrome = await launch();
after(() => chrome.close());

const DMI = { bios_vendor: 'ai-ecoverse', bios_version: '3.4.1', product_name: 'SLICC' };

test("createKernel's dmi option shows as /sys/class/dmi/id in the page's kernel, read-only for root too", async (t) => {
  const { bash } = await booted(chrome, t, { dmi: DMI });
  const shown = await bash(
    [
      'cd /sys/class/dmi/id && echo *',
      'read -r v < bios_version; read -r n < bios_vendor; read -r p < product_name; echo "$v $n $p"',
    ].join('\n'),
    { cwd: '/' }
  );
  assert.deepEqual(
    shown,
    ok('bios_vendor bios_version product_name subsystem\n3.4.1 ai-ecoverse SLICC\n')
  );
  const write = await bash('echo x > /sys/class/dmi/id/bios_version', { cwd: '/' });
  assert.equal(write.status, 1);
  assert.match(write.stderr, /Read-only file system/);
});

test('createKernel refuses a dmi field Linux does not show to every user', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  await page.until(() => typeof window.secondKernel === 'function');
  const refused = await page.evaluate(() =>
    window.secondKernel({ dmi: { product_uuid: 'x' } }).then(
      () => 'created',
      (err) => err.message
    )
  );
  assert.equal(refused, 'not a DMI field: product_uuid');
});
