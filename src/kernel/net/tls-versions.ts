import { KernelError } from '../fd-table.ts';
import { TLS_MAX_1_2, TLS_MIN_1_3, type TlsEngine } from './tls-engine.ts';

export interface TlsVersions {
  minVersion?: string;
  maxVersion?: string;
}

const NAMES = ['TLSv1', 'TLSv1.1', 'TLSv1.2', 'TLSv1.3'];
const V1_2 = NAMES.indexOf('TLSv1.2');
const V1_3 = NAMES.indexOf('TLSv1.3');
const NO_VERSION = TLS_MAX_1_2 | TLS_MIN_1_3;

function versionOf(name: string, which: string): number {
  const version = NAMES.indexOf(name);
  if (version < 0)
    throw new KernelError(
      'EPROTO',
      `ERR_TLS_INVALID_PROTOCOL_VERSION: ${JSON.stringify(name)} is not a valid ${which} TLS protocol version`
    );
  return version;
}

export function versionFlags(range: TlsVersions): number {
  const min = Math.max(versionOf(range.minVersion ?? 'TLSv1.2', 'minimum'), V1_2);
  const max = versionOf(range.maxVersion ?? 'TLSv1.3', 'maximum');
  if (min > max) return NO_VERSION;
  return (max === V1_2 ? TLS_MAX_1_2 : 0) | (min === V1_3 ? TLS_MIN_1_3 : 0);
}

export const versionless = (flags: number): boolean => (flags & NO_VERSION) === NO_VERSION;

export function noVersion(): KernelError {
  return new KernelError('EPROTO', 'ERR_SSL_NO_PROTOCOLS_AVAILABLE: no protocols available');
}

export function clientVersions(range: TlsVersions): number {
  const flags = versionFlags(range);
  if (versionless(flags)) throw noVersion();
  return flags;
}

export function checkVersions(engine: TlsEngine, flags: number): void {
  if (flags !== 0 && !versionless(flags) && !engine.versionRange)
    throw new KernelError('ENOTSUP', 'the installed tls engine cannot limit the TLS version');
}
