/** Languages the reader-facing text of an analysis can be written in. */
export const LANGUAGES = ['en', 'zh'] as const;
export type Language = (typeof LANGUAGES)[number];

export const isLanguage = (value: unknown): value is Language =>
  LANGUAGES.includes(value as Language);

export const localeOf = (language: Language) => (language === 'zh' ? 'zh-CN' : 'en');

export const languageOf = (locale: string): Language =>
  locale.toLowerCase().startsWith('zh') ? 'zh' : 'en';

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
  if (languageOf(locale) === 'zh') return '';
  return `

## Output language: English

Write every reader-facing text you produce in English: goal names, working names, descriptions, conclusions, constraint text, questions, headings, labels and facts. These instructions, the standards and the materials are in Chinese; follow them, but write the output in English. Keep quotes, file names, commands and identifiers from the log as they are. Length limits that count Chinese characters (字) mean ${widthScale(locale)} times as many units in English, where an ASCII character is half a unit: a name of at most 8 字 may have up to ${8 * widthScale(locale) * 2} ASCII characters.`;
}
