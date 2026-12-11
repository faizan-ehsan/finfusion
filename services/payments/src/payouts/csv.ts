/**
 * CSV parsing and writing for payout batches (M04 §Security: "CSV
 * validated/sanitized").
 *
 * ## Why this is written rather than installed
 *
 * A payout CSV is a payroll file: names contain commas and apostrophes,
 * references contain quotes, and the file was probably exported by Excel on
 * Windows with a UTF-8 BOM and CRLF endings. A naive `split(',')` mis-parses
 * every one of those, and mis-parsing a payroll file means paying the wrong
 * amount to the wrong person — so the choice is a correct parser or a
 * dependency, not a quick one.
 *
 * The parser is RFC 4180 with the concessions real files require: a BOM, either
 * line ending, and a last line with no terminator. It is ~60 lines, it is
 * exercised directly by `__tests__/csv.spec.ts`, and it adds no supply-chain
 * surface to a service that moves money.
 *
 * ## Formula injection is an output problem, and it is real here
 *
 * The reconciliation report (screen 47) is a CSV a person downloads and opens in
 * Excel. A field beginning `=`, `+`, `-`, `@`, tab or CR is interpreted as a
 * formula, and `=cmd|'/c calc'!A1` in a recipient name is a working attack on
 * whoever opens the report — a person who never uploaded that row and has every
 * reason to trust the file, because it came from us.
 *
 * `writeCsv` therefore prefixes any such field with a single quote. That is the
 * only defence that survives a round trip through Excel; escaping the character
 * changes the data, and stripping it corrupts legitimate values like `-50`.
 */

/** A parsed row, plus the 1-based line number the user sees in their editor. */
export interface CsvRow {
  rowNumber: number;
  cells: string[];
}

export interface ParsedCsv {
  header: string[];
  rows: CsvRow[];
}

export class CsvParseError extends Error {}

/**
 * Parses CSV text into a header and numbered rows.
 *
 * Line numbers count the header as line 1, because that is what a spreadsheet
 * shows and the whole point of reporting them is that a person can go and look.
 */
export function parseCsv(text: string): ParsedCsv {
  // Excel writes a BOM. Left in place it becomes part of the first header name,
  // so `recipient` silently stops matching and every row fails to map.
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

  const records: string[][] = [];
  let cells: string[] = [];
  let field = '';
  let inQuotes = false;
  let sawAnyChar = false;

  for (let i = 0; i < src.length; i++) {
    const c = src[i];

    if (inQuotes) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += c;
      }
      continue;
    }

    if (c === '"') {
      inQuotes = true;
      sawAnyChar = true;
    } else if (c === ',') {
      cells.push(field);
      field = '';
      sawAnyChar = true;
    } else if (c === '\n' || c === '\r') {
      // Swallow the LF of a CRLF pair rather than emitting an empty record.
      if (c === '\r' && src[i + 1] === '\n') i++;
      cells.push(field);
      records.push(cells);
      cells = [];
      field = '';
      sawAnyChar = false;
    } else {
      field += c;
      sawAnyChar = true;
    }
  }

  if (inQuotes) {
    throw new CsvParseError('The file ends inside a quoted value — a quote is unclosed.');
  }
  // A trailing newline leaves nothing pending; anything else is a final row
  // without a terminator, which is legal and common.
  if (sawAnyChar || field.length > 0 || cells.length > 0) {
    cells.push(field);
    records.push(cells);
  }

  const nonEmpty = records.filter((r) => r.some((c) => c.trim() !== ''));
  if (!nonEmpty.length) throw new CsvParseError('The file is empty.');

  const [header, ...body] = nonEmpty;
  return {
    header: header.map((h) => h.trim().toLowerCase()),
    // `+ 2`: the header is line 1, so the first data row is line 2. Reporting
    // "row 1" for the first payment would send somebody to their header.
    rows: body.map((cells_, i) => ({ rowNumber: i + 2, cells: cells_ })),
  };
}

/** Characters Excel treats as the start of a formula. */
const FORMULA_START = /^[=+\-@\t\r]/;

/**
 * Escapes one field for output.
 *
 * Exported so the tests can state the rule directly rather than inferring it
 * from a whole file.
 */
export function escapeCsvField(value: string): string {
  // Neutralise the formula *before* quoting: a leading `'` inside quotes is
  // still a leading `'` to Excel, which is exactly the intent.
  const safe = FORMULA_START.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** Writes rows as CSV with CRLF endings, which is what Excel expects. */
export function writeCsv(header: readonly string[], rows: readonly (readonly string[])[]): string {
  const lines = [header.map(escapeCsvField).join(',')];
  for (const row of rows) lines.push(row.map(escapeCsvField).join(','));
  return `${lines.join('\r\n')}\r\n`;
}

/**
 * Makes an uploaded filename safe to echo back in a `Content-Disposition`.
 *
 * The uploader chooses this string. Left alone it can carry a newline and
 * inject a second header, or `../` and suggest a path. Only the stem is kept
 * and only from a conservative alphabet.
 */
export function safeFilename(name: string | null | undefined, fallback: string): string {
  if (!name) return fallback;
  const stem = name.replace(/\.[^.]*$/, '').replace(/[^A-Za-z0-9 _-]/g, '');
  const trimmed = stem.trim().slice(0, 60);
  return trimmed.length ? trimmed : fallback;
}
