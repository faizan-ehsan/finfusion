/**
 * Seed registry: 22 fiat + 12 crypto with correct minor-unit scales.
 *
 * P02 requires "fiat (20+) + crypto". Scale is the number of decimal places the
 * currency actually has, NOT a convention: JPY/KRW/VND/CLP/ISK are zero-decimal
 * (¥100 is 100 minor units, not 10 000), and BHD/KWD/OMR/JOD/TND are
 * three-decimal. Getting these wrong silently multiplies or divides real money
 * by 10–1000, so each is set deliberately.
 */
export interface AssetSeed {
  code: string;
  name: string;
  type: 'fiat' | 'crypto';
  scale: number;
  symbol: string;
  chain?: string;
  /**
   * Tier-limit reference (M02 §4: "tier limits reference").
   *
   * The registry does not *enforce* limits — that belongs to the tier resolver
   * once transfers exist (M03). It names which limit family an asset falls
   * under, so the resolver has something stable to key on and every asset is
   * accounted for from day one rather than being retrofitted later.
   */
  limitGroup: LimitGroup;
}

/**
 * Limit families. Kept coarse on purpose: a per-asset limit table would drift
 * out of sync with 34 assets, whereas these three buckets map cleanly onto how
 * KYC tiers actually differ (a stablecoin behaves like fiat for limit purposes;
 * a volatile coin does not).
 */
export type LimitGroup = 'fiat_major' | 'fiat_local' | 'crypto_volatile' | 'crypto_stable';

/** Reserve/major currencies and dollar-pegged stablecoins get the higher band. */
const FIAT_MAJOR = new Set(['USD', 'EUR', 'GBP', 'JPY', 'CHF', 'CAD', 'AUD', 'SGD', 'CNY']);
const CRYPTO_STABLE = new Set(['USDT', 'USDC']);

/**
 * Assigned here rather than repeated on all 34 rows: one place to review, and
 * a new asset can't silently ship without a group because the rule is total.
 */
function limitGroupFor(a: Omit<AssetSeed, 'limitGroup'>): LimitGroup {
  if (a.type === 'crypto') return CRYPTO_STABLE.has(a.code) ? 'crypto_stable' : 'crypto_volatile';
  return FIAT_MAJOR.has(a.code) ? 'fiat_major' : 'fiat_local';
}

const SEED: Array<Omit<AssetSeed, 'limitGroup'>> = [
  // Fiat
  { code: 'USD', name: 'US Dollar', type: 'fiat', scale: 2, symbol: '$' },
  { code: 'PKR', name: 'Pakistani Rupee', type: 'fiat', scale: 2, symbol: 'Rs' },
  { code: 'EUR', name: 'Euro', type: 'fiat', scale: 2, symbol: '€' },
  { code: 'GBP', name: 'Pound Sterling', type: 'fiat', scale: 2, symbol: '£' },
  { code: 'AED', name: 'UAE Dirham', type: 'fiat', scale: 2, symbol: 'د.إ' },
  { code: 'SAR', name: 'Saudi Riyal', type: 'fiat', scale: 2, symbol: '﷼' },
  { code: 'TRY', name: 'Turkish Lira', type: 'fiat', scale: 2, symbol: '₺' },
  { code: 'INR', name: 'Indian Rupee', type: 'fiat', scale: 2, symbol: '₹' },
  { code: 'CNY', name: 'Chinese Yuan', type: 'fiat', scale: 2, symbol: '¥' },
  { code: 'JPY', name: 'Japanese Yen', type: 'fiat', scale: 0, symbol: '¥' },
  { code: 'CAD', name: 'Canadian Dollar', type: 'fiat', scale: 2, symbol: 'C$' },
  { code: 'AUD', name: 'Australian Dollar', type: 'fiat', scale: 2, symbol: 'A$' },
  { code: 'CHF', name: 'Swiss Franc', type: 'fiat', scale: 2, symbol: 'CHF' },
  { code: 'SGD', name: 'Singapore Dollar', type: 'fiat', scale: 2, symbol: 'S$' },
  { code: 'MYR', name: 'Malaysian Ringgit', type: 'fiat', scale: 2, symbol: 'RM' },
  { code: 'BDT', name: 'Bangladeshi Taka', type: 'fiat', scale: 2, symbol: '৳' },
  { code: 'QAR', name: 'Qatari Riyal', type: 'fiat', scale: 2, symbol: 'ر.ق' },
  { code: 'EGP', name: 'Egyptian Pound', type: 'fiat', scale: 2, symbol: 'E£' },
  { code: 'ZAR', name: 'South African Rand', type: 'fiat', scale: 2, symbol: 'R' },
  { code: 'NGN', name: 'Nigerian Naira', type: 'fiat', scale: 2, symbol: '₦' },
  // Zero-decimal currency: 1 KRW is 1 minor unit.
  { code: 'KRW', name: 'South Korean Won', type: 'fiat', scale: 0, symbol: '₩' },
  // Three-decimal currency: 1 KWD is 1000 minor units (fils).
  { code: 'KWD', name: 'Kuwaiti Dinar', type: 'fiat', scale: 3, symbol: 'د.ك' },
  // Crypto
  { code: 'BTC', name: 'Bitcoin', type: 'crypto', scale: 8, symbol: '₿', chain: 'bitcoin' },
  { code: 'ETH', name: 'Ethereum', type: 'crypto', scale: 9, symbol: 'Ξ', chain: 'ethereum' },
  { code: 'USDT', name: 'Tether USD', type: 'crypto', scale: 6, symbol: '₮', chain: 'ethereum' },
  { code: 'USDC', name: 'USD Coin', type: 'crypto', scale: 6, symbol: 'USDC', chain: 'ethereum' },
  { code: 'BNB', name: 'BNB', type: 'crypto', scale: 8, symbol: 'BNB', chain: 'bsc' },
  { code: 'SOL', name: 'Solana', type: 'crypto', scale: 9, symbol: 'SOL', chain: 'solana' },
  { code: 'XRP', name: 'XRP', type: 'crypto', scale: 6, symbol: 'XRP', chain: 'xrpl' },
  { code: 'ADA', name: 'Cardano', type: 'crypto', scale: 6, symbol: 'ADA', chain: 'cardano' },
  { code: 'DOGE', name: 'Dogecoin', type: 'crypto', scale: 8, symbol: 'Ð', chain: 'dogecoin' },
  { code: 'TRX', name: 'TRON', type: 'crypto', scale: 6, symbol: 'TRX', chain: 'tron' },
  { code: 'DOT', name: 'Polkadot', type: 'crypto', scale: 10, symbol: 'DOT', chain: 'polkadot' },
  { code: 'MATIC', name: 'Polygon', type: 'crypto', scale: 9, symbol: 'MATIC', chain: 'polygon' },
];

export const ASSET_SEED: AssetSeed[] = SEED.map((a) => ({ ...a, limitGroup: limitGroupFor(a) }));
