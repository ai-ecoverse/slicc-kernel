export function maySuspend(_value: unknown): boolean {
  return true;
}

export function reentered<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  return fn;
}
