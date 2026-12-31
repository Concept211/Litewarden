// SPDX-License-Identifier: GPL-3.0-only
// The unlocked session lives here: sign in, unlock (PIN or master password), lock, sync, and the decrypted
// list index the popup reads. Keys stay in chrome.storage.session (memory) so a killed service worker can resume.
import {
  Api,
  ApiError,
  CipherType,
  DecryptError,
  LitewardenError,
  ServerUnreachable,
  TwoFactorRequired,
  WeakKdf,
  WrongPassword,
  b64decode,
  b64encode,
  buildFileSend,
  buildTextSend,
  checkKdf,
  decryptItem,
  decryptListItem,
  encryptDraft,
  serverMessage,
  validateDraft,
  iconDomain,
  loadKeys,
  normalizeServerUrl,
  MAX_SHARE_BYTES,
  SHARE_DATE_ERR,
  SHARE_MAX_MS,
  parseLoose,
  readShare,
  resolveUrl,
  sendLink,
  sharePolicy,
  sortShares,
  unlockWithPassword,
  webCrypto as C,
  type Cipher,
  type Draft,
  type FullItem,
  type Keys,
  type LoginResponse,
  type SendRecord,
  type ShareOptions,
  type SharePolicy,
  type ShareRow,
  type SymKey,
  type SyncResponse,
  type Tokens,
} from '../../core';
import { canAddPasskey, decryptPasskey, encryptPasskey, passkeyChoice } from '../../core/passkeys';
import { matchesPage } from '../../core/urlmatch';
import type { Passkey, PasskeyChoice } from '../../shared/passkeys';
import { walletOf } from '../../core/wallet';
import type { Folder, ItemDetail, Progress, ShareMade, ShareUpload, StateInfo } from '../../shared/messages';
import { dropKey, seal, unseal } from '../../shared/vaultkey';
import { getSettings, local, mem, type Account, type IndexItem, type Session, type SessionStore } from '../../shared/store';

export class UserError extends LitewardenError {
  override name = 'UserError';
}
export class LockedOut extends LitewardenError {
  override name = 'LockedOut';
}
export class WrongPin extends LitewardenError {
  override name = 'WrongPin';
}
export class RepromptNeeded extends LitewardenError {
  override name = 'RepromptNeeded';
}

const PW_TRIES = 5;
const PW_WAIT_MS = 60_000;
const PIN_TRIES = 5;

// ---------- small helpers ----------

let apiCache: Api | null = null;
/** Goes up when an account's data is wiped: work that started before then must not write any of it back. */
let accountEpoch = 0;
export async function api(): Promise<Api> {
  const { account, tokens } = await local.get('account', 'tokens');
  if (!account) throw new UserError('Not signed in.');
  if (!apiCache || apiCache.base !== account.server) {
    const born = accountEpoch;
    apiCache = new Api(account.server, { deviceId: account.deviceId, tokens: tokens ?? null, onTokens: (t) => void (born === accountEpoch && local.set({ tokens: t })) });
  } else {
    apiCache.tokens = tokens ?? apiCache.tokens;
  }
  return apiCache;
}

export function broadcast(ev: Progress): void {
  chrome.runtime.sendMessage({ event: 'progress', ...ev }).catch(() => {});
}

/** Rebuild SymKeys from the session (cheap; CryptoKeys import lazily). */
let keysCache: { at: number; keys: Keys } | null = null;
export async function sessionKeys(): Promise<Keys> {
  const { session } = await mem.get('session');
  if (!session) throw new UserError('Litewarden is locked.');
  if (keysCache?.at === session.unlockedAt) return keysCache.keys;
  const orgKeys = new Map<string, SymKey>();
  for (const [id, raw] of Object.entries(session.orgKeys)) orgKeys.set(id, C.symKey(b64decode(raw)));
  const keys: Keys = { userKey: C.symKey(b64decode(session.userKey)), privateKeys: null, orgKeys, orgKeyErrors: new Map() };
  keysCache = { at: session.unlockedAt, keys };
  return keys;
}

let vaultCache: SyncResponse | null = null;
export async function vault(): Promise<SyncResponse> {
  if (vaultCache) return vaultCache;
  const { vault: v } = await local.get('vault');
  if (!v) throw new UserError('No vault on this device yet. Sync first.');
  vaultCache = v;
  return v;
}

// ---------- state ----------

export async function state(): Promise<StateInfo> {
  const [{ account }, { session, pinWrapped, lockout }, l, settings] = await Promise.all([
    local.get('account'),
    mem.get('session', 'pinWrapped', 'lockout'),
    local.get('pinWrapped'),
    getSettings(),
  ]);
  let status: StateInfo['status'] = !account ? 'new' : session ? 'unlocked' : 'locked';
  if (status === 'unlocked' && session?.lockAt && session.lockAt < Date.now()) {
    await lock();
    status = 'locked';
  }
  return {
    status,
    email: account?.email ?? null,
    server: account?.server ?? null,
    serverName: account?.serverInfo.name ?? null,
    serverVersion: account?.serverInfo.version ?? null,
    pinEnabled: !!(pinWrapped ?? l.pinWrapped),
    pwUntil: lockout && lockout.pwUntil > Date.now() ? lockout.pwUntil : 0,
    pwFails: lockout?.pwFails ?? 0,
    settings,
  };
}

// ---------- first run ----------

export async function checkServer(url: string) {
  let base: string;
  try {
    base = normalizeServerUrl(url);
  } catch {
    throw new UserError('Enter the full address, like https://vault.example.com');
  }
  const a = new Api(base);
  const info = await Promise.race([
    a.serverInfo(),
    new Promise<never>((_, rej) => setTimeout(() => rej(new ServerUnreachable(base)), 8000)),
  ]);
  return { ...info, url: base };
}

