import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { attachKernel, createNodeKernel, serveHostfsPort } from '../../dist/node.js';
import { linkHost } from './hostfs-link-host.mjs';
import { installPrograms, ROUTES, spaced } from './opened-file.mjs';

const MOUNT = '/mnt/p';
const TIMEOUT = { timeout: 600_000 };
const JSPI = typeof WebAssembly.Suspending === 'function';
const LISTED = [`${MOUNT}/work`, '/usr', '/bin', '/etc', '/node_modules'];
const MADE = new Set(['create', 'exclusive', 'mkdir']);
const BY_FOLDER = new Set(['remove', 'rename onto', 'stat', 'list']);
const LOOKS = new Set(['stat', 'list']);
const NOT_HERE = new Set(['chmod', 'start', 'times']);
const OLD = new Date(1_000_000);

const KINDS = {
  'the owner’s folder takes the place of its folder': {
    fits: () => true,
    names: (d) => ({
      away: () => {
        fs.renameSync(join(d, 'a'), join(d, 'b'));
        fs.renameSync(join(d, 'theirs'), join(d, 'a'));
      },
      back: () => {
        fs.renameSync(join(d, 'a'), join(d, 'theirs'));
        fs.renameSync(join(d, 'b'), join(d, 'a'));
      },
    }),
  },
  'the owner’s file takes its place': {
    fits: (op) => !BY_FOLDER.has(op),
    names: (d, leaf) => ({
      away: () => {
        if (leaf === 'f') fs.renameSync(join(d, 'a/f'), join(d, 'a/f1'));
        fs.renameSync(join(d, 'a/v'), join(d, 'a', leaf));
      },
      back: () => {
        fs.renameSync(join(d, 'a', leaf), join(d, 'a/v'));
        if (leaf === 'f') fs.renameSync(join(d, 'a/f1'), join(d, 'a/f'));
      },
    }),
  },
};

async function linked(t, { options = {}, packages, keyed = true } = {}) {
  const host = linkHost(t, serveHostfsPort, { keyed });
  const kernel = await createNodeKernel({
    users: 'enforce',
    onDenial: () => {},
    hostfs: host.connect,
    ...options,
  });
  t.after(() => kernel.terminate());
  await installPrograms(kernel, packages);
  for (const name of ['cone', 'guest']) await kernel.users.add({ name });
  await kernel.run(['mkdir', '-p', MOUNT], { cwd: '/' });
  const owner = { uid: '1000', gid: '1000' };
  await kernel.mount({ type: 'hostfs', source: 'project', target: MOUNT, options: owner });
  fs.chmodSync(host.top, 0o755);
  fs.mkdirSync(join(host.top, 'work'));
  fs.chmodSync(join(host.top, 'work'), 0o777);
  const connect = async (user, folders = LISTED) =>
    attachKernel(await kernel.connect({ user, folders }));
  return { kernel, host, connect };
}

function prepared(top, op) {
  const file = (path, text, mode) => {
    fs.writeFileSync(join(top, path), text);
    fs.chmodSync(join(top, path), mode);
    fs.utimesSync(join(top, path), OLD, OLD);
  };
  for (const [path, mode] of [
    ['', 0o777],
    ['a', 0o777],
    ['theirs', LOOKS.has(op) ? 0o700 : 0o755],
  ]) {
    fs.mkdirSync(join(top, path), { recursive: true });
    fs.chmodSync(join(top, path), mode);
  }
  file('mine', 'mine', 0o666);
  file('a/f', 'mine', 0o666);
  for (const path of ['a/v', 'theirs/f', 'theirs/z']) file(path, 'theirs', 0o600);
}

function changesAt(top, op, answer) {
  const found = [];
  if (answer?.includes('theirs')) found.push('the answer is not from its own file');
  if (LOOKS.has(op) && /size 6|\bz\b/.test(answer))
    found.push('the answer is not from its own folder');
  let kept = 0;
  const names = [];
  for (const at of ['a', 'b', 'theirs']) {
    if (!fs.existsSync(join(top, at))) continue;
    for (const name of fs.readdirSync(join(top, at))) {
      const st = fs.lstatSync(join(top, at, name));
      const text = st.isFile() ? fs.readFileSync(join(top, at, name), 'utf8') : 'a folder';
      const as = `${(st.mode & 0o777).toString(8)} ${text} ${st.mtimeMs}`;
      if (as === `600 theirs ${OLD.getTime()}`) kept++;
      else if ((st.mode & 0o777) === 0o600) names.push(`${at}/${name} ${as}`);
      if (at === 'theirs' && !['f', 'z'].includes(name)) names.push(`${at}/${name}`);
    }
  }
  if (kept !== 3 || names.length > 0) found.push(`the owner has ${kept} of 3 files; ${names}`);
  const got = join(top, 'got');
  if (fs.existsSync(got) && fs.readFileSync(got, 'utf8') === 'theirs')
    found.push('the copy is not of its own file');
  return found;
}

