let boot: number | undefined;

export function bootTime(): number {
  boot ??= Date.now();
  return boot;
}

export function useBootTime(ms: unknown): void {
  if (typeof ms === 'number') boot = ms;
}
