import { test } from 'node:test';
import { Worker } from 'node:worker_threads';

test('the last row of a file whose worker stays', () => {
  const worker = new Worker('(function spins() { for (;;); })()', { eval: true });
  worker.on('message', () => {});
});
