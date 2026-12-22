// SPDX-License-Identifier: GPL-3.0-only
// What answers "is this login saved?" while locked: it agrees with the vault's own site matching, can't be read, and
// a sealed sign-in opens only with the user key.
import { beforeEach, describe, expect, it } from 'vitest';
import { b64encode } from '../../src/core';
import type { IndexItem, KnownLogins } from '../../src/shared/store';

const session = new Map<string, unknown>();
const area = (m: Map<string, unknown>) => ({
  get: async (keys: string[]) => Object.fromEntries(keys.filter((k) => m.has(k)).map((k) => [k, structuredClone(m.get(k))])),
  set: async (v: Record<string, unknown>) => void Object.entries(v).forEach(([k, x]) => m.set(k, structuredClone(x))),
  remove: async (keys: string[]) => void keys.forEach((k) => m.delete(k)),
});
(globalThis as unknown as { chrome: unknown }).chrome = { storage: { session: area(session), local: area(new Map()) }, alarms: { create: async () => {}, clear: async () => true }, runtime: { sendMessage: async () => {} } };
const K = await import('../../src/entrypoints/background/known');
const S = await import('../../src/entrypoints/background/session');

const login = (username: string | null, uri: string, match: number | null = null) => ({ type: 1, username, uris: [{ uri, match }] }) as unknown as IndexItem;
let at = 0;
const unlock = (fill = 7) => session.set('session', { userKey: b64encode(new Uint8Array(64).fill(fill)), orgKeys: {}, unlockedAt: ++at, lockAt: null });
const known = () => session.get('known') as KnownLogins;

beforeEach(() => {
  session.clear();
  unlock();
});

describe('known logins', () => {
  it('follows the match type, and never says yes where the vault would say no', async () => {
    session.set('index', [
      login('Ann@x.com', 'https://app.site.com/login'),
      login('host', 'https://a.other.com:8443', 1),
      login('exact', 'https://exact.com/in', 3),
      login('never', 'https://never.com', 5),
      login('prefix', 'https://prefix.com/a', 2),
      login('regex', '.*regex\\.com.*', 4),
      login('pages', 'https://alice.github.io'),
      login(null, 'https://nameless.com'),
      { ...login('card', 'https://card.com'), type: 3 } as IndexItem,
    ]);
    await K.refreshKnown();
    const ask = async (url: string, user: string) => {
      session.delete('knownNames');
      return K.isKnown(url, user);
    };
    expect(await ask('https://login.site.com/x', 'ann@X.com')).toBe(true);
    expect(await ask('https://a.other.com:8443/', 'host')).toBe(true);
    expect(await ask('https://exact.com/in', 'exact')).toBe(true);
    for (const [url, user] of [
      ['https://site.com', 'bob'],
      ['https://site.com', ''],
      ['https://b.other.com:8443/', 'host'],
      ['https://a.other.com/', 'host'],
      ['https://exact.com/in?x', 'exact'],
      ['https://never.com', 'never'],
      ['https://bob.github.io', 'pages'],
      ['https://nameless.com', ''],
      ['https://card.com', 'card'],
      // Safe side: these can't be looked up, so the card shows as before.
      ['https://prefix.com/a', 'prefix'],
      ['https://regex.com', 'regex'],
    ]) expect(await ask(url!, user!), `${user} on ${url}`).toBe(false);
  });

  it('holds nothing readable, and changes completely each time', async () => {
    session.set('index', [login('ann@x.com', 'https://site.com')]);
    await K.refreshKnown();
    const first = known();
    expect(JSON.stringify(first)).not.toMatch(/ann|site/);
    await K.refreshKnown();
    expect(known().key).not.toBe(first.key);
    expect(known().prints).not.toEqual(first.prints);
  });

  it('stops answering after five names on a site, also when they come all at once', async () => {
    session.set('index', [login('ann', 'https://site.com'), login('ann', 'https://b.com')]);
    await K.refreshKnown();
    const got = await Promise.all(['1', '2', '3', '4', '5', 'ann'].map((u) => K.isKnown('https://site.com', u)));
    expect(got).toEqual([false, false, false, false, false, false]);
    expect(await K.isKnown('https://b.com', 'ann')).toBe(true);
    await K.refreshKnown();
    expect(await K.isKnown('https://site.com', 'ann')).toBe(true);
  });

  it('a lock during the refresh keeps the old list', async () => {
    session.set('index', [login('ann', 'https://site.com')]);
    await K.refreshKnown();
    const before = known();
    const running = K.refreshKnown();
    await Promise.resolve();
    await S.lock();
    await running;
    expect(known()).toEqual(before);
    expect(await K.isKnown('https://site.com', 'ann')).toBe(true);
  });

  it('a sealed sign-in needs an unlock with the same user key', async () => {
    session.set('index', []);
    await K.refreshKnown();
    const signIn = { url: 'https://site.com/in', username: 'ann', password: 'S3cret-pass' };
    await S.lock();
    const box = (await K.sealSignIn(signIn))!;
    const long = (await K.sealSignIn({ ...signIn, password: 'S3cret-pass-but-longer' }))!;
    expect(long.ct.length).toBe(box.ct.length);
    expect(JSON.stringify([...session]) + JSON.stringify(box)).not.toMatch(/S3cret|site\.com/);
    await expect(K.openSignIn(box)).rejects.toThrow(/locked/);
    unlock(9);
    expect(await K.openSignIn(box)).toBeNull();
    unlock();
    await K.refreshKnown();
    expect(await K.openSignIn(box)).toEqual(signIn);
    expect(await K.openSignIn({ ...box, iv: long.iv })).toBeNull();
  });

  it('is quick with a big vault', async () => {
    session.set('index', Array.from({ length: 3000 }, (_, i) => login(`u${i}@x.com`, `https://s${i}.com`)));
    const t = performance.now();
    await K.refreshKnown();
    const ms = performance.now() - t;
    console.log(`3000 logins: ${Math.round(ms)} ms, ${JSON.stringify(known()).length} bytes`);
    expect(known().prints).toHaveLength(3000);
    expect(ms).toBeLessThan(3000);
  });
});
