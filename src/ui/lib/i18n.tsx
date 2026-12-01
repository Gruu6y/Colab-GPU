import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';

export type UiLocale = 'zh' | 'en';

const LOCALE_STORAGE_KEY = 'agy-colab:locale';

export function normalizeLocale(raw?: string | null): UiLocale | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed === 'en' || trimmed.startsWith('en-') || trimmed.startsWith('en_')) return 'en';
  if (trimmed === 'zh' || trimmed.startsWith('zh-') || trimmed.startsWith('zh_')) return 'zh';
  return null;
}

function getQueryLocale(): UiLocale | null {
  try {
    if (typeof window === 'undefined') return null;
    return normalizeLocale(new URLSearchParams(window.location.search).get('lang'));
  } catch {
    return null;
  }
}

function readStoredLocale(): UiLocale | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return normalizeLocale(window.localStorage.getItem(LOCALE_STORAGE_KEY));
  } catch {
    return null;
  }
}

function persistLocale(next: UiLocale): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, next);
    }
  } catch {
    // ignore storage failures in restricted webviews
  }
}

export function hasExplicitUserLocale(): boolean {
  return getQueryLocale() !== null || readStoredLocale() !== null;
}

export function detectInitialLocale(): UiLocale {
  const fromQuery = getQueryLocale();
  if (fromQuery) return fromQuery;

  const fromStorage = readStoredLocale();
  if (fromStorage) return fromStorage;

  if (typeof navigator !== 'undefined') {
    const navLocale = normalizeLocale(navigator.language || navigator.languages?.[0]);
    if (navLocale) return navLocale;
    return 'en';
  }

  return 'zh';
}

let activeLocale: UiLocale = detectInitialLocale();

export function getCurrentLocale(): UiLocale {
  return activeLocale;
}

function syncDocumentLang(locale: UiLocale): void {
  activeLocale = locale;
  if (typeof document !== 'undefined') {
    document.documentElement.lang = locale === 'en' ? 'en' : 'zh-CN';
  }
}

syncDocumentLang(activeLocale);

export interface I18nContextValue {
  locale: UiLocale;
  isEn: boolean;
  setLocale: (next: UiLocale, persist?: boolean) => void;
  applyHostLocaleHint: (rawLocale: string) => void;
  toggleLocale: () => void;
  pick: <T>(zh: T, en: T) => T;
}

const I18nContext = createContext<I18nContextValue>({
  locale: activeLocale,
  isEn: activeLocale === 'en',
  setLocale: () => {},
  applyHostLocaleHint: () => {},
  toggleLocale: () => {},
  pick: (zh, en) => (activeLocale === 'en' ? en : zh),
});

export const I18nProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [locale, setLocaleState] = useState<UiLocale>(() => detectInitialLocale());

  useEffect(() => {
    syncDocumentLang(locale);
  }, [locale]);

  const setLocale = useCallback((next: UiLocale, persist = true) => {
    syncDocumentLang(next);
    setLocaleState(next);
    if (persist) {
      persistLocale(next);
    }
  }, []);

  const applyHostLocaleHint = useCallback(
    (rawLocale: string) => {
      if (hasExplicitUserLocale()) return;
      const normalized = normalizeLocale(rawLocale);
      if (normalized && normalized !== activeLocale) {
        setLocale(normalized, false);
      }
    },
    [setLocale]
  );

  const toggleLocale = useCallback(() => {
    const next: UiLocale = activeLocale === 'en' ? 'zh' : 'en';
    setLocale(next, true);
  }, [setLocale]);

  const pick = useCallback(<T,>(zh: T, en: T): T => (locale === 'en' ? en : zh), [locale]);

  const value = useMemo<I18nContextValue>(
    () => ({
      locale,
      isEn: locale === 'en',
      setLocale,
      applyHostLocaleHint,
      toggleLocale,
      pick,
    }),
    [locale, setLocale, applyHostLocaleHint, toggleLocale, pick]
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
};

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}