export async function login(p: { server: string; email: string; password: string; twoFactor?: { provider: number; token: string; remember: boolean } }) {
  const server = normalizeServerUrl(p.server);
  const email = p.email.trim().toLowerCase();
  const { account: prev, twoFactorRemember, deviceId: savedId } = await local.get('account', 'twoFactorRemember', 'deviceId');
  const deviceId = savedId ?? prev?.deviceId ?? crypto.randomUUID();
  if (!savedId) await local.set({ deviceId });
  const a = new Api(server, { deviceId });
  const serverInfo = await a.serverInfo();
  if (serverInfo.tooOld) {
    throw new UserError(`This server runs Vaultwarden ${serverInfo.version}. Litewarden needs 1.35.0 or later. Update Vaultwarden, then try again.`);
  }
  const kdf = await a.prelogin(email);
  // Below Bitwarden's own hard floor: stop before the password is used for anything.
  const floor = checkKdf(kdf);
  if (floor.level === 'refuse') throw new WeakKdf(floor.reasons.join(', '));
  const masterKey = await C.deriveMasterKey(p.password, email, kdf);
  const hash = await C.masterPasswordHash(masterKey, p.password);
  let tf = p.twoFactor ? { provider: p.twoFactor.provider, token: p.twoFactor.token.replace(/\s/g, ''), remember: p.twoFactor.remember } : undefined;
  const remembered = twoFactorRemember?.[email];
  if (!tf && remembered) tf = { provider: 5, token: remembered, remember: false };
  let tok: LoginResponse;
  try {
    tok = await a.loginPassword(email, hash, tf);
  } catch (err) {
    if (tf?.provider === 5) {
      // The remembered-device token expired: drop it and ask for a code.
      const next = { ...twoFactorRemember };
      delete next[email];
      await local.set({ twoFactorRemember: next });
      tok = await a.loginPassword(email, hash);
    } else throw err;
  }
  const remember = (tok as Record<string, unknown>).TwoFactorToken;
  if (typeof remember === 'string' && remember) await local.set({ twoFactorRemember: { ...twoFactorRemember, [email]: remember } });

  const stretched = await C.stretchMasterKey(masterKey);
  if (!tok.Key) throw new UserError('The server did not send the account key.');
  const userKey = C.symKey(await C.decryptBytes(tok.Key, stretched));
  // A different account replaces everything from the old one.
  if (prev && (prev.email !== email || prev.server !== server)) await wipeLocalVault();
  const account: Account = {
    server,
    email,
    userId: '',
    name: null,
    kdf: { kdf: kdf.kdf, kdfIterations: kdf.kdfIterations, kdfMemory: kdf.kdfMemory ?? null, kdfParallelism: kdf.kdfParallelism ?? null },
    encUserKey: tok.Key,
    encPrivateKey: tok.PrivateKey ?? null,
    deviceId,
    serverInfo,
  };
  await local.set({ account, tokens: a.tokens as Tokens });
  apiCache = a;
  a.tokens = a.tokens ?? (tok as Tokens);
  await startSession(userKey);
  await syncNow(true);
  return { status: 'ok' as const };
}

async function wipeLocalVault() {
  accountEpoch++;
  vaultCache = null;
  keysCache = null;
  await local.remove('vault', 'lastSync', 'lastSyncError', 'lastSyncErrorName', 'recent', 'pinWrapped', 'persistedSession', 'tokens', 'generated');
  await dropKey();
  await mem.remove('session', 'index', 'indexCount', 'recentItems', 'notes', 'tabMatches', 'iconCache', 'pinWrapped', 'failures', 'popupWhere', 'known', 'knownNames', 'quietSaves');
}

// ---------- unlock / lock ----------

async function startSession(userKey: SymKey, orgKeys: Record<string, string> = {}) {
  const settings = await getSettings();
  const now = Date.now();
  const session: Session = {
    userKey: b64encode(userKey.raw),
    orgKeys,
    unlockedAt: now,
    lockAt: settings.lockMinutes ? now + settings.lockMinutes * 60_000 : null,
  };
  lockEpoch++;
  await mem.set({ session, lockout: { pwFails: 0, pwUntil: 0, pinFails: 0 } });
  if (!settings.lockOnClose) await persistSession(session);
  await armAutoLock();
  onLockChange?.(true);
}

/** The master password against the account, with the 5-tries-then-a-minute lockout. Returns the user key. */
async function checkMasterPassword(password: string): Promise<SymKey> {
  const [{ account }, { lockout }] = await Promise.all([local.get('account'), mem.get('lockout')]);
  if (!account) throw new UserError('Not signed in.');
  const floor = checkKdf(account.kdf);
  if (floor.level === 'refuse') throw new WeakKdf(floor.reasons.join(', '));
  const lo = lockout ?? { pwFails: 0, pwUntil: 0, pinFails: 0 };
  if (lo.pwUntil > Date.now()) throw new LockedOut('Too many tries. Wait a minute, then try again.', { cause: lo.pwUntil });
  let userKey: SymKey;
  try {
    ({ userKey } = await unlockWithPassword(C, password, account.email, account.kdf, account.encUserKey));
  } catch (err) {
    if (!(err instanceof DecryptError) && !(err instanceof Error && /decrypt|mac/i.test(err.message))) throw err;
    const pwFails = lo.pwFails + 1;
    const pwUntil = pwFails >= PW_TRIES ? Date.now() + PW_WAIT_MS : 0;
    await mem.set({ lockout: { ...lo, pwFails: pwUntil ? 0 : pwFails, pwUntil } });
    if (pwUntil) throw new LockedOut('Too many tries. You can try again in 1 minute.', { cause: pwUntil });
    const left = PW_TRIES - pwFails;
    const e = new WrongPassword();
    e.message = `That's not the master password for ${account.email}. Check Caps Lock and try again. ${left} ${left === 1 ? 'try' : 'tries'} left before a 1-minute wait.`;
    throw e;
  }
  return userKey;
}

