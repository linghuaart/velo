import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import enUS from './resources/en-US.json';
import aiEn from './resources/ai-en.json';

type TranslationBundle = Record<string, unknown>;

const LANGUAGE_DEFINITIONS = [
  { code: 'en-US', label: 'English' },
  { code: 'zh-CN', label: '简体中文' },
  { code: 'zh-TW', label: '繁體中文' },
  { code: 'ja-JP', label: '日本語' },
  { code: 'ko-KR', label: '한국어' },
  { code: 'fr-FR', label: 'Français' },
  { code: 'es-ES', label: 'Español' },
  { code: 'pt-BR', label: 'Português (Brasil)' },
  { code: 'de-DE', label: 'Deutsch' },
  { code: 'it-IT', label: 'Italiano' },
  { code: 'ru-RU', label: 'Русский' },
  { code: 'uk-UA', label: 'Українська' },
  { code: 'ar-SA', label: 'العربية' },
  { code: 'hi-IN', label: 'हिन्दी' },
  { code: 'tr-TR', label: 'Türkçe' },
] as const;

type LanguageDefinition = (typeof LANGUAGE_DEFINITIONS)[number];

export type SupportedLanguage = LanguageDefinition['code'];

type LanguageOption = {
  code: SupportedLanguage;
  label: string;
};

export const LANGUAGE_OPTIONS: LanguageOption[] = LANGUAGE_DEFINITIONS.map(({ code, label }) => ({
  code,
  label,
}));

const STORAGE_KEY = 'cardinal.language';
const DEFAULT_LANGUAGE: SupportedLanguage = 'en-US';

const LOCALE_LOADERS: Partial<Record<SupportedLanguage, () => Promise<TranslationBundle>>> = {
  'zh-CN': async () => {
    const [base, ai] = await Promise.all([
      import('./resources/zh-CN.json'),
      import('./resources/ai-zh.json'),
    ]);
    return { ...base.default, ...ai.default };
  },
  'zh-TW': async () => {
    const [base, ai] = await Promise.all([
      import('./resources/zh-TW.json'),
      import('./resources/ai-zh.json'),
    ]);
    return { ...base.default, ...ai.default };
  },
  'ja-JP': () => import('./resources/ja-JP.json').then((m) => m.default),
  'ko-KR': () => import('./resources/ko-KR.json').then((m) => m.default),
  'fr-FR': () => import('./resources/fr-FR.json').then((m) => m.default),
  'es-ES': () => import('./resources/es-ES.json').then((m) => m.default),
  'pt-BR': () => import('./resources/pt-BR.json').then((m) => m.default),
  'de-DE': () => import('./resources/de-DE.json').then((m) => m.default),
  'it-IT': () => import('./resources/it-IT.json').then((m) => m.default),
  'ru-RU': () => import('./resources/ru-RU.json').then((m) => m.default),
  'uk-UA': () => import('./resources/uk-UA.json').then((m) => m.default),
  'ar-SA': () => import('./resources/ar-SA.json').then((m) => m.default),
  'hi-IN': () => import('./resources/hi-IN.json').then((m) => m.default),
  'tr-TR': () => import('./resources/tr-TR.json').then((m) => m.default),
};

const loadedLocales = new Set<SupportedLanguage>([DEFAULT_LANGUAGE]);
const inFlightLocaleLoads = new Map<SupportedLanguage, Promise<void>>();

const SUPPORTED_LANGUAGES = LANGUAGE_DEFINITIONS.map(({ code }) => code);
const SUPPORTED_LANGUAGE_SET = new Set<SupportedLanguage>(SUPPORTED_LANGUAGES);

const BASE_LANGUAGE_MAP = new Map<string, SupportedLanguage>();
for (const code of SUPPORTED_LANGUAGES) {
  const [base] = code.split('-');
  if (base) {
    if (!BASE_LANGUAGE_MAP.has(base)) {
      BASE_LANGUAGE_MAP.set(base, code);
    }
  }
}

const isSupportedLanguage = (value: string): value is SupportedLanguage =>
  SUPPORTED_LANGUAGE_SET.has(value as SupportedLanguage);

