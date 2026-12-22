// SPDX-License-Identifier: GPL-3.0-only
// Tiny UI translation layer. The English source text is the key ("Save login for {site}?"), the Chinese
// dictionary is in i18n.zh.ts. In English — the default, or any string the dictionary doesn't have yet — `t`
// returns the English back unchanged (placeholders filled), so nothing about the English UI changes.
import { ZH } from './i18n.zh';

export type Lang = 'auto' | 'en' | 'zh';

let lang: 'en' | 'zh' = 'en';

/** The browser's UI language, as far as Litewarden cares: Chinese or everything else. */
export function browserLang(): 'en' | 'zh' {
  let ui = '';
  try {
    ui = chrome.i18n.getUILanguage();
  } catch {
    // no chrome.i18n in plain unit tests
  }
  if (!ui) {
    try {
      ui = globalThis.navigator?.language ?? '';
    } catch {
      ui = '';
    }
  }
  return /^zh\b/i.test(ui) ? 'zh' : 'en';
}

/** The language a setting asks for: 'auto' follows the browser. */
export function resolveLang(setting: Lang | undefined): 'en' | 'zh' {
  return setting === 'zh' ? 'zh' : setting === 'en' ? 'en' : browserLang();
}

/** Follow a settings value (called at boot and whenever the setting changes). */
export function setLang(setting: Lang | undefined): void {
  lang = resolveLang(setting);
}

/** The language `t()` is using right now. */
export function currentLang(): 'en' | 'zh' {
  return lang;
}

function fill(s: string, vars?: Record<string, string | number>): string {
  if (!vars) return s;
  return s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k] ?? '') : m));
}

/**
 * Translate an English source string. `vars` fills `{name}` placeholders in both languages:
 *   t('Save login for {site}?', { site: 'example.com' })
 *   t('{n} site{plural}', { n, plural: n === 1 ? '' : 's' })
 * With the language set to English the result is the same text the code used before i18n existed.
 */
export function t(en: string, vars?: Record<string, string | number>): string {
  return fill(lang === 'zh' ? (ZH[en] ?? en) : en, vars);
}