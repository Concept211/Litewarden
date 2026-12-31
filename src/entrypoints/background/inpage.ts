// SPDX-License-Identifier: GPL-3.0-only
// The worker side of everything Litewarden draws on a page: the in-page menu, the save / update prompt and the
// "teach this site" panel. The content script only positions frames and reports what the user submitted; the
// frames themselves are extension pages that ask the worker for data. Every surface has a random token tied to
// the tab and frame that asked for it, so another page can't drive it.
import type { Draft, FullItem } from '../../core';
import { matchesPage, totp } from '../../core';
import { expiredMMYY } from '../../core/cards';
import type { Captured } from '../../shared/fields';
import type { Api, CsApi, CsHello, MenuData, PromptData, ToCs } from '../../shared/messages';
import type { SiteRule } from '../../shared/rules';
import { getSettings, local, mem, type IndexItem, type PendingSave, type QuietSave, type Settings, type Surface, type TeachState } from '../../shared/store';
import { copySecret } from './clipboard';
import { fillForm, fillFrame } from './fill';
import { forgetGenerated, generatedPassword, keepGenerated, missedFor } from './generated';
import { isKnown, openSignIn, refreshKnown, sealSignIn } from './known';
import { choosePasskey, passkeyOffered } from './passkeys';
import * as S from './session';
import { forgetTotpTab, onUnlockedTotp, openTotpSurface, twofaCs } from './twofa';

const MAX_AGE = 10 * 60_000;

export const hostOf = (url: string) => {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
};
export const siteName = (host: string) => host.replace(/^www\./, '');

export function token(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
}

// ---------- surfaces ----------

/**
 * Runs read-change-write edits of the surface and prompt records one at a time. Messages arrive concurrently: a
 * menu's "closed" and the next menu's "open" each read the record before the other wrote it, and the later write
 * wiped the new menu's token (it then said it had expired and couldn't be closed).
 */
let queue: Promise<unknown> = Promise.resolve();
export function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

export async function editSurfaces(fn: (all: Record<string, Surface>) => void) {
  await serial(async () => {
    const all = await surfaces();
    fn(all);
    await mem.set({ surfaces: all });
  });
}

export async function surfaces() {
  const { surfaces: all } = await mem.get('surfaces');
  const now = Date.now();
  const live: Record<string, Surface> = {};
  for (const [k, v] of Object.entries(all ?? {})) if (now - v.created < MAX_AGE * 6) live[k] = v;
  return live;
}

async function addSurface(s: Surface): Promise<string> {
  const t = token();
  await editSurfaces((all) => {
    // One of each kind per frame: opening a new menu replaces the old one.
    for (const [k, v] of Object.entries(all)) if (v.tabId === s.tabId && v.frameId === s.frameId && v.kind === s.kind) delete all[k];
    all[t] = s;
  });
  return t;
}

/** The surface behind a request from one of our framed pages, checked against the tab it runs in. */
async function surface(t: string, sender: chrome.runtime.MessageSender): Promise<Surface> {
  const s = (await surfaces())[t];
  if (!s || (sender.tab?.id != null && sender.tab.id !== s.tabId)) throw new S.UserError('This Litewarden window has expired. Close it and try again.');
  return s;
}

export async function dropSurface(t: string) {
  await editSurfaces((all) => void delete all[t]);
}

export async function toCs(s: { tabId: number; frameId: number }, msg: ToCs) {
  await chrome.tabs.sendMessage(s.tabId, msg, { frameId: s.frameId }).catch(() => {});
}

// ---------- menu ----------

async function menuData(t: string, sender: chrome.runtime.MessageSender): Promise<MenuData> {
  const s = await surface(t, sender);
  const [st, { index }, { recent }, { account }, settings] = await Promise.all([S.state(), mem.get('index'), local.get('recent'), local.get('account'), getSettings()]);
  const offer: MenuData['offer'] = s.offer ?? 'login';
  const gen = s.gen ? { ...s.gen, options: settings.gen } : null;
  const passkey = offer === 'login' && s.frameId === 0 && passkeyOffered(s.tabId, s.url);
  const base = { site: siteName(hostOf(s.url)), server: account?.server ?? null, theme: settings.theme, totp: {}, offer, passkey, pin: st.pinEnabled && settings.pinInMenu, gen, missed: null as MenuData['missed'] };
  if (st.status !== 'unlocked' || !index) return { ...base, status: st.status, items: [] };
  if (s.gen) base.missed = await missedFor(s.url).catch(() => null);
  // A box that wants a new password: saved ones don't go there.
  if (s.gen?.kind === 'new') return { ...base, status: 'unlocked', items: [] };
  const rank = new Map((recent ?? []).map((id, i) => [id, i]));
  const byUse = (a: IndexItem, b: IndexItem) => (rank.get(a.id) ?? 999) - (rank.get(b.id) ?? 999) || a.name.localeCompare(b.name);
  if (offer !== 'login') {
    // Every card (or identity): they aren't tied to a site. Expired cards go last.
    const old = (it: IndexItem) => Number(!!it.exp && expiredMMYY(it.exp));
    const items = index.filter((it) => it.type === (offer === 'card' ? 3 : 4)).sort((a, b) => old(a) - old(b) || byUse(a, b)).slice(0, 400);
    return { ...base, status: 'unlocked', items };
  }
  const items = index
    .filter((it: IndexItem) => it.type === 1 && it.uris.length && matchesPage(it.uris, s.url))
    .sort(byUse)
    .slice(0, 30);
  const secrets: Record<string, string> = {};
  for (const it of items.filter((i) => i.hasTotp && !(i.reprompt === 1 && !S.isConfirmed(i.id))).slice(0, 12)) {
    const full = await S.fullItem(it.id).catch(() => null);
    if (full?.login?.totp) secrets[it.id] = full.login.totp;
  }
  return { ...base, status: 'unlocked', items, totp: secrets };
}

