const MAIN = `
const range = (n) => Array.from({ length: n }, (_, i) => i);
const text = (bytes) => new TextDecoder().decode(bytes);
const put = async (ctx, path, mode, what) => {
  const f = await ctx.open(path, { write: true, create: true, exclusive: true, mode });
  await f.write(0, new TextEncoder().encode(what));
  await f.close();
};
export default async (ctx) => {
  const [, how, count] = ctx.argv;
  const all = range(Number(count));
  if (how === 'secrets') for (const i of all) await put(ctx, 's' + i, 0o600, 'secret');
  if (how === 'names') for (const i of all) await put(ctx, 'n' + i, 0o644, 'guest');
  if (how === 'move') await Promise.all(all.map((i) => ctx.fs.rename('s' + i, 'n' + i)));
  if (how !== 'look') return;
  const out = [];
  for (const i of all)
    for (const name of ['n' + i, 's' + i]) {
      const st = await ctx.fs.stat(name).catch(() => undefined);
      if (!st) continue;
      const is = text(await ctx.fs.readFile(name));
      out.push([name, is, st.uid, st.mode & 0o777]);
    }
  await ctx.write(1, JSON.stringify(out));
};`;
const OPENS = `export default async (ctx) => { await ctx.fs.chmod('/srv/w', 0o777); };`;
async function put(root, path, text) {
  const names = path.split('/');
  const name = names.pop();
  let dir = root;
  for (const part of names) dir = await dir.getDirectoryHandle(part, { create: true });
  const out = await (await dir.getFileHandle(name, { create: true })).createWritable();
  await out.write(text);
  await out.close();
}
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const now = () => performance.timeOrigin + performance.now();
const kernels = new Map();

async function boot(build, id, watched) {
  const { createKernel } = await import(`/${build}/index.js`);
  const top = await navigator.storage.getDirectory();
  const root = await top.getDirectoryHandle(id, { create: true });
  return createKernel({
    root,
    metadata: id,
    users: 'enforce',
    ...(watched && { worker: `/take-${build}-worker.js?id=${id}` }),
  });
}

const run = async (kernel, how, count, user) => {
  const got = await kernel.run(['take', how, String(count)], { cwd: '/srv/w', user });
  if (got.status !== 0) throw new Error(`${how}: ${got.stderr}`);
  return got.stdout;
};

window.begin = async (build, id, count) => {
  window.phase = 'lock';
  await new Promise((resolve) => {
    void navigator.locks.request(`agent-${id}`, () => {
      resolve();
      return new Promise(() => {});
    });
  });
  const top = await navigator.storage.getDirectory();
  const root = await top.getDirectoryHandle(id, { create: true });
  for (const [name, main] of [
    ['take', MAIN],
    ['opens', OPENS],
  ]) {
    const slicc = { commands: { [name]: { abi: 'js', module: 'main.mjs' } } };
    await put(root, `node_modules/${name}/package.json`, JSON.stringify({ name, slicc }));
    await put(root, `node_modules/${name}/main.mjs`, main);
  }
  await put(root, 'srv/w/.keep', '');
  window.phase = 'boot';
  const kernel = await boot(build, id);
  window.phase = 'users';
  for (const name of ['cone', 'guest']) await kernel.users.add({ name });
  kernels.set(id, kernel);
  window.phase = 'opens';
  const opened = await kernel.run(['opens'], { cwd: '/' });
  if (opened.status !== 0) throw new Error(opened.stderr);
  window.phase = 'secrets';
  await run(kernel, 'secrets', count, 'cone');
  window.phase = 'names';
  await run(kernel, 'names', count, 'guest');
};

window.move = (id, count) => {
  void run(kernels.get(id), 'move', count, 'cone');
};

const takes = new Map();
window.wait = async (build, id, count) => {
  await import(`/${build}/index.js`);
  await fetch(`/${build}/kernel-worker.js`).then((res) => res.arrayBuffer());
  const channel = new BroadcastChannel(`take-${id}`);
  const looked = new Promise((resolve) => {
    channel.onmessage = ({ data }) => resolve(data.look);
  });
  const take = async () => {
    const from = now();
    window.phase = 'takes';
    const kernel = await boot(build, id, true);
    window.phase = 'looks';
    const ready = now() - from;
    const wrong = async () =>
      JSON.parse(await run(kernel, 'look', count)).filter(
        ([, is, uid, mode]) => is === 'secret' && (uid !== 1000 || mode !== 0o600)
      );
    const look = await Promise.race([looked, pause(3000)]);
    const first = await wrong();
    if (first.length > 0) await pause(6500);
    const second = first.length > 0 ? await wrong() : [];
    const all = JSON.parse(await run(kernel, 'look', count));
    const moved = all.filter(([name, is]) => name.startsWith('n') && is === 'secret').length;
    const uids = [...new Set(all.map(([, , uid]) => uid))];
    kernel.terminate();
    return { look: look && look - from, ready, first, second: second.length, moved, uids };
  };
  takes.set(id, navigator.locks.request(`agent-${id}`, take));
  for (;;) {
    const { pending } = await navigator.locks.query();
    if (pending.some(({ name }) => name === `agent-${id}`)) return;
    await pause(1);
  }
};
window.took = (id) => takes.get(id);
window.ready = true;
