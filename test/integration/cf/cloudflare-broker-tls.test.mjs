import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createServer } from 'node:tls';
import factory from '@ai-ecoverse/wasm-tls-engine';
import { connectLeaseBroker } from '../../../src/cloudflare/broker-tls.ts';

const alpn = 'slicc-worker-lease-v1';
const load = () => factory({ wasmBinary: bytes });
const bytes = await readFile(
  new URL(
    '../../../node_modules/@ai-ecoverse/wasm-tls-engine/dist/slicc-tls-engine.wasm',
    import.meta.url
  )
);

test('broker TLS requires the paired leaf, its server name, TLS 1.3 and lease ALPN', {
  timeout: 20000,
}, async (t) => {
  const d = await mkdtemp(join(tmpdir(), 'lease-cert-'));
  t.after(() => rm(d, { recursive: true, force: true }));
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-keyout',
      join(d, 'key'),
      '-out',
      join(d, 'cert'),
      '-subj',
      '/CN=broker.slicc.invalid',
      '-addext',
      'subjectAltName=DNS:broker.slicc.invalid',
    ],
    { stdio: 'ignore' }
  );
  const key = await readFile(join(d, 'key')),
    cert = await readFile(join(d, 'cert'));
  const der = new X509Certificate(cert).raw,
    pin = createHash('sha256').update(der).digest('hex');
  await assert.rejects(connectLeaseBroker(null, load, der, 'bad'), /invalid broker pin/);
  await assert.rejects(connectLeaseBroker(null, load, der, '0'.repeat(64)), /certificate mismatch/);
  for (const [protocol, names, allowed] of [
    ['TLSv1.3', [alpn], true],
    ['TLSv1.2', [alpn], false],
    ['TLSv1.3', [], false],
  ]) {
    const server = createServer({ key, cert, maxVersion: protocol, ALPNProtocols: names }, (s) => {
      s.on('error', () => {});
      s.write('OK');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const sock = connect(server.address().port, '127.0.0.1');
    await once(sock, 'connect');
    const iter = sock[Symbol.asyncIterator]();
    const raw = {
      localAddr: 'test',
      remoteAddr: 'broker',
      async read() {
        return (await iter.next()).value ?? null;
      },
      async write(b) {
        sock.write(b);
        return b.length;
      },
      closeWrite() {
        sock.end();
      },
      close() {
        sock.destroy();
      },
    };
    try {
      if (allowed) {
        const conn = await connectLeaseBroker(raw, load, der, pin);
        assert.equal(new TextDecoder().decode(await conn.read()), 'OK');
        conn.close();
      } else
        await assert.rejects(
          connectLeaseBroker(raw, load, der, pin),
          /unexpected lease TLS peer or protocol/
        );
    } finally {
      sock.destroy();
      server.close();
    }
  }
});
