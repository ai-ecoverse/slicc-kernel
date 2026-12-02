import { createHash } from 'node:crypto';
import { compare, parseVersion } from '../../src/fs/engines.ts';

const registry = 'https://registry.npmjs.org/@ai-ecoverse%2fslicc-kernel';

async function tarball(dist, request) {
  const expected = dist?.integrity?.split(/\s+/).filter((value) => value.startsWith('sha512-'));
  if (!dist?.tarball || !expected?.length) throw new Error('missing tarball or SHA-512 integrity');
  const response = await request(dist.tarball);
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status}`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = createHash('sha512').update(bytes).digest('base64');
  if (!expected.includes(`sha512-${digest}`)) throw new Error('SHA-512 integrity mismatch');
  return bytes;
}

export async function releasedKernel(request = fetch, warn = console.warn) {
  const response = await request(registry, {
    headers: { accept: 'application/vnd.npm.install-v1+json' },
  });
  if (!response.ok) throw new Error(`kernel registry metadata: HTTP ${response.status}`);
  const { versions, 'dist-tags': tags } = await response.json();
  const latest = parseVersion(tags?.latest ?? '');
  if (!latest) throw new Error('kernel registry metadata has no valid latest version');
  const candidates = Object.keys(versions)
    .map((version) => ({ version, parsed: parseVersion(version) }))
    .filter(
      ({ version, parsed }) =>
        parsed && (version === tags.latest || (!parsed[3].length && compare(parsed, latest) < 0))
    )
    .sort((a, b) => compare(b.parsed, a.parsed));
  for (const { version } of candidates) {
    try {
      return { version, tarball: await tarball(versions[version].dist, request) };
    } catch (err) {
      warn(`skipping released kernel ${version}: ${err.message}`);
    }
  }
  throw new Error(`no verified released kernel tarball available at or before ${tags.latest}`);
}
