import type { HttpHead } from '../../kernel/net/http-syscalls.ts';
import { isKernelLoopbackHost } from '../../kernel/net/loopback-names.ts';
import {
  type HeaderList,
  type RealmTransportTraits,
  takesRedirect,
  unfollowed,
} from '../../kernel/net/transport.ts';
import { JsCallError, type JsKernel } from './js-kernel.ts';

type FetchTraits = RealmTransportTraits;

interface Hop {
  url: string;
  method: string;
  headers: [string, string][];
  body: Uint8Array | undefined;
  stream?: ReadableStream<Uint8Array>;
  redirect?: RequestRedirect;
}

const CHUNK = 64 * 1024;
const MAX_REDIRECTS = 20;
const keptRequests = new WeakMap<ReadableStream<Uint8Array>, Request>();
const NULL_BODY = new Set([101, 103, 204, 205, 304]);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const BODY_HEADERS = new Set([
  'content-encoding',
  'content-language',
  'content-location',
  'content-type',
  'content-length',
]);
const DECODED = new Set(['gzip', 'x-gzip', 'deflate']);
const CREDENTIALS = new Set(['authorization', 'proxy-authorization', 'cookie', 'cookie2']);

function cut(err: unknown): unknown {
  if (!(err instanceof JsCallError) || err.code !== 'EIO') return err;
  return Object.assign(new Error('other side closed'), {
    name: 'SocketError',
    code: 'UND_ERR_SOCKET',
  });
}

function givenNames(given: HeadersInit | undefined): string[] {
  if (given === undefined || given instanceof Headers) return [];
  const pairs = Array.isArray(given) ? given : Object.entries(given);
  return pairs.map((pair) => String(pair[0]).toLowerCase());
}

function inOrder(headers: Headers, given: HeadersInit | undefined): [string, string][] {
  const all = new Map(headers);
  if (given !== undefined) {
    for (const [name, value] of new Headers(given)) if (!all.has(name)) all.set(name, value);
  }
  const out: [string, string][] = [];
  for (const name of [...givenNames(given), ...all.keys()]) {
    const value = all.get(name);
    if (value === undefined) continue;
    all.delete(name);
    out.push([name, value]);
  }
  return out;
}

function withoutFragment(url: URL): string {
  url.hash = '';
  return url.href;
}

function failed(err: unknown): TypeError {
  return new TypeError('fetch failed', { cause: err });
}

function plain(status: number, text: string): Response {
  return new Response(text, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
}

function local(url: string): boolean {
  return isKernelLoopbackHost(new URL(url).hostname);
}

const BAD_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668,
  6669, 6697, 10080,
]);

function badPort(url: URL): boolean {
  const port = url.port ? Number(url.port) : 0;
  return port !== 0 && BAD_PORTS.has(port);
}

function checkUrl(url: string): void {
  const parsed = new URL(url);
  const { protocol } = parsed;
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw failed(new JsCallError('EPROTONOSUPPORT', protocol));
  }
  if (badPort(parsed)) throw failed(new Error('bad port'));
}

function rewrite(hop: Hop, status: number, location: string): Hop {
  const next = new URL(location, hop.url);
  checkUrl(next.href);
  if (local(next.href) && !local(hop.url)) {
    const from = new URL(hop.url).origin;
    throw failed(
      new JsCallError('EACCES', `a redirect from ${from} into the kernel's loopback: ${next.href}`)
    );
  }
  const toGet =
    ((status === 301 || status === 302) && hop.method === 'POST') ||
    (status === 303 && hop.method !== 'GET' && hop.method !== 'HEAD');
  if (hop.stream && !toGet) {
    throw failed(new JsCallError('EIO', `a ${status} redirect would send a streamed body again`));
  }
  const crossOrigin = next.origin !== new URL(hop.url).origin;
  const headers = hop.headers.filter(
    ([name]) =>
      !(toGet && BODY_HEADERS.has(name.toLowerCase())) &&
      !(crossOrigin && CREDENTIALS.has(name.toLowerCase()))
  );
  return {
    url: withoutFragment(next),
    method: toGet ? 'GET' : hop.method,
    headers,
    body: toGet ? undefined : hop.body,
  };
}

const OVER = Symbol('over');
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const QUOTABLE = /^[\t\x20-\x7e\x80-\xff]*$/;
const SPACE = /[\t\n\r ]/;
const BASE64 = /; *base64$/i;
const SLICE = 0x8000;

function isHex(byte: number | undefined): boolean {
  return byte !== undefined && /^[0-9A-Fa-f]$/.test(String.fromCharCode(byte));
}

