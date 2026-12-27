import { overPath } from '../../fs/limits.ts';
import type { EmContext } from './context.ts';
import { EM, EmError, negated } from './errno.ts';
import { pathName } from './path-name.ts';

function mountPoint(ctx: EmContext, ptr: number): string {
  const raw = ptr ? pathName(ctx.mem, ptr) : '';
  if (overPath(raw)) throw new EmError(EM.NAMETOOLONG);
  if (raw === '' || raw.startsWith('/')) return raw;
  if (ctx.cwd.gone()) throw new EmError(EM.NOENT);
  return `${ctx.cwd.path}/${raw}`;
}

export function mountImports(ctx: EmContext): WebAssembly.ModuleImports {
  const text = (ptr: number) => (ptr ? ctx.mem.cString(ptr) : '');
  const changing = (req: Parameters<EmContext['call']>[0]) => {
    try {
      ctx.call(req);
    } finally {
      ctx.host.o.fs.invalidate?.();
    }
  };
  return {
    slicc_mount_js: negated(
      (source: number, target: number, type: number, flags: number, data: number) =>
        changing({
          op: 'mount',
          source: text(source),
          target: mountPoint(ctx, target),
          type: text(type),
          flags: flags >>> 0,
          data: text(data),
        })
    ),
    slicc_umount2_js: negated((target: number, flags: number) =>
      changing({ op: 'umount', target: mountPoint(ctx, target), flags: flags >>> 0 })
    ),
  };
}
