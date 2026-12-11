import { describe, expect, it } from 'vitest';
import { guessMapping, parseCsv } from '../csv';

/**
 * The CSV parser, and the ways a naive one pays the wrong people.
 *
 * This preview parser is not a trust boundary — the payouts service re-parses
 * and re-validates every row from the uploaded bytes, and that is what decides
 * who gets paid. But the mapping step *is* driven by this output: if the parser
 * shifts a column, the operator is shown a preview in which the amount column
 * looks correct and then maps the wrong header. The file that gets uploaded is
 * right and the instructions attached to it are wrong.
 *
 * So the cases below are the ones where `split(',')` silently produces
 * plausible-looking nonsense rather than an obvious error.
 */

describe('parseCsv', () => {
  it('reads a plain file', () => {
    expect(parseCsv('a,b\n1,2')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
  });

  it('keeps a quoted comma inside its field', () => {
    /*
     * The one that matters. `Khan, Ali` is an ordinary Pakistani name written
     * surname-first, and a `split(',')` turns this three-column row into four —
     * shifting the amount into the name column and the account into the amount
     * column. Every row after it in the file looks fine, which is why this is
     * caught by a test rather than by an operator reading the preview.
     */
    expect(parseCsv('name,account,amount\n"Khan, Ali",PK123,5000')).toEqual([
      ['name', 'account', 'amount'],
      ['Khan, Ali', 'PK123', '5000'],
    ]);
  });

  it('unescapes a doubled quote', () => {
    expect(parseCsv('name\n"She said ""hi"""')).toEqual([['name'], ['She said "hi"']]);
  });

  it('handles CRLF, which is what Excel writes', () => {
    expect(parseCsv('a,b\r\n1,2\r\n3,4')).toEqual([
      ['a', 'b'],
      ['1', '2'],
      ['3', '4'],
    ]);
  });

  it('handles a newline inside a quoted field', () => {
    // A multi-line address in one cell. Splitting on \n first would turn one
    // row into two, and the second would be a ragged row the uploader rejects —
    // sending the operator hunting for a "stray comma" that does not exist.
    expect(parseCsv('name,address\nAli,"12 Mall Rd\nLahore"')).toEqual([
      ['name', 'address'],
      ['Ali', '12 Mall Rd\nLahore'],
    ]);
  });

  it('strips the UTF-8 BOM Excel prepends', () => {
    /*
     * Written as `\uFEFF` rather than pasted literally. A real BOM in source is
     * invisible — a reader cannot tell this test from one that passes trivially,
     * and `no-irregular-whitespace` rejects it besides.
     *
     * Without the strip the first header is U+FEFF + "Account", which matches no
     * synonym, so auto-detection silently fails on every file Excel exports.
     */
    const [header] = parseCsv('\uFEFFAccount,Amount\nPK1,10');
    expect(header[0]).toBe('Account');
  });

  it('ignores a trailing newline rather than inventing an empty row', () => {
    // A file ending in \n is normal. Counting its phantom row would report
    // "1,001 rows" for a 1,000-row payroll and fail the ragged-row check on a
    // row that is not there.
    expect(parseCsv('a,b\n1,2\n')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
  });

  it('skips a blank line in the middle of the file', () => {
    /*
     * Added because mutation testing found the trailing-newline case above is
     * handled by the *final* guard, leaving the in-loop one — the only thing
     * covering mid-file blanks — untested.
     *
     * It matters because the two failures look nothing alike. A blank row
     * survives as `['']`, which is one column against a three-column header, so
     * the uploader rejects the entire file with "Row 3 has 1 columns … check for
     * a stray comma" — sending the operator to hunt for a comma in a line that
     * is empty. Exported ledgers put blank lines between sections routinely.
     */
    expect(parseCsv('a,b\n1,2\n\n3,4')).toEqual([
      ['a', 'b'],
      ['1', '2'],
      ['3', '4'],
    ]);
  });

  it('keeps empty fields, because a blank name is not a missing column', () => {
    expect(parseCsv('name,account,amount\n,PK1,10')).toEqual([
      ['name', 'account', 'amount'],
      ['', 'PK1', '10'],
    ]);
  });

  it('does not trim, so a padded account number stays wrong and visible', () => {
    /*
     * Deliberate. ` PK123 ` with spaces is a broken account number, and the
     * server will reject it with a per-row error naming the row. Trimming here
     * would make the preview look clean and move the surprise to the upload,
     * where it is attributed to the service rather than the file.
     */
    expect(parseCsv('account\n PK123 ')).toEqual([['account'], [' PK123 ']]);
  });
});

describe('guessMapping', () => {
  it('reads an ordinary payroll header', () => {
    expect(guessMapping(['Employee Name', 'Account Number', 'Amount'])).toEqual({
      name: 0,
      recipient: 1,
      amount: 2,
    });
  });

  it('prefers an exact match over an earlier partial one', () => {
    /*
     * `Account Name` contains "account" and comes first. A first-match-wins
     * scan maps the recipient to the person's name — so the preview shows
     * "Ali Khan" in the recipient column, which looks correct to an operator
     * skimming it, and every row fails validation on upload.
     */
    expect(guessMapping(['Account Name', 'Account', 'Amount']).recipient).toBe(1);
  });

  it('is case- and space-insensitive, because headers are typed by humans', () => {
    expect(guessMapping(['  IBAN  ', 'SALARY'])).toMatchObject({ recipient: 0, amount: 1 });
  });

  it('reports -1 rather than guessing when nothing matches', () => {
    // The uploader keeps its submit button disabled on -1. Falling back to
    // column 0 would produce a confident, wrong, pre-filled mapping — which is
    // the one outcome worse than asking.
    expect(guessMapping(['col1', 'col2'])).toEqual({ recipient: -1, amount: -1, name: null });
  });

  it('leaves the optional name null when the file has no name column', () => {
    expect(guessMapping(['IBAN', 'Amount']).name).toBeNull();
  });
});
