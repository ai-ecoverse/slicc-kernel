import { leavesCopies } from './fs/leaves-copies.ts';
import { openMeta } from './fs/meta.ts';
import { syncAccessHandles } from './fs/opfs.ts';
import { rootId } from './fs/roots.ts';
import type { WasmWorkerLike } from './kernel/host.ts';
import { blobModuleUrl } from './launcher.ts';
import { openRecords } from './mount/hostfs-records.ts';
import { openMedia } from './mount/media.ts';
import { type ScriptUrls, scriptUrls } from './pin.ts';
import { type KernelPort, serveKernel } from './serve.ts';

let scripts: ScriptUrls;

serveKernel(globalThis as unknown as KernelPort, {
  storage: () => navigator.storage.getDirectory(),
  syncAccess: syncAccessHandles(),
  leavesCopies: leavesCopies(),
  pin: (given) => {
    scripts = scriptUrls(given, {
      process: new URL('./process-worker.js', import.meta.url),
      driver: new URL('./driver-worker.js', import.meta.url),
    });
  },
  createWorker: () => new Worker(scripts.process, { type: 'module' }) as WasmWorkerLike,
  createDriverWorker: () => new Worker(scripts.driver, { type: 'module' }) as WasmWorkerLike,
  moduleUrl: blobModuleUrl,
  metadata: (name) => openMeta(name, indexedDB),
  media: (name) => openMedia(name, indexedDB),
  hostfsRecords: (name) => openRecords(name, indexedDB),
  rootId: (root) => rootId(indexedDB, root),
});