export async function unlockPassword(password: string) {
  const userKey = await checkMasterPassword(password);
  await startSession(userKey);
  await rebuildFromLocal().catch(() => {});
  void syncNow(false).catch(() => {});
  return { status: 'ok' as const };
}

/** PIN -> account KDF (salted with the email) -> stretched key that wraps the user key. */
async function pinKey(pin: string, account: Account) {
  return C.stretchMasterKey(await C.deriveMasterKey(pin, account.email, account.kdf));
}

export async function setPin(pin: string | null) {
  const { account } = await local.get('account');
  if (!account) throw new UserError('Not signed in.');
  if (pin == null) {
    await mem.set({ pinWrapped: null });
    await local.set({ pinWrapped: null });
    return;
  }
  if (!/^\d{6}$/.test(pin)) throw new UserError('The PIN is 6 digits.');
  const keys = await sessionKeys();
  const wrapped = await C.encryptBytes(keys.userKey.raw, await pinKey(pin, account));
  const settings = await getSettings();
  await mem.set({ pinWrapped: wrapped });
  await local.set({ pinWrapped: settings.pinSurvivesRestart ? wrapped : null });
}

export async function unlockPin(pin: string) {
  const [{ account, pinWrapped: diskPin }, { pinWrapped: memPin, lockout }] = await Promise.all([local.get('account', 'pinWrapped'), mem.get('pinWrapped', 'lockout')]);
  const wrapped = memPin ?? diskPin;
  if (!account) throw new UserError('Not signed in.');
  if (!wrapped) throw new UserError('PIN unlock is off. Use your master password.');
  const lo = lockout ?? { pwFails: 0, pwUntil: 0, pinFails: 0 };
  let raw: Uint8Array;
  try {
    raw = await C.decryptBytes(wrapped, await pinKey(pin, account));
  } catch {
    const pinFails = lo.pinFails + 1;
    if (pinFails >= PIN_TRIES) {
      await mem.set({ pinWrapped: null, lockout: { ...lo, pinFails: 0 } });
      await local.set({ pinWrapped: null });
      throw new WrongPin('Too many wrong PINs, so PIN unlock is now off. Use your master password, then set the PIN again in Settings.', {
        cause: 'disabled',
      });
    }
    await mem.set({ lockout: { ...lo, pinFails } });
    const left = PIN_TRIES - pinFails;
    throw new WrongPin(`Wrong PIN. ${left} ${left === 1 ? 'try' : 'tries'} left, then you'll need the master password.`);
  }
  await startSession(C.symKey(raw));
  await rebuildFromLocal().catch(() => {});
  void syncNow(false).catch(() => {});
  return { status: 'ok' as const };
}

/**
 * Lock always wins. lock() bumps this synchronously, before its first await. Anything that reads the session or
 * decrypted data and then awaits (touch, sync, live pushes, tab matching) captures epoch() before its first await
 * and writes session or decrypted data only through writeIfUnlocked: a write that started before a lock would
 * otherwise put back what the lock just removed (seen on CI: Lock clicked while the popup's touch was in flight).
 * chrome.storage applies writes in call order, so a write issued before lock() runs is removed by it.
 */
let lockEpoch = 0;
export const epoch = () => lockEpoch;
export async function writeIfUnlocked(e: number, data: Partial<SessionStore>): Promise<boolean> {
  if (e !== lockEpoch) return false;
  await mem.set(data);
  return true;
}

export let onLockChange: ((unlocked: boolean) => void) | null = null;
export const setLockListener = (fn: (unlocked: boolean) => void) => (onLockChange = fn);

let mirrorRevision = 0;

/**
 * Mirror the session to disk (or remove the mirror). What lands in storage.local is sealed under a key content
 * scripts can't reach (see vaultkey.ts), never the raw user key.
 */
export async function persistSession(session: Session | null): Promise<void> {
  const revision = ++mirrorRevision;
  if (!session) {
    await local.set({ persistedSession: null });
    await dropKey();
    return;
  }
  const e = epoch();
  const sealed = await seal(session);
  // A lock, settings change or newer deadline can supersede an in-flight seal.
  if (e === epoch() && revision === mirrorRevision) await local.set({ persistedSession: sealed });
}

export async function lock() {
  lockEpoch++;
  keysCache = null;
  confirmed.clear();
  await mem.remove('session', 'index', 'indexCount', 'recentItems', 'notes', 'tabMatches', 'failures', 'popupWhere');
  await persistSession(null);
  await chrome.alarms.clear('autolock');
  onLockChange?.(false);
}

export async function logout() {
  accountEpoch++; // first: a sync on its way back from the server stops here
  await lock();
  // In line with the vault's other writers, so one already part way through finishes first and is wiped with the rest.
  await oneAtATime(async () => {
    await wipeLocalVault();
    await local.remove('account', 'tokens');
  });
  apiCache = null;
}

/** Push the auto-lock deadline out (called on every popup action). */
export async function touch() {
  const e = epoch();
  const { session } = await mem.get('session');
  if (!session) return;
  const settings = await getSettings();
  const lockAt = settings.lockMinutes ? Date.now() + settings.lockMinutes * 60_000 : null;
  if (session.lockAt === lockAt) return;
  session.lockAt = lockAt;
  if (!(await writeIfUnlocked(e, { session })) || e !== epoch()) return;
  await Promise.all([armAutoLock(), settings.lockOnClose ? undefined : persistSession(session)]);
}