const normalizeStoredLanguage = (stored: string): SupportedLanguage | undefined =>
  isSupportedLanguage(stored) ? stored : undefined;

const normalizeBrowserLanguage = (lng: string): SupportedLanguage => {
  const normalizedInput = lng.replace(/_/g, '-');

  if (isSupportedLanguage(normalizedInput)) {
    return normalizedInput;
  }

  const [rawBase, ...subtags] = normalizedInput
    .split('-')
    .filter((part): part is string => part.length > 0);
  const base = rawBase?.toLowerCase();

  if (base === 'zh') {
    const upperSubtags = subtags.map((subtag) => subtag.toUpperCase());

    if (upperSubtags.includes('HANT')) {
      return 'zh-TW';
    }
    if (upperSubtags.includes('HANS')) {
      return 'zh-CN';
    }
    if (upperSubtags.some((subtag) => subtag === 'TW' || subtag === 'HK' || subtag === 'MO')) {
      return 'zh-TW';
    }
    return 'zh-CN';
  }

  if (base) {
    const mappedLanguage = BASE_LANGUAGE_MAP.get(base);
    if (mappedLanguage) {
      return mappedLanguage;
    }
  }

  return DEFAULT_LANGUAGE;
};

export const normalizeLanguageTag = (lng: string): SupportedLanguage =>
  normalizeBrowserLanguage(lng);

export const getBrowserLanguage = (): SupportedLanguage => {
  if (typeof window === 'undefined') {
    return DEFAULT_LANGUAGE;
  }
  const browserLang = window.navigator.language;
  return browserLang ? normalizeLanguageTag(browserLang) : DEFAULT_LANGUAGE;
};

const detectInitialLanguage = (): SupportedLanguage => {
  if (typeof window === 'undefined') {
    return DEFAULT_LANGUAGE;
  }
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored) {
      const normalized = normalizeStoredLanguage(stored);
      if (normalized) {
        return normalized;
      }
    }
  } catch (error) {
    console.warn('Unable to read saved language preference', error);
  }

  return getBrowserLanguage();
};

export const __test__ = {
  detectInitialLanguage,
  normalizeBrowserLanguage,
  normalizeStoredLanguage,
} as const;

export function ensureLocaleLoaded(lng: string): Promise<void> {
  if (!isSupportedLanguage(lng) || loadedLocales.has(lng)) {
    return Promise.resolve();
  }
  const existing = inFlightLocaleLoads.get(lng);
  if (existing) {
    return existing;
  }
  const loader = LOCALE_LOADERS[lng];
  if (!loader) {
    return Promise.resolve();
  }
  const promise = loader()
    .then((bundle) => {
      i18n.addResourceBundle(lng, 'translation', bundle, true, true);
      loadedLocales.add(lng);
    })
    .catch((error) => {
      console.warn(`Unable to load locale bundle for ${lng}`, error);
    })
    .finally(() => {
      inFlightLocaleLoads.delete(lng);
    });
  inFlightLocaleLoads.set(lng, promise);
  return promise;
}

const initialLanguage = detectInitialLanguage();

void i18n.use(initReactI18next).init({
  resources: {
    [DEFAULT_LANGUAGE]: { translation: { ...enUS, ...aiEn } },
  },
  lng: initialLanguage,
  fallbackLng: DEFAULT_LANGUAGE,
  supportedLngs: SUPPORTED_LANGUAGES,
  partialBundledLanguages: true,
  interpolation: {
    escapeValue: false,
  },
  react: {
    bindI18nStore: 'added',
  },
  returnNull: false,
});

export const i18nReady: Promise<void> = ensureLocaleLoaded(initialLanguage);

if (typeof document !== 'undefined') {
  document.documentElement.lang = i18n.language;
}

i18n.on('languageChanged', (lng) => {
  void ensureLocaleLoaded(lng);
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(STORAGE_KEY, lng);
    } catch (error) {
      console.warn('Unable to persist language preference', error);
    }
  }
  if (typeof document !== 'undefined') {
    document.documentElement.lang = lng;
  }
});

export { i18n as default, STORAGE_KEY as LANGUAGE_STORAGE_KEY };
