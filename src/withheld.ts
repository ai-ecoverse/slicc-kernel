export interface Withheld {
  readonly sudo?: true;
  readonly spawn?: true;
  readonly network?: true;
  readonly writes?: true;
}

export interface WithheldOptions {
  sudo?: unknown;
  spawn?: unknown;
  network?: unknown;
  readonly?: unknown;
  requests?: unknown;
  devices?: unknown;
}

function flag(name: string, value: unknown): boolean | undefined {
  if (value === undefined || typeof value === 'boolean') return value;
  throw new TypeError(`connect: ${name} must be true or false`);
}

export function withheldBy(options: WithheldOptions): Withheld | undefined {
  const sudo = flag('sudo', options.sudo);
  const spawn = flag('spawn', options.spawn);
  const network = flag('network', options.network);
  if (flag('readonly', options.readonly)) {
    const { requests, devices } = options;
    for (const [name, value] of Object.entries({ sudo, spawn, network, requests, devices })) {
      if (value) throw new TypeError(`connect: readonly can't be combined with ${name}`);
    }
    return Object.freeze({ sudo: true, spawn: true, network: true, writes: true });
  }
  if (sudo !== false && spawn !== false && network !== false) return undefined;
  return Object.freeze({
    ...(sudo === false ? { sudo: true as const } : {}),
    ...(spawn === false ? { spawn: true as const } : {}),
    ...(network === false ? { network: true as const } : {}),
  });
}
