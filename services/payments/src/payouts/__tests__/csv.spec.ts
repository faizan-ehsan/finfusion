import { describe, expect, it } from 'vitest';
import { CsvParseError, escapeCsvField, parseCsv, safeFilename, writeCsv } from '../csv.js';

/**
 * The parser decides who gets paid what.
 *
 * Every case here is one a real payroll file produces — a name with a comma, a
 * reference with a quote, a file exported from Excel on Windows — and each one
 * mis-parses into a *different amount for a different person* under a naive
 * `split(',')`. That is why this is tested as arithmetic rather than as string
 * handling.
 */

describe('parsing', () => {
  it('reads a plain file', () => {
    const { header, rows } = parseCsv('recipient,amount\n@ayesha,10.00\n@bilal,20.00\n');
    expect(header).toEqual(['recipient', 'amount']);
    expect(rows).toHaveLength(2);
    expect(rows[0].cells).toEqual(['@ayesha', '10.00']);
  });

  it('numbers rows the way a spreadsheet does', () => {
    // The header is line 1. Reporting the first payment as "row 1" sends
    // somebody to their header when they go looking for the error.
    const { rows } = parseCsv('recipient,amount\n@ayesha,10.00\n@bilal,20.00\n');
    expect(rows.map((r) => r.rowNumber)).toEqual([2, 3]);
  });

  it('keeps a comma inside a quoted name', () => {
    // The case that makes this a parser rather than a split: without quote
    // handling, "Khan, Ayesha" becomes two cells and the amount shifts into the
    // name column — every subsequent field is wrong by one.
    const { rows } = parseCsv('name,recipient,amount\n"Khan, Ayesha",@ayesha,10.00\n');
    expect(rows[0].cells).toEqual(['Khan, Ayesha', '@ayesha', '10.00']);
  });

  it('unescapes a doubled quote', () => {
    const { rows } = parseCsv('reference,amount\n"She said ""thanks""",10.00\n');
    expect(rows[0].cells[0]).toBe('She said "thanks"');
  });

  it('keeps a newline inside a quoted field', () => {
    const { rows } = parseCsv('reference,amount\n"line one\nline two",10.00\n');
    expect(rows).toHaveLength(1);
    expect(rows[0].cells[0]).toBe('line one\nline two');
  });

  it('reads a file Excel wrote — BOM and CRLF', () => {
    const { header, rows } = parseCsv('﻿recipient,amount\r\n@ayesha,10.00\r\n');
  // eslint-disable-next-line no-irregular-whitespace -- the BOM bytes below are the subject of the test, not stray whitespace.
    // Without stripping the BOM the first header becomes "﻿recipient",
    // stops matching `recipient`, and every row fails to map.
    expect(header).toEqual(['recipient', 'amount']);
    expect(rows[0].cells).toEqual(['@ayesha', '10.00']);
  });

  it('reads a last line with no terminator', () => {
    const { rows } = parseCsv('recipient,amount\n@ayesha,10.00');
    expect(rows).toHaveLength(1);
    expect(rows[0].cells[1]).toBe('10.00');
  });

  it('does not invent a row from a trailing newline', () => {
    // A blank final row would become an item with an empty recipient and fail
    // validation, so the uploader would be told their correct file has an error.
    const { rows } = parseCsv('recipient,amount\n@ayesha,10.00\n\n');
    expect(rows).toHaveLength(1);
  });

  it('lowercases and trims headers, so " Amount " matches', () => {
    const { header } = parseCsv(' Recipient , Amount \n@a,1.00\n');
    expect(header).toEqual(['recipient', 'amount']);
  });

  it('refuses a file that ends inside a quote', () => {
    // Truncated upload or a stray quote. Guessing at the intent of a half-read
    // payroll file is worse than refusing it.
    expect(() => parseCsv('recipient,amount\n"@ayesha,10.00\n')).toThrow(CsvParseError);
  });

  it('refuses an empty file', () => {
    expect(() => parseCsv('')).toThrow(CsvParseError);
    expect(() => parseCsv('\n\n')).toThrow(CsvParseError);
  });
});

