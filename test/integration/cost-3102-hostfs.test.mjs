import { test } from 'node:test';
import { measure } from './cost-3102.mjs';

test('what cp -r into a hostfs mount costs', { timeout: 1_500_000 }, (t) => measure(t, 'hostfs'));
