const WRITERS = 'slicc-storage-writers';
const NAME = 'writer-gate';
const STATUS = '/dist/gate-status';
const PINS = ['/dist/process-worker.js', '/dist/driver-worker.js'];
const LAST = '/dist/driver-worker.js';
const TOLD = 20000;
const channel = new BroadcastChannel(NAME);

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

async function askedBy(event) {
  const client = event.clientId ? await self.clients.get(event.clientId) : undefined;
  return `${event.request.referrer} ${client?.url ?? ''}`;
}

function queued() {
  const back = new BroadcastChannel(NAME);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), TOLD);
    back.onmessage = ({ data }) => {
      if (!data?.queued) return;
      clearTimeout(timer);
      resolve(true);
    };
  }).finally(() => back.close());
}

async function gated(event, path) {
  const { request } = event;
  const said = { path, destination: request.destination };
  const asked = await askedBy(event);
  const pin = PINS.includes(path) && request.destination === '';
  if (pin && asked.includes('gate=refuse-pins')) {
    channel.postMessage({ ...said, state: 'refused' });
    return new Response('refused', { status: 503 });
  }
  channel.postMessage({ ...said, state: 'waiting' });
  return navigator.locks.request(WRITERS, { mode: 'shared' }, async () => {
    const pause =
      pin && path === LAST && asked.includes('gate=hold-after-pins') ? queued() : undefined;
    channel.postMessage({ ...said, state: 'held' });
    const response = path === STATUS ? new Response(null, { status: 204 }) : await fetch(request);
    const told = pause === undefined ? {} : { told: await pause };
    channel.postMessage({ ...said, state: 'served', status: response.status, ...told });
    return response;
  });
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith('/dist/')) return;
  if (!url.pathname.endsWith('.js') && url.pathname !== STATUS) return;
  event.respondWith(gated(event, `${url.pathname}${url.search}`));
});
