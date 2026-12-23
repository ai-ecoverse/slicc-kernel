export function signed64(low: number | bigint, high?: number): bigint {
  return high === undefined
    ? BigInt.asIntN(64, BigInt(low))
    : (BigInt(high) << 32n) | BigInt(Number(low) >>> 0);
}

export function pair64(words: readonly (number | bigint)[]): [bigint, bigint] {
  const [a, b, c, d] = words as [number, number, number, number];
  return words.length === 2 ? [signed64(a), signed64(b)] : [signed64(a, b), signed64(c, d)];
}
