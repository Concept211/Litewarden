// SPDX-License-Identifier: GPL-3.0-only
// Adapted from Firnkey v1.0.0 (emreakca/firnkey, src/background/passkeys.ts).
import { createPasskey, ES256, isValidRpId, signAssertion } from '../../core/webauthn';
import type { PasskeyRequest, PasskeyResult, PromptAction, PromptDetails, PromptReply } from '../../shared/passkeys';
import * as S from './session';

// A port belongs to the requesting document, not the tab that might later navigate elsewhere.
interface Pending {
  port: chrome.runtime.Port;
  tab: number;
  origin: string;
  rpId: string;
  request: PasskeyRequest;
  token: string;
  epoch: number;
  verified: boolean;
  busy: boolean;
  offered?: boolean;
  window?: number;
  timer?: number;
}

const requests = new Map<number, Pending>();
const fallback = { fallback: true } as const;
const cancel = { error: 'NotAllowedError' } as const;

function active(p: Pending) {
  return requests.get(p.tab) === p && p.epoch === S.epoch();
}

function finish(p: Pending, result?: PasskeyResult) {
  if (requests.get(p.tab) !== p) return;
  requests.delete(p.tab);
  clearTimeout(p.timer);
  if (p.window !== undefined) void chrome.windows.remove(p.window).catch(() => {});
  if (p.offered) notifyMenu(p.tab);
  if (result) {
    try {
      p.port.postMessage(result);
    } finally {
      p.port.disconnect();
    }
  }
}

export function cancelPasskeys() {
  for (const p of requests.values()) finish(p, cancel);
}

// Unlock starts a new session. Requests made while locked need that session, but only
// the prompt that actually took the master password can count it as user verification.
export function passkeysUnlocked() {
  for (const p of requests.values()) {
    p.epoch = S.epoch();
    p.verified = false;
  }
}

// Keep the native credential API untouched on fresh pages unless the user opted in.
export async function registerPasskeys(enabled: boolean) {
  const ids = ['passkey-bridge', 'passkey-page'];
  const installed = await chrome.scripting.getRegisteredContentScripts({ ids });
  if (!enabled) cancelPasskeys();
  if (enabled && installed.length === ids.length) return;
  if (installed.length) await chrome.scripting.unregisterContentScripts({ ids: installed.map((s) => s.id) });
  if (!enabled) return;
  await chrome.scripting.registerContentScripts(ids.map((id) => ({
    id, matches: ['https://*/*', 'http://localhost/*'], runAt: 'document_start' as const,
    world: id === 'passkey-page' ? 'MAIN' as const : 'ISOLATED' as const,
    js: [`content-scripts/${id}.js`],
  })));
}

// Conditional requests remain silent until the user chooses the entry in the login field menu.
function notifyMenu(tab: number) {
  void chrome.runtime.sendMessage({ event: 'passkey-offer', tab }).catch(() => {});
}

export function passkeyOffered(tab: number, url: string): boolean {
  const p = requests.get(tab);
  return !!p?.offered && active(p) && new URL(url).origin === p.origin;
}

export async function choosePasskey(tab: number, url: string) {
  const p = requests.get(tab);
  if (!p || !passkeyOffered(tab, url)) throw new S.UserError('The site is no longer requesting a passkey.');
  await openPrompt(p);
}

async function openPrompt(p: Pending) {
  if (p.window !== undefined) {
    await chrome.windows.update(p.window, { focused: true });
    return;
  }
  const w = await chrome.windows.create({ url: chrome.runtime.getURL(`/passkey.html#${p.token}`), type: 'popup', focused: true, width: 410, height: 580 });
  if (w?.id == null) throw new S.UserError('Could not open the passkey window.');
  if (!active(p)) return void chrome.windows.remove(w.id).catch(() => {});
  p.window = w.id;
}

function validBytes(value: unknown, maxBytes: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= Math.ceil(maxBytes * 4 / 3) && value.length % 4 !== 1 && /^[A-Za-z0-9_-]+$/.test(value);
}

// A page can send arbitrary messages to the isolated bridge. Never accept origin or UV from it.
function supported(r: PasskeyRequest) {
  if (!r || !validBytes(r.challenge, 65536) || (r.rpId !== undefined && typeof r.rpId !== 'string')) return false;
  if (r.userVerification !== undefined && !['required', 'preferred', 'discouraged'].includes(r.userVerification)) return false;
  const ids = r.kind === 'create' ? r.excludeCredentials : r.allowCredentials;
  if (!Array.isArray(ids) || !ids.every((id) => validBytes(id, 1023))) return false;
  if (r.kind === 'get') return typeof r.conditional === 'boolean';
  return r.kind === 'create' && validBytes(r.userId, 64) && typeof r.userName === 'string' && typeof r.userDisplayName === 'string'
    && typeof r.rpName === 'string' && Array.isArray(r.algorithms) && (!r.algorithms.length || r.algorithms.includes(ES256));
}

async function begin(p: Pending) {
  const req = p.request;
  const state = await S.state();
  if (!active(p)) return;
  if (!state.settings.passkeys || state.status === 'new' || !(await isValidRpId(p.rpId, p.origin))) return finish(p, fallback);
  if (req.kind === 'get' && state.status === 'unlocked' && !(await S.passkeyMatches(p.rpId, req.allowCredentials)).length) return finish(p, fallback);
  if (!active(p)) return;
  if (req.kind === 'get' && req.conditional) {
    p.offered = true;
    return notifyMenu(p.tab);
  }
  const timeout = Number.isFinite(req.timeout) ? Math.min(300000, Math.max(1000, req.timeout!)) : 120000;
  p.timer = self.setTimeout(() => finish(p, cancel), timeout);
  await openPrompt(p);
}

