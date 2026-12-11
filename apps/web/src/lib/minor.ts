/**
 * Minor units to a displayable figure, at an asset's own scale.
 *
 * ## Why this is not `Number(minor) / 100`
 *
 * Two reasons, and both are ADR-006 ("integer minor units, zero floats").
 *
 * **The scale is not always 2.** JPY has scale 0 and KWD has 3; dividing by a
 * hundred renders ¥1,000 as ¥10.00 and KWD 1.234 as KWD 123.40. The services
 * return `amountMinor` *unformatted and in the row's own asset* specifically so
 * the caller looks the scale up rather than assuming — `InsightsService`
 * comments on this at the mapping.
 *
 * **`Number` loses exact integers past 2^53.** A minor-unit balance is an exact
 * integer by construction, and the whole point of carrying it as a string is
 * that it survives the trip. Parsing it into a float to divide it throws that
 * away at the last step, which is the most annoying possible place to lose it.
 * So the conversion here is string surgery: no arithmetic on the value at all.
 *
 * Lives in `lib/` rather than beside the screen that first needed it because it
 * is pure, it is exactly the kind of thing that is wrong in interesting ways,
 * and a function inside a `.tsx` page cannot be reached by the test runner (see
 * `vitest.config.ts`).
 */

/** The Unicode minus (U+2212), not a hyphen — it aligns with tabular figures. */
const MINUS = '−';

export interface MajorOptions {
  /** Insert locale group separators in the whole part. Default true. */
  group?: boolean;
  /** Render a negative value with a leading minus. Default true. */
  sign?: boolean;
}

export function major(amountMinor: string, scale: number, opts: MajorOptions = {}): string {
  const { group = true, sign = true } = opts;

  const trimmed = amountMinor.trim();
  const negative = trimmed.startsWith('-');
  const raw = negative ? trimmed.slice(1) : trimmed;

  // Anything that is not a run of digits is not a minor-unit amount. Returning
  // the input unchanged makes the bad value visible on screen instead of
  // rendering a confident "0.00" for data that never arrived.
  if (raw === '' || !/^\d+$/.test(raw)) return amountMinor;

  const safeScale = Number.isInteger(scale) && scale >= 0 ? scale : 2;
  const padded = raw.padStart(safeScale + 1, '0');
  const cut = padded.length - safeScale;

  const whole = padded.slice(0, cut);
  const frac = safeScale > 0 ? padded.slice(cut) : '';

  // Grouping goes through `BigInt`, which `toLocaleString` handles exactly —
  // unlike `Number`, it cannot round a large whole part.
  const wholeOut = group ? BigInt(whole).toLocaleString() : whole;

  return `${negative && sign ? MINUS : ''}${wholeOut}${frac ? `.${frac}` : ''}`;
}
