import { setTimeout as sleep } from 'node:timers/promises';
import {
  getEnvironmentData,
  isMainThread,
  setEnvironmentData,
  threadId,
} from 'node:worker_threads';

const KEY = 'little-room';
const SLOTS = 4096;

if (isMainThread) {
  const room = new Int32Array(new SharedArrayBuffer(4 * (SLOTS + 1)));
  Atomics.store(room, 0, Number(process.env.ROOM_GIB) * 16384);
  setEnvironmentData(KEY, room.buffer);
  process.on('worker', async (worker) => {
    const id = worker.threadId;
    while (worker.threadId !== -1) await sleep(5, undefined, { ref: false });
    Atomics.add(room, 0, Atomics.exchange(room, id, 0));
  });
} else {
  const room = new Int32Array(getEnvironmentData(KEY));
  const { Memory } = WebAssembly;
  WebAssembly.Memory = new Proxy(Memory, {
    construct(target, [spec]) {
      if (spec.shared) {
        if (Atomics.sub(room, 0, spec.maximum) < spec.maximum) {
          Atomics.add(room, 0, spec.maximum);
          throw new RangeError('Out of memory');
        }
        Atomics.add(room, threadId, spec.maximum);
      }
      return new target(spec);
    },
  });
}
