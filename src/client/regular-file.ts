import { physicalPathAsync } from '../fs/physical-path.ts';
import { type FsStat, fileRef, fsError, type KernelFs } from '../fs/types.ts';
import type { PathMarks } from '../fs/unlinked.ts';

const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const ATTEMPTS = 5;
const CLOCK_MS = 2;

export interface RegularFiles {
  fs: KernelFs;
  noLinks: KernelFs;
  marks: Pick<PathMarks, 'metadata'>;
  mountType(path: string): string | undefined;
  shared(): boolean;
}

function regular(st: FsStat, path: string): FsStat {
  if (st.isDirectory) throw fsError('EISDIR', path);
  const type = st.mode & S_IFMT;
  if (!st.isFile || st.isFifo || st.isSocket || st.isSymbolicLink || (type && type !== S_IFREG))
    throw fsError('EPERM', `${path}: this connection may only read regular files`);
  return st;
}

const identity = (st: FsStat) =>
  JSON.stringify([
    st.ino,
    st.fid,
    st.isFile,
    st.isFifo,
    st.isSocket,
    st.isSymbolicLink,
    st.ctime.getTime(),
    st.mtime.getTime(),
    st.size,
  ]);

async function settled(st: FsStat): Promise<void> {
  if (Date.now() - st.ctime.getTime() < CLOCK_MS)
    await new Promise((resolve) => setTimeout(resolve, CLOCK_MS));
}

export async function readRegular(
  { fs, noLinks, marks, mountType, shared }: RegularFiles,
  asked: string,
  permitted: (path: string) => Promise<unknown>
): Promise<Uint8Array> {
  const from = fs.resolvePath('/', asked);
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    await permitted(from);
    const path = await physicalPathAsync(fs, from);
    const mounted = mountType(path);
    if (mounted !== undefined && mounted !== 'tmpfs')
      throw fsError('ENOTSUP', `${from}: a ${mounted} mount has no checked read`);
    const read = await marks.metadata(path, async () => {
      if ((await physicalPathAsync(fs, from)) !== path) return undefined;
      await permitted(path);
      const st = regular(await noLinks.lstat(path), path);
      const ref = (await noLinks.stat(path))[fileRef];
      if (ref) return noLinks.readFileBuffer(path, { bound: ref });
      if (!shared()) return noLinks.readFileBuffer(path);
      await settled(st);
      const bytes = await noLinks.readFileBuffer(path);
      const now = await noLinks.lstat(path).catch(() => undefined);
      return now && identity(now) === identity(st) ? bytes : undefined;
    });
    if (read) return read;
  }
  throw fsError('ESTALE', `${from} keeps changing`);
}
