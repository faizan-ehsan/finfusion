/**
 * Prints a checksum-valid IBAN for a non-FinFusion bank.
 *   node scripts/iban.mjs [BANKCODE] [ACCOUNT]
 * Handy because the example in the DTO and the placeholder on `/transfer/bank`
 * both fail mod-97, so typing either one only ever tests the validator.
 */
const bank = process.argv[2] ?? 'HABB';
const account = (process.argv[3] ?? '0000001234567890').padStart(16, '0');
const bban = `${bank}${account}`;
const digits = `${bban}PK00`
  .split('')
  .map((c) => (/[A-Z]/.test(c) ? String(c.charCodeAt(0) - 55) : c))
  .join('');
let rem = 0;
for (const d of digits) rem = (rem * 10 + Number(d)) % 97;
console.log(`PK${String(98 - rem).padStart(2, '0')}${bban}`);
