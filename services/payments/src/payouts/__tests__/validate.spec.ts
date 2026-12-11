import { describe, expect, it } from 'vitest';
import {
  classifyRecipient,
  PayoutFileError,
  validateCsv,
  validateRows,
} from '../validate.js';
import { MAX_PAYOUT_ROWS } from '../payouts.dto.js';

/**
 * Validation is where a payroll file stops being text and starts being money.
 *
 * Every rejection here has to carry a row number and a sentence the uploader can
 * act on, because their only remedy is opening their own file and fixing the
 * line. A 422 that says "invalid batch" makes a 10,000-row file unusable.
 */

const rows = (
  ...specs: Array<[recipient: string, amount: string, name?: string]>
): Array<{ rowNumber: number; recipient: string; amount: string; name?: string }> =>
  specs.map(([recipient, amount, name], i) => ({
    rowNumber: i + 2,
    recipient,
    amount,
    ...(name === undefined ? {} : { name }),
  }));

const IBAN_A = 'PK36SCBL0000001123456702';
const IBAN_B = 'GB33BUKB20201555555555';

describe('classifying a recipient', () => {
  it('reads a valid IBAN as a bank destination', () => {
    expect(classifyRecipient(IBAN_A)?.destination).toBe('bank');
    expect(classifyRecipient(IBAN_B)?.destination).toBe('bank');
  });

  it('ignores the spaces people paste IBANs with', () => {
    const spaced = 'PK36 SCBL 0000 0011 2345 6702';
    expect(classifyRecipient(spaced)?.destination).toBe('bank');
    // And normalises, so the spaced and unspaced forms are one destination
    // rather than two — which is what makes the duplicate check work.
    expect(classifyRecipient(spaced)?.lookupKey).toBe(classifyRecipient(IBAN_A)?.lookupKey);
  });

  it('reads anything else as a wallet handle', () => {
    for (const handle of ['@ayesha', 'ayesha@example.com', '03001234567']) {
      expect(classifyRecipient(handle)?.destination, handle).toBe('wallet');
    }
  });

  it('reads an IBAN-shaped string that fails its checksum as a handle, not a bank', () => {
    // Deliberate. Refusing it here would mean this file holds a second opinion
    // about what a handle looks like; letting resolution refuse it keeps one.
    const bad = 'PK00SCBL0000001123456702';
    expect(classifyRecipient(bad)?.destination).toBe('wallet');
  });

  it('has nothing to say about an empty cell', () => {
    expect(classifyRecipient('')).toBeNull();
    expect(classifyRecipient('   ')).toBeNull();
  });
});

