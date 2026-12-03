import { storedSize } from './fs/limits.ts';

export const SUDO_VECTOR_MAX = 4096;
const SUDO_INPUT_BYTES = 1024 * 1024;

export function budgetAfterArgs(args: unknown): number | 'nul' | undefined {
  if (!Array.isArray(args)) return undefined;
  let remaining = args.length > SUDO_VECTOR_MAX ? -1 : SUDO_INPUT_BYTES;
  for (const word of args) {
    if (typeof word !== 'string') return undefined;
    if (word.includes('\0')) return 'nul';
    if (remaining >= 0)
      remaining = word.length + 1 > remaining ? -1 : remaining - storedSize(word) - 1;
  }
  return remaining;
}
