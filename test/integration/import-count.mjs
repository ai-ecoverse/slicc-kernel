import { leb, named, section } from './cf/message-wasm.mjs';

export const COMMAND = 'import-count';
export const DIR = `/node_modules/${COMMAND}`;
export const PACKAGE = JSON.stringify({
  name: COMMAND,
  slicc: { abi: 'wasi', commands: { [COMMAND]: { wasm: 'count.wasm' } } },
});
export const LIMIT_MS = 1000;
export const REFUSED = /imports count of 4294967295 exceeds/;

export const countWasm = () =>
  new Uint8Array([
    0x00,
    0x61,
    0x73,
    0x6d,
    1,
    0,
    0,
    0,
    ...section(1, [1, 0x60, 0, 0]),
    ...section(2, [
      ...leb(2 ** 32 - 1),
      ...named('wasi_snapshot_preview1'),
      ...named('fd_write'),
      0,
      0,
    ]),
    ...section(3, [1, 0]),
    ...section(7, [1, ...named('_start'), 0, 1]),
    ...section(10, [1, 2, 0, 0x0b]),
  ]);
