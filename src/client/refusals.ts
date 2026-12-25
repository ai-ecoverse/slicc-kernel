import { fsError } from '../fs/types.ts';
import type { RealmTransport } from '../kernel/net/transport.ts';
import type { Withheld } from '../withheld.ts';
import type { ClientCall, ClientRequest, FsMethod } from './protocol.ts';

export const READ_ONLY_OPS = {
  spawn: false,
  'open-terminal': false,
  terminal: false,
  kill: false,
  ps: false,
  fs: true,
  watch: true,
  unwatch: true,
  mount: false,
  umount: false,
  mounts: false,
  dial: false,
  'serve-cdp': false,
  'unserve-cdp': false,
  'serve-facade': false,
  'unserve-facade': false,
  trace: false,
  untrace: false,
  'sudo-run': false,
  detach: true,
} as const satisfies Record<ClientCall['op'], boolean>;

export const READ_ONLY_FS = {
  readFile: true,
  writeFile: false,
  stat: true,
  lstat: true,
  readdir: true,
  mkdir: false,
  rm: false,
  rename: false,
  realpath: true,
  symlink: false,
  readlink: true,
  exists: true,
} as const satisfies Record<FsMethod, boolean>;

const DIALS: ReadonlySet<string> = new Set(['dial', 'mount', 'umount']);
const LEAVES: ReadonlySet<string> = new Set(['mount', 'umount', 'serve-cdp', 'serve-facade']);
const STARTS: ReadonlySet<string> = new Set(['spawn', 'open-terminal', 'sudo-run']);

function allowed(table: Readonly<Record<string, boolean>>, name: string): boolean {
  return Object.hasOwn(table, name) && table[name] === true;
}

export function refuseWithheld(req: ClientRequest, withheld: Withheld | undefined): void {
  if (withheld?.writes) {
    if (!allowed(READ_ONLY_OPS, req.op))
      throw fsError('EPERM', `${req.op}: this connection may only read files`);
    if (req.op === 'fs' && !allowed(READ_ONLY_FS, req.method))
      throw fsError('EROFS', `${req.method}: this connection may only read files`);
  }
  if (withheld?.spawn && STARTS.has(req.op))
    throw fsError('EPERM', `${req.op}: this connection may not start programs`);
  if (withheld?.folders && LEAVES.has(req.op))
    throw fsError('EPERM', `${req.op}: this connection has only the folders it was given`);
  if (withheld?.network && DIALS.has(req.op))
    throw fsError('EPERM', `${req.op}: this connection may not use the network`);
}

export function refusedTransport(code = 'EPERM'): RealmTransport {
  const refuse = () => Promise.reject(fsError(code, 'this connection may not use the network'));
  return {
    traits: {
      manualRedirects: false,
      encodedBodies: false,
      maxRequestBody: 0,
      unavailable: true,
      websocket: true,
    },
    fetch: refuse,
    websocket: refuse,
  };
}
