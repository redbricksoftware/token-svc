/**
 * CSV-escape a single value: wrap in quotes if it contains comma/quote/newline;
 * double internal quotes. `null` and `undefined` map to empty string.
 *
 * Shared by every CSV-streaming service (billing-export's CsvStreamService,
 * usage's UsageCsvStreamService) so the OWASP formula-injection neutralization
 * below lives in exactly one place.
 */
export function csvEscape(v: unknown): string {
  if (v == null) return '';
  let s: string;
  if (typeof v === 'string') {
    s = v;
  } else if (typeof v === 'object') {
    // Objects/arrays JSON-encode rather than serialise as `[object Object]`.
    s = JSON.stringify(v);
  } else {
    // After the string + object branches, v is number | bigint | boolean |
    // symbol | function — all have their own toString. The lint rule pair
    // (no-base-to-string + no-unnecessary-type-assertion) cannot agree on a
    // cast that proves this, so the safe primitive coercion is suppressed.
    // eslint-disable-next-line @typescript-eslint/no-base-to-string
    s = String(v);
  }
  // OWASP CSV-injection neutralization: a leading =, +, -, @, tab, or CR makes
  // a spreadsheet treat the cell as a formula. Prefix a single quote so the
  // value is rendered as literal text. Must run BEFORE quoting so the quote
  // detection below also sees the prepended apostrophe.
  if (s.length > 0 && /^[=+\-@\t\r]/.test(s)) {
    s = `'${s}`;
  }
  if (/[",\n\r]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}
