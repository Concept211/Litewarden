// SPDX-License-Identifier: GPL-3.0-only
// Typed messages between extension pages (popup, offscreen) and the service worker.
import type { Draft, FullItem, ServerInfo, ShareOptions, SharePolicy, ShareRow } from '../core';
import type { GenOptions } from '../core/generator';
import type { Captured } from './fields';
import type { SiteRule } from './rules';
import type { SetupSeen } from './twofa';
import type { GenFor, IndexItem, PendingSave, PendingTotp, Settings, TeachState } from './store';

/** A message from an extension page. A content script has the same id, but its URL is the web page's. */
export const fromExtensionPage = (s: chrome.runtime.MessageSender) => s.id === chrome.runtime.id && /^chrome-extension:\/\//.test(s.url ?? '');

export type Status = 'new' | 'locked' | 'unlocked';

export interface StateInfo {
  status: Status;
  email: string | null;
  server: string | null;
  serverName: string | null;
  serverVersion: string | null;
  pinEnabled: boolean;
  /** Master password blocked until (ms), or 0. */
  pwUntil: number;
  pwFails: number;
  settings: Settings;
}

export interface FillResult {
  /** 'filled' | needs a decision from the user | nothing to fill */
  outcome: 'filled' | 'confirm-site' | 'confirm-frame' | 'no-fields' | 'blocked-page' | 'reprompt';
  filled?: string[];
  /** Origin of the frame that holds the form, when it isn't the page's own origin. */
  frameOrigin?: string;
  /** Cards and addresses: every other-origin frame that would get part of it (payment companies). */
  frameOrigins?: string[];
}

/** Request type -> [payload, response] */
export interface Api {
  getState: [void, StateInfo];
  checkServer: [{ url: string }, ServerInfo & { url: string }];
  login: [
    { server: string; email: string; password: string; twoFactor?: { provider: number; token: string; remember: boolean } },
    { status: 'ok' } | { status: 'twofactor'; providers: number[] },
  ];
  unlockPassword: [{ password: string }, { status: 'ok' }];
  unlockPin: [{ pin: string }, { status: 'ok' }];
  lock: [void, void];
  logout: [void, void];
  sync: [void, { count: number; changed: number }];
  /** Re-arm the auto-lock timer (popup open, any action). */
  touch: [void, void];
  getSecret: [{ id: string; field: 'username' | 'password' | 'totp' | 'number' | 'code' }, { value: string | null }];
  getTotpSecrets: [{ ids: string[] }, Record<string, string>];
  clipboardCopied: [{ seconds?: number; hash?: string }, void];
  fill: [{ tabId: number; id: string; force?: boolean; allowFrame?: boolean }, FillResult];
  fillSavedForm: [{ tabId: number; id: string; pageUrl: string; approvedOrigins?: string[] }, FillResult];
  /** Open the login's site in a new tab (next to `tabId`) and fill it once the sign-in form shows up. */
  launch: [{ id: string; tabId?: number }, { host: string }];
  matchTab: [{ tabId: number; url: string }, { ids: string[]; items: import('./store').IndexItem[] }];
  setPin: [{ pin: string | null }, void];
  setSettings: [Partial<Settings>, Settings];
  getItem: [{ id: string }, ItemDetail];
  /** Master password re-prompt: the typed master password opens this item's secrets for a few minutes. */
  confirmItem: [{ id: string; password: string }, { status: 'ok' }];
  folders: [void, Folder[]];
  saveItem: [{ id: string | null; draft: Draft }, { id: string }];
  trashItem: [{ id: string }, void];
  /** Shared links: what's on this device, and any policy against making them. `fresh`: ask the server first. */
  shares: [{ fresh?: boolean }, { rows: ShareRow[]; policy: SharePolicy }];
  shareText: [{ options: ShareOptions; text: string }, ShareMade];
  /** A file share, step 1: the worker makes it and hands back what the page needs to encrypt and upload the file. */
  shareFileStart: [{ options: ShareOptions; fileName: string; size: number }, ShareUpload];
  /** Step 2: the upload went through (`ok`), or didn't, in which case the half-made link is removed. */
  shareFileEnd: [{ id: string; ok: boolean }, ShareRow | null];
  /** The link again, from what the server keeps (wrapped under the user key). */
  shareLink: [{ id: string }, ShareMade];
  shareDelete: [{ id: string }, void];
  popout: [{ tabId?: number }, { windowId: number }];
  liveState: [void, import('./store').LiveState];
  // ----- in-page surfaces (menu, save prompt, teach panel): extension pages framed into a site -----
  menuData: [{ token: string }, MenuData];
  menuPasskey: [{ token: string }, void];
  /** `stay`: keep the menu open after filling (it shows "Unlocked and filled", then closes itself). */
  menuFill: [{ token: string; id: string; force?: boolean; stay?: boolean; approvedOrigins?: string[] }, FillResult];
  /** Fill the page's box with a password the menu generated. It's kept (encrypted) first. */
  menuGenFill: [{ token: string; password: string }, { filled: number }];
  /** A generated password no login holds yet: put it in the box again, offer to save it, or let it go. */
  menuMissed: [{ token: string; id: string; act: 'fill' | 'save' | 'forget' }, { filled: number }];
  /** The PIN typed in the locked in-page menu. */
  menuUnlock: [{ token: string; pin: string }, { status: 'ok' }];
  /** Menu / prompt / panel tells its content script something (natural size, close, start teaching, hide here). */
  surfaceAct: [{ token: string; act: 'size' | 'close' | 'teach' | 'hide'; w?: number; h?: number }, void];
  promptData: [{ token: string }, PromptData];
  promptDismiss: [{ token: string }, void];
  promptAct: [{ token: string; act: 'save' | 'never' | 'undo' | 'unlock'; username?: string; password?: string; folderId?: string | null }, PromptData];
  teachData: [{ token: string }, { site: string; server: string | null; state: TeachState }];
  teachAct: [{ token: string; act: 'back' | 'save' | 'cancel' | 'undo' | 'done' }, void];
  /** From the popup: start "teach this site" on the page. */
  startTeach: [{ tabId: number }, { ok: boolean }];
  openPopup: [void, void];
  /** The 2FA card on a setup page, and the popup's "Add 2FA" (which passes the tab instead of a token). */
  totpData: [{ token: string }, TotpData];
  totpAct: [{ token: string; act: 'add' | 'notnow' | 'never' | 'undo' | 'unlock'; itemId?: string | null; username?: string }, TotpData];
  /** The popup: a 2FA key waiting on this tab's page, if any. */
  totpForTab: [{ tabId: number }, (TotpData & { token: string }) | null];
  siteRules: [void, Record<string, SiteRule>];
  removeRule: [{ host: string }, void];
}

