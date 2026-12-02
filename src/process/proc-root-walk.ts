import type { SyncSabTransport } from '../realm/sync-sab-bridge.ts';
import type { SyncSabRequestBody } from '../realm/sync-sab-wire.ts';
import { maySuspend } from './wasi/wasm-reentry.ts';

function usesRoot(req: SyncSabRequestBody): boolean {
  const op = req.op === 'spawn-step' ? req.step : req;
  if (op.op === 'fd-reserve') return op.meta !== undefined && 'dir' in op.meta;
  if (op.op === 'hold' && !((op.mode ?? 0) & 1)) return false;
  if ('handle' in op && op.handle !== undefined) return false;
  return (
    'path' in op ||
    op.op === 'proc-spawn' ||
    op.op === 'spawn-directory' ||
    op.op === 'sock-bind' ||
    op.op === 'sock-connect'
  );
}

export class ProcRootWalk {
  private frame: { version?: number } | undefined;
  private readonly raw: SyncSabTransport;
  readonly transport: SyncSabTransport;

  constructor(raw: SyncSabTransport) {
    this.raw = raw;
    this.transport = {
      call: (req, ms, label, transfer, sink) => {
        const rootVersion = this.frame?.version;
        return raw.call(
          rootVersion !== undefined && usesRoot(req) ? { ...req, rootVersion } : req,
          ms,
          label,
          transfer,
          sink
        );
      },
    };
  }

  bind(version: number): boolean {
    const frame = this.frame;
    if (!frame || (frame.version !== undefined && frame.version !== version)) return false;
    frame.version = version;
    return this.raw.call({ op: 'root-check', rootVersion: version }, Infinity, 'proc root').ok;
  }

  imports(table: WebAssembly.ModuleImports): WebAssembly.ModuleImports {
    const out: WebAssembly.ModuleImports = {};
    for (const [name, value] of Object.entries(table)) {
      if (typeof value !== 'function' || !maySuspend(value)) {
        out[name] = value;
        continue;
      }
      const fn = value as (...args: unknown[]) => unknown;
      out[name] = (...args: unknown[]) => {
        const previous = this.frame;
        const frame: { version?: number } = {};
        this.frame = frame;
        try {
          return fn(...args);
        } finally {
          this.frame = previous;
        }
      };
    }
    return out;
  }
}