export async function armAutoLock() {
  const { session } = await mem.get('session');
  await chrome.alarms.clear('autolock');
  if (session?.lockAt) await chrome.alarms.create('autolock', { when: session.lockAt });
}

/** Restore only after browser startup or extension update, never on a routine worker wake. */
export async function restoreOnStartup() {
  const e = epoch();
  const [{ persistedSession, pinWrapped }, settings] = await Promise.all([local.get('persistedSession', 'pinWrapped'), getSettings()]);
  if (pinWrapped && settings.pinSurvivesRestart) await writeIfUnlocked(e, { pinWrapped });
  if (settings.lockOnClose || !persistedSession || e !== epoch()) return;
  const legacy = 'userKey' in persistedSession;
  const session = legacy ? persistedSession : await unseal(persistedSession);
  if (!session || e !== epoch()) return;

  // Older builds didn't update the mirror when the user changed "Lock after".
  if (!settings.lockMinutes) session.lockAt = null;
  else session.lockAt ??= session.unlockedAt + settings.lockMinutes * 60_000;
  if (session.lockAt !== null && session.lockAt <= Date.now()) return lock();
  if (legacy) await persistSession(session);
  if (!(await writeIfUnlocked(e, { session }))) return;
  await armAutoLock();
  await rebuildFromLocal().catch(() => {});
  if (e === epoch()) onLockChange?.(true);
}

// ---------- sync + index ----------

let syncing: Promise<{ count: number; changed: number }> | null = null;

export function syncNow(report: boolean) {
  syncing ??= doSync(report).finally(() => (syncing = null));
  return syncing;
}
/** The sync that's running, if any. */
export const syncInFlight = () => syncing;

/**
 * Writers of the local vault and index run one at a time. Each reads the index, changes it and writes it back, so two
 * that overlap (two live pushes for items made at once on another device, or a push landing during a sync) would
 * each write their own copy and the later one would drop the other's item.
 */
let localChain: Promise<unknown> = Promise.resolve();
export function oneAtATime<T>(fn: () => Promise<T>): Promise<T> {
  const r = localChain.then(fn, fn);
  localChain = r.catch(() => {});
  return r;
}

