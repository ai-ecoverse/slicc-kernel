import { dirsChannel } from './fs/notice.ts';
import { replacingLock } from './kernel/replacing.ts';

export type CutoverVeto = 'busy' | 'unavailable';
export async function fixtureWriterVeto(
  metadata: string,
  stillSame: () => Promise<boolean>,
  locks: LockManager | undefined
): Promise<CutoverVeto> {
  if (!locks) return 'unavailable';
  const check = await locks.request(
    'slicc-cutover-fixture:' + metadata,
    { mode: 'exclusive', ifAvailable: true },
    async (lock) => {
      if (!lock) return 'busy' as const;
      if (!(await stillSame())) return 'unavailable' as const;
      const census = await locks.query(),
        kernel = dirsChannel(metadata) + ':watch:',
        installer = replacingLock(metadata, '/');
      return [...(census.held ?? []), ...(census.pending ?? [])].some(
        ({ name }) => name?.startsWith(kernel) || name?.startsWith(installer)
      )
        ? ('busy' as const)
        : ('unavailable' as const);
    }
  );
  return check;
}
