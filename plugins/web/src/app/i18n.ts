import { t as catalogText, type MessageKey, type MessageLanguage } from '../locales.gen.js';

export type { MessageKey } from '../locales.gen.js';
export type UiLanguage = MessageLanguage;

const STORAGE_KEY = 'tracemetis.uiLanguage';

const browserLanguage = (): UiLanguage =>
  (navigator.language ?? '').toLowerCase().startsWith('zh') ? 'zh' : 'en';

/**
 * The language a page opens in: the one its reader chose in this browser, else the browser's.
 * The web service then puts its own in place (`adoptUiLanguage`). Outside a browser (tests that
 * load page modules) it is English.
 */
function initialLanguage(): UiLanguage {
  if (typeof document === 'undefined') return 'en';
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === 'en' || saved === 'zh') return saved;
  } catch {
    // Storage can be off, as in some private windows; the browser's language then decides.
  }
  return browserLanguage();
}

let language: UiLanguage = initialLanguage();
const markDocument = () => {
  if (typeof document !== 'undefined')
    document.documentElement.lang = language === 'zh' ? 'zh-CN' : 'en';
};
markDocument();

export const uiLanguage = (): UiLanguage => language;

/**
 * Opens the web service in `saved`, the language its configuration file keeps, else in the
 * browser's: a choice kept in the browser belongs to exported pages. It switches no page, so it
 * comes before the page is first built.
 */
export function adoptUiLanguage(saved: UiLanguage | undefined): void {
  language = saved ?? browserLanguage();
  markDocument();
}

/** Keeps `next` in this browser, for exported pages, which have no service to keep it. */
export function keepUiLanguageInBrowser(next: UiLanguage): void {
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // Without storage the choice cannot outlive this page.
  }
}

/** The BCP 47 locale numbers and dates are written in. */
export const uiLocale = (): string => (language === 'zh' ? 'zh-CN' : 'en-US');

/**
 * Rebuilds the page in a new language. It gets `apply`, which switches every later `t` call, and
 * calls it once the page is ready to be built again, right before building it.
 */
export type UiLanguageSwitch = (apply: () => void) => void | Promise<void>;

let switcher: UiLanguageSwitch | undefined;
let switching: Promise<void> = Promise.resolve();

/**
 * Lets the page show a new language without a reload, which would blank the whole window first.
 * Returns the undo.
 */
export function onUiLanguageSwitch(next: UiLanguageSwitch): () => void {
  switcher = next;
  return () => {
    if (switcher === next) switcher = undefined;
  };
}

/**
 * Shows `next` as the interface language: in place where the page can rebuild itself, else by
 * reloading it at `hash` when given (so a dialog that routes by hash opens again). The caller
 * keeps the choice first, so that a reload opens in it.
 */
export function setUiLanguage(next: UiLanguage, hash?: string): Promise<void> {
  // One switch at a time: the next starts from the page the last one left.
  switching = switching.then(async () => {
    if (next === language) return;
    if (!switcher) {
      if (hash !== undefined) history.replaceState(null, '', hash);
      location.reload();
      return;
    }
    try {
      await switcher(() => {
        language = next;
        markDocument();
      });
    } catch (error) {
      // A page half built in the new language is worse than a reload.
      console.error(error);
      location.reload();
    }
  });
  return switching;
}

/** The text of `key` in the interface language; `{name}` takes `params.name`. */
export const t = (key: MessageKey, params: Readonly<Record<string, unknown>> = {}): string =>
  catalogText(key, params, language);

/** A number written the way the interface language writes it. */
export const num = (n: number): string => n.toLocaleString(uiLocale());

/**
 * A counted phrase: `one` when `n` is 1, else `other`, with `{n}` the formatted number. Chinese
 * catalogs usually give both keys the same text.
 */
export const tp = (
  one: MessageKey,
  other: MessageKey,
  n: number,
  params: Readonly<Record<string, unknown>> = {},
): string => t(n === 1 ? one : other, { ...params, n: num(n) });

/**
 * A table of text that follows the interface language: `build` runs again, at the first read,
 * after the language changes. Module-level tables built with `t` directly would keep the language
 * the page loaded in.
 */
export function localized<T extends object>(build: () => T): T {
  let built = build();
  let builtIn = language;
  const current = (): T => {
    if (builtIn !== language) {
      built = build();
      builtIn = language;
    }
    return built;
  };
  return new Proxy((Array.isArray(built) ? [] : {}) as T, {
    get: (_, key) => Reflect.get(current(), key),
    has: (_, key) => Reflect.has(current(), key),
    ownKeys: () => Reflect.ownKeys(current()),
    getOwnPropertyDescriptor: (_, key) => {
      const descriptor = Reflect.getOwnPropertyDescriptor(current(), key);
      // The stand-in target holds none of these keys, so they must read as configurable; an
      // array's length is the one it does hold, as it is.
      return descriptor && key !== 'length' ? { ...descriptor, configurable: true } : descriptor;
    },
  });
}
