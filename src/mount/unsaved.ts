import { errnoText } from '../errno-text.ts';

export class UnsavedError extends Error {
  readonly path: string;
  readonly code: string;

  constructor(path: string, cause: unknown) {
    const { code, message } = cause as { code?: unknown; message?: unknown };
    super(`${path} was not saved: ${message ?? cause}`, { cause });
    this.path = path;
    this.code = typeof code === 'string' ? code : 'EIO';
  }

  get text(): string {
    return `${this.path}: ${errnoText(this.code)}`;
  }
}

export function lost(err: unknown): undefined {
  if (err instanceof UnsavedError) console.warn(`slicc-kernel: ${err.message}`);
  return undefined;
}

export async function whileAlive<T>(
  ended: AbortSignal,
  saving: Promise<T>
): Promise<T | undefined> {
  if (ended.aborted) return void saving.catch(lost);
  const over = Promise.withResolvers<undefined>();
  const end = () => {
    saving.catch(lost);
    over.resolve(undefined);
  };
  ended.addEventListener('abort', end, { once: true });
  try {
    return await Promise.race([saving, over.promise]);
  } finally {
    ended.removeEventListener('abort', end);
  }
}
