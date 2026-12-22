export const WORKER_POLICY =
  "script-src 'self' 'unsafe-eval' blob: data:; connect-src 'self' blob: data:; font-src 'none'";

const SCRIPTS = ['kernel', 'process', 'driver'] as const;

export type WorkerScript = (typeof SCRIPTS)[number];

export type WorkerPolicies = Readonly<Record<WorkerScript, string>>;

export interface MissingPolicy {
  script: WorkerScript;
  directive: string;
}

const SCRIPT_SOURCES = ["'self'", "'unsafe-eval'", "'wasm-unsafe-eval'", 'blob:', 'data:'];
const REQUIRED: Readonly<Record<string, readonly string[]>> = {
  'script-src': SCRIPT_SOURCES,
  'connect-src': ["'self'", 'blob:', 'data:'],
  'font-src': ["'none'"],
};
const OVERRIDES: Readonly<Record<string, readonly string[]>> = {
  'script-src-elem': SCRIPT_SOURCES,
  'worker-src': ["'self'", 'blob:'],
};
const PLAIN = /^[\x20-\x2b\x2d-\x7e]*$/;

export class NetworkPolicyError extends Error {
  readonly code = 'EPERM';
  readonly missing: readonly MissingPolicy[];

  constructor(missing: readonly MissingPolicy[]) {
    const list = missing.map(({ script, directive }) => `${script}: ${directive}`).join(', ');
    super(
      `connect: network: false needs createKernel({ workerPolicy }) with the Content-Security-Policy served for each worker script; missing or too wide: ${list}`
    );
    this.name = 'NetworkPolicyError';
    this.missing = missing;
  }
}

function directivesOf(policy: string): Map<string, string[][]> {
  const found = new Map<string, string[][]>();
  for (const part of policy.split(';')) {
    const [name, ...sources] = part.toLowerCase().split(' ').filter(Boolean);
    if (name !== undefined) found.set(name, [...(found.get(name) ?? []), sources]);
  }
  return found;
}

function lacking(policy: unknown): string[] {
  if (typeof policy !== 'string' || !PLAIN.test(policy)) return Object.keys(REQUIRED);
  const found = directivesOf(policy);
  const kept = (name: string, allowed: readonly string[]) => {
    const [sources = [], ...repeated] = found.get(name) ?? [];
    return (
      sources.length > 0 && repeated.length === 0 && sources.every((each) => allowed.includes(each))
    );
  };
  return [
    ...Object.entries(REQUIRED).filter(([name, allowed]) => !kept(name, allowed)),
    ...Object.entries(OVERRIDES).filter(
      ([name, allowed]) => found.has(name) && !kept(name, allowed)
    ),
  ].map(([name]) => name);
}

export interface DeclaredPolicy {
  readonly missing: readonly MissingPolicy[];
  readonly complete?: WorkerPolicies;
}

export function declaredPolicy(given: unknown): DeclaredPolicy {
  if (given !== undefined && (typeof given !== 'object' || given === null || Array.isArray(given)))
    throw new TypeError('workerPolicy must be an object');
  const policies = { ...(given as Partial<WorkerPolicies> | undefined) };
  for (const name of Object.keys(policies)) {
    if (!(SCRIPTS as readonly string[]).includes(name))
      throw new TypeError(`workerPolicy: unknown script ${name}`);
  }
  const missing = SCRIPTS.flatMap((script) =>
    lacking(policies[script]).map((directive) => Object.freeze({ script, directive }))
  );
  return Object.freeze({
    missing: Object.freeze(missing),
    ...(missing.length === 0 ? { complete: Object.freeze(policies) as WorkerPolicies } : {}),
  });
}

export function requirePolicy({ missing }: DeclaredPolicy): void {
  if (missing.length > 0) throw new NetworkPolicyError(missing);
}
