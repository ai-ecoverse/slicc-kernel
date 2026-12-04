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

async function identity(t, name) {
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
      `/CN=${name}`,
      '-addext',
      `subjectAltName=DNS:${name}`,
    ],
    { stdio: 'ignore' }
  );
  const key = await readFile(join(d, 'key')),
    cert = await readFile(join(d, 'cert'));
  const der = new X509Certificate(cert).raw,
    pin = createHash('sha256').update(der).digest('hex');
  return { key, cert, der, pin };
}

test('broker TLS requires the paired leaf, its server name, TLS 1.3 and lease ALPN', {
  timeout: 20000,
}, async (t) => {
  const broker = await identity(t, 'broker.slicc.invalid');
  const wrongName = await identity(t, 'other.slicc.invalid');
  await assert.rejects(connectLeaseBroker(null, load, broker.der, 'bad'), /invalid broker pin/);
  await assert.rejects(
    connectLeaseBroker(null, load, broker.der, '0'.repeat(64)),
    /certificate mismatch/
  );
  const wrongProtocol = /unexpected lease TLS peer or protocol/;
  for (const [{ key, cert, der, pin }, protocol, names, expectedError] of [
    [broker, 'TLSv1.3', [alpn], null],
    [wrongName, 'TLSv1.3', [alpn], { code: 'EPROTO', detail: /^ERR_TLS_CERT_ALTNAME_INVALID:/ }],
    [broker, 'TLSv1.2', [alpn], wrongProtocol],
    [broker, 'TLSv1.3', [], wrongProtocol],
  ]) {
    const server = createServer(
      { key, cert, minVersion: protocol, maxVersion: protocol, ALPNProtocols: names },
      (s) => {
        s.on('error', () => {});
        s.write('OK');
      }
    );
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
      if (!expectedError) {
        const conn = await connectLeaseBroker(raw, load, der, pin);
        assert.equal(new TextDecoder().decode(await conn.read()), 'OK');
        conn.close();
      } else await assert.rejects(connectLeaseBroker(raw, load, der, pin), expectedError);
    } finally {
      sock.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  }
});
