export type Dmi = Readonly<Record<string, string>>;

export const DMI_FIELDS: readonly string[] = [
  'bios_vendor',
  'bios_version',
  'bios_date',
  'bios_release',
  'ec_firmware_release',
  'sys_vendor',
  'product_name',
  'product_version',
  'product_sku',
  'product_family',
  'board_vendor',
  'board_name',
  'board_version',
  'board_asset_tag',
  'chassis_vendor',
  'chassis_type',
  'chassis_version',
  'chassis_asset_tag',
];

const FIELDS: ReadonlySet<string> = new Set(DMI_FIELDS);
const STRING_MAX = 255;
const NONE: Dmi = Object.freeze({});
let given: Dmi = NONE;

function printable(value: unknown): value is string {
  return typeof value === 'string' && value.length <= STRING_MAX && !/[\0-\x1f\x7f]/.test(value);
}

export function dmiOf(value: unknown): Dmi {
  if (value === undefined) return NONE;
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new TypeError('dmi must be an object of DMI fields');
  const out: Record<string, string> = {};
  for (const [key, text] of Object.entries(value)) {
    if (text === undefined) continue;
    if (!FIELDS.has(key)) throw new TypeError(`not a DMI field: ${key}`);
    if (!printable(text))
      throw new TypeError(
        `dmi.${key} must be a printable string of at most ${STRING_MAX} characters`
      );
    out[key] = text;
  }
  return Object.freeze(out);
}

export function dmiOption(value: unknown): { dmi?: Dmi } {
  return value === undefined ? {} : { dmi: dmiOf(value) };
}

export function dmiInfo(): Dmi {
  return given;
}

export function useDmi(value: unknown): void {
  try {
    given = dmiOf(value);
  } catch {
    given = NONE;
  }
}
