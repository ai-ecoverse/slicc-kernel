export interface WorkerScripts {
  readonly process: Blob;
  readonly driver: Blob;
}

export type ScriptUrls = Readonly<Record<keyof WorkerScripts, string>>;

function pinned(source: string, url: URL): Blob {
  return new Blob([source, `\n//# sourceURL=${url.href}\n`], { type: 'text/javascript' });
}

function pinScript(url: URL): string {
  try {
    const request = new XMLHttpRequest();
    request.open('GET', url.href, false);
    request.send();
    if (request.status !== 200) return url.href;
    return URL.createObjectURL(pinned(request.responseText, url));
  } catch {
    return url.href;
  }
}

export function scriptUrls(
  given: WorkerScripts | undefined,
  at: Readonly<Record<keyof WorkerScripts, URL>>
): ScriptUrls {
  if (!given) return { process: pinScript(at.process), driver: pinScript(at.driver) };
  return { process: URL.createObjectURL(given.process), driver: URL.createObjectURL(given.driver) };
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
