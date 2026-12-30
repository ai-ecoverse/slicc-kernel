import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { launch } from './chrome.mjs';
import { booted, installPackage } from './kernel.mjs';

const chrome = await launch();
after(() => chrome.close());

const FROZEN_MS = 32_000;
const JS = `
export default async function main(ctx) {
  let longest = 0;
  ctx.sync.fs.writeFile('/tmp/began-js', '');
  for (const end = Date.now() + 40_000; Date.now() < end; ) {
    const began = performance.now();
    ctx.sync.fs.readFile('/tmp/kept');
    ctx.sync.fs.stat('/tmp/kept');
    longest = Math.max(longest, performance.now() - began);
  }
  await ctx.write(1, new TextEncoder().encode(String(Math.round(longest))));
  return 0;
}`;
const PYTHON = `
import os, time
longest = 0
open('/tmp/began-python', 'w').close()
end = time.time() + 40
while time.time() < end:
    began = time.monotonic()
    with open('/tmp/kept') as f: f.read()
    os.stat('/tmp/kept'); os.listdir('/tmp')
    longest = max(longest, time.monotonic() - began)
print(round(longest * 1000))
`;
const SHELL =
  '> /tmp/began-shell; end=$((SECONDS + 40)); while [ $SECONDS -lt $end ]; do cat /tmp/kept > /dev/null || exit 1; done';

test('programs that read go on after Chrome has frozen their page for 32 seconds', {
  timeout: 300_000,
}, async (t) => {
  const { page } = await booted(chrome, t);
  await installPackage(page, 'wasm-coreutils');
  await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
  await page.evaluate(async (source) => {
    const manifest = { name: 'jw', slicc: { commands: { jw: { abi: 'js', module: 'm.mjs' } } } };
    await window.opfs.write('node_modules/jw/package.json', JSON.stringify(manifest));
    await window.opfs.write('node_modules/jw/m.mjs', source);
    await window.opfs.write('tmp/kept', 'kept');
  }, JS);
  await page.evaluate(
    (programs) => {
      window.done = undefined;
      void Promise.all(programs.map((argv) => window.kernel.run(argv, { cwd: '/' }))).then(
        (all) => {
          window.done = all;
        }
      );
    },
    [['jw'], ['python3', '-c', PYTHON], ['bash', '-c', SHELL]]
  );
  await page.until(async () => {
    const names = await window.opfs.list('tmp');
    return names.filter((name) => name.startsWith('began-')).length === 3;
  });
  await sleep(1000);
  await page.send('Page.setWebLifecycleState', { state: 'frozen' });
  await sleep(FROZEN_MS);
  await page.send('Page.setWebLifecycleState', { state: 'active' });
  await page.until(() => window.done !== undefined);
  const results = await page.evaluate(() => window.done);
  console.log(`longest reads: ${results.map(({ stdout }) => stdout.trim()).join(', ')} ms`);
  for (const { status, stderr } of results)
    assert.deepEqual({ status, stderr }, { status: 0, stderr: '' });
});
