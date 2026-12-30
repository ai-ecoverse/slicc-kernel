export const KB = '/mnt/kb';

const WRITTEN_BACK = 1;

const JS = `
const text = (s) => new TextEncoder().encode(s);
const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const said = async (work) => {
  try {
    await work();
    return 'ok';
  } catch (err) {
    return err.code;
  }
};
export default async function main(ctx) {
  const [, name] = ctx.argv;
  const on = name === 'js-sync' ? ctx.sync : ctx;
  const { fs } = on;
  const until = async (path) => {
    while (!(await ctx.fs.exists(path))) await later(200);
  };
  const at = '${KB}/' + name;
  const file = await on.open(at, { write: true });
  await file.write(0, text('one'));
  await fs.writeFile('/tmp/ready-' + name, '');
  await until('/tmp/gone');
  const write = await said(() => file.write(3, text('two')));
  await later(${WRITTEN_BACK * 1000});
  await fs.writeFile('/tmp/told-' + name, '');
  await until('/tmp/back');
  const sync = await said(() => file.sync());
  const close = await said(() => file.close());
  const left = new TextDecoder().decode(await fs.readFile(at));
  await fs.writeFile(at, 'again');
  await ctx.write(1, text([write, sync, close, left].join(' ')));
  return 0;
}`;

const PYTHON = `
import errno, os, sys, threading, time
def said(work):
    try: work()
    except OSError as err: return errno.errorcode[err.errno]
    return 'ok'
def until(path):
    while not os.path.exists(path): time.sleep(0.2)
def flag(path): open(path, 'w').close()
name = sys.argv[1]
at = '${KB}/' + name
def main():
    fd = os.open(at, os.O_WRONLY)
    os.write(fd, b'one')
    flag('/tmp/ready-' + name)
    until('/tmp/gone')
    write = said(lambda: os.write(fd, b'two'))
    time.sleep(${WRITTEN_BACK})
    flag('/tmp/told-' + name)
    until('/tmp/back')
    sync = said(lambda: os.fsync(fd))
    close = said(lambda: os.close(fd))
    with open(at) as f: left = f.read()
    with open(at, 'w') as f: f.write('again')
    print(write, sync, close, left, end='')
if name == 'thread':
    thread = threading.Thread(target=main)
    thread.start()
    thread.join()
else: main()
`;

const SHELL = `
waitfor() { while [ ! -e $1 ]; do sleep 0.2; done; }
exec 3>> ${KB}/shell
echo one >&3
> /tmp/ready-shell
waitfor /tmp/gone
echo two >&3 && printf 'ok ' || printf 'EIO '
sleep ${WRITTEN_BACK}
> /tmp/told-shell
waitfor /tmp/back
exec 3>&-
cat ${KB}/shell
printf again > ${KB}/shell`;

export const PROGRAMS = {
  js: ['jw', 'js'],
  'js-sync': ['jw', 'js-sync'],
  python: ['python3', '-c', PYTHON, 'python'],
  thread: ['python3', '-c', PYTHON, 'thread'],
  shell: ['bash', '-c', SHELL],
};

export const SAID = {
  js: 'ok EIO EIO old',
  'js-sync': 'ok EIO EIO old',
  python: 'ok EIO EIO old',
  thread: 'ok EIO EIO old',
  shell: 'EIO old',
};

export const PACKAGE = {
  'package.json': JSON.stringify({
    name: 'jw',
    slicc: { commands: { jw: { abi: 'js', module: 'm.mjs' } } },
  }),
  'm.mjs': JS,
};
