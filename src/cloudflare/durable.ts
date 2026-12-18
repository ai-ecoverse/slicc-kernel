import { fsError } from '../fs/types.ts';
import { type SqlStorageLike, sqliteFlush } from './sqlite-store.ts';

export function settled(port: MessagePort, flush: () => void): MessagePort {
  const post = port.postMessage.bind(port);
  port.postMessage = ((message: unknown, transfer?: Transferable[]) => {
    if (message && typeof message === 'object' && ('result' in message || 'error' in message)) {
      try {
        flush();
      } catch (err) {
        if ('result' in message) {
          const { message: error, code } = err as Error & { code: string };
          return post({ id: (message as { id?: unknown }).id, error, code });
        }
      }
    }
    post(message, transfer as Transferable[]);
  }) as MessagePort['postMessage'];
  return port;
}

export function flushOf(sql: SqlStorageLike | undefined): () => void {
  return () => {
    if (!sql) return;
    try {
      sqliteFlush(sql);
    } catch (err) {
      throw fsError('EIO', `durability not confirmed, the SQLite flush failed: ${String(err)}`);
    }
  };
}
