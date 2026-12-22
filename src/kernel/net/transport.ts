import type { SealedCaller } from '../sealed.ts';

export const FORBIDDEN_HEADER = 'forbidden-header';

export interface NetworkCaller extends SealedCaller {
  via?: 'proxy';
}

export type HeaderList = ReadonlyArray<readonly [name: string, value: string]>;
export type RealmRedirectPolicy = 'follow' | 'manual' | 'error';
export interface RealmTransportRequest {
  url: string;
  method: string;
  headers: HeaderList;
  body?: Uint8Array;
  bodyStream?: AsyncIterable<Uint8Array>;
  redirect?: RealmRedirectPolicy;
  signal: AbortSignal;
}
export interface RealmRedirectHop {
  status: number;
  url: string;
  headers: HeaderList;
}
export interface RealmTransportResponse {
  url?: string;
  redirected?: boolean;
  redirects?: readonly RealmRedirectHop[];
  opaqueRedirect?: true;
  status: number;
  statusText: string;
  headers: HeaderList;
  body: AsyncIterable<Uint8Array>;
  cancel(): Promise<void>;
}
export interface RealmTransportExit {
  kind: 'local' | 'remote' | 'tailnet' | (string & {});
  caps: readonly string[];
  [detail: string]: unknown;
}
export interface RealmTransportTraits {
  manualRedirects: boolean;
  encodedBodies: boolean;
  maxRequestBody: number;
  crossOrigin?: 'cors' | 'any';
  unavailable?: true;
  websocket?: true;
  streamingBodies?: true;
  redirectHops?: true;
  redirectPolicy?: true;
  exit?: RealmTransportExit;
  [trait: string]: unknown;
}
export interface RealmWebSocketRequest {
  url: string;
  protocols: string[];
  headers: HeaderList;
  signal: AbortSignal;
}
export interface RealmWebSocketClose {
  code: number;
  reason: string;
  wasClean?: boolean;
}
export type RealmWebSocketMessage = string | Uint8Array;
export interface RealmWebSocket {
  readonly protocol: string;
  readonly buffered: number;
  send(data: RealmWebSocketMessage): void;
  readonly messages: AsyncIterable<RealmWebSocketMessage>;
  close(code?: number, reason?: string): void;
  readonly closed: Promise<RealmWebSocketClose>;
}
export interface RealmTransport {
  readonly traits: RealmTransportTraits;
  fetch(
    request: RealmTransportRequest,
    owner?: number,
    stamp?: SealedCaller,
    caller?: NetworkCaller
  ): Promise<RealmTransportResponse>;
  websocket?(
    request: RealmWebSocketRequest,
    owner?: number,
    caller?: NetworkCaller
  ): Promise<RealmWebSocket>;
}
