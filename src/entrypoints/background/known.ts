// SPDX-License-Identifier: GPL-3.0-only
// "Is this login already saved?", answered while locked, so signing in to a saved site doesn't bring up a card.
//
// What stays after a lock, in session memory only (never on disk, gone when the browser closes):
//  - One fingerprint per saved website and username: an HMAC under a random key made for this list. It can't be turned
//    back into a name. Someone who reads this memory can only test a guess, one site and username at a time.
//  - The public half of a key pair. A sign-in to a known login is sealed to it (site, username and password), and only
//    the private half opens that. The private half is encrypted with the user key, so it takes an unlock.
import { UriMatch, baseDomain, parseLoose } from '../../core/urlmatch';
import { b64decode, b64encode, webCrypto as C } from '../../core';
import { mem, type IndexItem, type KnownLogins, type SealedLogin } from '../../shared/store';
import * as S from './session';

const enc = new TextEncoder();
const EC = { name: 'ECDH', namedCurve: 'P-256' } as const;
/** Different usernames looked up per site between two unlocks. More looks like a page trying names out. */
const MAX_NAMES = 5;

/** What a saved website covers, in a form a page can be looked up by. Null: a prefix or a pattern can't be. */
function savedScope(uri: string, match: number | null): string | null {
  const type = match ?? UriMatch.BaseDomain;
  if (type === UriMatch.Exact) return `e ${uri.trim()}`;
  const u = parseLoose(uri);
  if (!u) return null;
  if (type === UriMatch.BaseDomain) return `d ${baseDomain(u.hostname)}`;
  if (type === UriMatch.Host) return `h ${u.host.toLowerCase()}`;
  return null;
}
function pageScopes(url: string): string[] {
  const u = parseLoose(url);
  return u ? [`d ${baseDomain(u.hostname)}`, `h ${u.host.toLowerCase()}`, `e ${url}`] : [];
}

