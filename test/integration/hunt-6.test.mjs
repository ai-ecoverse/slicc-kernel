import { hunt } from './hunt.mjs';

hunt(
  'without the kernel, returning at once',
  './hunt-pure.mjs',
  [
    ['sync', '8'],
    ['throw', '8'],
    ['plain', '8'],
  ],
  0
);
