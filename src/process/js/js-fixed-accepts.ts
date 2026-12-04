import type { FileRef } from '../../kernel/fd-table.ts';
import { JsCallError, type JsKernel } from './js-kernel.ts';
import type { JsAddress, JsConnection, JsListener } from './js-net.ts';

export function fixedListener(
  kernel: JsKernel,
  ref: FileRef,
  at: JsAddress,
  close: () => Promise<void>,
  build: (wire: unknown) => JsConnection
): JsListener {
  const stop = new AbortController();
  let started = false;
  let closing = false;
  const admit = async () => {
    for (;;) {
      stop.signal.throwIfAborted();
      const r = await kernel.raw({
        op: 'sock-accept',
        ...ref,
        tls: true,
        fixed: true,
        nonblock: true,
      });
      if (r.ok) continue;
      if (r.errno !== 'EAGAIN') throw new JsCallError(r.errno, 'accept');
      await kernel.blocking(
        { op: 'fd-select', fileId: ref.fileId, read: [ref.fd], write: [], timeoutMs: -1 },
        stop.signal
      );
    }
  };
  const accept: JsListener['accept'] = async (options = {}) => {
    const signal = AbortSignal.any([stop.signal, ...(options.signal ? [options.signal] : [])]);
    signal.throwIfAborted();
    if (!started) {
      started = true;
      void admit().catch((err) => stop.abort(err));
    }
    for (;;) {
      signal.throwIfAborted();
      const r = await kernel.raw({ op: 'sock-tls-claim', ...ref });
      if (r.ok) {
        if (r.kind !== 'json') throw new JsCallError('EIO', 'accept');
        return build(r.json);
      }
      if (r.errno !== 'EAGAIN') throw new JsCallError(r.errno, 'accept');
      try {
        await kernel.blocking({ op: 'sock-tls-claim', ...ref, wait: true }, signal);
      } catch (err) {
        signal.throwIfAborted();
        throw err;
      }
    }
  };
  return {
    fd: ref.fd,
    ...at,
    accept,
    async close() {
      closing = true;
      stop.abort(new JsCallError('EBADF', 'listener closed'));
      await close();
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        try {
          yield await accept();
        } catch (err) {
          if (closing) return;
          throw err;
        }
      }
    },
  };
}