const importKey = (raw: string) => crypto.subtle.importKey('raw', b64decode(raw) as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
async function print(key: CryptoKey, scope: string, username: string): Promise<string> {
  const mac = await crypto.subtle.sign('HMAC', key, enc.encode(`${scope}\u0000${username.toLowerCase()}`));
  return b64encode(new Uint8Array(mac).slice(0, 16));
}

export async function fingerprints(items: IndexItem[], rawKey: string): Promise<string[]> {
  const key = await importKey(rawKey);
  const todo = new Map<string, [scope: string, username: string]>();
  for (const it of items) {
    if (it.type !== 1 || !it.username) continue;
    for (const u of it.uris) {
      const scope = savedScope(u.uri, u.match);
      if (scope) todo.set(`${scope}\u0000${it.username.toLowerCase()}`, [scope, it.username]);
    }
  }
  const list = [...todo.values()];
  const all: string[] = [];
  // In batches: thousands one after another take seconds.
  for (let i = 0; i < list.length; i += 250) all.push(...(await Promise.all(list.slice(i, i + 250).map(([s, u]) => print(key, s, u)))));
  // Sorted, so the order doesn't follow the item names.
  return all.sort();
}

/** One at a time: a page's burst of submits must not all read the same count of names tried. */
let chain: Promise<unknown> = Promise.resolve();
function inTurn<T>(fn: () => Promise<T>): Promise<T> {
  const r = chain.then(fn, fn);
  chain = r.catch(() => {});
  return r;
}

/** The item list changed while unlocked: make the fingerprints again, under a new key. */
export const refreshKnown = () => inTurn(refreshNow);
async function refreshNow() {
  const e = S.epoch();
  const { index, known: old } = await mem.get('index', 'known');
  if (!index) return;
  const key = b64encode(crypto.getRandomValues(new Uint8Array(32)));
  const pair = old ? { pub: old.pub, priv: old.priv } : await newPair();
  await S.writeIfUnlocked(e, { known: { key, prints: await fingerprints(index, key), ...pair }, knownNames: {} });
}

/** Whether a login with this username is saved for the page, as of the last time Litewarden was unlocked. */
export const isKnown = (url: string, username: string) => inTurn(() => lookUp(url, username));
async function lookUp(url: string, username: string): Promise<boolean> {
  const { known, knownNames } = await mem.get('known', 'knownNames');
  if (!known || !username) return false;
  const key = await importKey(known.key);
  const prints = await Promise.all(pageScopes(url).map((s) => print(key, s, username)));
  if (!prints.length) return false;
  // Whether a card shows is something the page may notice. A page that submits name after name to find out which one
  // you use gets a card for every one of them after the first few.
  const site = await print(key, pageScopes(url)[0]!, '');
  const names = knownNames?.[site] ?? [];
  if (!names.includes(prints[0]!)) {
    if (names.length >= MAX_NAMES) return false;
    await mem.set({ knownNames: { ...knownNames, [site]: [...names, prints[0]!] } });
  }
  return prints.some((p) => known.prints.includes(p));
}

// ---------- the sealed sign-in ----------

async function newPair(): Promise<Pick<KnownLogins, 'pub' | 'priv'>> {
  const { userKey } = await S.sessionKeys();
  const pair = await crypto.subtle.generateKey(EC, true, ['deriveBits']);
  const [pub, priv] = await Promise.all([crypto.subtle.exportKey('raw', pair.publicKey), crypto.subtle.exportKey('pkcs8', pair.privateKey)]);
  return { pub: b64encode(new Uint8Array(pub)), priv: await C.encryptBytes(new Uint8Array(priv), userKey) };
}

/** ECDH with a one-time key, then HKDF over both public keys: a fresh AES key for every box. */
async function boxKey(mine: CryptoKey, theirs: CryptoKey, epk: Uint8Array, pub: Uint8Array, use: KeyUsage) {
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: theirs }, mine, 256);
  const hk = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const salt = new Uint8Array([...epk, ...pub]);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode('litewarden/quiet-sign-in/v1') }, hk, { name: 'AES-GCM', length: 256 }, false, [use]);
}
const importPub = (raw: Uint8Array) => crypto.subtle.importKey('raw', raw as BufferSource, EC, false, []);

export interface SignIn {
  url: string;
  username: string;
  password: string;
}

export async function sealSignIn(s: SignIn): Promise<SealedLogin | null> {
  const { known } = await mem.get('known');
  if (!known) return null;
  const pub = b64decode(known.pub);
  const once = await crypto.subtle.generateKey(EC, false, ['deriveBits']);
  const epk = new Uint8Array(await crypto.subtle.exportKey('raw', once.publicKey));
  const key = await boxKey(once.privateKey, await importPub(pub), epk, pub, 'encrypt');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  // Padded to a multiple of 256 bytes: the size would give away the password's length.
  const text = enc.encode(JSON.stringify(s));
  const padded = new Uint8Array(Math.ceil((text.length + 1) / 256) * 256).fill(0x20);
  padded.set(text);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, padded));
  return { epk: b64encode(epk), iv: b64encode(iv), ct: b64encode(ct) };
}

/** Needs an unlocked session. Null: sealed for another account, or changed. */
export async function openSignIn(box: SealedLogin): Promise<SignIn | null> {
  const { known } = await mem.get('known');
  if (!known) return null;
  const { userKey } = await S.sessionKeys();
  try {
    const priv = await crypto.subtle.importKey('pkcs8', (await C.decryptBytes(known.priv, userKey)) as BufferSource, EC, false, ['deriveBits']);
    const epk = b64decode(box.epk);
    const key = await boxKey(priv, await importPub(epk), epk, b64decode(known.pub), 'decrypt');
    const text = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64decode(box.iv) as BufferSource }, key, b64decode(box.ct) as BufferSource);
    return JSON.parse(new TextDecoder().decode(text)) as SignIn;
  } catch {
    return null;
  }
}