function percentDecode(input: string): Uint8Array {
  const bytes = new TextEncoder().encode(input);
  const out = new Uint8Array(bytes.length);
  let at = 0;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i] as number;
    if (byte === 0x25 && isHex(bytes[i + 1]) && isHex(bytes[i + 2])) {
      out[at++] = Number.parseInt(
        String.fromCharCode(bytes[i + 1] as number, bytes[i + 2] as number),
        16
      );
      i += 2;
    } else out[at++] = byte;
  }
  return out.subarray(0, at);
}

function latin1(bytes: Uint8Array): string {
  let text = '';
  for (let at = 0; at < bytes.length; at += SLICE) {
    text += String.fromCharCode(...bytes.subarray(at, at + SLICE));
  }
  return text;
}

function quoted(input: string, from: number): [string, number] {
  let value = '';
  let at = from + 1;
  while (at < input.length) {
    const char = input[at++] as string;
    if (char === '"') break;
    if (char !== '\\') value += char;
    else if (at < input.length) value += input[at++];
    else value += char;
  }
  return [value, at];
}

function parameter(text: string, from: number, params: Map<string, string>): number {
  let at = from + 1;
  while (SPACE.test(text[at] ?? '')) at++;
  let end = at;
  while (end < text.length && text[end] !== ';' && text[end] !== '=') end++;
  const name = text.slice(at, end).toLowerCase();
  if (text[end] !== '=') return end;
  const start = end + 1;
  let value: string;
  if (text[start] === '"') {
    [value, at] = quoted(text, start);
    end = text.indexOf(';', at);
  } else {
    end = text.indexOf(';', start);
    value = text.slice(start, end < 0 ? undefined : end).replace(/[\t\n\r ]+$/, '');
    if (!value) return end < 0 ? text.length : end;
  }
  if (end < 0) end = text.length;
  if (TOKEN.test(name) && QUOTABLE.test(value) && !params.has(name)) {
    params.set(name, value);
  }
  return end;
}

function mimeType(input: string): string | undefined {
  const text = input.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, '');
  const slash = text.indexOf('/');
  const semi = text.indexOf(';', slash);
  const type = text.slice(0, slash);
  const subtype = text.slice(slash + 1, semi < 0 ? undefined : semi).replace(/[\t\n\r ]+$/, '');
  if (slash < 0 || !TOKEN.test(type) || !TOKEN.test(subtype)) return undefined;
  const params = new Map<string, string>();
  for (let at = semi < 0 ? text.length : semi; at < text.length; ) at = parameter(text, at, params);
  let out = `${type}/${subtype}`.toLowerCase();
  for (const [name, value] of params) {
    out += `;${name}=${TOKEN.test(value) ? value : `"${value.replace(/["\\]/g, '\\$&')}"`}`;
  }
  return out;
}

function dataResponse(request: Request): Response {
  const url = withoutFragment(new URL(request.url));
  const rest = url.slice('data:'.length);
  const comma = rest.indexOf(',');
  if (comma < 0) throw failed(new JsCallError('EINVAL', 'a data: URL without a comma'));
  let type = rest.slice(0, comma).replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '');
  let body = percentDecode(rest.slice(comma + 1));
  const base64 = BASE64.exec(type);
  if (base64) {
    type = type.slice(0, base64.index);
    let binary: string;
    try {
      binary = atob(latin1(body));
    } catch {
      throw failed(new JsCallError('EINVAL', 'a data: URL whose base64 does not decode'));
    }
    body = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  }
  if (type.startsWith(';')) type = `text/plain${type}`;
  const response = new Response(
    request.method === 'HEAD' ? null : (body as Uint8Array<ArrayBuffer>),
    {
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': mimeType(type) ?? 'text/plain;charset=US-ASCII' },
    }
  );
  return withMeta(response, url, false);
}

function withMeta(response: Response, url: string, redirected: boolean): Response {
  const clone = response.clone.bind(response);
  Object.defineProperty(response, 'url', { value: url });
  Object.defineProperty(response, 'redirected', { value: redirected });
  Object.defineProperty(response, 'clone', { value: () => withMeta(clone(), url, redirected) });
  return response;
}

function opaqueRedirect(url: string): Response {
  const response = new Response(null);
  for (const [name, value] of Object.entries({
    type: 'opaqueredirect',
    status: 0,
    ok: false,
    url,
    clone: () => opaqueRedirect(url),
  }))
    Object.defineProperty(response, name, { value });
  return response;
}

function movedTo(head: HttpHead): string | undefined {
  if (!REDIRECTS.has(head.status)) return undefined;
  return head.headers.find(([name]) => name.toLowerCase() === 'location')?.[1];
}

