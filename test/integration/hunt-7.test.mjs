import { hunt } from './hunt.mjs';

hunt(
  'without the kernel, loaded',
  './hunt-pure.mjs',
  [
    ['async', '8'],
    ['await', '8'],
    ['sync', '8'],
  ],
  1
);
