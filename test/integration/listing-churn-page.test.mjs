import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted } from './kernel.mjs';
import { peerTab, sh } from './rename-tabs.mjs';

const chrome = await launch();
after(() => chrome.close());

const DIR = '/root/churn';
const KEEP = 250;

for (const emscripten of [undefined, 'kernel'])
  test(`probe: names missed while another tab deletes, by layer (emscripten: ${emscripten ?? 'glue'})`, {
    timeout: 600_000,
  }, async (t) => {
    const { page } = await booted(chrome, t, emscripten ? { emscripten } : {});
    const other = await peerTab(page);
    await sh(
      page,
      `mkdir -p ${DIR} && cd ${DIR} && for i in $(seq 1000 ${999 + KEEP}); do : > k$i; done`
    );
    for (const how of ['raw', 'kernel']) {
      await other.evaluate(
        async (path, keep, by) => {
          let dir = await navigator.storage.getDirectory();
          for (const part of path.split('/').filter(Boolean))
            dir = await dir.getDirectoryHandle(part);
          const client = await window.attachKernel(await window.kernel.connect());
          window.churning = true;
          window.churned = 0;
          window.churn = (async () => {
            while (window.churning) {
              const names = Array.from({ length: 60 }, (_, i) => `k${1000 + i * 4}x`);
              await Promise.all(names.map((n) => dir.getFileHandle(n, { create: true })));
              const remove = (n) =>
                by === 'raw' ? dir.removeEntry(n) : client.fs.rm(`${path}/${n}`);
              for (let i = 0; i < names.length; i += 4) {
                await Promise.all(names.slice(i, i + 4).map(remove));
                window.churned += 4;
              }
            }
          })();
        },
        DIR,
        KEEP,
        how
      );
      const raw = await page.evaluate(
        async (path, keep) => {
          let dir = await navigator.storage.getDirectory();
          for (const part of path.split('/').filter(Boolean))
            dir = await dir.getDirectoryHandle(part);
          const client = await window.attachKernel(await window.kernel.connect());
          const count = (names) => names.filter((n) => /^k\d+$/.test(n)).length;
          const out = { iterator: [], readdir: [] };
          let extra = 0;
          for (let i = 0; i < 1000; i++) {
            const names = [];
            for await (const child of dir.values()) names.push(child.name);
            extra += names.length - count(names);
            if (count(names) !== keep) out.iterator.push(count(names));
          }
          for (let i = 0; i < 300; i++) {
            const n = count(await client.fs.readdir(path));
            if (n !== keep) out.readdir.push(n);
          }
          return { ...out, extra };
        },
        DIR,
        KEEP
      );
      const glob = await page.evaluate(
        (dir) =>
          window.kernel.run(
            [
              'bash',
              '-c',
              'for i in {1..300}; do n=0; for f in *; do [[ $f == k???? ]] && n=$((n+1)); done; echo $n; done',
            ],
            { cwd: dir }
          ),
        DIR
      );
      const globbed = glob.stdout.trim().split('\n').map(Number);
      const short = globbed.filter((n) => n !== KEEP);
      const churned = await other.evaluate(async () => {
        window.churning = false;
        await window.churn.catch((err) => console.log(String(err)));
        return window.churned;
      });
      console.log(
        `probe ${emscripten ?? 'glue'}, deletes by ${how}: ${JSON.stringify({ ...raw, glob: { runs: globbed.length, short } })}, ${churned} deletes ${glob.stderr.slice(0, 200)}`
      );
    }
  });
