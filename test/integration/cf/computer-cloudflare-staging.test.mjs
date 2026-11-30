import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stagingAccess } from '../../../tools/staging-key.mjs';

const NAME = 'the Computer example on the staging Worker';
const access = await stagingAccess(process.env);

if (access?.key) {
  process.env.SLICC_CF_COMPUTER_URL = access.origin;
  await import('./computer-cloudflare-example.test.mjs');
  await import('./computer-cloudflare-ports.test.mjs');
} else if (access?.fail) {
  test(NAME, () => assert.fail(access.fail));
} else {
  test(NAME, {
    skip:
      access?.skip ??
      'no STAGING_URL: the pull request pipeline deploys one with tools/cf-staging.mjs',
  });
}