describe('writing — formula injection', () => {
  /*
   * The reconciliation report is a CSV a person downloads and opens in Excel.
   * A field starting with `=`, `+`, `-`, `@`, tab or CR is executed as a
   * formula, so a recipient name uploaded by one party becomes code run by
   * whoever opens the report — someone with every reason to trust a file that
   * came from us.
   */
  it.each(['=1+1', '+1', '-1', '@SUM(A1)', '\tx', '\rx'])('neutralises %j', (evil) => {
    const out = escapeCsvField(evil);
    expect(out.replace(/^"/, '').startsWith("'")).toBe(true);
  });

  it('neutralises the classic command payload', () => {
    const out = writeCsv(['name'], [["=cmd|'/c calc'!A1"]]);
    expect(out).not.toMatch(/(^|,|")=cmd/);
    expect(out).toContain("'=cmd");
  });

  it('leaves ordinary values alone', () => {
    // The complement: a defence that mangles `10.00` or `Ayesha Khan` would be
    // paid for in support tickets.
    expect(escapeCsvField('10.00')).toBe('10.00');
    expect(escapeCsvField('Ayesha Khan')).toBe('Ayesha Khan');
    expect(escapeCsvField('@ayesha')).toBe("'@ayesha");
  });

  it('quotes fields containing commas, quotes or newlines', () => {
    expect(escapeCsvField('Khan, Ayesha')).toBe('"Khan, Ayesha"');
    expect(escapeCsvField('say "hi"')).toBe('"say ""hi"""');
    expect(escapeCsvField('a\nb')).toBe('"a\nb"');
  });

  it('round-trips through the parser', () => {
    // The strongest statement available: whatever escaping does, reading it back
    // returns the original. A defence that changed the data would fail here.
    const rows = [
      ['Khan, Ayesha', '=1+1', 'say "hi"'],
      ['plain', '-50', 'a\nb'],
    ];
    const text = writeCsv(['a', 'b', 'c'], rows);
    const back = parseCsv(text).rows.map((r) => r.cells);
    // The formula guard is deliberately visible in the data — that is the point.
    expect(back[0]).toEqual(['Khan, Ayesha', "'=1+1", 'say "hi"']);
    expect(back[1]).toEqual(['plain', "'-50", 'a\nb']);
  });

  it('ends lines the way Excel expects', () => {
    expect(writeCsv(['a'], [['1']])).toBe('a\r\n1\r\n');
  });
});

describe('filenames', () => {
  it('keeps a reasonable name', () => {
    expect(safeFilename('March payroll.csv', 'batch')).toBe('March payroll');
  });

  it('lets no path character survive', () => {
    /*
     * Asserted as a property rather than an exact string, because the exact
     * string is an accident of the order the two replacements run in.
     *
     * `../../etc/passwd` loses `./etc/passwd` to the extension strip and then
     * everything else to the alphabet filter, so it reduces to nothing and
     * takes the fallback. That is a safe outcome but not an interesting one to
     * pin — the guarantee worth stating is that nothing resembling a path can
     * come out, whatever goes in.
     */
    for (const evil of ['../../etc/passwd', 'C:\\Windows\\system32', '/dev/null', '..\\..\\x']) {
      const out = safeFilename(evil, 'batch');
      expect(out, evil).not.toMatch(/[/\\.:]/);
      expect(out.length, evil).toBeGreaterThan(0);
    }
  });

  it('keeps the usable part of a name that has one', () => {
    expect(safeFilename('payroll/march.csv', 'batch')).toBe('payrollmarch');
  });

  it('strips a header injection attempt', () => {
    // The name is echoed into Content-Disposition; a newline there starts a
    // second header.
    const out = safeFilename('report\r\nSet-Cookie: a=b', 'batch');
    expect(out).not.toMatch(/[\r\n:]/);
  });

  it('falls back when nothing usable survives', () => {
    expect(safeFilename('***.csv', 'batch')).toBe('batch');
    expect(safeFilename(null, 'batch')).toBe('batch');
    expect(safeFilename(undefined, 'batch')).toBe('batch');
  });
});