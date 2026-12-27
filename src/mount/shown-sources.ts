import { permits, permOf, walk, X_OK } from '../fs/access.ts';
import type { Guard } from '../fs/dac.ts';
import { normalizePath } from '../fs/types.ts';

const HIDDEN = 'none';

async function reaches({ fs, cred, links }: Guard, source: string): Promise<boolean> {
  try {
    const walked = await walk(fs, cred, source, true, links);
    if (walked.denied !== undefined || !walked.perm) return false;
    const st = await fs.stat(walked.path);
    return !st.isDirectory || permits(cred, permOf(st), X_OK);
  } catch {
    return false;
  }
}

function device(source: string): boolean {
  const at = normalizePath(source);
  return at.startsWith('/dev/') && !at.startsWith('/dev/shm/');
}

export async function shownSources<T extends { source: string; error?: string }>(
  mounts: T[],
  g: Guard | undefined
): Promise<T[]> {
  if (!g?.dac.enforcing || (g.cred.euid === 0 && !g.folders)) return mounts;
  return Promise.all(
    mounts.map(async (mount) => {
      const { source } = mount;
      if (!source.startsWith('/') || device(source) || (await reaches(g, source))) return mount;
      const { error: _, ...shown } = mount;
      return { ...shown, source: HIDDEN } as T;
    })
  );
}