let batches = 0;
async function inOrders({ host }, client, { run, op, kind, orders }) {
  const batch = batches++;
  const runs = orders.map((at, i) => {
    const name = `${batch}-${i}-`;
    const top = join(host.top, 'work', name);
    prepared(top, op);
    const { away, back } = KINDS[kind].names(top, MADE.has(op) ? 'new' : 'f');
    return { name, top, at, steps: 0, acts: new Map(at.map((step, n) => [step, n ? back : away])) };
  });
  const asked = [];
  host.before = (call) => {
    const names = [call.path, call.from].flatMap((path) => path?.split('/') ?? []);
    const one = runs.find(({ name }) => names.includes(name));
    if (!one) return;
    asked.push(call);
    one.acts.get(++one.steps)?.();
  };
  const answers = await run(
    client,
    op,
    runs.map(({ name }) => `${MOUNT}/work/${name}`)
  );
  host.before = () => {};
  return runs.map(({ top, at, steps }, i) => ({
    ...{ at, steps, asked, answer: answers[i] },
    differs: changesAt(top, op, answers[i]),
  }));
}

for (const [who, { run, ops, options, packages }] of Object.entries(ROUTES))
  test(`a guest in a linked folder stays with the files that the kernel has checked while names change on the host: ${who}`, {
    ...TIMEOUT,
    skip: options?.blocking && !JSPI ? 'this Node has no WebAssembly.Suspending' : false,
  }, async (t) => {
    const k = await linked(t, { options, packages });
    const guest = await k.connect('guest');
    const differ = [];
    let ran = 0;
    const [first] = Object.keys(KINDS);
    for (const op of ops.filter((one) => !NOT_HERE.has(one))) {
      const [plain] = await inOrders(k, guest, { run, op, kind: first, orders: [[]] });
      assert.deepEqual(plain.differs, [], op);
      assert.ok(plain.steps > 0, op);
      assert.doesNotMatch(
        plain.answer,
        /denied|^E[A-Z]+$/,
        `${op}: ${plain.answer} ${JSON.stringify(plain.asked)}`
      );
      for (const kind of Object.keys(KINDS).filter((one) => KINDS[one].fits(op)))
        for (const got of await inOrders(k, guest, {
          run,
          op,
          kind,
          orders: spaced(plain.steps, [1, 4]),
        })) {
          if (got.at[0] <= got.steps) ran++;
          if (got.differs.length > 0)
            differ.push({ op, kind, at: got.at, answer: got.answer, differs: got.differs });
        }
    }
    assert.deepEqual(differ.slice(0, 5), [], `${differ.length} of ${ran} orders`);
    assert.ok(ran > 12, `${ran} orders`);
    t.diagnostic(`${ran} orders`);
  });

test(
  'a linked folder says how it is checked, and keys cost the host only the call that empties a file',
  TIMEOUT,
  async (t) => {
    const counts = [];
    for (const keyed of [false, true]) {
      const k = await linked(t, { keyed });
      const [mount] = (await k.kernel.mounts()).filter(({ target }) => target === MOUNT);
      assert.equal(mount.checksByName, keyed ? undefined : true);
      fs.mkdirSync(join(k.host.top, 'work/deep/er'), { recursive: true });
      fs.writeFileSync(join(k.host.top, 'work/deep/er/f'), 'text');
      const cone = await k.connect('cone');
      const path = `${MOUNT}/work/deep/er/f`;
      const many = `cd ${MOUNT}/work/deep && for i in $(seq 20); do echo $i > er/n$i; done`;
      const count = async (act, looks = true) => {
        await act();
        await sleep(1100);
        k.host.calls.length = 0;
        await act();
        return k.host.calls.filter(({ op }) => looks || op !== 'stat').length;
      };
      counts.push([
        await count(() => cone.fs.readFile(path)),
        await count(() => cone.fs.stat(path)),
        await count(() => cone.fs.writeFile(path, 'text')),
        await count(
          () => cone.run(['bash', '-c', `${many}; cat er/n*; ls -l er`], { cwd: '/' }),
          false
        ),
      ]);
    }
    const [without, keyed] = counts;
    assert.deepEqual(keyed.slice(0, 2), without.slice(0, 2));
    assert.ok(keyed[2] <= without[2] + 1, `${without[2]} and ${keyed[2]} calls for a write`);
    assert.ok(keyed[3] <= without[3] + 20, `${without[3]} and ${keyed[3]} calls for a script`);
  }
);