/** Plain words for a failed sync. A server that answered with an error isn't one that can't be reached. */
function syncError(err: unknown, server: string): Error {
  if (err instanceof ApiError) {
    const host = server.replace(/^https?:\/\//, '');
    return new UserError(err.status === 429 ? `${host} is limiting requests right now. Wait a minute, then try again.` : `${host} answered with an error (HTTP ${err.status}).`);
  }
  return err instanceof Error ? err : new Error(String(err));
}

async function doSync(report: boolean) {
  const signedIn = accountEpoch;
  const a = await api();
  if (report) broadcast({ phase: 'sync', done: 0, total: 0 });
  let data: SyncResponse;
  try {
    data = await a.sync();
  } catch (err) {
    const e = syncError(err, a.base);
    if (signedIn === accountEpoch) await local.set({ lastSyncError: e.message, lastSyncErrorName: e.name });
    throw e;
  }
  // Signed out while the server was answering: writing this would put the account and vault back.
  return oneAtATime(async () => (signedIn === accountEpoch ? storeSync(data, report) : { count: 0, changed: 0 }));
}

async function storeSync(data: SyncResponse, report: boolean) {
  const { vault: old } = await local.get('vault');
  const oldRev = new Map((old?.ciphers ?? []).map((c) => [c.id, c.revisionDate]));
  const changed = data.ciphers.filter((c) => oldRev.get(c.id) !== c.revisionDate).length + Math.max(0, (old?.ciphers.length ?? 0) - data.ciphers.length);
  vaultCache = data;
  const { account } = await local.get('account');
  if (account) {
    account.userId = data.profile.id;
    account.name = (data.profile as { name?: string | null }).name ?? null;
    account.encUserKey = data.profile.key || account.encUserKey;
    account.encPrivateKey = data.profile.privateKey ?? account.encPrivateKey;
  }
  await local.set({ vault: data, lastSync: Date.now(), lastSyncError: null, lastSyncErrorName: null, ...(account ? { account } : {}) });
  await buildIndex(data, report);
  return { count: data.ciphers.filter((c) => !c.deletedDate).length, changed };
}

async function rebuildFromLocal() {
  const v = await vault();
  await buildIndex(v, false);
}

/** Decrypt the list stage for every item in chunks (progress for the first-run screen), then notes for search. */
async function buildIndex(data: SyncResponse, report: boolean) {
  const e = epoch();
  const { session } = await mem.get('session');
  if (!session) return;
  const base = await sessionKeys();
  const keys = await loadKeys(C, data, base.userKey);
  // Persist org keys into the session so a woken worker doesn't redo RSA.
  const orgKeys: Record<string, string> = {};
  for (const [id, k] of keys.orgKeys) orgKeys[id] = b64encode(k.raw);
  session.orgKeys = orgKeys;
  if (!(await writeIfUnlocked(e, { session }))) return;
  keysCache = { at: session.unlockedAt, keys };

  const live = data.ciphers.filter((c) => !c.deletedDate);
  const items: IndexItem[] = [];
  const failures: Array<{ id: string; message: string }> = [];
  const CHUNK = 250;
  for (let i = 0; i < live.length; i += CHUNK) {
    const part = live.slice(i, i + CHUNK);
    await Promise.all(
      part.map(async (c) => {
        try {
          const li = await decryptListItem(C, c, keys);
          items.push({ ...li, domain: li.type === CipherType.Login ? iconDomain(li.uris) : null, hosts: hostsOf(li.uris) });
        } catch (err) {
          failures.push({ id: c.id, message: err instanceof Error ? err.message : String(err) });
        }
      }),
    );
    if (report) broadcast({ phase: 'decrypt', done: Math.min(live.length, i + CHUNK), total: live.length });
  }
  items.sort((x, y) => x.name.localeCompare(y.name));
  if (!(await writeIfUnlocked(e, { index: items, indexCount: items.length, failures, tabMatches: {} }))) return;
  await refreshRecentItems(items, e);
  if (report) broadcast({ phase: 'done', done: items.length, total: live.length });
  onIndexChange?.();
  void buildNotes(live, keys, e);
}

async function buildNotes(live: Cipher[], keys: Keys, e: number) {
  const notes: Record<string, string> = {};
  await Promise.all(
    live
      .filter((c) => c.notes)
      .map(async (c) => {
        try {
          const it = await decryptItemNotes(c, keys);
          if (it) notes[c.id] = it;
        } catch {
          // already reported by the list stage if the key is bad
        }
      }),
  );
  await writeIfUnlocked(e, { notes });
}

/** An item's notes, for search. Not for re-prompt items: their notes are often where a seed phrase or a PIN lives. */
async function decryptItemNotes(c: Cipher, keys: Keys) {
  const base = c.organizationId ? keys.orgKeys.get(c.organizationId) : keys.userKey;
  if (!base || !c.notes || c.reprompt === 1) return null;
  const k = c.key ? C.symKey(await C.decryptBytes(c.key, base)) : base;
  return C.decryptString(c.notes, k);
}

export let onIndexChange: (() => void) | null = null;
export const setIndexListener = (fn: () => void) => (onIndexChange = fn);

function hostsOf(uris: Array<{ uri: string }>): string[] {
  const out: string[] = [];
  for (const u of uris) {
    const p = parseLoose(u.uri);
    const h = p ? p.hostname : u.uri;
    if (h && !out.includes(h)) out.push(h);
  }
  return out;
}

// ---------- items ----------

export async function fullItem(id: string): Promise<FullItem> {
  const [keys, v] = await Promise.all([sessionKeys(), vault()]);
  const c = v.ciphers.find((x) => x.id === id);
  if (!c) throw new UserError('That item is no longer in the vault. Sync and try again.');
  return decryptItem(C, c, keys);
}

export async function recordUse(id: string) {
  const { recent } = await local.get('recent');
  await local.set({ recent: [id, ...(recent ?? []).filter((x) => x !== id)].slice(0, 20) });
  await refreshRecentItems();
}

/** Keep the few most recently used items in the session, so the popup's first paint never reads the full index. */
async function refreshRecentItems(index?: IndexItem[], e = epoch()) {
  const [{ recent }, m] = await Promise.all([local.get('recent'), index ? Promise.resolve({ index }) : mem.get('index')]);
  if (!m.index) return;
  const byId = new Map(m.index.map((i) => [i.id, i]));
  await writeIfUnlocked(e, { recentItems: (recent ?? []).map((id) => byId.get(id)).filter((x): x is IndexItem => !!x).slice(0, 8) });
}

// ---------- master password re-prompt ----------

/**
 * Items whose re-prompt was answered, and until when. Worker memory only, so a lock, a restart or five minutes
 * forgets them. A PIN never answers a re-prompt: only the master password does, the way the official apps work.
 */
const confirmed = new Map<string, number>();
const CONFIRM_MS = 5 * 60_000;

export const isConfirmed = (id: string) => (confirmed.get(id) ?? 0) > Date.now();
/** Opened with the master password, or just saved from the popup (the user had the secrets in front of them). */
export const markConfirmed = (id: string) => void confirmed.set(id, Date.now() + CONFIRM_MS);

/** This item asks for the master password and it hasn't been typed for it in the last few minutes. */
export async function needsReprompt(id: string): Promise<boolean> {
  const c = (await vault()).ciphers.find((x) => x.id === id);
  return c?.reprompt === 1 && !isConfirmed(id);
}

export async function assertConfirmed(id: string): Promise<void> {
  if (await needsReprompt(id)) throw new RepromptNeeded('Type your master password to use this item.');
}

/** Fresh verification only: a passkey prompt never opens the item in the popup. */
export async function verifyPasskeyPassword(password: string): Promise<void> {
  const e = epoch();
  await sessionKeys();
  await checkMasterPassword(password);
  const { lockout } = await mem.get('lockout');
  await writeIfUnlocked(e, { lockout: { ...(lockout ?? { pwUntil: 0, pinFails: 0 }), pwFails: 0, pwUntil: 0 } });
  if (epoch() !== e) throw new UserError('Litewarden is locked.');
}

export async function confirmItem(id: string, password: string) {
  await verifyPasskeyPassword(password);
  markConfirmed(id);
  return { status: 'ok' as const };
}

/** What a locked re-prompt item shows: its name and folder, and a wallet's network and address (both public). */
function lockedView(it: FullItem): FullItem {
  const w = it.type === CipherType.SecureNote ? walletOf(it.fields) : null;
  const open = w ? [w.at.network, w.at.address].filter((i): i is number => i !== undefined && it.fields![i]!.type === 0) : [];
  return { id: it.id, type: it.type, orgId: it.orgId, folderId: it.folderId, name: it.name, notes: null, fields: open.map((i) => it.fields![i]!) };
}

// ---------- item view, edit, new, trash ----------

let foldersCache: { rev: SyncResponse; list: Folder[] } | null = null;
export async function folders(): Promise<Folder[]> {
  const [keys, v] = await Promise.all([sessionKeys(), vault()]);
  if (foldersCache?.rev === v) return foldersCache.list;
  const list: Folder[] = [];
  for (const f of v.folders ?? []) {
    const name = await C.decryptString(f.name, keys.userKey).catch(() => null);
    if (name != null) list.push({ id: f.id, name });
  }
  list.sort((a, b) => a.name.localeCompare(b.name));
  foldersCache = { rev: v, list };
  return list;
}

export async function itemDetail(id: string): Promise<ItemDetail> {
  const [keys, v] = await Promise.all([sessionKeys(), vault()]);
  const c = v.ciphers.find((x) => x.id === id && !x.deletedDate);
  if (!c) throw new UserError('That item is no longer in the vault. Sync and try again.');
  const locked = c.reprompt === 1 && !isConfirmed(id);
  const full = await decryptItem(C, c, keys);
  const item = locked ? lockedView(full) : full;
  const folder = c.folderId ? (await folders()).find((f) => f.id === c.folderId) : null;
  const org = c.organizationId ? v.profile.organizations.find((o) => o.id === c.organizationId) : null;
  return {
    item,
    folderName: folder?.name ?? null,
    revisionDate: c.revisionDate ?? null,
    creationDate: c.creationDate ?? null,
    // Organization items carry the server's verdict; personal items are always editable.
    canEdit: c.organizationId ? c.edit !== false : true,
    orgName: org?.name ?? null,
    passwordHistoryCount: Array.isArray(c.passwordHistory) ? c.passwordHistory.length : 0,
    reprompt: c.reprompt ?? 0,
    locked,
  };
}

/** Plain words for a failed write. The editor stays open with the user's changes either way. */
function writeError(err: unknown, server: string, verb: string): Error {
  const host = server.replace(/^https?:\/\//, '');
  if (err instanceof ServerUnreachable) return new UserError(`Can't reach ${host}, so nothing was ${verb}. Your changes are still here; try again when the server is back.`);
  if (err instanceof ApiError) {
    const msg = serverMessage(err.body).replace(/\.+$/, '');
    if (/out of date|revision/i.test(msg)) return new UserError('This item changed on another device after you opened it. Nothing was saved. Close the editor, sync, then make the change again.');
    if (err.status === 401 || err.status === 403) return new UserError(`${host} said you're not allowed to change this item.${msg ? ` (${msg})` : ''}`);
    if (err.status === 429) return new UserError('The server is limiting requests right now. Wait a minute, then save again.');
    return new UserError(`${host} didn't accept it${msg ? `: ${msg}` : ` (HTTP ${err.status})`}. Nothing was ${verb}.`);
  }
  return err instanceof Error ? err : new Error(String(err));
}

export async function saveItem(id: string | null, draft: Draft): Promise<{ id: string }> {
  const bad = validateDraft(draft);
  if (bad) throw new UserError(bad);
  const [keys, v, { account }] = await Promise.all([sessionKeys(), vault(), local.get('account')]);
  if (!account) throw new UserError('Not signed in.');
  const original = id ? (v.ciphers.find((x) => x.id === id && !x.deletedDate) ?? null) : null;
  if (id && !original) throw new UserError('That item is no longer in the vault. Sync and try again.');
  if (original?.organizationId && original.edit === false) throw new UserError("You can view this organization item but not change it.");
  const body = await encryptDraft(C, draft, keys, { original, encryptedFor: account.userId || v.profile.id });
  const saved = await writeCipher(await api(), id, body);
  await upsertLocal(saved);
  return { id: saved.id };
}

async function writeCipher(a: Api, id: string | null, body: Record<string, unknown>) {
  try {
    return id ? await a.updateCipher(id, body) : await a.createCipher(body);
  } catch (err) {
    throw writeError(err, a.base, 'saved');
  }
}

// ---------- passkeys ----------

export async function passkeyMatches(rpId: string, allow: string[]): Promise<PasskeyChoice[]> {
  const e = epoch();
  const [keys, v] = await Promise.all([sessionKeys(), vault()]);
  const candidates = v.ciphers.filter((c) => Array.isArray(c.login?.fido2Credentials) && c.login.fido2Credentials.length);
  // One corrupt or inaccessible cipher must not hide the rest of the user's passkeys.
  const choices = await Promise.all(candidates.map((c) => passkeyChoice(C, c, keys, rpId, allow).catch(() => null)));
  if (epoch() !== e) throw new UserError('Litewarden is locked.');
  return choices.filter((choice): choice is PasskeyChoice => !!choice);
}

export async function passkeyTargets(origin: string): Promise<PasskeyChoice[]> {
  const e = epoch();
  const [v, { session, index }] = await Promise.all([vault(), mem.get('session', 'index')]);
  if (!session || epoch() !== e) throw new UserError('Litewarden is locked.');
  const matches = new Map<string, IndexItem>();
  for (const item of index ?? []) {
    if (item.type === CipherType.Login && matchesPage(item.uris, origin)) matches.set(item.id, item);
  }
  const choices: PasskeyChoice[] = [];
  for (const cipher of v.ciphers) {
    const item = matches.get(cipher.id);
    if (item && canAddPasskey(cipher)) choices.push({ id: item.id, name: item.name, username: item.username ?? '', reprompt: cipher.reprompt === 1 });
  }
  return choices;
}

export async function readPasskey(id: string, rpId: string, allow: string[]): Promise<Passkey> {
  const e = epoch();
  const [keys, v] = await Promise.all([sessionKeys(), vault()]);
  const item = v.ciphers.find((c) => c.id === id);
  if (!item) throw new UserError('This passkey is no longer available.');
  const key = await decryptPasskey(C, item, keys, rpId, allow);
  if (epoch() !== e || vaultCache !== v || !v.ciphers.includes(item)) throw new UserError('The vault changed. Try again.');
  return key;
}

// Two approvals must not race each other to replace the same empty credential list.
const addingPasskey = new Set<string>();

export async function savePasskey(passkey: Passkey, origin: string, id: string | null): Promise<void> {
  const e = epoch();
  const signedIn = accountEpoch;
  if (id !== null && addingPasskey.has(id)) throw new UserError('Already adding a passkey to this login.');
  if (id !== null) addingPasskey.add(id);
  try {
    const [keys, v, account, a] = await Promise.all([sessionKeys(), vault(), requireAccount(), api()]);
    const original = id === null ? null : v.ciphers.find((c) => c.id === id);
    if (original === undefined) throw new UserError('That login is no longer in the vault.');
    const body = await encryptPasskey(C, passkey, origin, keys, { original, encryptedFor: account.userId || v.profile.id });
    if (epoch() !== e || signedIn !== accountEpoch || vaultCache !== v || (original && !v.ciphers.includes(original))) throw new UserError('The vault changed. Try again.');
    const saved = await writeCipher(a, id, body);
    const credentials = saved.login?.fido2Credentials;
    const sent = body.login.fido2Credentials[0]!;
    if (!Array.isArray(credentials) || !credentials.some((c) => c?.credentialId === sent.credentialId && c.keyValue === sent.keyValue)) throw new UserError('The server did not save the passkey.');
    await oneAtATime(async () => {
      if (epoch() !== e || signedIn !== accountEpoch) throw new UserError('The vault changed. Try again.');
      await upsertLocalNow(saved);
    });
  } finally {
    if (id !== null) addingPasskey.delete(id);
  }
}

export async function trashItem(id: string): Promise<void> {
  const { account } = await local.get('account');
  if (!account) throw new UserError('Not signed in.');
  try {
    await (await api()).trashCipher(id);
  } catch (err) {
    throw writeError(err, account.server, 'deleted');
  }
  await removeLocal(id);
}

/**
 * A live push about one item: fetch just that item (or drop it) instead of a full sync. Throws when the item can't
 * be fetched, so the caller can fall back to a full sync.
 */
export async function applyCipherPush(id: string, removed: boolean): Promise<void> {
  if (!(await mem.get('session')).session) return;
  if (removed) await removeLocal(id);
  else await upsertLocal(await (await api()).req<Cipher>('GET', `/api/ciphers/${encodeURIComponent(id)}`));
  // The vault on this device now matches the server as of this moment.
  await local.set({ lastSync: Date.now(), lastSyncError: null, lastSyncErrorName: null });
}

/** Put one changed cipher into the local vault and the decrypted index without redoing the whole vault. */
const upsertLocal = (c: Cipher) => oneAtATime(() => upsertLocalNow(c));
async function upsertLocalNow(c: Cipher) {
  const e = epoch();
  const v = await vault();
  const i = v.ciphers.findIndex((x) => x.id === c.id);
  if (i >= 0) v.ciphers[i] = c;
  else v.ciphers.push(c);
  vaultCache = v;
  const keys = await sessionKeys();
  const { index, notes } = await mem.get('index', 'notes');
  const next = (index ?? []).filter((x) => x.id !== c.id);
  if (!c.deletedDate) {
    const li = await decryptListItem(C, c, keys);
    next.push({ ...li, domain: li.type === CipherType.Login ? iconDomain(li.uris) : null, hosts: hostsOf(li.uris) });
  }
  next.sort((x, y) => x.name.localeCompare(y.name));
  const n = { ...(notes ?? {}) };
  delete n[c.id];
  const note = await decryptItemNotes(c, keys).catch(() => null);
  if (note && !c.deletedDate) n[c.id] = note;
  if (await writeIfUnlocked(e, { index: next, indexCount: next.length, notes: n, tabMatches: {} })) await refreshRecentItems(next, e);
  onIndexChange?.();
  // The popup updates from the index above; the encrypted copy on disk (megabytes) is written last.
  await local.set({ vault: v });
}

const removeLocal = (id: string) => oneAtATime(() => removeLocalNow(id));
async function removeLocalNow(id: string) {
  const e = epoch();
  const v = await vault();
  v.ciphers = v.ciphers.filter((x) => x.id !== id);
  vaultCache = v;
  const { index, notes } = await mem.get('index', 'notes');
  const next = (index ?? []).filter((x) => x.id !== id);
  const n = { ...(notes ?? {}) };
  delete n[id];
  const { recent } = await local.get('recent');
  await local.set({ recent: (recent ?? []).filter((x) => x !== id) });
  if (await writeIfUnlocked(e, { index: next, indexCount: next.length, notes: n, tabMatches: {} })) await refreshRecentItems(next, e);
  onIndexChange?.();
  await local.set({ vault: v });
}

// ---------- shared links ----------

/** Plain words for a failed share. Nothing is made, and the screen keeps what was typed. */
function shareError(err: unknown, server: string): Error {
  const host = server.replace(/^https?:\/\//, '');
  if (err instanceof ServerUnreachable) return new UserError(`Can't reach ${host}, so no link was made. Your message is still here; try again when the server is back.`);
  if (err instanceof ApiError) {
    const msg = serverMessage(err.body).replace(/\.+$/, '');
    // Vaultwarden gives the policy's answer for both a server with Sends off and an organization's policy.
    if (/only able to delete an existing send|sends? (is|are) disabled/i.test(msg)) return new UserError(`Shared links are turned off for this account, on ${host} or by an organization's policy. Whoever runs it can turn them on.`);
    if (err.status === 413) return new UserError(`That's more than ${host} accepts. Ask whoever runs the server, or share something smaller.`);
    if (err.status === 429) return new UserError('The server is limiting requests right now. Wait a minute, then try again.');
    return new UserError(`${host} didn't make the link${msg ? `: ${msg}` : ` (HTTP ${err.status})`}.`);
  }
  return err instanceof Error ? err : new Error(String(err));
}

async function sharePolicyNow(v?: SyncResponse): Promise<SharePolicy> {
  const d = v ?? (await vault());
  return sharePolicy(d.policies, d.profile.organizations);
}

/** The local copy changed; an open Shared links screen redraws. */
const announceShares = () => void chrome.runtime.sendMessage({ event: 'shares' }).catch(() => {});

const writeSends = (change: (list: SendRecord[]) => SendRecord[]) =>
  oneAtATime(async () => {
    const v = await vault();
    v.sends = change(v.sends ?? []);
    vaultCache = v;
    announceShares();
    await local.set({ vault: v });
  });

const upsertSend = (s: SendRecord) => writeSends((list) => [...list.filter((x) => x.id !== s.id), s]);

export async function shares(fresh: boolean): Promise<{ rows: ShareRow[]; policy: SharePolicy }> {
  // Stale is fine when the server can't be reached: the list still shows, and making a link says what's wrong.
  if (fresh) {
    const list = await (await api()).listSends().catch(() => null);
    if (list) await writeSends(() => list);
  }
  const [{ userKey }, v] = await Promise.all([sessionKeys(), vault()]);
  const rows = await Promise.all((v.sends ?? []).map((s) => readShare(C, s, userKey).catch(() => null)));
  return { rows: sortShares(rows.filter((r): r is ShareRow => !!r)), policy: await sharePolicyNow(v) };
}

async function requireAccount() {
  const { account } = await local.get('account');
  if (!account) throw new UserError('Not signed in.');
  return account;
}

/** A picked end that has gone by while the screen sat open, say. */
function checkUntil(o: ShareOptions, now = Date.now()) {
  if (o.until != null && !(o.until > now && o.until < now + SHARE_MAX_MS)) throw new UserError(SHARE_DATE_ERR);
}

export async function shareText(options: ShareOptions, text: string): Promise<ShareMade> {
  if (!text.trim()) throw new UserError('Write the message first.');
  checkUntil(options);
  if ((await sharePolicyNow()).disabled) throw new UserError("Your organization's policy doesn't allow shared links.");
  const [{ userKey }, account, a] = await Promise.all([sessionKeys(), requireAccount(), api()]);
  const { body, material } = await buildTextSend(C, options, text, userKey);
  let saved: SendRecord;
  try {
    saved = await a.createSend(body);
  } catch (err) {
    throw shareError(err, account.server);
  }
  await upsertSend(saved);
  return { link: sendLink(a.urls, saved.accessId, material), row: await readShare(C, saved, userKey) };
}

export async function shareFileStart(options: ShareOptions, fileName: string, size: number): Promise<ShareUpload> {
  if (size > MAX_SHARE_BYTES) throw new UserError('That file is over the 100 MB limit.');
  checkUntil(options);
  if ((await sharePolicyNow()).disabled) throw new UserError("Your organization's policy doesn't allow shared links.");
  const [{ userKey }, account, a] = await Promise.all([sessionKeys(), requireAccount(), api()]);
  const { body, material, encName } = await buildFileSend(C, options, fileName, size, userKey);
  let slot;
  try {
    slot = await a.createFileSend(body);
  } catch (err) {
    throw shareError(err, account.server);
  }
  // Bitwarden's cloud sends files to its storage provider, which this doesn't speak yet.
  if (slot.fileUploadType) {
    await a.deleteSend(slot.sendResponse.id).catch(() => {});
    throw new UserError("Sharing files isn't available on Bitwarden's cloud yet. Share a message instead.");
  }
  // The token and the bytes go to the page: a worker is stopped if a response takes over 30 seconds, which a big
  // upload easily does, while the pop-out window keeps going. Both stay in that page's memory.
  return {
    id: slot.sendResponse.id,
    material: b64encode(material),
    url: resolveUrl(a.urls, '/api' + slot.url.replace(/^\/api/, '')),
    token: await a.freshAccessToken(),
    encName,
  };
}

export async function shareFileEnd(id: string, ok: boolean): Promise<ShareRow | null> {
  const a = await api();
  if (!ok) {
    await a.deleteSend(id).catch(() => {});
    return null;
  }
  const [{ userKey }, saved] = await Promise.all([sessionKeys(), a.getSend(id)]);
  await upsertSend(saved);
  return readShare(C, saved, userKey);
}

export async function shareLink(id: string): Promise<ShareMade> {
  const [{ userKey }, v, a] = await Promise.all([sessionKeys(), vault(), api()]);
  const s = v.sends?.find((x) => x.id === id);
  if (!s) throw new UserError('That link is gone. It may have expired or been deleted.');
  return { link: sendLink(a.urls, s.accessId, await C.decryptBytes(s.key, userKey)), row: await readShare(C, s, userKey) };
}

export async function shareDelete(id: string): Promise<void> {
  await sessionKeys(); // locked: throws
  const account = await requireAccount();
  try {
    await (await api()).deleteSend(id);
  } catch (err) {
    // Already gone on the server: that's what was asked for.
    if (!(err instanceof ApiError && err.status === 404)) {
      const host = account.server.replace(/^https?:\/\//, '');
      throw err instanceof ServerUnreachable ? new UserError(`Can't reach ${host}, so the link still works. Try again when the server is back.`) : shareError(err, account.server);
    }
  }
  await writeSends((list) => list.filter((x) => x.id !== id));
}

/** A live push about one link. A view count going up arrives this way too. */
export async function applySendPush(id: string, removed: boolean): Promise<void> {
  if (!(await mem.get('session')).session) return;
  if (removed) await writeSends((list) => list.filter((x) => x.id !== id));
  else await upsertSend(await (await api()).getSend(id));
}

export { TwoFactorRequired };
