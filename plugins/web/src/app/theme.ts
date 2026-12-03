import type { Theme } from '../shared/protocol.js';
import { h } from './dom.js';
import { t, uiLanguage, type UiLanguage } from './i18n.js';
import { icon, type IconName } from './icons.js';

const THEMES = ['auto', 'light', 'dark'] as const satisfies readonly Theme[];
const LABELS: Record<Theme, () => string> = {
  auto: () => t('common.theme.auto'),
  light: () => t('common.theme.light'),
  dark: () => t('common.theme.dark'),
};
const ICONS: Record<Theme, IconName> = { auto: 'sun-moon', light: 'sun', dark: 'moon' };
const nextTheme = (theme: Theme): Theme => THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length]!;

/** The theme the page shows, as its `data-theme` sets it. */
export function pageTheme(): Theme {
  const theme = document.documentElement.dataset.theme;
  return theme === 'light' || theme === 'dark' ? theme : 'auto';
}

/**
 * The round header button that shows a theme and colors the page with it. A click hands the
 * next theme to `choose`, which shows it once it is kept.
 */
export function themeButton(choose: (theme: Theme) => void | Promise<void>) {
  let shown: Theme = 'auto';
  const element = h('button', {
    type: 'button',
    class: 'icon-button round',
    onclick: async () => {
      element.disabled = true;
      try {
        await choose(nextTheme(shown));
      } finally {
        element.disabled = false;
      }
    },
  });
  const show = (theme: Theme) => {
    shown = theme;
    if (theme === 'auto') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
    const label = t('common.theme.title', {
      current: LABELS[theme](),
      next: LABELS[nextTheme(theme)](),
    });
    element.replaceChildren(icon(ICONS[theme]));
    element.title = label;
    element.setAttribute('aria-label', label);
  };
  return { element, show };
}

/**
 * The round header button that switches the interface between English and Chinese. It names the
 * language a click switches to, in that language, so a reader who cannot read the current one
 * still finds it. A click hands that language to `choose`, which keeps it and shows it.
 */
export function languageButton(choose: (language: UiLanguage) => void | Promise<void>) {
  const next = uiLanguage() === 'zh' ? 'en' : 'zh';
  const element = h(
    'button',
    {
      type: 'button',
      class: 'icon-button round lang-button',
      title: t('common.language.title'),
      'aria-label': t('common.language.title'),
      lang: next === 'zh' ? 'zh-CN' : 'en',
      onclick: async () => {
        element.disabled = true;
        try {
          await choose(next);
        } finally {
          element.disabled = false;
        }
      },
    },
    next === 'zh' ? '中' : 'EN',
  );
  return element;
}
