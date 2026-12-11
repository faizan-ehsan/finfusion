/**
 * Fee arithmetic. Integer-only, and always rounded in the *user's* favour.
 *
 * Floor rather than round-half-up: on a sub-cent fee the difference is one
 * minor unit, but across every payment in the system it is the difference
 * between the platform quietly accruing rounding dust and not. When the two
 * behaviours are equally defensible, the one that cannot be mistaken for
 * skimming is the right default.
 */
export function feeFromBps(amountMinor: bigint, bps: number): bigint {
  if (bps <= 0) return 0n;
  if (amountMinor <= 0n) return 0n;
  const fee = (amountMinor * BigInt(bps)) / 10_000n;
  // A fee equal to the whole amount would leave the recipient nothing and break
  // ledger invariant I2 (every posting strictly positive). Cap one below.
  return fee >= amountMinor ? amountMinor - 1n : fee;
}