async function menuFill(t: string, id: string, force: boolean, stay: boolean, sender: chrome.runtime.MessageSender, approvedOrigins?: string[]) {
  const s = await surface(t, sender);
  const r = s.offer ? await formFill(s.tabId, id, approvedOrigins) : await fillFrame(s.tabId, s.frameId, s.url, id, force);
  if (r.outcome !== 'filled') return r;
  if (!stay) {
    await toCs(s, { lw: 'close', token: t });
    await dropSurface(t);
  }
  if (!s.offer && (await getSettings()).copyTotpAfterFill) {
    const it = await S.fullItem(id).catch(() => null);
    if (it?.login?.totp) await copySecret(await totp(it.login.totp)).catch(() => {});
  }
  return r;
}

/** A card or address from the menu. Payment frames from other origins: asked once per shop, then remembered. */
export async function formFill(tabId: number, id: string, approvedOrigins: string[] = [], pageUrl?: string): Promise<Api['fillSavedForm'][1]> {
  const url = (await chrome.tabs.get(tabId)).url;
  if (!url || !/^https?:\/\//i.test(url) || (pageUrl && new URL(pageUrl).origin !== new URL(url).origin)) return { outcome: 'blocked-page' };
  const shop = hostOf(url);
  const settings = await getSettings();
  if (!settings.fillForms) throw new S.UserError('Cards and addresses on forms are turned off in Settings.');
  const allowed = [...(settings.cardFrames[shop] ?? []), ...approvedOrigins];
  const r = await fillForm(tabId, url, id, allowed, !settings.askFrames);
  if (r.outcome === 'filled' && approvedOrigins.length && r.frameOrigins?.length) {
    const now = await getSettings();
    const mine = new Set([...(now.cardFrames[shop] ?? []), ...r.frameOrigins]);
    await patchSettings({ cardFrames: { ...now.cardFrames, [shop]: [...mine] } });
  }
  return r;
}

/** Into the boxes the menu opened on. The content script knows them; the worker only passes the password along. */
async function putGenerated(s: Surface, t: string, password: string): Promise<number> {
  const r = (await chrome.tabs.sendMessage(s.tabId, { lw: 'gen-fill', token: t, password } satisfies ToCs, { frameId: s.frameId }).catch(() => null)) as { filled?: number } | null;
  return r?.filled ?? 0;
}

async function genSurface(t: string, sender: chrome.runtime.MessageSender): Promise<Surface> {
  const s = await surface(t, sender);
  if (s.kind !== 'menu' || !s.gen) throw new S.UserError('This box is not a password box.');
  return s;
}

async function menuGenFill(t: string, password: string, sender: chrome.runtime.MessageSender) {
  const s = await genSurface(t, sender);
  if (!password || password.length > 128) throw new S.UserError('That password can not be used.');
  // Kept before the page gets it: there's no moment when only the page has it.
  const id = await keepGenerated(new URL(s.url).origin, password);
  const filled = await putGenerated(s, t, password);
  if (!filled) await forgetGenerated(id);
  return { filled };
}

async function menuMissed(t: string, id: string, act: Api['menuMissed'][0]['act'], sender: chrome.runtime.MessageSender) {
  const s = await genSurface(t, sender);
  if (act === 'forget') {
    await forgetGenerated(id);
    return { filled: 0 };
  }
  const password = await generatedPassword(new URL(s.url).origin, id);
  if (!password) throw new S.UserError('That password is no longer kept.');
  if (act === 'fill') return { filled: await putGenerated(s, t, password) };
  // Save: the usual card. With one login on the site this is most likely its new password, and the card has an Undo.
  const { index } = await mem.get('index');
  const logins = (index ?? []).filter((it) => it.type === 1 && it.uris.length && matchesPage(it.uris, s.url));
  const one = logins.length === 1 ? logins[0]! : null;
  const p = token();
  await setPending(p, { tabId: s.tabId, url: s.url, username: one?.username ?? '', password, current: null, signIn: false, kind: one ? 'update' : 'save', itemId: one?.id ?? null, created: Date.now(), state: 'ask' }, 'create');
  await toCs(s, { lw: 'close', token: t });
  await dropSurface(t);
  void deliverPrompt(s.tabId, p);
  return { filled: 0 };
}

/** The PIN typed in the locked menu. Same tries and lockout as the popup's PIN. */
async function menuUnlock(t: string, pin: string, sender: chrome.runtime.MessageSender) {
  await surface(t, sender);
  if (!(await getSettings()).pinInMenu) throw new S.UserError('Unlock in the toolbar popup.');
  return S.unlockPin(pin);
}

// ---------- save / update prompt ----------

async function pendings() {
  const { pendingSaves } = await mem.get('pendingSaves');
  const now = Date.now();
  const live: Record<string, PendingSave> = {};
  for (const [k, v] of Object.entries(pendingSaves ?? {})) if (now - v.created < MAX_AGE) live[k] = v;
  return live;
}

async function setPending(t: string, p: PendingSave | null, mode: 'create' | 'update' = 'update') {
  await serial(async () => {
    const all = await pendings();
    // A slow save or undo must not put a dismissed login back in session storage.
    if (p && mode === 'update' && !all[t]) return;
    if (p) all[t] = p;
    else delete all[t];
    await mem.set({ pendingSaves: all });
  });
}

/** Should this submit get a prompt, and which kind? Null: nothing new to save. */
async function decide(url: string, c: Captured, settings: Settings): Promise<Pick<PendingSave, 'kind' | 'itemId'> | null> {
  const host = hostOf(url);
  if (!settings.savePrompt || settings.neverSaveSites.includes(host)) return null;
  const { session, index } = await mem.get('session', 'index');
  // No item list yet: locked, or just unlocked and still decrypting. Either way it can't tell what's already saved;
  // recheckSaves() decides again once the list is there.
  if (!session || !index) return { kind: 'locked', itemId: null };
  // This exact site's logins first: a domain's other sites match too, and with the same username on two of them an
  // update must not go to the other one.
  const other = (it: { hosts: string[] }) => (it.hosts.includes(host) ? 0 : 1);
  const matches = index.filter((it) => it.type === 1 && it.uris.length && matchesPage(it.uris, url)).sort((a, b) => other(a) - other(b));
  // Narrow by username with the index (no decryption), then decrypt only those candidates. No cap: a site can have
  // many saved logins, and checking only the first few by name made an existing login look new.
  const user = c.username.toLowerCase();
  const named = user ? matches.filter((it) => (it.username ?? '').toLowerCase() === user) : [];
  // Saved for this exact site: only those count. Another site's login may already have this password while this
  // site's is out of date.
  const here = named.filter((it) => !other(it));
  const sameUserIds = (here.length ? here : named).map((it) => it.id);
  const decrypt = async (ids: string[]) => (await Promise.all(ids.map((id) => S.fullItem(id).catch(() => null)))).filter((it): it is FullItem => !!it?.login);
  const sameUser = await decrypt(sameUserIds);
  // Nothing new: this exact login is already saved.
  if (sameUser.some((f) => f.login!.password === c.password)) return null;
  if (sameUser[0]) return { kind: 'update', itemId: sameUser[0].id };
  // No username on the form (password-only page), or a change-password form: compare passwords across the site.
  if (!user || c.current) {
    const all = await decrypt(matches.map((it) => it.id));
    if (!user && all.some((f) => f.login!.password === c.password)) return null;
    const old = c.current ? all.find((f) => f.login!.password === c.current) : undefined;
    if (old) return { kind: 'update', itemId: old.id };
  }
  return { kind: 'save', itemId: null };
}

async function submitted(c: Captured, sender: chrome.runtime.MessageSender): Promise<{ token: string } | null> {
  const tabId = sender.tab!.id!;
  const url = sender.url!;
  const settings = await getSettings();
  if (!c.password) return null;
  if (!c.username) {
    // Two-step login: the username was typed on the page before.
    const { stepUser } = await mem.get('stepUser');
    const prev = stepUser?.[tabId];
    if (prev && prev.host === hostOf(url) && Date.now() - prev.at < MAX_AGE) c = { ...c, username: prev.username };
    // Or the account the password page names (picked from the site's account list, never typed).
    else if (c.shown) c = { ...c, username: c.shown };
  }
  // The same submit often arrives twice (click on the button, then the form's submit event).
  const all = await pendings();
  for (const [k, p] of Object.entries(all)) {
    if (p.tabId === tabId && p.username === c.username && p.password === c.password && p.state === 'ask') return answer(k, sender);
  }
  // A new submit in the tab is a retry: the earlier unanswered one (likely a wrong password) is dropped.
  for (const [k, p] of Object.entries(all)) if (p.tabId === tabId && p.state === 'ask') await setPending(k, null);
  await editQuiet((q) => {
    for (const [k, x] of Object.entries(q)) if (x.tabId === tabId && !x.landed) delete q[k];
  });
  const d = await decide(url, c, settings);
  if (!d) return null;
  const t = token();
  const signIn = !c.current && !c.isNew;
  if (d.kind === 'locked' && signIn && (await isKnown(url, c.username))) {
    const box = await sealSignIn({ url, username: c.username, password: c.password });
    if (box) {
      await editQuiet((q) => void (q[t] = { tabId, created: Date.now(), landed: false, box }));
      if ((await mem.get('index')).index) void settleQuiet().catch(() => {});
      if (sender.frameId === 0) void deliverPrompt(tabId, t);
      return answer(t, sender);
    }
  }
  await setPending(t, { tabId, url, username: c.username, password: c.password, current: c.current, signIn, kind: d.kind, itemId: d.itemId, created: Date.now(), state: 'ask' }, 'create');
  // The list was finished while this was being decided and stored: nothing else would look at it again.
  if (d.kind === 'locked' && (await mem.get('index')).index) void recheckSaves().catch(() => {});
  // A submit that navigates may already have replaced the page by now: deliver to whatever page the tab shows.
  // (The next page's "load complete" delivers again; showing is idempotent per token.)
  if (sender.frameId === 0) void deliverPrompt(tabId, t);
  return answer(t, sender);
}

/** The prompt shows in the top frame, even when the login form was in a frame. */
async function answer(t: string, sender: chrome.runtime.MessageSender): Promise<{ token: string } | null> {
  if (sender.frameId === 0) return { token: t };
  await toCs({ tabId: sender.tab!.id!, frameId: 0 }, { lw: 'prompt', token: t });
  return null;
}

async function promptData(t: string, error?: string): Promise<PromptData> {
  const p = (await pendings())[t];
  if (!p) throw new S.UserError('This prompt has expired.');
  const [settings, folders, item, { account }] = await Promise.all([
    getSettings(),
    p.kind === 'save' && (await mem.get('session')).session ? S.folders().catch(() => []) : Promise.resolve([]),
    p.itemId ? S.fullItem(p.itemId).catch(() => null) : Promise.resolve(null),
    local.get('account'),
  ]);
  return { kind: p.kind, state: p.state, site: siteName(hostOf(p.url)), username: p.username, password: p.password, itemName: item?.name ?? null, folders, theme: settings.theme, server: account?.server ?? null, ...(error ? { error } : {}) };
}

export function draftFrom(it: FullItem): Draft {
  return { type: it.type, name: it.name, notes: it.notes, folderId: it.folderId, login: it.login ? { ...it.login, uris: [...it.login.uris] } : undefined };
}

/** Prompts being saved or undone. That changes the item list, and the recheck must not close their card. */
const acting = new Set<string>();
async function promptAct(a: Api['promptAct'][0], sender: chrome.runtime.MessageSender): Promise<PromptData> {
  if (a.act !== 'save' && a.act !== 'undo') return promptActNow(a, sender);
  acting.add(a.token);
  try {
    return await promptActNow(a, sender);
  } finally {
    acting.delete(a.token);
  }
}
async function promptActNow(a: Api['promptAct'][0], sender: chrome.runtime.MessageSender): Promise<PromptData> {
  const p = (await pendings())[a.token];
  if (!p || (sender.tab?.id != null && sender.tab.id !== p.tabId)) throw new S.UserError('This prompt has expired.');
  const host = hostOf(p.url);
  try {
    if (a.act === 'unlock') {
      await openPopup();
      return promptData(a.token);
    }
    if (a.act === 'never') {
      await patchSettings({ neverSaveSites: [...(await getSettings()).neverSaveSites.filter((h) => h !== host), host] });
      await setPending(a.token, { ...p, state: 'never' });
      return promptData(a.token);
    }
    if (a.act === 'undo') {
      if (p.state === 'never') await patchSettings({ neverSaveSites: (await getSettings()).neverSaveSites.filter((h) => h !== host) });
      if (p.state === 'saved' && p.undo) {
        if (p.undo.oldPassword == null) await S.trashItem(p.undo.id);
        else {
          const it = await S.fullItem(p.undo.id);
          const d = draftFrom(it);
          d.login!.password = p.undo.oldPassword;
          await S.saveItem(p.undo.id, d);
        }
      }
      await setPending(a.token, { ...p, state: 'ask', undo: null });
      return promptData(a.token);
    }
    if (a.act !== 'save') throw new S.UserError('Unknown save prompt action.');
    const username = (a.username ?? p.username).trim();
    const password = a.password ?? p.password;
    if (!password) return promptData(a.token, 'The password is empty.');
    if (p.kind === 'update' && p.itemId) {
      const it = await S.fullItem(p.itemId);
      const d = draftFrom(it);
      const old = d.login!.password;
      d.login!.password = password;
      await S.saveItem(p.itemId, d);
      await setPending(a.token, { ...p, password, state: 'saved', undo: { id: p.itemId, oldPassword: old ?? '' } });
    } else {
      const origin = new URL(p.url).origin;
      const { id } = await S.saveItem(null, { type: 1, name: siteName(host), notes: null, folderId: a.folderId ?? null, login: { username: username || null, password, totp: null, uris: [{ uri: origin, match: null }] } });
      await setPending(a.token, { ...p, username, password, state: 'saved', undo: { id, oldPassword: null } });
    }
    return promptData(a.token);
  } catch (err) {
    return promptData(a.token, (err as Error).message);
  }
}

async function closePrompt(t: string, tabId: number) {
  await setPending(t, null);
  await toCs({ tabId, frameId: 0 }, { lw: 'close', token: t });
  await dropSurface(t);
}

/**
 * The item list was decrypted (after an unlock) or changed (a sync, a live update): decide the waiting offers again.
 * Once isn't enough: nothing syncs while locked, so at the unlock this device's copy may be days old, and a login saved
 * elsewhere since then looks new until the sync that follows brings it in.
 */
export async function onIndexReady() {
  // First: a lock right after the unlock must find the fingerprints up to date.
  await refreshKnown().catch(() => {});
  await onUnlockedTotp().catch(() => {});
  await recheckSaves();
  await settleQuiet();
}

// ---------- sign-ins to saved logins while locked ----------

const quiet = async () => (await mem.get('quietSaves')).quietSaves ?? {};
const MAX_QUIET = 20;
async function editQuiet(fn: (all: Record<string, QuietSave>) => void) {
  await serial(async () => {
    const all = await quiet();
    const before = Object.keys(all).length;
    fn(all);
    if (!before && !Object.keys(all).length) return;
    const newest = Object.entries(all).sort((a, b) => b[1].created - a[1].created);
    await mem.set({ quietSaves: Object.fromEntries(newest.slice(0, MAX_QUIET)) });
  });
}

/** The tab to ask in: the one signed in on when it's in front, else the one that is. Null: no web page to ask on. */
async function askIn(q: QuietSave): Promise<number | null> {
  const own = await chrome.tabs.get(q.tabId).catch(() => null);
  if (own?.active || !q.landed) return own?.id ?? null;
  const [front] = await chrome.tabs.query({ active: true, lastFocusedWindow: true, windowType: 'normal' });
  return (front?.id != null && /^https?:/i.test(front.url ?? '') ? front.id : own?.id) ?? null;
}

/**
 * Unlocked: compare those sign-ins with the vault, newest first. The same password: forgotten without a word. Another
 * one: the usual card offers the update. One card at a time; the rest wait for the next look (the item list changes
 * with every save and sync).
 */
async function settleQuiet() {
  if (!Object.keys(await quiet()).length) return;
  // Compared with the synced vault: a password changed on another device since the lock isn't news.
  if (S.syncInFlight()) await Promise.race([S.syncInFlight()!.catch(() => {}), new Promise((r) => setTimeout(r, SYNC_WAIT))]);
  const settings = await getSettings();
  const seen = new Set<string>();
  const drop = (t: string) => editQuiet((all) => void delete all[t]);
  for (const [t, q] of Object.entries(await quiet()).sort((a, b) => b[1].created - a[1].created)) {
    if (!(await mem.get('index')).index) return; // locked again
    const s = await openSignIn(q.box);
    const who = s && `${hostOf(s.url)}\u0000${s.username.toLowerCase()}`;
    // Only the latest sign-in to an account counts.
    if (!s || seen.has(who!)) {
      if ((await mem.get('session')).session) await drop(t);
      continue;
    }
    if (q.landed) seen.add(who!);
    const d = await decide(s.url, { username: s.username, password: s.password, current: null, isNew: false }, settings);
    if (d?.kind === 'locked') return;
    // The login was edited after this sign-in, so the vault is the newer of the two.
    const edited = d?.itemId ? (await S.vault()).ciphers.find((c) => c.id === d.itemId)?.revisionDate : null;
    if (!d || (edited && Date.parse(edited) > q.created)) {
      await drop(t);
      continue;
    }
    const tabId = await askIn(q);
    if (tabId == null || Object.values(await pendings()).some((p) => p.tabId === tabId && p.state === 'ask')) continue;
    // Two of these can run at once (the unlock's and the sync's): whoever takes the record shows the card.
    let mine: QuietSave | undefined;
    await editQuiet((all) => {
      mine = all[t];
      delete all[t];
    });
    if (!mine) continue;
    await setPending(t, { tabId, url: s.url, username: s.username, password: s.password, current: null, signIn: !mine.landed, ...d, created: Date.now(), state: 'ask' }, 'create');
    void deliverPrompt(tabId, t);
  }
}

/** How long an unlocked card waits for that sync before it offers to save (a slow or unreachable server). */
const SYNC_WAIT = 5000;

async function recheckSaves() {
  const settings = await getSettings();
  for (const [t, p] of Object.entries(await pendings())) {
    if (p.state !== 'ask' || acting.has(t)) continue;
    const again = () => decide(p.url, { username: p.username, password: p.password, current: p.current, isNew: false }, settings);
    let d = await again();
    if (p.kind === 'locked' && d?.kind === 'save' && S.syncInFlight()) {
      await Promise.race([S.syncInFlight()!.catch(() => {}), new Promise((r) => setTimeout(r, SYNC_WAIT))]);
      d = await again();
    }
    if (d && d.kind === p.kind && d.itemId === p.itemId) continue;
    // Answered while this was deciding: leave it.
    if (acting.has(t) || (await pendings())[t]?.state !== 'ask') continue;
    if (!d) {
      await closePrompt(t, p.tabId);
      continue;
    }
    await setPending(t, { ...p, ...d });
    await toCs({ tabId: p.tabId, frameId: 0 }, { lw: 'prompt', token: t });
  }
}

// ---------- teach this site ----------

async function teachAct(t: string, act: Api['teachAct'][0]['act'], sender: chrome.runtime.MessageSender) {
  const s = await surface(t, sender);
  await toCs(s, { lw: 'teach-act', token: t, act });
}

export async function startTeach(tabId: number): Promise<{ ok: boolean }> {
  const ok = await chrome.tabs
    .sendMessage(tabId, { lw: 'teach' } satisfies ToCs, { frameId: 0 })
    .then(() => true)
    .catch(() => false);
  if (ok) return { ok };
  // A page opened before Litewarden was installed has no content script yet: add it, then ask again.
  try {
    await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ['/content-scripts/lw.js'] });
    await new Promise((r) => setTimeout(r, 150));
    await chrome.tabs.sendMessage(tabId, { lw: 'teach' } satisfies ToCs, { frameId: 0 });
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

// ---------- settings that content scripts follow ----------

export async function patchSettings(patch: Partial<Settings>) {
  const { settings } = await local.get('settings');
  await local.set({ settings: { ...settings, ...patch } });
  // Save exclusions are checked by the worker. They must not wait for unrelated tabs to respond.
  if ('fieldIcon' in patch || 'iconOffSites' in patch) await refreshAll();
}

/** Tell every tab's content script to re-read its settings (icon on/off, rules). Rare: only on changes. */
export async function refreshAll() {
  const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
  await Promise.all(tabs.map((t) => (t.id != null ? chrome.tabs.sendMessage(t.id, { lw: 'refresh' } satisfies ToCs).catch(() => {}) : null)));
}

/**
 * Opens the toolbar popup for an unlock asked for on the page ("Unlock" on a card, the menu's master password link).
 * It closes once unlocked, so the card or menu that asked is in view again (see unlockFor).
 */
export async function openPopup() {
  try {
    await mem.set({ unlockFor: Date.now() });
    // openPopup needs a focused browser window; it can also never settle (headless). Give it a second.
    await Promise.race([chrome.action.openPopup(), new Promise((_, no) => setTimeout(() => no(new Error('timeout')), 1000))]);
  } catch {
    // Not possible right now (no focused window): a pop-out window does the same job, told so in its address.
    await mem.remove('unlockFor');
    const { popoutBounds } = await local.get('popoutBounds');
    await chrome.windows.create({ url: chrome.runtime.getURL('/popup.html?popout=1&unlock=1'), type: 'popup', focused: true, ...(popoutBounds ?? { width: 400, height: 660 }) });
  }
}

// ---------- message handlers ----------

type ExtHandlers = { [K in 'menuData' | 'menuPasskey' | 'menuFill' | 'menuGenFill' | 'menuMissed' | 'menuUnlock' | 'surfaceAct' | 'promptData' | 'promptDismiss' | 'promptAct' | 'teachData' | 'teachAct' | 'startTeach' | 'openPopup' | 'siteRules' | 'removeRule']: (data: Api[K][0], sender: chrome.runtime.MessageSender) => Promise<Api[K][1]> };

export const inpageHandlers: ExtHandlers = {
  menuData: ({ token: t }, sender) => menuData(t, sender),
  menuPasskey: async ({ token: t }, sender) => {
    const s = await surface(t, sender);
    if (s.kind !== 'menu' || s.frameId !== 0) throw new S.UserError('Open the login menu on the requesting page.');
    await choosePasskey(s.tabId, s.url);
    await toCs(s, { lw: 'close', token: t });
    await dropSurface(t);
  },
  menuFill: ({ token: t, id, force, stay, approvedOrigins }, sender) => menuFill(t, id, !!force, !!stay, sender, approvedOrigins),
  menuGenFill: ({ token: t, password }, sender) => menuGenFill(t, password, sender),
  menuMissed: ({ token: t, id, act }, sender) => menuMissed(t, id, act, sender),
  menuUnlock: ({ token: t, pin }, sender) => menuUnlock(t, pin, sender),
  surfaceAct: async ({ token: t, act, w, h }, sender) => {
    // A frame whose record is gone (expired, extension updated) can still close: ask every frame of its tab to drop
    // the frame with this token. Only the page's own content script holds that token, so nothing else reacts.
    if (act === 'close' && !(await surfaces())[t] && sender.tab?.id != null) return void (await chrome.tabs.sendMessage(sender.tab.id, { lw: 'close', token: t } satisfies ToCs).catch(() => {}));
    const s = await surface(t, sender);
    if (act === 'size') return toCs(s, { lw: 'size', token: t, h: h ?? 0, ...(w ? { w } : {}) });
    await toCs(s, { lw: 'close', token: t });
    await dropSurface(t);
    if (act === 'teach') await toCs(s, { lw: 'teach' });
    if (act === 'hide') await patchSettings({ iconOffSites: [...(await getSettings()).iconOffSites.filter((x) => x !== hostOf(s.url)), hostOf(s.url)] });
  },
  promptData: async ({ token: t }, sender) => {
    const p = (await pendings())[t];
    if (!p || (sender.tab?.id != null && sender.tab.id !== p.tabId)) throw new S.UserError('This prompt has expired.');
    return promptData(t);
  },
  promptDismiss: async ({ token: t }, sender) => {
    const tabId = sender.tab?.id;
    if (tabId == null) return;
    // The card can outlive its pending record. Only dismiss a surface in the sender's own tab.
    const [p, s] = await Promise.all([pendings(), surfaces()]);
    if ((p[t] && p[t].tabId !== tabId) || (s[t] && (s[t].tabId !== tabId || s[t].kind !== 'prompt'))) return;
    await closePrompt(t, tabId);
  },
  promptAct: (a, sender) => promptAct(a, sender),
  teachData: async ({ token: t }, sender) => {
    const s = await surface(t, sender);
    const { account } = await local.get('account');
    return { site: siteName(hostOf(s.url)), server: account?.server ?? null, state: s.teach ?? { step: 1, username: null, password: null, totp: null } };
  },
  teachAct: ({ token: t, act }, sender) => teachAct(t, act, sender),
  startTeach: ({ tabId }) => startTeach(tabId),
  openPopup: () => openPopup(),
  siteRules: async () => (await local.get('siteRules')).siteRules ?? {},
  removeRule: async ({ host }) => {
    const { siteRules } = await local.get('siteRules');
    if (siteRules?.[host]) {
      delete siteRules[host];
      await local.set({ siteRules });
    }
    await refreshAll();
  },
};

type CsHandlers = { [K in keyof CsApi]: (data: CsApi[K][0], sender: chrome.runtime.MessageSender) => Promise<CsApi[K][1]> };

export const csHandlers: CsHandlers = {
  'cs:hello': async (_d, sender): Promise<CsHello> => {
    const host = hostOf(sender.url!);
    const [settings, { session }, { siteRules }] = await Promise.all([getSettings(), mem.get('session'), local.get('siteRules')]);
    let prompt: string | null = null;
    if (sender.frameId === 0) {
      // A prompt from before the page changed (form submits usually navigate).
      const all = await pendings();
      const mine = Object.entries(all).filter(([, p]) => p.tabId === sender.tab!.id && p.state === 'ask');
      prompt = mine.sort((a, b) => b[1].created - a[1].created)[0]?.[0] ?? null;
    }
    return {
      icon: settings.fieldIcon && !settings.iconOffSites.includes(host),
      forms: settings.fillForms,
      menuOnFocus: settings.menuOnFocus,
      locked: !session,
      rule: siteRules?.[host] ?? null,
      prompt,
      theme: settings.theme,
    };
  },
  'cs:open': async ({ kind, token: given, offer, gen }, sender) => {
    const s: Surface = { kind, tabId: sender.tab!.id!, frameId: sender.frameId!, url: sender.url!, created: Date.now() };
    if (kind === 'menu' && (offer === 'card' || offer === 'identity')) s.offer = offer;
    else if (kind === 'menu' && gen) s.gen = gen;
    if (kind === 'teach') s.teach = { step: 1, username: null, password: null, totp: null };
    if (kind === 'totp') return openTotpSurface(given, s);
    if (kind === 'prompt') {
      if (given && (await quiet())[given]?.tabId === s.tabId) {
        await editSurfaces((all) => void (all[given] = s));
        return { token: given, signIn: true, quiet: true };
      }
      const p = given ? (await pendings())[given] : null;
      if (!p || p.tabId !== s.tabId) throw new S.UserError('No prompt waiting.');
      if (p.state === 'ask' && p.kind !== 'locked') {
        // Asked again on a later page: the vault may have changed since the submit (saved another way, synced).
        const d = await decide(p.url, { username: p.username, password: p.password, current: p.current, isNew: false }, await getSettings());
        if (!d) {
          await setPending(given!, null);
          throw new S.UserError('Nothing to save.');
        }
        if (d.kind !== p.kind || d.itemId !== p.itemId) await setPending(given!, { ...p, ...d });
      }
      await editSurfaces((all) => void (all[given!] = s));
      return { token: given!, signIn: p.state === 'ask' && !!p.signIn };
    }
    return { token: await addSurface(s) };
  },
  'cs:submitted': (c, sender) => submitted(c, sender),
  'cs:menuUp': async ({ offer, w, h }, sender) => {
    if (!sender.frameId || (offer !== 'card' && offer !== 'identity')) return { ok: false };
    const r = (await chrome.tabs
      .sendMessage(sender.tab!.id!, { lw: 'menu-up', url: sender.url!, w, h, offer } satisfies ToCs, { frameId: 0 })
      .catch(() => null)) as { ok?: boolean } | null;
    return { ok: !!r?.ok };
  },
  'cs:twofa': (seen, sender) => twofaCs(seen, sender),
  'cs:userStep': async ({ username }, sender) => {
    const { stepUser } = await mem.get('stepUser');
    await mem.set({ stepUser: { ...(stepUser ?? {}), [sender.tab!.id!]: { host: hostOf(sender.url!), username, at: Date.now() } } });
  },
  'cs:teachState': async ({ token: t, state }, sender) => {
    let mine = false;
    await editSurfaces((all) => {
      const s = all[t];
      if (!s || s.tabId !== sender.tab!.id || s.frameId !== sender.frameId) return;
      all[t] = { ...s, teach: state };
      mine = true;
    });
    if (!mine) return;
    await chrome.runtime.sendMessage({ event: 'teach-state', token: t, state } satisfies { event: string; token: string; state: TeachState }).catch(() => {});
  },
  'cs:saveRule': async ({ rule }, sender) => {
    const host = hostOf(sender.url!);
    const { siteRules } = await local.get('siteRules');
    const clean: SiteRule = { username: rule.username, password: rule.password, totp: rule.totp, url: sender.url!.split(/[?#]/)[0]!, created: Date.now() };
    await local.set({ siteRules: { ...(siteRules ?? {}), [host]: clean } });
  },
  'cs:removeRule': async (_d, sender) => {
    const host = hostOf(sender.url!);
    const { siteRules } = await local.get('siteRules');
    if (siteRules?.[host]) {
      delete siteRules[host];
      await local.set({ siteRules });
    }
  },
  'cs:landed': async ({ token: t }, sender) => {
    const tabId = sender.tab!.id!;
    if (sender.frameId !== 0) return { show: false };
    let was = false;
    await editQuiet((all) => {
      const q = all[t];
      if (q?.tabId !== tabId) return;
      was = true;
      all[t] = { ...q, landed: true };
    });
    if (was) {
      // Unlocked in the meantime: it was waiting for this.
      if ((await mem.get('index')).index) void settleQuiet().catch(() => {});
      return { show: false };
    }
    const p = (await pendings())[t];
    return { show: p?.tabId === tabId && p.state === 'ask' };
  },
  'cs:closed': async ({ token: t }, sender) => {
    // Navigation keeps a pending save for the next page.
    const s = (await surfaces())[t];
    if (s && s.tabId === sender.tab!.id) await dropSurface(t);
  },
};

/** A tab closed: forget its surfaces and prompts. */
export async function forgetTab(tabId: number) {
  await editSurfaces((all) => {
    for (const [k, s] of Object.entries(all)) if (s.tabId === tabId) delete all[k];
  });
  await serial(async () => {
    const ps = await pendings();
    for (const [k, p] of Object.entries(ps)) if (p.tabId === tabId) delete ps[k];
    await mem.set({ pendingSaves: ps });
  });
  // A sign-in that went through is still checked at the next unlock, in whatever tab is in front then.
  await editQuiet((all) => {
    for (const [k, q] of Object.entries(all)) if (q.tabId === tabId && !q.landed) delete all[k];
  });
  await forgetTotpTab(tabId);
  const { stepUser } = await mem.get('stepUser');
  if (stepUser?.[tabId]) {
    delete stepUser[tabId];
    await mem.set({ stepUser });
  }
}

/** Alt+Shift+L: the frame with the focused login field opens the menu there. */
export async function openMenuCommand() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (tab?.id != null) await chrome.tabs.sendMessage(tab.id, { lw: 'open-menu' } satisfies ToCs).catch(() => {});
}

/** "Fill with Litewarden" on a field's right-click menu: the menu opens on that field, in its frame. */
export async function openMenuAt(tabId: number, frameId: number, offer?: 'card') {
  await chrome.tabs.sendMessage(tabId, { lw: 'open-menu', ctx: true, offer } satisfies ToCs, { frameId }).catch(() => {});
}

/** A page finished loading in a tab with an unanswered save prompt (the form submit navigated): show it there. */
export async function pushPrompt(tabId: number) {
  const { pendingSaves } = await mem.get('pendingSaves');
  const mine = Object.entries(pendingSaves ?? {}).filter(([, p]) => p.tabId === tabId && p.state === 'ask' && Date.now() - p.created < MAX_AGE);
  const last = mine.sort((a, b) => b[1].created - a[1].created)[0];
  if (last) return deliverPrompt(tabId, last[0]);
  const [waiting] = Object.entries(await quiet()).find(([, q]) => q.tabId === tabId && !q.landed) ?? [];
  if (waiting) await deliverPrompt(tabId, waiting);
}

/**
 * Keep offering a save prompt to the tab's top frame until the page there has opened it. One message isn't
 * enough: the content script runs at document_idle, which Chrome may schedule after the tab reports "complete",
 * and on a slow machine both the submit-time push and the load-time push can land before the new page is
 * listening (or on the old page while it unloads). Stops once a page has opened the prompt since this delivery
 * started (a surface record older than that belongs to a page that's gone, e.g. before a reload of the same URL),
 * when the prompt is no longer waiting, or after DELIVER_FOR ms.
 */
const DELIVER_FOR = 8000;
/** Running deliveries: token key -> when the latest request for it arrived. */
const delivering = new Map<string, number>();
async function deliverPrompt(tabId: number, t: string) {
  const key = `${tabId}:${t}`;
  // Already running (e.g. the submit's delivery when the next page finishes loading): a newer request moves the
  // loop's "since" forward, so a surface opened by the page that's now gone no longer counts as delivered.
  if (delivering.has(key)) return void delivering.set(key, Date.now());
  delivering.set(key, Date.now());
  try {
    for (;;) {
      if (Date.now() > delivering.get(key)! + DELIVER_FOR) return;
      if ((await pendings())[t]?.state !== 'ask' && (await quiet())[t]?.landed !== false) return;
      if (!(await chrome.tabs.get(tabId).catch(() => null))) return;
      const shown = (await surfaces())[t];
      // Read now, not before the waits above: the next page may have finished loading during them.
      if (shown && shown.tabId === tabId && shown.created >= delivering.get(key)!) return;
      await toCs({ tabId, frameId: 0 }, { lw: 'prompt', token: t });
      await new Promise((r) => setTimeout(r, 250));
    }
  } finally {
    delivering.delete(key);
  }
}
