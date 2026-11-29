import { readFile } from 'node:fs/promises';
import wabt from 'wabt';

export const PACKAGE = {
  name: 'frozenwaits',
  private: true,
  slicc: { abi: 'wasi', commands: { frozenwaits: { wasm: 'bin/frozenwaits.wasm' } } },
};

export const WAIT_MS = 250;

export const MODES = {
  none: 'n',
  sigwait: 's',
  poll: 'p',
  pipe: 'f',
  rearmed: 'r',
  trips: 'k',
};

export async function frozenwaitsWasm() {
  const text = await readFile(new URL('./frozenwaits.wat', import.meta.url), 'utf8');
  const tools = await wabt();
  return new Uint8Array(tools.parseWat('frozenwaits.wat', text, {}).toBinary({}).buffer);
}

export const files = async () => [
  ['/node_modules/frozenwaits/package.json', JSON.stringify(PACKAGE)],
  ['/node_modules/frozenwaits/bin/frozenwaits.wasm', await frozenwaitsWasm()],
];

export function measured(stamps) {
  const seen = {};
  for (const [at, text] of stamps) {
    for (const line of text.split(/\r?\n/)) {
      const fields = line.trim().split(' ');
      if (!['a', 'c', 'b', 'k'].includes(fields[0]) || seen[fields[0]]) continue;
      seen[fields[0]] = { at, numbers: fields.slice(1).map(Number) };
    }
  }
  if (!seen.a || !seen.c || !seen.b) return undefined;
  const [compute, op, errno, extra] = seen.b.numbers;
  return {
    computeGap: seen.c.at - seen.a.at,
    waitGap: seen.b.at - seen.c.at,
    ownFirst: seen.c.numbers[0],
    ownCompute: compute,
    ownOp: op,
    errno,
    extra,
    ...(seen.k ? { trips: seen.k.numbers } : {}),
    stampC: seen.c.at,
  };
}