function connect(port: chrome.runtime.Port) {
  if (port.name !== 'litewarden-passkey') return;
  const sender = port.sender;
  const tab = sender?.tab?.id;
  if (sender?.id !== chrome.runtime.id || tab == null || sender.frameId !== 0 || !sender.url || !sender.origin || new URL(sender.url).origin !== sender.origin) {
    port.disconnect();
    return;
  }
  const origin = sender.origin;
  let pending: Pending | undefined;
  port.onDisconnect.addListener(() => { if (pending) finish(pending); });
  port.onMessage.addListener((request: PasskeyRequest) => {
    if (pending) return; // Subsequent messages are keep-alives only.
    if (!supported(request)) {
      port.postMessage(fallback);
      port.disconnect();
      return;
    }
    const old = requests.get(tab);
    if (old) finish(old, cancel);
    const rpId = (request.rpId ?? new URL(origin).hostname).toLowerCase();
    const p: Pending = { port, tab, request, origin, rpId, epoch: S.epoch(), token: crypto.randomUUID(), verified: false, busy: false };
    pending = p;
    requests.set(tab, p);
    void begin(p).catch(() => finish(p, fallback));
  });
}

async function details(p: Pending): Promise<PromptDetails> {
  const { request: r, origin, rpId } = p;
  const state = await S.state();
  const locked = state.status !== 'unlocked';
  const verificationRequired = !p.verified && r.userVerification === 'required';
  const base = { origin, rpId, kind: r.kind, locked, verificationRequired, alreadySaved: false, choices: [] };
  if (locked) return base;
  if (r.kind === 'get') return { ...base, choices: await S.passkeyMatches(rpId, r.allowCredentials) };
  const alreadySaved = !!r.excludeCredentials.length && !!(await S.passkeyMatches(rpId, r.excludeCredentials)).length;
  return { ...base, username: r.userName, alreadySaved, choices: alreadySaved ? [] : await S.passkeyTargets(origin) };
}

async function respond(p: Pending, action: PromptAction): Promise<PromptReply> {
  const done = { done: true } as const;
  if (action.action === 'fallback' || action.action === 'cancel') {
    if (action.action === 'fallback') finish(p, fallback);
    else if (p.request.kind === 'create' && p.request.excludeCredentials.length && (await details(p)).alreadySaved) finish(p, { error: 'InvalidStateError' });
    else finish(p, cancel);
    return done;
  }
  if (action.action === 'unlock') {
    await S.unlockPassword(action.password);
    p.verified = true;
  }
  const d = await details(p);
  if (!active(p)) return done;
  if (!d.locked && d.kind === 'get' && !d.choices.length) {
    finish(p, fallback);
    return done;
  }
  if (p.verified) for (const c of d.choices) c.reprompt = false;
  if (action.action !== 'approve' || d.locked) return { details: d };
  const r = p.request;
  if (d.alreadySaved) {
    finish(p, { error: 'InvalidStateError' });
    return done;
  }
  const choice = d.choices.find((c) => c.id === action.id);
  if (!choice && !(r.kind === 'create' && action.id === null)) throw new S.UserError('The selected login is no longer available.');
  if (d.verificationRequired || choice?.reprompt) {
    if (!action.password) return { details: d };
    await S.verifyPasskeyPassword(action.password);
    p.verified = true;
  }
  if (!active(p)) return done;
  const common = { origin: p.origin, challenge: r.challenge, userVerified: p.verified };
  if (r.kind === 'create') {
    const { credential, passkey } = await createPasskey({ ...common, rpId: p.rpId, rpName: r.rpName, userName: r.userName, userDisplayName: r.userDisplayName, userId: r.userId });
    if (!active(p)) return done;
    await S.savePasskey(passkey, p.origin, action.id);
    if (active(p)) finish(p, { created: credential });
  } else {
    const key = await S.readPasskey(choice!.id, p.rpId, r.allowCredentials);
    if (!active(p)) return done;
    const asserted = await signAssertion(key, common);
    if (active(p)) finish(p, { asserted });
  }
  return done;
}

export function installPasskeys() {
  chrome.runtime.onConnect.addListener(connect);
  chrome.windows.onRemoved.addListener((id) => {
    for (const p of requests.values()) if (p.window === id) finish(p, cancel);
  });
  chrome.runtime.onMessage.addListener((msg, sender, reply) => {
    if (msg?.target !== 'passkey-prompt' || sender.id !== chrome.runtime.id || sender.frameId !== 0 || sender.url?.split('#')[0] !== chrome.runtime.getURL('/passkey.html')) return false;
    const p = [...requests.values()].find((r) => r.token === msg.token);
    if (!p || !active(p) || p.busy || (p.window !== undefined && p.window !== sender.tab?.windowId)) {
      reply({ error: 'This passkey request is no longer available.' });
      return false;
    }
    p.busy = true;
    void respond(p, msg).then(reply, (err: unknown) => reply({ error: err instanceof Error ? err.message : 'Passkey request failed.' })).finally(() => { p.busy = false; });
    return true;
  });
}
