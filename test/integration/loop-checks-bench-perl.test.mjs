import { test } from 'node:test';
import { measure, table } from './loop-checks-harness.mjs';

test('loop checks: perl in the kernel', { timeout: 1_500_000 }, async (t) => {
  const out = table('perl in the kernel', await measure('perl', 5));
  console.log(out);
  t.diagnostic(out);
});
