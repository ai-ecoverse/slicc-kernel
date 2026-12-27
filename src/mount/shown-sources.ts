import { permits, permOf, walk, X_OK } from '../fs/access.ts';
import type { Guard } from '../fs/dac.ts';
import { normalizePath } from '../fs/types.ts';

const HIDDEN = 'none';
const ANSWER_MS = 1000;
const OUTSIDE: ReadonlySet<string> = new Set(['hostfs', 'fsa']);

interface Listed {
  type: string;
  source: string;
  target: string;
  options: Record<string, string>;
  error?: string;
}

async function enters({ fs, cred, links }: Guard, path: string): Promise<boolean | undefined> {
  const walked = await walk(fs, cred, path, true, links);
  if (walked.denied !== undefined) return false;
  if (!walked.perm) return undefined;
  const st = await fs.stat(walked.path);
  return !st.isDirectory || permits(cred, permOf(st), X_OK);
}

async function answered(work: Promise<boolean | undefined>): Promise<boolean | undefined> {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  const timer = setTimeout(resolve, ANSWER_MS);
  try {
    return await Promise.race([work.catch(() => undefined), promise]);
  } finally {
    clearTimeout(timer);
  }
}

function inKernel({ type, source }: Listed): boolean {
  return source.startsWith('/') && !OUTSIDE.has(type) && !normalizePath(source).startsWith('/dev/');
}

async function shows(g: Guard, mount: Listed): Promise<boolean> {
  if (inKernel(mount)) return (await answered(enters(g, mount.source))) === true;
  const owner = mount.options.uid !== undefined && Number(mount.options.uid) === g.cred.euid;
  return (await answered(enters(g, mount.target))) ?? owner;
}

export async function shownSources<T extends Listed>(
  mounts: T[],
  g: Guard | undefined
): Promise<T[]> {
  if (!g?.dac.enforcing || (g.cred.euid === 0 && !g.folders)) return mounts;
  return Promise.all(
    mounts.map(async (mount) => {
      if (await shows(g, mount)) return mount;
      const { error: _, ...shown } = mount;
      return { ...shown, source: HIDDEN } as T;
    })
  );
}
