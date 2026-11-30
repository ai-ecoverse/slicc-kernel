export const SECRET = 'SLICC_KERNEL_STAGING_KEY_SECRET';
export const HEADER = 'x-slicc-key';
export const MIN_SECRET = 32;

const encoder = new TextEncoder();

export async function stagingKey(secret, run) {
  const material = typeof secret === 'string' ? secret.trim() : '';
  if (material.length < MIN_SECRET) {
    throw new TypeError(`a staging key needs a secret of at least ${MIN_SECRET} characters`);
  }
  if (typeof run !== 'string' || !/^\d+$/.test(run)) {
    throw new TypeError('a staging key needs the id of its run');
  }
  const hmac = await crypto.subtle.importKey(
    'raw',
    encoder.encode(material),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', hmac, encoder.encode(run)));
  return Array.from(mac, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function unusable(env) {
  const secret = typeof env[SECRET] === 'string' ? env[SECRET].trim() : '';
  if (secret === '') return `${SECRET} is not set`;
  if (secret.length < MIN_SECRET) return `${SECRET} is shorter than ${MIN_SECRET} characters`;
  const tokens = [env.SLICC_KERNEL_CLOUDFLARE_API_TOKEN, env.CLOUDFLARE_API_TOKEN];
  if (tokens.some((token) => typeof token === 'string' && token.trim() === secret)) {
    return `${SECRET} must be a secret of its own, not the Cloudflare token`;
  }
  if (!/^\d+$/.test(env.GITHUB_RUN_ID ?? '')) return 'GITHUB_RUN_ID is not set';
  return undefined;
}

export async function maskedKey(env) {
  const why = unusable(env);
  if (why) throw new Error(`no staging key: ${why}`);
  const key = await stagingKey(env[SECRET], env.GITHUB_RUN_ID);
  if (env.GITHUB_ACTIONS === 'true') console.error(`::add-mask::${key}`);
  return key;
}

export function keyOf(request) {
  const auth = request.headers.get('authorization') ?? '';
  if (auth.startsWith('Bearer ')) return auth.slice(7);
  return request.headers.get(HEADER) ?? '';
}

export function same(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function verified(request, env) {
  if (new URL(request.url).searchParams.has('key')) return false;
  const given = keyOf(request);
  const expected = await stagingKey(env.KEY_SECRET, env.RUN).catch(() => undefined);
  return expected !== undefined && same(given, expected);
}

export function stagingTarget(address) {
  if (!address) return undefined;
  const url = new URL(address);
  return { origin: url.origin, fixture: url.searchParams.get('fixture') ?? undefined };
}

export async function stagingAccess(env) {
  const target = stagingTarget(env.STAGING_URL);
  if (!target) return undefined;
  const why = unusable(env);
  if (!why) return { ...target, key: await maskedKey(env) };
  const reason = `${why}: the shards derive the staging key from ${SECRET} and GITHUB_RUN_ID`;
  return { ...target, [env.GITHUB_EVENT_NAME === 'pull_request' ? 'fail' : 'skip']: reason };
}