const EVERYDAY = `import os, shutil, sys
os.chdir(sys.argv[1])
def t(name, call):
    try: print(name, call())
    except OSError as e: print(name, e.strerror)
f = open('own', 'w+')
t('write', lambda: (f.write('hello'), f.flush())[0])
t('fchmod', lambda: os.fchmod(f.fileno(), 0o640))
t('futime', lambda: os.utime(f.fileno(), (1, 2)))
t('ftruncate', lambda: os.ftruncate(f.fileno(), 4))
f.close()
t('utime', lambda: (os.utime('own', (3, 4)), int(os.stat('own').st_mtime))[1])
t('utime of all', lambda: os.utime('all', (3, 4)))
t('now', lambda: (os.utime('all'), os.stat('all').st_mtime > 1e9)[1])
t('symlink', lambda: (os.symlink('own', 'link'), os.readlink('link'))[1])
t('time of a link', lambda: os.utime('link', (5, 6), follow_symlinks=False))
t('through it', lambda: open('link').read())
t('no such', lambda: open('none').read())
def tree():
    os.makedirs('tree/in/side')
    open('tree/in/side/file', 'w').write('x')
    shutil.rmtree('tree')
    return os.path.exists('tree')
t('rmtree', tree)
t('rename', lambda: (os.rename('own', 'other'), sorted(n for n in os.listdir('.') if n != 'tree'))[1])
t('write to a read-only one', lambda: open('fixed', 'w').write('new'))
t('write to one for others', lambda: open('others', 'w').write('new'))
`;

const SAYS = [
  'write 5',
  'ftruncate None',
  'now True',
  'symlink own',
  'through it hell',
  'no such No such file or directory',
  "rename ['all', 'fixed', 'link', 'other', 'others']",
  'write to a read-only one Permission denied',
];

test(
  'a program works in a linked folder with keys as in one without, for its owner and for a guest',
  TIMEOUT,
  async (t) => {
    const all = [];
    for (const keyed of [false, true]) {
      const k = await linked(t, { keyed, packages: ['wasix-python'] });
      for (const who of ['cone', 'guest']) {
        const top = join(k.host.top, 'work', who);
        fs.mkdirSync(top);
        fs.chmodSync(top, 0o777);
        for (const [name, mode] of [
          ['own', 0o666],
          ['all', 0o666],
          ['fixed', 0o444],
          ['others', 0o466],
        ]) {
          fs.writeFileSync(join(top, name), 'text');
          fs.chmodSync(join(top, name), mode);
        }
        const client = await k.connect(who);
        const argv = ['python3', '-c', EVERYDAY, `${MOUNT}/work/${who}`];
        const { stdout, stderr } = await client.run(argv, { cwd: '/' });
        assert.equal(stderr, '', who);
        for (const line of SAYS)
          assert.ok(stdout.split('\n').includes(line), `${who}: ${line}: ${stdout}`);
        all.push(stdout);
        const at = `${MOUNT}/work/${who}`;
        assert.equal((await client.fs.lstat(`${at}/link`)).isSymbolicLink, true);
        await client.fs.rm(`${at}/link`);
        if (who === 'cone') {
          await client.fs.mkdir(`${at}/in`);
          await client.fs.writeFile(`${at}/in/file`, 'x');
          await client.fs.rm(`${at}/in`);
        }
        assert.deepEqual(
          fs.readdirSync(top).filter((name) => ['in', 'link'].includes(name)),
          []
        );
        assert.equal(fs.readFileSync(join(top, 'fixed'), 'utf8'), 'text');
        const modeOf = (name) => (fs.statSync(join(top, name)).mode & 0o777).toString(8);
        assert.deepEqual([modeOf('fixed'), modeOf('others')], ['444', '466']);
      }
      const byHandle = k.host.calls.filter(({ op, fh }) => op === 'setattr' && fh !== undefined);
      assert.equal(byHandle.length > 0, keyed);
    }
    assert.deepEqual(all.slice(2), all.slice(0, 2));
    assert.match(all[0], /^fchmod None$/m);
    assert.match(all[0], /^rmtree False$/m);
    assert.match(all[1], /^utime Operation not permitted$/m);
    assert.match(all[1], /^write to one for others 3$/m);
  }
);
