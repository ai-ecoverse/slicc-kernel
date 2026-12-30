import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch } from './chrome.mjs';
import { booted, installPackage } from './kernel.mjs';

const chrome = await launch();
after(() => chrome.close());

const JS = `
const text = (s) => new TextEncoder().encode(s);
const said = (work) => work.then(() => 'ok', (err) => err.code);
export default async function main(ctx) {
  const until = async (path) => {
    while (!(await ctx.fs.exists(path))) await new Promise((resolve) => setTimeout(resolve, 200));
  };
  const at = '/mnt/kb/by-js';
  const file = await ctx.open(at, { write: true, create: true });
  await file.write(0, text('one'));
  await ctx.fs.writeFile('/tmp/ready-js', '');
  await until('/tmp/gone');
  const write = await said(file.write(3, text('two')));
  await ctx.fs.writeFile('/tmp/told-js', '');
  await until('/tmp/back');
  const sync = await said(file.sync());
  const close = await said(file.close());
  await ctx.fs.writeFile(at, 'again');
  await ctx.write(1, text([write, sync, close].join(' ')));
  return 0;
}`;
const PYTHON = `
import errno, os, time
def said(work):
    try: work()
    except OSError as err: return errno.errorcode[err.errno]
    return 'ok'
def until(path):
    while not os.path.exists(path): time.sleep(0.2)
def flag(path): open(path, 'w').close()
at = '/mnt/kb/by-python'
fd = os.open(at, os.O_WRONLY | os.O_CREAT)
os.write(fd, b'one')
flag('/tmp/ready-python')
until('/tmp/gone')
write = said(lambda: os.write(fd, b'two'))
flag('/tmp/told-python')
until('/tmp/back')
sync = said(lambda: os.fsync(fd))
close = said(lambda: os.close(fd))
with open(at, 'w') as f: f.write('again')
print(write, sync, close, end='')
`;
const SHELL = `
waitfor() { while [ ! -e $1 ]; do sleep 0.2; done; }
exec 3> /mnt/kb/by-shell
echo one >&3
> /tmp/ready-shell
waitfor /tmp/gone
echo two >&3 && printf wrote || printf EIO
> /tmp/told-shell
waitfor /tmp/back
exec 3>&-
printf again > /mnt/kb/by-shell`;
const PROGRAMS = { js: ['jw'], python: ['python3', '-c', PYTHON], shell: ['bash', '-c', SHELL] };
const ERRORS = { js: 'EIO EIO ok', python: 'EIO EIO ok', shell: 'EIO' };

test('a picked folder comes back after a save that took 50 seconds, and programs that had files open there hear of what was lost and go on (#3144)', {
  timeout: 300_000,
}, async (t) => {
  const { page, bash } = await booted(chrome, t, {
    worker: '/slow-flush-worker.js?ms=50000&name=slow',
  });
  await installPackage(page, 'wasm-coreutils');
  await installPackage(page, 'wasix-python', { skip: /^lib\/libpython[^/]*\.a$/ });
  await page.evaluate(async (source) => {
    const manifest = { name: 'jw', slicc: { commands: { jw: { abi: 'js', module: 'm.mjs' } } } };
    await window.opfs.write('node_modules/jw/package.json', JSON.stringify(manifest));
    await window.opfs.write('node_modules/jw/m.mjs', source);
  }, JS);
  await bash('mkdir -p /mnt/kb', { cwd: '/' });
  await page.evaluate(async (programs) => {
    const { kernel } = window;
    await kernel.mount({ type: 'fsa', source: 'none', target: '/mnt/kb' });
    const root = await navigator.storage.getDirectory();
    await kernel.insert('/mnt/kb', await root.getDirectoryHandle('kb', { create: true }));
    window.state = async () => (await kernel.mounts()).find((m) => m.target === '/mnt/kb').state;
    window.flags = async (kind) =>
      (await window.opfs.list('tmp')).filter((name) => name.startsWith(kind)).length;
    window.all = Promise.all(
      Object.entries(programs).map(async ([name, argv]) => [
        name,
        await kernel.run(argv, { cwd: '/' }),
      ])
    ).then((ended) => {
      window.ended = ended;
    });
  }, PROGRAMS);
  const count = Object.keys(PROGRAMS).length;
  await page.until(async (n) => (await window.flags('ready-')) === n, count);
  await page.evaluate(() => {
    window.slow = window.kernel.run(['bash', '-c', 'echo slow > /mnt/kb/slow'], { cwd: '/' });
  });
  await page.until(async () => (await window.state()) === 'failed');
  await bash('> /tmp/gone', { cwd: '/' });
  await page.until(async (n) => (await window.flags('told-')) === n, count);
  await page.until(async () => (await window.state()) === 'ok');
  await bash('> /tmp/back', { cwd: '/' });
  await page.until(() => window.ended !== undefined);
  for (const [name, { status, stdout, stderr }] of await page.evaluate(() => window.ended)) {
    assert.deepEqual({ name, status, stdout }, { name, status: 0, stdout: ERRORS[name] }, stderr);
    assert.equal(await page.evaluate((n) => window.opfs.read(`kb/by-${n}`), name), 'again');
  }
  const { stdout } = await bash('cat /mnt/kb/by-python; ls /mnt/kb', { cwd: '/' });
  assert.equal(stdout, 'againby-js\nby-python\nby-shell\nslow\n');
});
