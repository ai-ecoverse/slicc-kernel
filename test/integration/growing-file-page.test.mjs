import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, ok } from './kernel.mjs';

const TIMEOUT = { timeout: 300_000 };
const KIB = 1024;
const OLD = 256 * KIB;
const LEFT = 256 * KIB;
const NEW = 1024 * KIB;
const ACROSS = 128 * KIB;
const NO_SPACE = /No space left on device/;
const CRASHING = '/slow-head-worker.js?name=log&halves&head=1000000000&ms=120000';

const PROFILES = [
  ['a private window', await launch()],
  ['a normal profile', await launch([], { persistent: true })],
];
after(() => Promise.all(PROFILES.map(([, chrome]) => chrome.close())));

const WRITER = `export default async function main(ctx) {
  const [, how, at] = ctx.argv;
  const flags = { write: true, append: at === 'end' };
  const path = '/root/grow/log';
  const file = how === 'sync' ? ctx.sync.open(path, flags) : await ctx.open(path, flags);
  try {
    await file.write(at === 'end' ? 0 : Number(at), new Uint8Array(${NEW}).fill(114));
  } catch (err) {
    await ctx.write(1, err.code);
  }
  await file.close();
}`;

const MADE = [
  'mkdir -p /root/grow',
  'cd /root/grow',
  `head -c ${OLD} /dev/zero | tr '\\0' o > old`,
  `head -c ${NEW} /dev/zero | tr '\\0' r > new`,
  'cat old > log',
].join(' && ');

const WHERE = {
  'at the end': { at: 'end', dd: 'oflag=append' },
  'across the end': { at: String(ACROSS), dd: `oflag=seek_bytes seek=${ACROSS}` },
};

const refused = (page, length) =>
  page.evaluate(
    (n) =>
      new Promise((resolve, reject) => {
        const worker = new Worker('/refused-worker.js', { type: 'module' });
        worker.onerror = (event) => reject(new Error(event.message));
        worker.onmessage = ({ data }) => {
          worker.terminate();
          resolve(data);
        };
        worker.postMessage({ name: 'refused', length: n });
      }),
    length
  );

for (const [profile, chrome] of PROFILES)
  for (const holdFiles of [false, true])
    test(
      `in OPFS of ${profile}, a write past the end that is refused gets ENOSPC and leaves the file as it was${holdFiles ? ', with holdFiles' : ''}`,
      TIMEOUT,
      async (t) => {
        const { page, bash, run } = await booted(chrome, t, { holdFiles });
        await page.evaluate(async (source) => {
          const commands = { writer: { abi: 'js', module: 'main.mjs' } };
          const manifest = JSON.stringify({ name: 'writer', slicc: { commands } });
          await window.opfs.write('node_modules/writer/package.json', manifest);
          await window.opfs.write('node_modules/writer/main.mjs', source);
        }, WRITER);
        assert.deepEqual(await bash(MADE, { cwd: '/' }), ok());
        const sum = async (name) => (await bash(`cksum < ${name}`, { cwd: '/root/grow' })).stdout;
        const old = await sum('old');
        assert.equal(await sum('log'), old);

        const [origin, usage] = await page.evaluate(async () => [
          location.origin,
          (await navigator.storage.estimate()).usage,
        ]);
        await page.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: usage + LEFT });
        const raw = await refused(page, NEW);
        t.diagnostic(`Chrome itself, ${NEW} bytes with ${LEFT} left: ${JSON.stringify(raw)}`);
        assert.notEqual(raw.said, NEW, 'the write fits, so nothing is refused');

        for (const [where, { at, dd }] of Object.entries(WHERE)) {
          const script = `dd if=new of=log bs=${NEW} count=1 conv=notrunc status=none ${dd}`;
          const r = await bash(script, { cwd: '/root/grow' });
          assert.match(r.stderr, NO_SPACE, `dd ${where}`);
          assert.equal(r.status, 1, `dd ${where}`);
          assert.equal(await sum('log'), old, `dd ${where}`);
          for (const how of ['async', 'sync']) {
            const js = await run(['writer', how, at], { cwd: '/' });
            assert.deepEqual(js, ok('ENOSPC'), `${how} ${where}`);
            assert.equal(await sum('log'), old, `${how} ${where}`);
          }
        }
        await page.send('Storage.overrideQuotaForOrigin', { origin });
      }
    );

for (const [profile, chrome] of PROFILES)
  for (const [where, { dd }] of Object.entries(WHERE))
    test(
      `in OPFS of ${profile}, a tab that crashes while it stores a write ${where} of a file leaves no zeros in it`,
      TIMEOUT,
      async (t) => {
        const { page, bash } = await booted(chrome, t, { worker: CRASHING });
        const made = MADE.replace('cat old > log', ':');
        assert.deepEqual(await bash(made, { cwd: '/' }), ok());
        await page.evaluate(
          (length) => window.opfs.write('root/grow/log', 'o'.repeat(length)),
          OLD
        );
        await page.evaluate((script) => {
          window.writing = window.kernel.run(['bash', '-c', script], { cwd: '/root/grow' });
        }, `dd if=new of=log bs=${NEW} count=1 conv=notrunc status=none ${dd}`);
        const stored = async (length) => (await window.opfs.read('root/grow/log')).length > length;
        await page.until(stored, OLD);
        await page.send('Page.crash').catch(() => undefined);

        const next = await page.tab();
        await next.goto('/');
        await next.until(() => typeof window.boot === 'function');
        await next.evaluate(() => window.boot());
        const left = await next.evaluate(
          (script) => window.kernel.run(['bash', '-c', script], { cwd: '/root/grow' }),
          "tr -s 'or\\0' < log | tr '\\0' z; echo; stat -c %s log"
        );
        t.diagnostic(`left in the file: ${JSON.stringify(left.stdout)}`);
        const [runs, size] = left.stdout.split('\n');
        assert.equal(runs, 'or', left.stderr);
        assert.ok(Number(size) > OLD && Number(size) < OLD + NEW, size);
      }
    );
