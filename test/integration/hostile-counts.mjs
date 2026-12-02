import { leb, messageWasm, named, section } from './cf/message-wasm.mjs';

export const LIMIT_MS = 1000;
export const REFUSED = /imports count of 4294967295 exceeds/;
export const MESSAGE = 'dylink.0 ignored\n';
export const UNPOLLUTED = 'no prototype written\n';
export const ENOSYS = 52;

const HEADER = [0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0];
const WASI = 'wasi_snapshot_preview1';
const encoder = new TextEncoder();
const entries = (imports) => [
  ...leb(imports.length),
  ...imports.flatMap(([module, field, desc]) => [...named(module), ...named(field), ...desc]),
];

function printing(message, { types = [], imports = [] } = {}) {
  const text = [...encoder.encode(message)];
  const segment = [32, 0, 0, 0, text.length, 0, 0, 0, ...new Array(24).fill(0), ...text];
  const signatures = [[0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f], [0x60, 0, 0], ...types];
  const all = [[WASI, 'fd_write', [0, 0]], ...imports];
  return new Uint8Array([
    ...HEADER,
    ...section(1, [...leb(signatures.length), ...signatures.flat()]),
    ...section(2, entries(all)),
    ...section(3, [1, 1]),
    ...section(5, [1, 0, 1]),
    ...section(7, [2, ...named('memory'), 2, 0, ...named('_start'), 0, ...leb(all.length)]),
    ...section(10, [1, 13, 0, 0x41, 1, 0x41, 0, 0x41, 1, 0x41, 16, 0x10, 0, 0x1a, 0x0b]),
    ...section(11, [1, 0, 0x41, 0, 0x0b, ...leb(segment.length), ...segment]),
  ]);
}

const program = (command, wasm) => ({
  command,
  dir: `/node_modules/${command}`,
  manifest: JSON.stringify({
    name: command,
    slicc: { abi: 'wasi', commands: { [command]: { wasm: 'count.wasm' } } },
  }),
  wasm,
});

export const IMPORT_COUNT = program(
  'import-count',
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
  ])
);

const NEEDED = 2;

export const DYLINK_COUNT = program(
  'dylink-count',
  new Uint8Array([
    ...messageWasm(MESSAGE).head,
    ...section(0, [...named('dylink.0'), ...section(NEEDED, leb(2 ** 32 - 1))]),
  ])
);

const RETURNS_I32 = [0x60, 0, 1, 0x7f];

export const PROTOTYPE_NAMES = program(
  'prototype-names',
  printing(UNPOLLUTED, {
    types: [RETURNS_I32],
    imports: [
      ['__proto__', 'polluted', [0, 2]],
      ['constructor', 'polluted', [0, 2]],
    ],
  })
);

const REC = 0x4e;

export const REC_GROUP = program(
  'rec-group',
  printing('a foreign pair answered\n', {
    types: [[REC, 1, 0x60, 0, 2, 0x7f, 0x7f]],
    imports: [['x', 'pair', [0, 2]]],
  })
);

export const INHERITED_NAME = program(
  'inherited-name',
  new Uint8Array([
    ...HEADER,
    ...section(1, [3, ...RETURNS_I32, 0x60, 1, 0x7f, 0, 0x60, 0, 0]),
    ...section(
      2,
      entries([
        ['x', 'toString', [0, 0]],
        [WASI, 'proc_exit', [0, 1]],
      ])
    ),
    ...section(3, [1, 2]),
    ...section(5, [1, 0, 1]),
    ...section(7, [2, ...named('memory'), 2, 0, ...named('_start'), 0, 2]),
    ...section(10, [1, 6, 0, 0x10, 0, 0x10, 1, 0x0b]),
  ])
);
