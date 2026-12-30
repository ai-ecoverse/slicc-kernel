import type { WasmWorkerLike } from './kernel/host.ts';

export const TELLS_LOADED = 'slicc-tells-loaded';
const TRIES = 3;

type Handler = (event: MessageEvent) => void;
type Post = Parameters<WasmWorkerLike['postMessage']>;

export function lastingWorker(make: () => Worker, back: () => Promise<unknown>): WasmWorkerLike {
  const handlers: Array<[type: 'message' | 'error', handler: Handler]> = [];
  const posts: Post[] = [];
  let worker: Worker | undefined;
  let loaded = false;
  let ended = false;
  let tries = TRIES;

  const load = () => {
    const made = make();
    worker = made;
    const ready = ({ data }: MessageEvent) => {
      if (data !== TELLS_LOADED) return;
      loaded = true;
      made.removeEventListener('message', ready);
      made.removeEventListener('error', failed);
      for (const [type, handler] of handlers) made.addEventListener(type, handler as EventListener);
      for (const [message, transfer] of posts.splice(0)) made.postMessage(message, transfer ?? []);
    };
    const failed = (event: ErrorEvent) => {
      event.preventDefault();
      const refuse = () => {
        for (const [type, handler] of [...handlers])
          if (type === 'error') handler(event as unknown as MessageEvent);
      };
      if (--tries === 0) return refuse();
      back().then(() => ended || load(), refuse);
    };
    made.addEventListener('message', ready);
    made.addEventListener('error', failed);
  };
  load();

  return {
    postMessage(message, transfer) {
      if (loaded) worker?.postMessage(message, transfer ?? []);
      else posts.push([message, transfer]);
    },
    addEventListener(type, handler) {
      handlers.push([type, handler]);
      if (loaded) worker?.addEventListener(type, handler as EventListener);
    },
    removeEventListener(type, handler) {
      const at = handlers.findIndex((each) => each[0] === type && each[1] === handler);
      if (at >= 0) handlers.splice(at, 1);
      worker?.removeEventListener(type, handler as EventListener);
    },
    terminate() {
      ended = true;
      worker?.terminate();
    },
  };
}
