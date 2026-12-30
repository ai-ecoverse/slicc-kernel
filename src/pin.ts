export interface WorkerScripts {
  readonly process: Blob;
  readonly driver: Blob;
}

export type ScriptUrls = Readonly<Record<keyof WorkerScripts, string>>;

const SCRIPT = 'text/javascript';
const blobs = new Map<string, Blob>();

function blobUrl(blob: Blob): string {
  const url = URL.createObjectURL(blob);
  blobs.set(url, blob);
  return url;
}

function pinned(source: string, url: URL): Blob {
  return new Blob([source, `\n//# sourceURL=${url.href}\n`], { type: SCRIPT });
}

function pinScript(url: URL): string {
  try {
    const request = new XMLHttpRequest();
    request.open('GET', url.href, false);
    request.send();
    if (request.status !== 200) return url.href;
    return blobUrl(pinned(request.responseText, url));
  } catch {
    return url.href;
  }
}

export function scriptUrls(
  given: WorkerScripts | undefined,
  at: Readonly<Record<keyof WorkerScripts, URL>>
): ScriptUrls {
  if (!given) return { process: pinScript(at.process), driver: pinScript(at.driver) };
  return { process: blobUrl(given.process), driver: blobUrl(given.driver) };
}

const keys = ['process', 'driver'] as const;

export async function scriptsAgain(urls: ScriptUrls): Promise<() => ScriptUrls> {
  const texts = await Promise.all(keys.map((key) => blobs.get(urls[key])?.text()));
  return () => {
    const [process, driver] = keys.map((key, at) => {
      const text = texts[at];
      const blob = text === undefined ? undefined : new Blob([text], { type: SCRIPT });
      return blob ? URL.createObjectURL(blob) : urls[key];
    }) as [string, string];
    return { process, driver };
  };
}

async function readScript(url: URL): Promise<Blob> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`slicc-kernel: ${url.href} answered ${response.status}`);
  return pinned(await response.text(), url);
}

export async function readScripts(kernelWorker: string | URL | undefined): Promise<WorkerScripts> {
  const beside = kernelWorker === undefined ? undefined : new URL(kernelWorker, location.href);
  const [process, driver] = await Promise.all([
    readScript(
      beside
        ? new URL('process-worker.js', beside)
        : new URL('./process-worker.js', import.meta.url)
    ),
    readScript(
      beside ? new URL('driver-worker.js', beside) : new URL('./driver-worker.js', import.meta.url)
    ),
  ]);
  return { process, driver };
}
