import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { releasedKernel } from './released-kernel.mjs';

const bytes = gzipSync('released kernel');
const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;

function registry(latest, versions, serve) {
  const tried = [];
  const metadata = Object.fromEntries(
    versions.map((version) => [
      version,
      { dist: { tarball: `https://example.test/${version}`, integrity } },
    ])
  );
  const fetch = async (url) => {
    if (url.startsWith('https://registry.npmjs.org/'))
      return Response.json({ 'dist-tags': { latest }, versions: metadata });
    const version = new URL(url).pathname.slice(1);
    tried.push(version);
    return serve(version);
  };
  return { fetch, tried, metadata };
}

test('the mixed-tabs peer uses the latest verified kernel, even if a higher version is in the registry', async () => {
  const r = registry('1.10.0', ['1.9.0', '2.0.0', '1.10.0'], () => new Response(bytes));
  assert.deepEqual(await releasedKernel(r.fetch, assert.fail), {
    version: '1.10.0',
    tarball: bytes,
  });
  assert.deepEqual(r.tried, ['1.10.0']);
});

test('a missing or corrupt tarball cannot reach tar; the next newest verified version supplies the peer', async () => {
  const r = registry(
    '1.10.11',
    ['1.9.99', '1.10.5', '1.10.11', '1.10.9', '1.10.10', '2.0.0'],
    (version) => {
      if (version === '1.10.11') return new Response(bytes, { status: 404 });
      if (version === '1.10.10') return new Response('Not found');
      if (version === '1.10.9') throw new Error('connection reset');
      return new Response(bytes);
    }
  );
  const warnings = [];
  assert.deepEqual(await releasedKernel(r.fetch, (s) => warnings.push(s)), {
    version: '1.10.5',
    tarball: bytes,
  });
  assert.deepEqual(r.tried, ['1.10.11', '1.10.10', '1.10.9', '1.10.5']);
  assert.match(
    warnings.join('\n'),
    /HTTP 404[\s\S]*SHA-512 integrity mismatch[\s\S]*connection reset/
  );
});

test('a registry failure or an exhausted set of releases fails explicitly, without an unchecked fallback', async () => {
  await assert.rejects(
    releasedKernel(async () => new Response('offline', { status: 503 })),
    /metadata: HTTP 503/
  );
  const r = registry('1.0.1', ['1.0.0', '1.0.1'], () => new Response(bytes));
  r.metadata['1.0.1'].dist.integrity = 'sha1-old';
  r.metadata['1.0.0'].dist.integrity = 'sha512-wrong';
  await assert.rejects(
    releasedKernel(r.fetch, () => {}),
    /no verified released kernel tarball/
  );
  assert.deepEqual(r.tried, ['1.0.0']);
});
