import { datasets } from './trace.mjs';

export const get = id => document.getElementById(id);
export const plural = (count, word) => count + ' ' + word + (count === 1 ? '' : 's');

export function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function isTyping(target) {
  return target instanceof Element && Boolean(target.closest('input:not([type="range"], [type="checkbox"], [type="radio"]), textarea, select, [contenteditable]:not([contenteditable="false"])'));
}

export const settingKeys = {
  playground: 'error-analysis-show-playground',
  airline: 'error-analysis-show-airline',
  benchmarkFailed: 'error-analysis-show-benchmark-failed',
  ultrafast: 'error-analysis-ultrafast',
};
const onByDefault = new Set([settingKeys.ultrafast]);

export function readPreference(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

export function readFlag(key) {
  const value = readPreference(key);
  return value === null ? onByDefault.has(key) : value === 'true';
}

export function shownDatasets() {
  const settings = { 'airline-text': settingKeys.airline, recordings: settingKeys.playground };
  return datasets.filter(({ id }) => !settings[id] || readFlag(settings[id]));
}

export function bindBackLink() {
  const from = document.referrer && new URL(document.referrer);
  if (!from || from.origin !== location.origin || !['/analysis/', '/analysis/codes'].includes(from.pathname)) return;
  const back = get('back');
  back.href = from.pathname + from.search;
  back.lastChild.textContent = from.pathname === '/analysis/codes' ? 'Analysis' : 'Read traces';
}

export function rememberPreference(key, value) {
  try { localStorage.setItem(key, value); } catch { /* The setting still applies on this page. */ }
}

export function bindThemeToggle(themeToggle, onChange) {
  const root = document.documentElement;
  function updateThemeToggle(dark) {
    themeToggle.setAttribute('aria-pressed', String(dark));
    themeToggle.title = dark ? 'Switch to light mode' : 'Switch to dark mode';
  }
  updateThemeToggle(root.dataset.theme === 'dark');
  themeToggle.addEventListener('click', () => {
    const dark = root.dataset.theme !== 'dark';
    root.dataset.theme = dark ? 'dark' : 'light';
    updateThemeToggle(dark);
    onChange?.();
    rememberPreference('voice-lab-theme', root.dataset.theme);
  });
}
