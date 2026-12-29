import { hunt } from './hunt.mjs';

hunt(
  'without the kernel, suspending',
  './hunt-pure.mjs',
  [
    ['async', '8'],
    ['asyncthrow', '8'],
    ['await', '8'],
    ['awaitthrow', '8'],
  ],
  0
);
