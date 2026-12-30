import { R_OK, W_OK } from '../fs/access.ts';
import { acting, type Claims, looking, type Targets } from '../fs/acting.ts';
import {
  type Guard,
  inParent,
  listable,
  mkdirParents,
  reachContent,
  reachGone,
  reachListing,
  reachLook,
  reachMoved,
  reachNew,
  readable,
  renamable,
  searchable,
  treeRemovable,
  writable,
} from '../fs/dac.ts';
import type { Folders } from '../fs/folders.ts';
import { fsError, type KernelFs, type NewOwner, reach } from '../fs/types.ts';

export interface FileViews {
  looks: KernelFs;
  acts: KernelFs;
  claims: Claims;
}

export interface NewOwners {
  file: NewOwner | undefined;
  directory: NewOwner | undefined;
}

interface Limits {
  folders: Folders | undefined;
  refuse(path: string): void;
}

interface Target extends Targets {
  path: string;
  absent?: true;
}

type At = (i: number) => string;
type Check = (g: Guard, at: At) => Promise<{ path: string; content?: string }>;

const LOOKS: Readonly<Record<string, Check>> = {
  readFile: (g, at) => readable(g, 'read', at(0)),
  stat: (g, at) => searchable(g, 'stat', at(0), true),
  lstat: (g, at) => searchable(g, 'lstat', at(0), false),
  readdir: (g, at) => listable(g, 'readdir', at(0)),
  realpath: (g, at) => searchable(g, 'realpath', at(0), true),
  readlink: (g, at) => searchable(g, 'readlink', at(0), false),
  exists: (g, at) => searchable(g, 'exists', at(0), true),
};

function look(g: Guard, fs: KernelFs, method: string, path: string): Promise<unknown> {
  const options = { [reach]: reachLook(g) };
  switch (method) {
    case 'readFile':
      return fs.readFileBuffer(path, { [reach]: reachContent(g, R_OK) });
    case 'stat':
      return fs.stat(path, options);
    case 'lstat':
      return fs.lstat(path, options);
    case 'readdir':
      return fs.readdir(path, { [reach]: reachListing(g) });
    case 'readlink':
      return fs.readlink(path, options);
    case 'realpath':
      return fs.lstat(path, options).then(() => path);
    default:
      return fs.exists(path, options);
  }
}

async function target(g: Guard, fs: KernelFs, method: string, at: At): Promise<Target> {
  switch (method) {
    case 'writeFile': {
      const { path, absent } = await writable(g, 'write', at(0)).catch(async (err: unknown) => {
        if ((err as { code?: string }).code === 'ENOENT') await fs.mayChange?.(at(0), true);
        throw err;
      });
      return absent ? { path, absent, names: [path] } : { path, files: [path] };
    }
    case 'rename': {
      const [from, to] = await renamable(g, at(0), at(1));
      return { path: from, names: [from, to], left: from === to ? [] : [from] };
    }
    case 'rm': {
      const path = await inParent(g, 'rm', at(0), true);
      return { path, names: [path], left: [path] };
    }
    default: {
      const path = await inParent(g, 'symlink', at(1), 'exclusive');
      return { path, names: [path] };
    }
  }
}

async function act(
  g: Guard,
  fs: KernelFs,
  method: string,
  args: unknown[],
  { path, absent, names = [] }: Target,
  { file }: NewOwners
): Promise<void> {
  switch (method) {
    case 'writeFile': {
      const owner = file && { ...file, ...(absent && { fresh: absent }) };
      const may = absent ? reachNew(g) : reachContent(g, W_OK);
      return fs.writeFile(path, args[1] as Uint8Array | string, owner, { [reach]: may });
    }
    case 'rename':
      return fs.rename(path, names[1] as string, { [reach]: reachMoved(g, path) });
    case 'rm':
      await treeRemovable(g, 'rm', path);
      return fs.rm(path, {
        recursive: true,
        force: args[1] === true,
        [reach]: reachGone(g),
      });
    default:
      return fs.symlink(
        String(args[0]),
        path,
        file && { uid: file.uid, gid: file.gid, [reach]: reachNew(g) }
      );
  }
}

export async function claimedCall(
  { looks, acts, claims }: FileViews,
  given: Guard,
  method: string,
  args: unknown[],
  owners: NewOwners,
  { folders, refuse }: Limits
): Promise<unknown> {
  const at = (i: number) => looks.resolvePath('/', String(args[i]));
  const within = (path: string) => {
    if (folders && !folders.has(path))
      throw fsError(folders.shows(path) ? 'EACCES' : 'ENOENT', path);
    refuse(path);
  };
  const g: Guard = { ...given, claims, refuse: within };
  if (method === 'mkdir') {
    await mkdirParents(g, at(0), acts, owners.directory);
    return true;
  }
  const seen = LOOKS[method];
  if (seen) {
    const check = async () => {
      const { path, content = path } = await seen(g, at);
      return { path: content, files: [content] };
    };
    const found = looking(claims, [at(0)], check, ({ path }) => look(g, looks, method, path));
    return method === 'exists' ? found.catch(() => false) : found;
  }
  const check = async () => {
    const found = await target(g, looks, method, at);
    for (const path of [...(found.names ?? []), ...(found.files ?? [])]) within(path);
    return found;
  };
  const asked = method === 'rename' ? [at(0), at(1)] : [at(method === 'symlink' ? 1 : 0)];
  const own = { ...g, fs: acts };
  const before = async ({ path, names = [] }: Target) => {
    const how = method === 'rename' ? { from: path } : { recursive: true };
    return (await acts.askPeers?.(names.at(-1) as string, how)) ?? (() => undefined);
  };
  const leaves = method === 'rename' || method === 'rm';
  await acting(
    claims,
    asked,
    check,
    (found) => act(own, acts, method, args, found, owners),
    undefined,
    leaves ? before : undefined
  );
  return true;
}
