export function signed64(low: number | bigint, high?: number): bigint {
  return high === undefined
    ? BigInt.asIntN(64, BigInt(low))
    : (BigInt(high) << 32n) | BigInt(Number(low) >>> 0);
}
