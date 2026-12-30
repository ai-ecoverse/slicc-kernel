import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, installPackage } from './kernel.mjs';
import { LATE, lostWrites, WRITER } from './peer-move-writer.mjs';
import { peerTab, sh } from './rename-tabs.mjs';

const chrome = await launch();
after(() => chrome.close());

const settled = (promise) =>
  promise.then(
    (value) => ({ value }),
    (error) => ({ error })
  );

const shown = (value) =>
  JSON.stringify(value, (_, v) =>
    v instanceof Error ? `${v.name}: ${v.message}` : typeof v === 'string' ? v.slice(0, 200) : v
  );

const backing = (page, dir) =>
  page.evaluate(async (d) => {
    const read = async (name) => {
      try {
        let at = await navigator.storage.getDirectory();
        for (const part of d.split('/')) at = await at.getDirectoryHandle(part);
        const file = await (await at.getFileHandle(name)).getFile();
        return { size: file.size, text: await file.text() };
      } catch (error) {
        return { error: `${error?.name}: ${error?.message}` };
      }
    };
    return { f: await read('f'), g: await read('g') };
  }, dir);

async function started(page, script, ready) {
  await page.evaluate((s) => {
    window.writerEnded = false;
    window.writer = window.kernel.run(['python3', '-c', s], { cwd: '/' });
    const ended = () => {
      window.writerEnded = true;
    };
    window.writer.then(ended, ended);
  }, script);
  for (;;) {
    const state = await page.evaluate(
      async (p) => (window.writerEnded ? 'ended' : (await window.opfs.exists(p)) ? 'ready' : ''),
      ready
    );
    if (state === 'ready') return;
    if (state === 'ended')
      assert.fail(`the writer ended first: ${shown(await page.evaluate(() => window.writer))}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const MOVER = [
  'cd /root/rc || exit',
  'n=0 busy=0',
  'move() {',
  '  until said=$(mv "$1" "$2" 2>&1); do',
  '    case $said in',
  "      *': Resource busy') busy=$((busy + 1)); [ $busy -lt 1000 ] || return 1;;",
  '      *) echo "$said" >&2; return 1;;',
  '    esac',
  '  done',
  '}',
  'for i in $(seq 1 60); do move f g && move g f || break; n=$((n + 1)); done',
  ': > stop || exit',
  'echo "moved $n busy $busy"',
  'exit $((n != 60))',
].join('\n');

for (const holdFiles of [false, true])
  test(`a program's writes through a descriptor follow another tab's plain moves of its file, 120 of them, with no errors and none lost${holdFiles ? ', when both tabs hold the files their programs write and no move finds the file busy' : ', also when Chrome refuses a move as busy and mv has to try again'} (#1454, #1442, #2738)`, {
    timeout: 600_000,
  }, async (t) => {
    const { page } = await booted(chrome, t, holdFiles ? { holdFiles: true } : {});
    await installPackage(page, 'wasm-coreutils');
    await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
    const other = await peerTab(page, holdFiles ? { holdFiles: true } : {});
    assert.equal(
      (await sh(page, 'rm -rf /root/rc && mkdir -p /root/rc && echo made')).stdout,
      'made\n'
    );
    await started(page, WRITER, 'root/rc/ready');
    const mover = await other.run(
      { label: 'the 120 moves', maxMs: 480_000 },
      (script) => window.kernel.run(['bash', '-c', script], { cwd: '/' }),
      MOVER
    );
    const writer = await page.evaluate(() => window.writer);
    const backed = await settled(backing(page, 'root/rc'));
    console.log(`writer: ${writer.stdout.trim()} ${writer.stderr.trim()}`);
    console.log(`mover: ${JSON.stringify(mover)}`);
    console.log(`after: ${shown({ status: writer.status, backing: backed })}`);
    const busy = holdFiles ? 0 : Number(/ busy (\d+)\n$/.exec(mover.stdout)?.[1]);
    assert.deepEqual(mover, { status: 0, stdout: `moved 60 busy ${busy}\n`, stderr: '' });
    assert.match(
      writer.stdout,
      /^\d+ \{\}\n$/,
      'the writer saw errors, or stopped before the moves were done'
    );
    if (backed.error) throw backed.error;
    const writes = Number.parseInt(writer.stdout, 10);
    const { f, g } = backed.value;
    assert.equal(f.error, undefined);
    assert.deepEqual(lostWrites(f.text, writes), [], 'the file lost writes');
    assert.equal(f.text, `old${'x'.repeat(writes)}`);
    assert.match(String(g.error), /^NotFoundError/, 'the file is there under both names');
  });

const steer = (tab, msg) =>
  tab.evaluate(
    (m) =>
      new Promise((resolve) => {
        const channel = new BroadcastChannel('pause-control');
        const seq = Math.random();
        channel.onmessage = ({ data }) => {
          if (data?.done !== seq) return;
          channel.close();
          resolve();
        };
        channel.postMessage({ id: 'w', seq, ...m });
      }),
    msg
  );

test("a descriptor's write after another tab moved its file waits for the move to arrive, even when it comes late (#1442)", {
  timeout: 600_000,
}, async (t) => {
  const { page } = await booted(chrome, t, { worker: '/rename/pause-worker.js?id=w' });
  await installPackage(page, 'wasm-coreutils');
  await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
  const other = await peerTab(page);
  assert.equal(
    (await sh(page, 'rm -rf /root/rl && mkdir -p /root/rl && echo made')).stdout,
    'made\n'
  );
  await started(page, LATE, 'root/rl/ready');
  await steer(page, { set: { freeze: true } });
  const mover = await sh(other, 'cd /root/rl && mv f g && : > go && echo moved');
  assert.equal(mover.stdout, 'moved\n', `late mover: ${JSON.stringify(mover)}`);
  await new Promise((resolve) => setTimeout(resolve, 400));
  await steer(page, { thaw: true });
  const writer = await page.evaluate(() => window.writer);
  const final = await settled(sh(other, 'cat /root/rl/g'));
  const backed = await settled(backing(page, 'root/rl'));
  console.log(`late move: ${writer.stdout.trim()} ${writer.stderr.trim()}`);
  console.log(`late after: ${shown({ mover, status: writer.status, final, backing: backed })}`);
  assert.equal(writer.stdout, 'wrote\n');
  if (final.error) throw final.error;
  assert.equal(final.value.stdout, 'xld');
  if (backed.error) throw backed.error;
});
