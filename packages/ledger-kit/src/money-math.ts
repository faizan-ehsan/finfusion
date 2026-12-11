/**
 * Exact minor-unit math. Major amounts travel as DECIMAL STRINGS (never JS
 * floats); conversion to bigint minor units is string-based and lossless.
 */
export function toMinor(majorDecimal: string, scale: number): bigint {
  const s = majorDecimal.trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`Invalid decimal amount: ${majorDecimal}`);
  const [intPart, fracRaw = ''] = s.split('.');
  if (fracRaw.length > scale) {
    throw new Error(`Too many decimal places for scale ${scale}: ${majorDecimal}`);
  }
  const frac = fracRaw.padEnd(scale, '0');
  return BigInt(intPart + frac || '0');
}

export function toMajor(minor: bigint, scale: number): string {
  const neg = minor < 0n;
  const abs = (neg ? -minor : minor).toString().padStart(scale + 1, '0');
  const intPart = abs.slice(0, abs.length - scale) || '0';
  const frac = scale > 0 ? '.' + abs.slice(abs.length - scale) : '';
  return (neg ? '-' : '') + intPart + frac;
}

/** minor × rate(decimal string) → minor of target scale, floor-rounded. */
export function mulRate(
  minor: bigint,
  fromScale: number,
  rateDecimal: string,
  toScale: number,
): bigint {
  const [ri, rf = ''] = rateDecimal.split('.');
  const rateScale = rf.length;
  const rateInt = BigInt(ri + rf); // rate × 10^rateScale
  // result = minor × rate × 10^(toScale - fromScale)
  const numerator = minor * rateInt * 10n ** BigInt(toScale);
  const denominator = 10n ** BigInt(rateScale) * 10n ** BigInt(fromScale);
  return numerator / denominator; // floor
}