export interface ShareMade {
  link: string;
  row: ShareRow;
}

export interface ShareUpload {
  id: string;
  /** Base64. Stays in the page's memory, for the length of the upload. */
  material: string;
  /** Where the encrypted file goes, and the file name the server expects with it. */
  url: string;
  token: string;
  encName: string;
}

export interface MenuData {
  status: Status;
  passkey: boolean;
  /** Locked: the menu may take the PIN itself. */
  pin: boolean;
  /** What the menu lists: the site's logins, or all cards / identities on a checkout or address form. */
  offer: 'login' | 'card' | 'identity';
  site: string;
  items: IndexItem[];
  /** id -> TOTP secret, for the live codes. */
  totp: Record<string, string>;
  server: string | null;
  theme: Settings['theme'];
  /** On a password box: what to generate for, and the generator's remembered choices. */
  gen: (GenFor & { options: GenOptions }) | null;
  /** The newest password generated on this site that no login holds yet. */
  missed: { id: string; at: number } | null;
}

export interface PromptData {
  kind: PendingSave['kind'];
  state: PendingSave['state'];
  site: string;
  username: string;
  password: string;
  /** Update: the login being changed. */
  itemName: string | null;
  folders: Folder[];
  theme: Settings['theme'];
  /** The account's server, for the site's favicon. */
  server: string | null;
  /** Set when the last action failed. */
  error?: string;
}

export interface TotpData {
  kind: PendingTotp['kind'];
  state: PendingTotp['state'];
  site: string;
  /** The site's logins, best first; the one to add to is `itemId`. */
  targets: Array<{ id: string; name: string; username: string | null; hasTotp: boolean }>;
  itemId: string | null;
  /** From the QR code: who the key is for. */
  issuer: string | null;
  account: string | null;
  /** After Add, when the code couldn't go into the page: the code to type. */
  code: string | null;
  filled: boolean;
  theme: Settings['theme'];
  server: string | null;
  error?: string;
}

