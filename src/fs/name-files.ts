import { encodeName } from './name-bytes.ts';
import type { KernelFs, NewOwner } from './types.ts';

export function writeNames(
  fs: KernelFs,
  path: string,
  text: string,
  owner?: NewOwner
): Promise<void> {
  return fs.writeFile(path, encodeName(text), owner);
}
