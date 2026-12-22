// SPDX-License-Identifier: GPL-3.0-only
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { currentLang, resolveLang, setLang, t } from '../../src/shared/i18n';
import { ZH } from '../../src/shared/i18n.zh';

const vars = (s: string) => Array.from(s.matchAll(/\{(\w+)\}/g), (m) => m[1]!);
// Chinese has no plural suffix, so `plural` (and the "try/tries" word picked through a variable) may be left out.
const OPTIONAL = new Set(['plural', 'try']);

afterEach(() => setLang('en'));

describe('i18n', () => {
  it('fills placeholders in English and returns the source text unchanged', () => {
    setLang('en');
    expect(t('Save login for {site}?', { site: 'example.com' })).toBe('Save login for example.com?');
    expect(t('{n} item{plural}', { n: 1, plural: '' })).toBe('1 item');
    expect(t('{n} item{plural}', { n: 2, plural: 's' })).toBe('2 items');
    expect(t('Not a key at all')).toBe('Not a key at all');
  });

  it('uses the Chinese dictionary when set to zh, and falls back to English for missing keys', () => {
    setLang('zh');
    expect(currentLang()).toBe('zh');
    expect(t('Save login for {site}?', { site: 'example.com' })).toBe('保存 example.com 的登录？');
    expect(t('{n} view{plural}', { n: 2, plural: 's' })).toBe('2 次查看');
    expect(t('Some key that is not in the dictionary')).toBe('Some key that is not in the dictionary');
  });

  it('auto follows the browser UI language', () => {
    const g = globalThis as unknown as { chrome?: { i18n?: { getUILanguage?: () => string } } };
    const prev = g.chrome;
    g.chrome = { i18n: { getUILanguage: () => 'zh-CN' } };
    try {
      expect(resolveLang('auto')).toBe('zh');
      expect(resolveLang(undefined)).toBe('zh');
      expect(resolveLang('en')).toBe('en');
      g.chrome = { i18n: { getUILanguage: () => 'en-US' } };
      expect(resolveLang('auto')).toBe('en');
      expect(resolveLang('zh')).toBe('zh');
    } finally {
      g.chrome = prev;
    }
    setLang('en');
    expect(currentLang()).toBe('en');
  });

  it('every Chinese entry has the same placeholders as its English key', () => {
    const bad: string[] = [];
    for (const [en, zh] of Object.entries(ZH)) {
      const want = vars(en).filter((v) => !OPTIONAL.has(v));
      const got = vars(zh);
      const missing = want.filter((v) => !got.includes(v));
      const extra = got.filter((v) => !vars(en).includes(v));
      if (missing.length || extra.length) bad.push(`${en} -> ${zh} (missing ${missing.join(',')} extra ${extra.join(',')})`);
    }
    expect(bad).toEqual([]);
  });

  it('the Chinese dictionary has no duplicate keys and every value is a non-empty string', () => {
    const file = fs.readFileSync(path.join(__dirname, '../../src/shared/i18n.zh.ts'), 'utf8');
    const seen = new Map<string, number>();
    const dups: string[] = [];
    file.split(/\r?\n/).forEach((line, i) => {
      const m = /^\s*('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")\s*:/.exec(line);
      if (!m) return;
      // Compare the decoded key text so 'a' and "a" count as the same entry.
      const key = JSON.parse(m[1]!.startsWith("'") ? `"${m[1]!.slice(1, -1).replace(/\\'/g, "'").replace(/"/g, '\\"')}"` : m[1]!) as string;
      if (seen.has(key)) dups.push(`${key} (lines ${seen.get(key)! + 1} and ${i + 1})`);
      else seen.set(key, i);
    });
    expect(dups).toEqual([]);
    const empty = Object.entries(ZH).filter(([, v]) => typeof v !== 'string' || !v.trim());
    expect(empty).toEqual([]);
  });
});