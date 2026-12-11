'use client';

/**
 * Locale + text direction (M02 §2 — "accessibility, RTL, responsive throughout").
 *
 * Urdu is a first-class language for FinFusion's primary market, so RTL is a
 * layout mode the whole app must support, not a translation afterthought. This
 * provider owns the single source of truth and writes `dir`/`lang` onto
 * <html> — from there CSS logical properties (ms-/me-/ps-/pe-/start-/end-) do
 * the mirroring automatically, which is why the components use them instead of
 * ml-/mr-/left-/right-.
 *
 * The preference is persisted so a returning user doesn't get flipped back to
 * English, and it is applied before paint via a tiny inline script (see
 * `DirectionScript`) so there is no visible LTR→RTL jump on load.
 */
import { createContext, useCallback, useContext, useEffect, useState } from 'react';

export type Locale = 'en' | 'ur';
export type Direction = 'ltr' | 'rtl';

const RTL_LOCALES: readonly Locale[] = ['ur'];
const STORAGE_KEY = 'ff_locale';

export function directionFor(locale: Locale): Direction {
  return RTL_LOCALES.includes(locale) ? 'rtl' : 'ltr';
}

interface DirectionContextValue {
  locale: Locale;
  dir: Direction;
  setLocale: (l: Locale) => void;
  toggleLocale: () => void;
}

const DirectionContext = createContext<DirectionContextValue>({
  locale: 'en',
  dir: 'ltr',
  setLocale: () => {},
  toggleLocale: () => {},
});

export function useDirection(): DirectionContextValue {
  return useContext(DirectionContext);
}

export function DirectionProvider({ children }: { children: React.ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>('en');

  // Adopt whatever the pre-paint script already applied, so client state and
  // the DOM agree without a flash.
  useEffect(() => {
    const stored = document.documentElement.getAttribute('lang');
    if (stored === 'ur' || stored === 'en') setLocaleState(stored);
  }, []);

  const setLocale = useCallback((next: Locale) => {
    setLocaleState(next);
    const dir = directionFor(next);
    document.documentElement.setAttribute('lang', next);
    document.documentElement.setAttribute('dir', dir);
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      /* private mode — the preference just won't persist */
    }
  }, []);

  const toggleLocale = useCallback(
    () => setLocale(locale === 'en' ? 'ur' : 'en'),
    [locale, setLocale],
  );

  return (
    <DirectionContext.Provider
      value={{ locale, dir: directionFor(locale), setLocale, toggleLocale }}
    >
      {children}
    </DirectionContext.Provider>
  );
}

/**
 * Runs before first paint to apply the saved locale. Without this the page
 * renders LTR and then snaps to RTL, which looks broken.
 */
export function DirectionScript() {
  const js = `(function(){try{var l=localStorage.getItem('${STORAGE_KEY}');if(l==='ur'){document.documentElement.setAttribute('lang','ur');document.documentElement.setAttribute('dir','rtl');}}catch(e){}})();`;
  return <script dangerouslySetInnerHTML={{ __html: js }} />;
}
