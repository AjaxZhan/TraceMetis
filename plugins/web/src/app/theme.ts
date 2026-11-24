import type { Theme } from '../shared/protocol.js';
import { h } from './dom.js';
import { icon, type IconName } from './icons.js';

const THEMES = ['auto', 'light', 'dark'] as const satisfies readonly Theme[];
const LABELS: Record<Theme, string> = {
  auto: 'Auto (follows the system)',
  light: 'Light',
  dark: 'Dark',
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
    const label = `Theme: ${LABELS[theme]}; click for ${LABELS[nextTheme(theme)]}`;
    element.replaceChildren(icon(ICONS[theme]));
    element.title = label;
    element.setAttribute('aria-label', label);
  };
  return { element, show };
}
