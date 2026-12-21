import { test } from 'node:test';
import { measure, table } from './loop-checks-harness.mjs';

test('loop checks: python in the kernel', { timeout: 1_500_000 }, async (t) => {
  const out = table('python in the kernel', await measure('python', 5));
  console.log(out);
  t.diagnostic(out);
});