function stopped(request: Request, head: HttpHead): Response | undefined {
  const opaque = head.opaqueRedirect === true;
  if (request.redirect === 'error' && (opaque || movedTo(head) !== undefined)) {
    throw failed(new Error('unexpected redirect'));
  }
  if (request.redirect !== 'manual' || !opaque) return undefined;
  return opaqueRedirect(withoutFragment(new URL(request.url)));
}

function firstHop(
  request: Request,
  init: RequestInit | undefined,
  url: string,
  body: Uint8Array | undefined,
  streamed: boolean
): Hop {
  return {
    url,
    method: request.method,
    headers: inOrder(request.headers, init?.headers),
    body,
    ...(unfollowed(request.redirect) ? { redirect: request.redirect } : {}),
    ...(streamed && request.body ? { stream: request.body } : {}),
  };
}

function bytesOf(chunk: unknown): Uint8Array {
  if (typeof chunk === 'string') return new TextEncoder().encode(chunk);
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
  if (ArrayBuffer.isView(chunk)) {
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  throw failed(new TypeError('a request body chunk must be bytes or a string'));
}

async function bodyOf(
  request: Request,
  cap: number,
  signal: AbortSignal
): Promise<Uint8Array | undefined | typeof OVER> {
  signal.throwIfAborted();
  if (!request.body || request.method === 'GET' || request.method === 'HEAD') return undefined;
  const reader = request.body.getReader();
  const stop = (): void => void reader.cancel(signal.reason).catch(() => undefined);
  signal.addEventListener('abort', stop, { once: true });
  const parts: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const next = await reader.read().catch((err: unknown) => {
        throw signal.aborted ? signal.reason : failed(err);
      });
      signal.throwIfAborted();
      if (next.done) break;
      const chunk = bytesOf(next.value);
      length += chunk.length;
      if (length > cap) {
        reader.cancel().catch(() => undefined);
        return OVER;
      }
      parts.push(chunk);
    }
  } finally {
    signal.removeEventListener('abort', stop);
  }
  if (length === 0) return undefined;
  const out = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function streams(
  known: FetchTraits,
  request: Request,
  init: RequestInit | undefined,
  url: string
): boolean {
  if (known.streamingBodies !== true || !(init?.body instanceof ReadableStream)) return false;
  return request.method !== 'GET' && request.method !== 'HEAD' && !local(url);
}

