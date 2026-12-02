import type { SyncSabTransport } from '../realm/sync-sab-bridge.ts';
import { maySuspend } from './wasi/wasm-reentry.ts';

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
          rootVersion === undefined ? req : { ...req, rootVersion },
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
    return true;
  }

  imports(table: WebAssembly.ModuleImports, errno: number): WebAssembly.ModuleImports {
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
          const result = fn(...args);
          if (
            frame.version !== undefined &&
            !this.raw.call({ op: 'root-check', rootVersion: frame.version }, Infinity, 'proc root')
              .ok
          )
            return errno;
          return result;
        } finally {
          this.frame = previous;
        }
      };
    }
    return out;
  }
}