describe('validating rows', () => {
  it('accepts a clean file and totals it in minor units', () => {
    const r = validateRows(rows(['@ayesha', '10.00'], ['@bilal', '2.50']), 2);
    expect(r.rejected).toEqual([]);
    expect(r.accepted).toHaveLength(2);
    expect(r.totalMinor).toBe(1_250n);
  });

  it('points a rejection at the row the uploader can see', () => {
    const r = validateRows(rows(['@ayesha', '10.00'], ['@bilal', 'ten pounds']), 2);
    expect(r.accepted).toHaveLength(1);
    expect(r.rejected).toHaveLength(1);
    // Row 3: header is 1, first payment is 2.
    expect(r.rejected[0].rowNumber).toBe(3);
    expect(r.rejected[0].field).toBe('amount');
    expect(r.rejected[0].value).toBe('ten pounds');
  });

  it('keeps the good rows when some are bad', () => {
    // Partial acceptance is the whole point: a 10,000-row file with three typos
    // should not have to be re-uploaded in full.
    const r = validateRows(rows(['@a', '1.00'], ['', '1.00'], ['@c', '1.00']), 2);
    expect(r.accepted.map((a) => a.rowNumber)).toEqual([2, 4]);
    expect(r.rejected.map((x) => x.rowNumber)).toEqual([3]);
    expect(r.totalMinor).toBe(200n);
  });

  it.each([
    ['0.00', 'zero'],
    ['-5.00', 'negative'],
    ['1.001', 'too many decimals for USD'],
    ['1,000.00', 'thousands separator'],
    ['$10.00', 'currency symbol'],
    ['', 'empty'],
    ['1e3', 'scientific notation'],
  ])('rejects %j (%s)', (amount) => {
    const r = validateRows(rows(['@ayesha', amount]), 2);
    expect(r.accepted).toHaveLength(0);
    expect(r.rejected[0].field).toBe('amount');
    expect(r.rejected[0].error.length).toBeGreaterThan(10);
  });

  it('accepts the decimals an asset actually has', () => {
    // JPY has none, KWD has three. A validator hard-coded to two would refuse
    // correct files in both directions.
    expect(validateRows(rows(['@a', '100']), 0).accepted[0].amountMinor).toBe(100n);
    expect(validateRows(rows(['@a', '1.234']), 3).accepted[0].amountMinor).toBe(1_234n);
    expect(validateRows(rows(['@a', '1.5']), 0).rejected).toHaveLength(1);
  });

  it('refuses the same destination twice and names the other row', () => {
    /*
     * A judgement call, and the asymmetry is the reason: paying twice is
     * expensive, slow to unwind and usually discovered by the recipient, while
     * refusing a deliberate double payment costs one edit and a re-upload.
     */
    const r = validateRows(rows(['@ayesha', '10.00'], ['@bilal', '5.00'], ['@ayesha', '10.00']), 2);
    expect(r.accepted).toHaveLength(2);
    expect(r.rejected).toHaveLength(1);
    expect(r.rejected[0].rowNumber).toBe(4);
    expect(r.rejected[0].error).toContain('row 2');
  });

  it('catches a duplicate written a different way', () => {
    // The same IBAN with and without spaces, and the same tag in a different
    // case, are one destination. A duplicate check that missed these would only
    // catch the copy-paste it was least needed for.
    const spaced = 'PK36 SCBL 0000 0011 2345 6702';
    expect(validateRows(rows([IBAN_A, '10.00'], [spaced, '10.00']), 2).rejected).toHaveLength(1);
    expect(validateRows(rows(['@Ayesha', '1.00'], ['@ayesha', '1.00']), 2).rejected).toHaveLength(1);
  });

  it('does not count a rejected row in the total', () => {
    // The total is what the batch will try to pay. Including refused rows would
    // put a number in front of somebody that no run can ever reach.
    const r = validateRows(rows(['@a', '10.00'], ['@b', 'nope']), 2);
    expect(r.totalMinor).toBe(1_000n);
  });

  it('refuses a file over the cap, and says how far over', () => {
    const tooMany = Array.from({ length: MAX_PAYOUT_ROWS + 1 }, (_, i) => ({
      rowNumber: i + 2,
      recipient: `@u${i}`,
      amount: '1.00',
    }));
    expect(() => validateRows(tooMany, 2)).toThrow(PayoutFileError);
    try {
      validateRows(tooMany, 2);
    } catch (e) {
      expect((e as Error).message).toContain('10,001');
    }
  });

  it('accepts a file exactly at the cap', () => {
    // The boundary, because an off-by-one here refuses a legitimate maximum file.
    const exactly = Array.from({ length: MAX_PAYOUT_ROWS }, (_, i) => ({
      rowNumber: i + 2,
      recipient: `@u${i}`,
      amount: '1.00',
    }));
    expect(validateRows(exactly, 2).accepted).toHaveLength(MAX_PAYOUT_ROWS);
  });

  it('trims the fields it keeps', () => {
    const r = validateRows(rows([' @ayesha ', ' 10.00 ', ' Ayesha Khan ']), 2);
    expect(r.accepted[0].recipientRef).toBe('@ayesha');
    expect(r.accepted[0].name).toBe('Ayesha Khan');
    expect(r.accepted[0].amountMinor).toBe(1_000n);
  });
});

describe('validating a CSV', () => {
  it('reads a default-shaped file', () => {
    const r = validateCsv('recipient,amount,name\n@ayesha,10.00,Ayesha\n', 2);
    expect(r.accepted).toHaveLength(1);
    expect(r.accepted[0].name).toBe('Ayesha');
  });

  it('honours a column mapping, so a payroll export need not be rewritten', () => {
    const csv = 'employee,iban,net pay\nAyesha,' + IBAN_A + ',1250.00\n';
    const r = validateCsv(csv, 2, { recipient: 'iban', amount: 'net pay', name: 'employee' });
    expect(r.rejected).toEqual([]);
    expect(r.accepted[0].destination).toBe('bank');
    expect(r.accepted[0].name).toBe('Ayesha');
    expect(r.accepted[0].amountMinor).toBe(125_000n);
  });

  it('names the columns it wanted and the ones it found', () => {
    // "Invalid file" is useless to somebody looking at thirty columns.
    try {
      validateCsv('who,howmuch\n@a,1.00\n', 2);
      throw new Error('should have thrown');
    } catch (e) {
      const msg = (e as Error).message;
      expect(msg).toContain('"recipient"');
      expect(msg).toContain('"who"');
    }
  });

  it('does not mind extra columns it was not asked about', () => {
    const r = validateCsv('recipient,amount,department,cost centre\n@a,1.00,eng,42\n', 2);
    expect(r.accepted).toHaveLength(1);
  });

  it('treats a short row as a missing value rather than crashing', () => {
    // Real files have ragged rows. An out-of-range cell must become a rejection
    // with a row number, not a TypeError that fails the whole upload.
    const r = validateCsv('recipient,amount\n@ayesha\n', 2);
    expect(r.rejected).toHaveLength(1);
    expect(r.rejected[0].field).toBe('amount');
  });

  it('turns a parse failure into a message about the file', () => {
    expect(() => validateCsv('recipient,amount\n"@a,1.00\n', 2)).toThrow(PayoutFileError);
  });
});
