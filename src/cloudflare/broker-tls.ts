import { tlsClient } from '../kernel/net/tls-client.ts';
import { loadTlsEngine, type TlsEngineModule } from '../kernel/net/tls-engine.ts';
import type { UplinkConn } from '../kernel/net/uplink.ts';

export async function connectLeaseBroker(
  carrier: UplinkConn,
  load: () => Promise<TlsEngineModule>,
  certificate: Uint8Array<ArrayBuffer>,
  fingerprint: string
): Promise<UplinkConn> {
  const der = certificate.slice();
  if (der.length > 2048 || !/^[a-f0-9]{64}$/.test(fingerprint))
    throw new TypeError('invalid broker pin');
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', der));
  if (Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('') !== fingerprint)
    throw new Error('broker certificate mismatch');
  const engine = await loadTlsEngine(load);
  const store = engine.store();
  try {
    store.add(der);
    const { conn, info } = await tlsClient(carrier, {
      engine,
      store,
      servername: 'broker.slicc.invalid',
      alpn: ['slicc-worker-lease-v1'],
      insecure: false,
    });
    const leaf = info.peerCertificates[0];
    if (
      !info.authorized ||
      info.protocol !== 'TLSv1.3' ||
      info.alpnProtocol !== 'slicc-worker-lease-v1' ||
      leaf?.length !== der.length ||
      !der.every((b, i) => leaf[i] === b)
    ) {
      conn.close();
      throw new Error('unexpected lease TLS peer or protocol');
    }
    return conn;
  } finally {
    store.release();
  }
}
