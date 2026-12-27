import { W_OK } from '../fs/access.ts';
import { acting, type Claims, looking } from '../fs/acting.ts';
import { exclusiveEntryTarget, type Guard, inParent, need } from '../fs/dac.ts';
import {
  type CheckedParent,
  type FsStat,
  type KernelFs,
  type NewOwner,
  normalizePath,
} from '../fs/types.ts';
import { KernelError } from './fd-table.ts';
import type { SockAddr, SocketName } from './socket.ts';

export interface BoundName extends SocketName {
  remove(): Promise<void>;
}

export interface SocketNames {
  make(path: string): Promise<BoundName>;
  find(path: string): Promise<SocketName>;
}

export type SocketNameFs = Pick<KernelFs, 'stat' | 'lstat' | 'chmod' | 'rm'>;

export interface SocketNameDeps {
  fs: SocketNameFs;
  guard(): Guard | undefined;
  create(path: string, owner: NewOwner, into?: CheckedParent): Promise<void>;
  claimed?:
    | { fs: SocketNameFs; claims: Claims; within(path: string, create?: boolean): string }
    | undefined;
  owner(): NewOwner;
  owners: boolean;
}

export function filePath(addr: SockAddr): string | undefined {
  if (addr.family !== 'unix' || addr.path === '' || addr.path.startsWith('\0')) return undefined;
  return normalizePath(addr.path);
}

function nameOf(st: FsStat): SocketName {
  return { key: `${st.dev ?? 0}:${st.ino}`, typed: st.isSocket === true };
}

function codeOf(err: unknown): unknown {
  return (err as { code?: unknown } | null)?.code;
}

export function socketNames(deps: SocketNameDeps): SocketNames {
  const { fs } = deps;
  return {
    async make(path) {
      const g = deps.guard();
      const owner = deps.owner();
      const bound = async (at: string, names: SocketNameFs, into?: CheckedParent) => {
        await deps.create(at, owner, into).catch((err: unknown) => {
          throw codeOf(err) === 'EEXIST' ? new KernelError('EADDRINUSE') : err;
        });
        const remove = () => fs.rm(at, { file: true }).catch(() => undefined);
        try {
          if (!deps.owners && owner.mode !== undefined) await names.chmod(at, owner.mode, true);
          return { ...nameOf(await names.lstat(at)), remove };
        } catch (err) {
          await names.rm(at, { file: true }).catch(() => undefined);
          throw err;
        }
      };
      const { claimed } = deps;
      if (g && claimed) {
        const check = async () => {
          const target = await exclusiveEntryTarget(g, 'create', path);
          return { ...target, names: [claimed.within(target.path, true)] };
        };
        return acting(claimed.claims, [path], check, ({ path: at, createIn }) =>
          bound(at, claimed.fs, createIn)
        ).catch((err: unknown) => {
          throw codeOf(err) === 'EEXIST' ? new KernelError('EADDRINUSE') : err;
        });
      }
      try {
        if (g) await inParent(g, 'bind', path, 'exclusive');
      } catch (err) {
        if (codeOf(err) === 'EEXIST') throw new KernelError('EADDRINUSE');
        throw err;
      }
      return bound(path, fs);
    },
    async find(path) {
      const g = deps.guard();
      const { claimed } = deps;
      if (g && claimed) {
        const check = async () => ({
          files: [
            claimed.within((await need(g, 'connect', path, W_OK, { directory: false })).path),
          ],
        });
        const look = ({ files }: { files: string[] }) => claimed.fs.stat(files[0] as string);
        return nameOf(await looking(claimed.claims, [path], check, look));
      }
      if (g) await need(g, 'connect', path, W_OK, { directory: false });
      return nameOf(await fs.stat(path));
    },
  };
}
