import type { WasmSyscall } from '../../kernel/process.ts';
import type { SyncFsBridgeStat, SyncFsResult } from '../../realm/sync-fs-wire.ts';
import type { SyncSabRequestBody } from '../../realm/sync-sab-wire.ts';
import type { JsFile } from './js-context.ts';
import type { DevStep } from './js-dev.ts';
import {
  type FdInfo,
  index,
  isExclusive,
  type JsOpenOptions,
  openRequest,
  readingInto,
  readingIntoAsync,
} from './js-io.ts';
import { JsCallError, type JsKernel } from './js-kernel.ts';
import type { JsSyncFile, JsSyncKernel } from './js-sync.ts';

export interface Opened {
  fd: number;
  pipe: boolean;
}

export function* nodeOpen(
  abs: string,
  o: JsOpenOptions,
  existing: SyncFsBridgeStat | undefined
): DevStep<Opened> {
  const req = openRequest(abs, o);
  if (existing?.isSocket && !isExclusive(o)) throw new JsCallError('ENXIO', abs);
  if (!existing?.isFifo || isExclusive(o)) {
    try {
      return { fd: (yield req) as number, pipe: false };
    } catch (err) {
      if (isExclusive(o) || !(err instanceof JsCallError) || err.code !== 'ENXIO') throw err;
    }
  }
  const fd = (yield { ...req, fifo: true }) as number;
  const info = (yield { op: 'fd-info', fd }) as FdInfo;
  return { fd, pipe: info.kind !== 'file' };
}

function waits(req: SyncSabRequestBody): req is WasmSyscall {
  return req.op === 'fd-reopen' || (req.op === 'fd-open-vfs' && req.fifo === true);
}

const jsonOf = (r: SyncFsResult): unknown => (r.ok && r.kind === 'json' ? r.json : undefined);

export function waitingAsync(kernel: JsKernel, signal?: AbortSignal) {
  return {
    async json(req: SyncSabRequestBody): Promise<unknown> {
      if (!waits(req)) return kernel.json(req);
      signal?.throwIfAborted();
      return jsonOf(await kernel.blocking(req, signal));
    },
  };
}

export function waitingSync(kernel: JsSyncKernel) {
  return {
    json: (req: SyncSabRequestBody): unknown =>
      waits(req) ? jsonOf(kernel.blocking(req)) : kernel.json(req),
  };
}

const pipes = new WeakSet<object>();

export function isPipe(file: object): boolean {
  return pipes.has(file);
}

function openPipe(path: string) {
  let open = true;
  const live = (): void => {
    if (!open) throw new JsCallError('EBADF', path);
  };
  const seekless = (position: number, what: string): void => {
    live();
    if (position !== 0) throw new JsCallError('ESPIPE', what);
  };
  const end = (): boolean => {
    const was = open;
    open = false;
    return was;
  };
  return { live, seekless, end };
}

export interface PipeIo {
  read(fd: number, max: number): Promise<Uint8Array>;
  write(fd: number, data: Uint8Array): Promise<number>;
  close(fd: number): Promise<void>;
}

export function pipeFile(
  fd: number,
  path: string,
  io: PipeIo
): { file: JsFile; invalidate: () => void } {
  const { live, seekless, end } = openPipe(path);
  const read = async (position: number, length: number): Promise<Uint8Array> => {
    seekless(position, 'read');
    return io.read(fd, length);
  };
  const file: JsFile = {
    fd,
    path,
    async size() {
      live();
      return 0;
    },
    read,
    readInto: readingIntoAsync(read),
    async write(position, data) {
      seekless(position, 'write');
      return io.write(fd, data);
    },
    async truncate() {
      live();
      throw new JsCallError('EINVAL', 'truncate');
    },
    sync: async () => live(),
    async close() {
      if (end()) await io.close(fd);
    },
  };
  pipes.add(file);
  return { file, invalidate: end };
}

export interface PipeSyncIo {
  read(fd: number, max: number): Uint8Array;
  write(fd: number, data: Uint8Array): number;
  close(fd: number): void;
}

export function pipeSyncFile(
  fd: number,
  path: string,
  io: PipeSyncIo
): { file: JsSyncFile; invalidate: () => void } {
  const { live, seekless, end } = openPipe(path);
  const read = (position: number, length: number): Uint8Array => {
    seekless(position, 'read');
    index(length, 'read');
    return io.read(fd, length);
  };
  const file: JsSyncFile = {
    fd,
    path,
    size() {
      live();
      return 0;
    },
    read,
    readInto: readingInto(read),
    write(position, data) {
      seekless(position, 'write');
      return io.write(fd, data);
    },
    truncate() {
      live();
      throw new JsCallError('EINVAL', 'truncate');
    },
    sync: live,
    close() {
      live();
      end();
      io.close(fd);
    },
  };
  pipes.add(file);
  return { file, invalidate: end };
}
