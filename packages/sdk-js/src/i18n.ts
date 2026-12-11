/**
 * The words the SDK puts on a merchant's page, in the two languages the
 * platform speaks. A button on a page whose `<html lang>` is Urdu speaks Urdu
 * and lays itself out right to left, without the merchant configuring anything.
 */

export type Locale = 'en' | 'ur';

export type ButtonLabel = 'pay' | 'buy' | 'donate' | 'checkout' | 'book';

const EN = {
  'label.pay': 'Pay with FinFusion',
  'label.buy': 'Buy with FinFusion',
  'label.donate': 'Donate with FinFusion',
  'label.checkout': 'Check out with FinFusion',
  'label.book': 'Book with FinFusion',
  amount: 'Amount ({asset})',
  between: 'Between {min} and {max}',
  atLeast: 'At least {min}',
  upTo: 'Up to {max}',
  invalidAmount: 'Enter an amount such as 10.00',
  belowMin: 'The smallest amount is {min} {asset}',
  aboveMax: 'The largest amount is {max} {asset}',
  opening: 'Opening checkout…',
  completed: 'Payment complete. Thank you!',
  canceled: 'Payment canceled.',
  expired: 'This checkout expired. Try again.',
  closed: 'The checkout was closed before paying.',
  unavailable: 'Payment unavailable',
  failed: 'Something went wrong. Try again.',
  test: 'Test mode — no real money moves',
  secure: 'Secure checkout by FinFusion',
} as const;

export type MessageKey = keyof typeof EN;

const UR: Record<MessageKey, string> = {
  'label.pay': 'FinFusion سے ادائیگی کریں',
  'label.buy': 'FinFusion سے خریدیں',
  'label.donate': 'FinFusion سے عطیہ دیں',
  'label.checkout': 'FinFusion سے چیک آؤٹ کریں',
  'label.book': 'FinFusion سے بک کریں',
  amount: 'رقم ({asset})',
  between: '{min} اور {max} کے درمیان',
  atLeast: 'کم از کم {min}',
  upTo: 'زیادہ سے زیادہ {max}',
  invalidAmount: 'رقم اس طرح درج کریں: 10.00',
  belowMin: 'کم سے کم رقم {min} {asset} ہے',
  aboveMax: 'زیادہ سے زیادہ رقم {max} {asset} ہے',
  opening: 'چیک آؤٹ کھل رہا ہے…',
  completed: 'ادائیگی مکمل ہو گئی۔ شکریہ!',
  canceled: 'ادائیگی منسوخ کر دی گئی۔',
  expired: 'یہ چیک آؤٹ ختم ہو گیا۔ دوبارہ کوشش کریں۔',
  closed: 'ادائیگی سے پہلے چیک آؤٹ بند کر دیا گیا۔',
  unavailable: 'ادائیگی دستیاب نہیں',
  failed: 'کچھ غلط ہو گیا۔ دوبارہ کوشش کریں۔',
  test: 'ٹیسٹ موڈ — کوئی حقیقی رقم منتقل نہیں ہوتی',
  secure: 'FinFusion کے ذریعے محفوظ چیک آؤٹ',
};

export const MESSAGES: Record<Locale, Record<MessageKey, string>> = { en: EN, ur: UR };

export function translate(locale: Locale, key: MessageKey, vars: Record<string, string> = {}): string {
  return MESSAGES[locale][key].replace(/\{(\w+)\}/g, (_, k: string) => vars[k] ?? '');
}

/** `ur` for an Urdu page (`ur`, `ur-PK`), English otherwise. */
export function pickLocale(requested: unknown, documentLang: string | null | undefined): Locale {
  const lang = typeof requested === 'string' && requested ? requested : (documentLang ?? '');
  return lang.toLowerCase().startsWith('ur') ? 'ur' : 'en';
}

export function directionOf(locale: Locale): 'rtl' | 'ltr' {
  return locale === 'ur' ? 'rtl' : 'ltr';
}
