import { t, type MessageLanguage } from './locales.gen.js';

/** Languages the reader-facing text of an analysis can be written in. */
export const LANGUAGES = ['en', 'zh'] as const;
export type Language = (typeof LANGUAGES)[number];

export const isLanguage = (value: unknown): value is Language =>
  LANGUAGES.includes(value as Language);

export const localeOf = (language: Language) => (language === 'zh' ? 'zh-CN' : 'en');

export const languageOf = (locale: string): Language =>
  locale.toLowerCase().startsWith('zh') ? 'zh' : 'en';

/** Punctuation and brackets that differ between Chinese and English views. */
export function punct(language: MessageLanguage = 'zh') {
  return language === 'zh'
    ? {
        enum: '、',
        semi: '；',
        colon: '：',
        comma: '，',
        bar: '｜',
        parens: (s: string) => `（${s}）`,
        quote: (s: string) => `「${s}」`,
        brackets: (s: string) => `〔${s}〕`,
      }
    : {
        enum: ', ',
        semi: '; ',
        colon: ': ',
        comma: ', ',
        bar: ' | ',
        parens: (s: string) => ` (${s})`,
        quote: (s: string) => `"${s}"`,
        brackets: (s: string) => `[${s}]`,
      };
}

/**
 * How much wider reader text may be than the limits the standards set. Limits count a CJK
 * character as one unit and an ASCII character as half; English needs more letters per word.
 */
export const widthScale = (locale: string) => (languageOf(locale) === 'zh' ? 1 : 1.5);

/** Scales a width limit of the standards to the locale, in the same units. */
export const widthLimit = (limit: number, locale: string) => limit * widthScale(locale);

/**
 * Appended to the system prompts of stages that write reader text. The standards are written
 * in Chinese and lead to Chinese text, so Chinese adds nothing and keeps earlier prompts intact.
 */
export function languageRule(locale: string): string {
  const scale = widthScale(locale);
  return t('language-rule', { scale, chars: 8 * scale * 2 }, languageOf(locale));
}
