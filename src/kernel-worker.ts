import { type Lasting, lastingRoot } from './fs/lasting-meta.ts';
import { leavesCopies } from './fs/leaves-copies.ts';
import { openMeta } from './fs/meta.ts';
import { syncAccessHandles } from './fs/opfs.ts';
import { lockManager } from './fs/remote.ts';
import { rootId } from './fs/roots.ts';
import type { WasmWorkerLike } from './kernel/host.ts';
import { lastingWorker, TELLS_LOADED } from './lasting-worker.ts';
import { blobModuleUrl } from './launcher.ts';
import { openRecords } from './mount/hostfs-records.ts';
import { openMedia } from './mount/media.ts';
import { type ScriptUrls, scriptsAgain, scriptUrls } from './pin.ts';
import { type KernelPort, type LastingHost, serveKernel } from './serve.ts';

let scripts: ScriptUrls;
let kept: Lasting | undefined;
let pageShown: boolean | undefined;

const top = () => navigator.storage.getDirectory();

const lasting: LastingHost = async (name) => {
  const again = await scriptsAgain(scripts);
  const shown = () => pageShown;
  kept = await lastingRoot({ top, locks: lockManager(), factory: indexedDB, shown }, name);
  kept.storage.onBack(() => {
    scripts = again();
  });
  return kept;
};

function processWorker(): WasmWorkerLike {
  const storage = kept?.storage;
  if (!storage) return new Worker(scripts.process, { type: 'module' }) as WasmWorkerLike;
  return lastingWorker(
    () => new Worker(scripts.process, { type: 'module', name: TELLS_LOADED }),
    () => storage.sure()
  );
}

serveKernel(globalThis as unknown as KernelPort, {
  storage: top,
  syncAccess: syncAccessHandles(),
  leavesCopies: leavesCopies(),
  ...(leavesCopies() ? { lasting } : {}),
  shown: (shown) => {
    pageShown = shown;
  },
  pin: (given) => {
    scripts = scriptUrls(given, {
      process: new URL('./process-worker.js', import.meta.url),
      driver: new URL('./driver-worker.js', import.meta.url),
    });
  },
  createWorker: processWorker,
  createDriverWorker: () => new Worker(scripts.driver, { type: 'module' }) as WasmWorkerLike,
  moduleUrl: (source) => ({ ...blobModuleUrl(source), ...(kept ? { source } : {}) }),
  metadata: (name) => openMeta(name, indexedDB),
  media: (name, storage) => openMedia(name, indexedDB, top, storage),
  hostfsRecords: (name) => openRecords(name, indexedDB),
  rootId: (root) => rootId(indexedDB, root),
});
