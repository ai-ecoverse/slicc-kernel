import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

test('a short row', () => {});
test('a slow row with a short one inside', async (t) => {
  await t.test('the short one', () => {});
  await sleep(3000);
});
await sleep(4000);
test('a slow row that starts after a pause', async (t) => {
  await t.test('its short one', () => {});
  await sleep(3000);
});
