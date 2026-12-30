import type { MessagePortLike } from '../client/protocol.ts';

export interface LaneSide {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: 'message', handler: (event: MessageEvent) => void): void;
}

export function laneOf(side: LaneSide, lane: string): MessagePortLike {
  const handlers: Array<(event: MessageEvent) => void> = [];
  const early: MessageEvent[] = [];
  let started = false;
  let closed = false;
  const tell = (event: MessageEvent) => {
    for (const handler of handlers) handler(event);
  };
  side.addEventListener('message', ({ data }) => {
    if (closed || data?.lane !== lane) return;
    const event = { data: data.said } as MessageEvent;
    if (started) tell(event);
    else early.push(event);
  });
  return {
    postMessage(said, transfer) {
      if (!closed) side.postMessage({ lane, said }, transfer ?? []);
    },
    addEventListener(type, handler) {
      if (type === 'message') handlers.push(handler);
    },
    start() {
      started = true;
      for (const event of early.splice(0)) tell(event);
    },
    close() {
      closed = true;
      early.length = 0;
    },
  };
}
