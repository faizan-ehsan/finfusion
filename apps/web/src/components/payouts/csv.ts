/**
 * CSV parsing and column detection for the payout uploader.
 *
 * Kept out of `csv-uploader.tsx` on purpose. This is pure logic with real
 * failure modes — a mis-parsed quoted comma shifts every column after it — and
 * it should be testable without a DOM. The component file imports React and
 * `@/lib/cn`, so a spec that reached into it would need a renderer this app
 * cannot yet install (see `vitest.config.ts`). Logic that can be tested today
 * should not be locked inside a file that cannot be.
 */

export interface CsvMapping {
  recipient: number;
  amount: number;
  name: number | null;
}

/**
 * Header synonyms, in preference order.
 *
 * Exact matches are tried across every synonym before any partial match, so
 * a file with both `Account` and `Account Name` maps `Account` to the recipient
 * rather than whichever appears first.
 */
export const SYNONYMS = {
  recipient: [
    'account',
    'iban',
    'wallet',
    'recipient',
    'beneficiary',
    'acct',
    'number',
    'msisdn',
    'phone',
  ],
  amount: ['amount', 'salary', 'value', 'total', 'pay', 'net', 'gross'],
  name: ['name', 'employee', 'beneficiary name', 'title', 'staff'],
} as const;

/**
 * RFC 4180 CSV parse. Small, and correct about the parts that bite.
 *
 * Handles quoted commas, doubled-quote escapes, CRLF, newlines inside quoted
 * fields, and Excel's UTF-8 BOM. Does not trim: a padded account number is
 * broken data and should stay visibly broken rather than be quietly repaired
 * into something that fails later on the server.
 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;

  // Strip a UTF-8 BOM: Excel writes one, and it otherwise becomes part of the
  // first header — the string is then U+FEFF followed by "Account", which
  // compares unequal to "Account" while looking identical in every editor and
  // in the preview table. Auto-detection silently fails on every Excel export.
  const s = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
      continue;
    }
    if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      // Skip blank lines — a trailing newline is not a row of one empty cell.
      if (row.length > 1 || row[0].trim() !== '') rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.length > 1 || row[0].trim() !== '') rows.push(row);

  return rows;
}

/** Best-guess column index for a role, or null when nothing looks right. */
export function guessColumn(header: string[], keys: readonly string[]): number | null {
  const norm = header.map((h) => h.toLowerCase().trim());
  for (const key of keys) {
    const exact = norm.indexOf(key);
    if (exact !== -1) return exact;
  }
  for (const key of keys) {
    const partial = norm.findIndex((h) => h.includes(key));
    if (partial !== -1) return partial;
  }
  return null;
}

/** The three roles, guessed together. Never applied without the user seeing it. */
export function guessMapping(header: string[]): CsvMapping {
  return {
    recipient: guessColumn(header, SYNONYMS.recipient) ?? -1,
    amount: guessColumn(header, SYNONYMS.amount) ?? -1,
    name: guessColumn(header, SYNONYMS.name),
  };
}
