import { test } from 'node:test';
import { measure, table } from './loop-checks-harness.mjs';

test('loop checks: bash in the kernel', { timeout: 1_500_000 }, async (t) => {
  const out = table('bash in the kernel', await measure('bash', 3));
  console.log(out);
  t.diagnostic(out);
});