/** Content script -> worker. Kept tiny: the page only ever learns what it shows. */
export interface CsApi {
  'cs:hello': [{ top: boolean }, CsHello];
  /** A new surface. Prompts pass the pending-save token they were given, so the prompt frame finds its data. */
  'cs:open': [{ kind: 'menu' | 'prompt' | 'teach' | 'totp'; token?: string; offer?: 'card' | 'identity'; gen?: GenFor }, { token: string; signIn?: boolean; quiet?: boolean }];
  /** A card or address field in a small frame (a payment company's): the top page opens the menu beside that frame.
   * Answer: whether it did. */
  'cs:menuUp': [{ offer: 'card' | 'identity'; w: number; h: number }, { ok: boolean }];
  /** The top frame looks like a 2FA setup page. Answer: a card to show. */
  'cs:twofa': [SetupSeen, { token: string } | null];
  'cs:submitted': [Captured, { token: string } | null];
  'cs:userStep': [{ username: string }, void];
  'cs:teachState': [{ token: string; state: TeachState }, void];
  'cs:saveRule': [{ rule: SiteRule }, void];
  'cs:removeRule': [void, void];
  'cs:closed': [{ token: string }, void];
  /** A sign-in that got no card (its login was already saved) went through. Answer: whether there's a card after all. */
  'cs:landed': [{ token: string }, { show: boolean }];
}

export interface CsHello {
  icon: boolean;
  /** Icons and menus on card and address fields too. */
  forms: boolean;
  menuOnFocus: boolean;
  locked: boolean;
  rule: SiteRule | null;
  /** A save prompt waiting for this tab (after the page changed). */
  prompt: string | null;
  theme: Settings['theme'];
}

/** Worker -> content script (chrome.tabs.sendMessage). */
export type ToCs =
  | { lw: 'size'; token: string; w?: number; h: number }
  | { lw: 'close'; token: string }
  /** Alt+Shift+L opens on the focused field; `ctx` (the right-click item) on the field that was right-clicked. */
  | { lw: 'open-menu'; ctx?: boolean; offer?: 'card' }
  /** Top frame: open the menu beside the child frame showing `url` (about `w` x `h`), which holds a card field. */
  | { lw: 'menu-up'; url: string; w: number; h: number; offer: 'card' | 'identity' }
  | { lw: 'teach' }
  | { lw: 'teach-act'; token: string; act: 'back' | 'save' | 'cancel' | 'undo' | 'done' }
  | { lw: 'refresh' }
  | { lw: 'prompt'; token: string }
  /** Show the 2FA card. */
  | { lw: 'totp'; token: string }
  /** Put a generated password in the boxes the menu with this token opened on. The answer says how many. */
  | { lw: 'gen-fill'; token: string; password: string }
  /** Type this code into the page's 2FA code field. The answer says whether there was one. */
  | { lw: 'otp-code'; code: string };

export interface Folder {
  id: string;
  name: string;
}

/** The full item plus what the item view shows around it. */
export interface ItemDetail {
  item: FullItem;
  folderName: string | null;
  revisionDate: string | null;
  creationDate: string | null;
  /** False for organization items the user can only view. */
  canEdit: boolean;
  /** Item is in an organization (shown as a note in the editor). */
  orgName: string | null;
  passwordHistoryCount: number;
  /** Bitwarden's master password re-prompt is on for this item. */
  reprompt: number;
  /** Re-prompt not answered yet: `item` holds only its name, folder and a wallet's public parts. */
  locked: boolean;
}

export type Req = { [K in keyof Api]: { type: K; data: Api[K][0] } }[keyof Api];
export type Res<K extends keyof Api> = { ok: true; data: Api[K][1] } | { ok: false; error: { name: string; message: string; data?: unknown } };

/** Error re-thrown in the caller with the worker's error name, so the UI can branch on it. */
export class RemoteError extends Error {
  constructor(
    override name: string,
    message: string,
    public readonly data?: unknown,
  ) {
    super(message);
  }
}

export async function send<K extends keyof Api>(type: K, ...[data]: Api[K][0] extends void ? [] : [Api[K][0]]): Promise<Api[K][1]> {
  const res = (await chrome.runtime.sendMessage({ type, data })) as Res<K> | undefined;
  if (!res) throw new RemoteError('NoResponse', 'Litewarden did not answer. Close and reopen the popup.');
  if (!res.ok) throw new RemoteError(res.error.name, res.error.message, res.error.data);
  return res.data;
}

/** Progress events on the 'progress' port during sign-in and sync. */
export interface Progress {
  phase: 'sync' | 'decrypt' | 'done';
  done: number;
  total: number;
}
