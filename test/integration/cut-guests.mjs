import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const modules = new URL('../../node_modules/@ai-ecoverse/', import.meta.url);

export async function install(kernel, name) {
  const base = fileURLToPath(new URL(`${name}/`, modules));
  const entries = await readdir(base, { recursive: true, withFileTypes: true });
  for (const entry of entries.filter((e) => e.isFile())) {
    const file = join(entry.parentPath, entry.name);
    await kernel.writeFile(
      `/node_modules/@ai-ecoverse/${name}/${relative(base, file)}`,
      await readFile(file)
    );
  }
}

function faultyFile(file, faults) {
  const fail = (what) => {
    const i = faults.findIndex((f) => f(what));
    if (i < 0) return;
    faults.splice(i, 1);
    throw new DOMException('the quota is spent', 'QuotaExceededError');
  };
  return new Proxy(file, {
    get(target, key) {
      if (key !== 'createWritable') {
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return async (options) => {
        const writable = await target.createWritable(options);
        return {
          write: async (data) => {
            if (data?.type === 'write' && data.position !== undefined)
              fail({
                name: target.name,
                at: data.position,
                end: data.position + data.data.length,
              });
            return writable.write(data);
          },
          seek: (at) => writable.seek(at),
          abort: () => writable.abort(),
          truncate: async (size) => {
            fail({ name: target.name, size });
            return writable.truncate(size);
          },
          close: () => writable.close(),
        };
      };
    },
  });
}

export function faultyRoot(dir, faults) {
  const files = new Map();
  const file = (h) => {
    if (!files.has(h)) files.set(h, faultyFile(h, faults));
    return files.get(h);
  };
  return new Proxy(dir, {
    get(target, key) {
      if (key === 'getDirectoryHandle')
        return async (...args) => faultyRoot(await target.getDirectoryHandle(...args), faults);
      if (key === 'getFileHandle')
        return async (...args) => file(await target.getFileHandle(...args));
      if (key === 'values')
        return async function* () {
          for await (const h of target.values())
            yield h.kind === 'file' ? file(h) : faultyRoot(h, faults);
        };
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export const STEPPER = `export default async function main(ctx) {
  const [, how, name, ...steps] = ctx.argv;
  const out = [];
  const tried = async (op, ok) => {
    try {
      await op();
      if (ok) out.push(ok);
    } catch (err) {
      out.push(err.code);
    }
  };
  const f = await ctx.open(name, { read: true, write: true, truncate: how === 'trunc' });
  for (const step of steps) {
    const [kind, a, b] = step.split(':');
    if (kind === 'cut') await tried(() => f.truncate(Number(a)), 'cut');
    else if (kind === 'sync') await tried(() => f.sync(), 'synced');
    else if (kind === 'gate') await ctx.fs.mkdir(a, { recursive: false });
    else if (kind === 'write') await f.write(Number(a), Uint8Array.of(Number(b)));
    else if (kind === 'read') await f.read(0, Number(a));
    else out.push(String(await f.size()));
  }
  try {
    await f.close();
  } catch (err) {
    out.push('close ' + err.code);
  }
  await ctx.write(1, out.join(' ') + '\\n');
  return 0;
}`;

const tried = (line, ok) => [
  'try:',
  `    ${line}`,
  `    out.append('${ok}')`,
  'except OSError as e:',
  '    out.append(errno.errorcode[e.errno])',
];

function line(step) {
  const [kind, a, b] = step.split(':');
  if (kind === 'cut') return tried(`os.ftruncate(fd, ${a})`, 'cut');
  if (kind === 'sync') return tried('os.fsync(fd)', 'synced');
  if (kind === 'gate') return [`os.mkdir('${a}')`];
  if (kind === 'write') return [`os.pwrite(fd, bytes([${b}]), ${a})`];
  if (kind === 'read') return [`os.pread(fd, ${a}, 0)`];
  return ['out.append(str(os.fstat(fd).st_size))'];
}

export const stepped = (name, steps, trunc = false) =>
  [
    'import errno, os',
    `fd = os.open('${name}', os.O_RDWR${trunc ? ' | os.O_TRUNC' : ''})`,
    'out = []',
    ...steps.flatMap(line),
    'try:',
    '    os.close(fd)',
    'except OSError as e:',
    "    out.append('close ' + errno.errorcode[e.errno])",
    "print(' '.join(out))",
  ].join('\n');

export async function stepping(kernel) {
  await kernel.writeFile(
    '/node_modules/stepper/package.json',
    JSON.stringify({
      name: 'stepper',
      slicc: { commands: { stepper: { abi: 'js', module: 'main.mjs' } } },
    })
  );
  await kernel.writeFile('/node_modules/stepper/main.mjs', STEPPER);
}
