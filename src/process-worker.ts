import { TELLS_LOADED } from './lasting-worker.ts';
import { lastingImport } from './process/js/lasting-import.ts';
import { lockdown } from './process/js/lockdown.ts';
import { processEntry } from './process/process-entry.ts';
import { pinRootKind } from './process/process-fds.ts';

interface WorkerScope {
  name?: string;
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: 'message', handler: (event: MessageEvent) => void): void;
}

const scope = globalThis as unknown as WorkerScope;
const post = scope.postMessage.bind(scope);
const importModule = lastingImport(fetch.bind(globalThis));
const onMessage = processEntry(
  { postMessage: (message, transfer) => post(message, transfer ?? []) },
  undefined,
  undefined,
  async () => {
    const { runJsProcess, runJsThread } = await import('./process/js/js-runtime.ts');
    return {
      runJsProcess: (init, port) => runJsProcess(init, port, { importModule }),
      runJsThread: (init, port) => runJsThread(init, port, { importModule }),
    };
  },
  () => {
    pinRootKind();
    lockdown();
  }
);
scope.addEventListener('message', (event) => onMessage(event.data));
if (scope.name === TELLS_LOADED) post(TELLS_LOADED);