async function pump(
  kernel: JsKernel,
  handle: number,
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal
): Promise<void> {
  const reader = stream.getReader();
  const stop = (): void => void reader.cancel(signal.reason).catch(() => undefined);
  signal.addEventListener('abort', stop, { once: true });
  try {
    await pumpFrom(kernel, handle, reader, signal);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

async function pumpFrom(
  kernel: JsKernel,
  handle: number,
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal
): Promise<void> {
  for (;;) {
    let bytes: Uint8Array;
    try {
      const next = await reader.read();
      if (next.done) break;
      bytes = bytesOf(next.value);
    } catch (err) {
      await reader.cancel(err).catch(() => undefined);
      await kernel.raw({ op: 'net-close', handle });
      return;
    }
    if (bytes.length === 0) continue;
    const taken = await kernel.blocking({ op: 'net-write', handle, bytes }, signal).then(
      () => true,
      () => false
    );
    if (!taken) {
      await reader.cancel().catch(() => undefined);
      return;
    }
  }
  await kernel.raw({ op: 'net-end', handle });
}

export function fetchOp(kernel: JsKernel) {
  const traits = new Map<boolean, Promise<FetchTraits>>();
  const traitsOf = (url: string): Promise<FetchTraits> => {
    const own = local(url);
    const known =
      traits.get(own) ?? (kernel.json({ op: 'net-traits', url }) as Promise<FetchTraits>);
    traits.set(own, known);
    known.catch(() => {
      traits.delete(own);
    });
    return known;
  };

  const close = (handle: number): Promise<unknown> => kernel.raw({ op: 'net-close', handle });

  const send = async (hop: Hop, signal: AbortSignal): Promise<HttpHead> => {
    signal.throwIfAborted();
    const handle = (await kernel.json({
      op: 'net-open',
      url: hop.url,
      method: hop.method,
      headers: hop.headers,
      ...(hop.redirect ? { redirect: hop.redirect } : {}),
      ...(hop.stream ? { stream: true } : hop.body ? { body: hop.body } : {}),
    })) as number;
    if (hop.stream) void pump(kernel, handle, hop.stream, signal);
    try {
      const r = await kernel.blocking({ op: 'net-head', handle }, signal);
      signal.throwIfAborted();
      return (r.ok && r.kind === 'json' ? r.json : undefined) as HttpHead;
    } catch (err) {
      await close(handle);
      throw signal.aborted ? signal.reason : failed(err);
    }
  };

  const body = (handle: number, request: Request): ReadableStream<Uint8Array> => {
    const { signal } = request;
    let aborted: (() => void) | undefined;
    const settle = (): void => {
      if (aborted) signal.removeEventListener('abort', aborted);
    };
    const stream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          aborted = () => {
            controller.error(signal.reason);
            void close(handle);
          };
          signal.addEventListener('abort', aborted, { once: true });
        },
        async pull(controller) {
          let r: Awaited<ReturnType<JsKernel['blocking']>>;
          try {
            signal.throwIfAborted();
            r = await kernel.blocking({ op: 'net-read', handle, max: CHUNK }, signal);
          } catch (err) {
            settle();
            await close(handle);
            throw signal.aborted ? signal.reason : new TypeError('terminated', { cause: cut(err) });
          }
          const bytes = r.ok && r.kind === 'bytes' ? r.bytes : new Uint8Array(0);
          if (bytes.length > 0) {
            controller.enqueue(bytes);
            return;
          }
          settle();
          controller.close();
          await close(handle);
        },
        cancel: async () => {
          settle();
          await close(handle);
        },
      },
      { highWaterMark: 0 }
    );
    keptRequests.set(stream, request);
    return stream;
  };

  const respond = (
    head: HttpHead,
    method: string,
    redirected: boolean,
    encoded: boolean,
    request: Request
  ): Response => {
    if (head.status < 200 || head.status > 599) {
      void close(head.handle);
      throw failed(new JsCallError('EPROTO', `status ${head.status}`));
    }
    const empty = method === 'HEAD' || NULL_BODY.has(head.status);
    if (empty) void close(head.handle);
    const headers = new Headers(head.headers as HeaderList as [string, string][]);
    let stream: ReadableStream<Uint8Array> | null = empty ? null : body(head.handle, request);
    const coding = headers.get('content-encoding')?.trim().toLowerCase();
    if (stream && encoded && coding && DECODED.has(coding)) {
      const format = coding === 'deflate' ? 'deflate' : 'gzip';
      stream = stream.pipeThrough(
        new DecompressionStream(format) as unknown as TransformStream<Uint8Array, Uint8Array>
      );
      headers.delete('content-length');
      keptRequests.set(stream, request);
    }
    const response = new Response(stream, {
      status: head.status,
      statusText: head.statusText,
      headers,
    });
    return withMeta(response, head.url, redirected);
  };

  const traitsAt = (at: string): Promise<FetchTraits> =>
    traitsOf(at).catch((err: unknown) => {
      throw failed(err);
    });

  const redirect = async (
    hop: Hop,
    status: number,
    location: string,
    known: FetchTraits
  ): Promise<[Hop, FetchTraits]> => {
    const next = rewrite(hop, status, location);
    return [next, local(next.url) === local(hop.url) ? known : await traitsAt(next.url)];
  };

  const sendOnce = async (request: Request, hop: Hop, known: FetchTraits): Promise<Response> => {
    const head = await send(hop, request.signal);
    let response: Response | undefined;
    try {
      response = stopped(request, head);
    } catch (err) {
      await close(head.handle);
      throw err;
    }
    if (!response) return respond(head, hop.method, false, known.encodedBodies, request);
    await close(head.handle);
    return response;
  };

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const { signal } = request;
    signal.throwIfAborted();
    const { protocol } = new URL(request.url);
    if (protocol === 'data:') return dataResponse(request);
    checkUrl(request.url);
    let known = await traitsAt(request.url);
    if (!takesRedirect(known, request.redirect)) {
      throw failed(new JsCallError('ENOTSUP', `redirect: ${request.redirect}`));
    }
    const url = withoutFragment(new URL(request.url));
    const streamed = streams(known, request, init, url);
    const bytes = streamed ? undefined : await bodyOf(request, known.maxRequestBody, signal);
    if (bytes === OVER) {
      return withMeta(plain(413, `request body over ${known.maxRequestBody} bytes`), url, false);
    }
    let hop = firstHop(request, init, url, bytes, streamed);
    if (unfollowed(request.redirect)) return sendOnce(request, hop, known);
    for (let hops = 0; ; hops++) {
      const head = await send(hop, signal);
      const location = known.manualRedirects ? movedTo(head) : undefined;
      if (location === undefined) {
        const redirected = hops > 0 || head.redirected === true;
        return respond(head, hop.method, redirected, known.encodedBodies, request);
      }
      await close(head.handle);
      if (hops >= MAX_REDIRECTS) throw failed(new JsCallError('ELOOP', hop.url));
      [hop, known] = await redirect(hop, head.status, location, known);
    }
  };
}
