import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { boot, emit, i32, ROUTES, runGuest, wasmZip } from './zip-glue-guest.mjs';

process.env.TZ = 'Europe/Berlin';

const TM = 256;
const RESULT = 512;
const IMPORTS = '(import "env" "_mktime_js" (func $mktime (param i32) (result i64)))';

let install;

before(async () => {
  install = await wasmZip();
});

const field = (n) => `(i32.load ${i32(TM + n * 4)})`;
const mktime = (fields) => `
  ${fields.map((value, n) => `(i32.store ${i32(TM + n * 4)} ${i32(value)})`).join('\n')}
  (i64.store ${i32(RESULT)} (call $mktime ${i32(TM)}))
  ${emit(`(i32.load ${i32(RESULT)})`)}
  ${emit(`(i32.load ${i32(RESULT + 4)})`)}
  ${fields.map((_, n) => emit(field(n))).join('\n')}`;

const tm = (year, month, day, hour, isdst, weekDay = 77, yearDay = 77, second = 0) => [
  second,
  0,
  hour,
  day,
  month - 1,
  year - 1900,
  weekDay,
  yearDay,
  isdst,
];

const REFUSED = [
  ['a year without a date, daylight saving unknown', tm(300000, 1, 1, 0, -1)],
  ['a year without a date, standard time', tm(300000, 1, 1, 0, 0)],
  ['a year without a date, daylight saving', tm(-300000, 7, 1, 0, 1)],
  [
    'a date that only its daylight-saving correction moves past the last one',
    tm(275760, 9, 13, 2, 0),
  ],
];

const KEPT = [
  ['the last date', tm(275760, 9, 13, 2, 1), 8640000000000, tm(275760, 9, 13, 2, 1, 6, 256)],
  [
    'the last date, guessed',
    tm(275760, 9, 13, 2, -1),
    8640000000000,
    tm(275760, 9, 13, 2, 1, 6, 256),
  ],
  ['a corrected date', tm(2001, 7, 1, 2, 0), 993949200, tm(2001, 7, 1, 3, 0, 0, 181)],
  ['seconds past the minute', tm(2001, 1, 1, 1, -1, 77, 77, -1), 978307199, null],
];

async function convert(t, options, cases) {
  const kernel = await boot(t, options, install);
  const body = cases.map(([, fields]) => mktime(fields)).join('\n');
  const out = await runGuest(kernel, { imports: IMPORTS, body });
  return cases.map(([name], i) => {
    const [low, high, ...fields] = out.slice(i * 11, i * 11 + 11);
    return [name, high * 2 ** 32 + (low >>> 0), fields];
  });
}

for (const { where, options, skip, timeout } of ROUTES) {
  test(`mktime ${where} fails for a date JavaScript cannot represent and leaves the fields alone (#2893)`, {
    skip,
    timeout,
  }, async (t) => {
    assert.deepEqual(
      await convert(t, options, REFUSED),
      REFUSED.map(([name, fields]) => [name, -1, fields])
    );
  });

  test(`mktime ${where} still fills in the dates it can represent (#2893)`, {
    skip,
    timeout,
  }, async (t) => {
    const minuteBefore = [59, 59, 0, 1, 0, 101, 1, 0, 0];
    assert.deepEqual(
      await convert(t, options, KEPT),
      KEPT.map(([name, , time, fields]) => [name, time, fields ?? minuteBefore])
    );
  });
}
