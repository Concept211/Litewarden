// SPDX-License-Identifier: GPL-3.0-only
// Service worker: message router, auto-lock and clipboard alarms, per-tab login matching, toolbar icon.
import { matchesPage } from '../../core';
import type { Api, CsApi, Req } from '../../shared/messages';
import { fenceStorage, getSettings, local, mem, type IndexItem, type Settings } from '../../shared/store';
import { clearClipboard, rememberCopy } from './clipboard';
import { fill } from './fill';
import { launch } from './launch';
import { csHandlers, forgetTab, formFill, inpageHandlers, onIndexReady, openMenuAt, openMenuCommand, patchSettings, pushPrompt, refreshAll } from './inpage';
import { pruneGenerated } from './generated';
import { armSyncAlarm, startLive, stopLive } from './live';
import { cancelPasskeys, installPasskeys, passkeysUnlocked, registerPasskeys } from './passkeys';
import * as S from './session';
import { forgetTotpTab, totpHandlers } from './twofa';


type Handlers = { [K in keyof Api]: (data: Api[K][0], sender: chrome.runtime.MessageSender) => Promise<Api[K][1]> | Api[K][1] };

const handlers: Handlers = {
  getState: () => S.state(),
  checkServer: ({ url }) => S.checkServer(url),
  login: (p) => S.login(p),
  unlockPassword: ({ password }) => S.unlockPassword(password),
  unlockPin: ({ pin }) => S.unlockPin(pin),
  lock: () => S.lock(),
  logout: () => S.logout(),
  sync: () => S.syncNow(false),
  touch: () => S.touch(),
  getSecret: async ({ id, field }) => {
    if (field !== 'username') await S.assertConfirmed(id);
    const it = await S.fullItem(id);
    const v = field === 'number' || field === 'code' ? it.card?.[field] : field === 'username' ? it.login?.username : field === 'password' ? it.login?.password : it.login?.totp;
    await S.recordUse(id);
    return { value: v ?? null };
  },
  getTotpSecrets: async ({ ids }) => {
    const out: Record<string, string> = {};
    for (const id of ids.slice(0, 40)) {
      if (await S.needsReprompt(id).catch(() => true)) continue;
      const it = await S.fullItem(id).catch(() => null);
      if (it?.login?.totp) out[id] = it.login.totp;
    }
    return out;
  },
  clipboardCopied: async ({ seconds, hash }) => {
    if (hash) await rememberCopy(hash);
    const s = seconds ?? (await getSettings()).clipboardSeconds;
    await chrome.alarms.clear('clipclear');
    if (s > 0) await chrome.alarms.create('clipclear', { when: Date.now() + s * 1000 });
  },
  fill: async ({ tabId, id, force, allowFrame }) => fill(tabId, id, force, allowFrame || !(await getSettings()).askFrames),
  fillSavedForm: ({ tabId, id, approvedOrigins, pageUrl }) => formFill(tabId, id, approvedOrigins, pageUrl),
  launch: async ({ id, tabId }) => {
    await S.assertConfirmed(id);
    return launch(id, tabId);
  },
  matchTab: ({ tabId, url }) => matchTab(tabId, url),
  setPin: ({ pin }) => S.setPin(pin),
  setSettings: async (patch) => {
    const { settings } = await local.get('settings');
    const next: Settings = { ...(await getSettings()), ...settings, ...patch };
    if ('passkeys' in patch) await registerPasskeys(next.passkeys);
    await local.set({ settings: next });
    if ('lockMinutes' in patch) await S.touch();
    if ('lockOnClose' in patch) {
      const { session } = await mem.get('session');
      await S.persistSession(next.lockOnClose ? null : (session ?? null));
    }
    if ('pinSurvivesRestart' in patch) {
      const { pinWrapped } = await mem.get('pinWrapped');
      await local.set({ pinWrapped: next.pinSurvivesRestart ? (pinWrapped ?? null) : null });
    }
    if ('liveSync' in patch) await (next.liveSync ? startLive() : stopLive('off'));
    if ('syncMinutes' in patch) await armSyncAlarm();
    // Only settings used by the content scripts need a tab refresh.
    if (['fieldIcon', 'iconOffSites', 'menuOnFocus', 'theme', 'fillForms'].some((k) => k in patch)) await refreshAll();
    return next;
  },
  getItem: ({ id }) => S.itemDetail(id),
  confirmItem: ({ id, password }) => S.confirmItem(id, password),
  folders: () => S.folders(),
  saveItem: async ({ id, draft }) => {
    // An edit starts from the item's secrets, so a re-prompt item must have been opened with the master password.
    if (id) await S.assertConfirmed(id);
    const r = await S.saveItem(id, draft);
    S.markConfirmed(r.id);
    return r;
  },
  trashItem: ({ id }) => S.trashItem(id),
  shares: ({ fresh }) => S.shares(!!fresh),
  shareText: ({ options, text }) => S.shareText(options, text),
  shareFileStart: ({ options, fileName, size }) => S.shareFileStart(options, fileName, size),
  shareFileEnd: ({ id, ok }) => S.shareFileEnd(id, ok),
  shareLink: ({ id }) => S.shareLink(id),
  shareDelete: ({ id }) => S.shareDelete(id),
  liveState: async () => (await mem.get('live')).live ?? { status: 'off', detail: null, lastPush: null },
  popout: () => openPopout(),
  ...inpageHandlers,
  ...totpHandlers,
};

// ---------- pop-out window ----------

async function openPopout(): Promise<{ windowId: number }> {
  const { popoutId } = await mem.get('popoutId');
  if (popoutId != null) {
    try {
      await chrome.windows.update(popoutId, { focused: true });
      return { windowId: popoutId };
    } catch {
      // closed without us noticing (worker was asleep): open a new one
    }
  }
  const { popoutBounds } = await local.get('popoutBounds');
  const w = await chrome.windows.create({
    url: chrome.runtime.getURL('/popup.html?popout=1'),
    type: 'popup',
    focused: true,
    ...(popoutBounds ?? { width: 400, height: 660 }),
  });
  if (w?.id == null) throw new Error("Chrome didn't open the window.");
  await mem.set({ popoutId: w.id });
  return { windowId: w.id };
}

function serializeError(err: unknown) {
  const e = err instanceof Error ? err : new Error(String(err));
  return { name: e.name, message: e.message, data: e.name === 'TwoFactorRequired' ? (e as S.UserError & { providers?: number[] }).providers : (e.cause as unknown) };
}

// ---------- per-tab matching ----------

async function matchTab(tabId: number, url: string): Promise<{ ids: string[]; items: IndexItem[] }> {
  const e = S.epoch();
  const [{ index, tabMatches }, { recent }] = await Promise.all([mem.get('index', 'tabMatches'), local.get('recent')]);
  if (!index || !/^https?:\/\//i.test(url)) return { ids: [], items: [] };
  const rank = new Map((recent ?? []).map((id, i) => [id, i]));
  const found = index
    .filter((it: IndexItem) => it.uris.length && matchesPage(it.uris, url))
    .sort((a, b) => (rank.get(a.id) ?? 999) - (rank.get(b.id) ?? 999) || a.name.localeCompare(b.name));
  const m = { url, ids: found.map((it) => it.id), items: found.slice(0, 20) };
  await S.writeIfUnlocked(e, { tabMatches: { ...(tabMatches ?? {}), [tabId]: m } });
  return m;
}

async function matchActiveTabs() {
  const { session } = await mem.get('session');
  if (!session) return;
  const tabs = await chrome.tabs.query({ active: true });
  await Promise.all(tabs.filter((t) => t.id != null && t.url).map((t) => matchTab(t.id!, t.url!)));
}

// ---------- toolbar icon ----------

async function setIcon(unlocked: boolean) {
  const p = unlocked ? '' : 'locked-';
  await chrome.action.setIcon({
    path: unlocked ? { 16: '/icon/16.png', 32: '/icon/32.png', 48: '/icon/48.png', 128: '/icon/128.png' } : { 16: `/icon/${p}16.png`, 32: `/icon/${p}32.png` },
  });
  await chrome.action.setTitle({ title: unlocked ? 'Litewarden' : 'Litewarden (locked)' });
}

export default defineBackground(() => {
  void fenceStorage();
  installPasskeys();
  S.setLockListener((unlocked) => {
    void setIcon(unlocked);
    if (!unlocked) void mem.remove('tabMatches');
    void refreshAll().catch(() => {});
    if (unlocked) {
      passkeysUnlocked();
      void pruneGenerated().catch(() => {});
      void startLive().catch(() => {});
      void armSyncAlarm().catch(() => {});
    } else {
      cancelPasskeys();
      void stopLive('off');
      void chrome.alarms.clear('sync');
    }
  });
  S.setIndexListener(() => {
    void matchActiveTabs();
    void onIndexReady().catch(() => {});
  });

  chrome.runtime.onMessage.addListener((msg: Req & { target?: string; event?: string }, sender, reply) => {
    if (!msg || msg.target || msg.event || !(msg.type in handlers)) return false;
    // Only our own extension pages (popup, offscreen, and the menu / prompt / panel frames, which may be served
    // from a per-session dynamic id) use these. Content scripts have their own small channel below.
    if (sender.id !== chrome.runtime.id || !/^chrome-extension:\/\//.test(sender.url ?? '')) return false;
    const h = handlers[msg.type] as (d: unknown, s: chrome.runtime.MessageSender) => unknown;
    Promise.resolve()
      .then(() => h(msg.data, sender))
      .then((data) => reply({ ok: true, data }))
      .catch((err) => reply({ ok: false, error: serializeError(err) }));
    return true;
  });

  // Content scripts: a short, fixed list of requests, always tied to the tab and frame they come from.
  chrome.runtime.onMessage.addListener((msg: { cs?: keyof CsApi; data?: unknown }, sender, reply) => {
    if (!msg || typeof msg.cs !== 'string' || !(msg.cs in csHandlers)) return false;
    if (sender.id !== chrome.runtime.id || sender.tab?.id == null || sender.frameId == null || !/^https?:\/\//i.test(sender.url ?? '')) return false;
    const h = csHandlers[msg.cs] as (d: unknown, s: chrome.runtime.MessageSender) => Promise<unknown>;
    h(msg.data, sender)
      .then((data) => reply({ ok: true, data }))
      .catch((err) => reply({ ok: false, error: serializeError(err) }));
    return true;
  });

  chrome.commands.onCommand.addListener((cmd) => {
    if (cmd === 'open-menu') void openMenuCommand();
  });
  // Chrome clears storage.session on update (including Reload for unpacked extensions).
  // An update can coincide with browser startup; only rebuild the vault once.
  let restoring: Promise<void> | undefined;
  const restore = () => { restoring ??= S.restoreOnStartup(); };
  chrome.runtime.onStartup.addListener(restore);

  // Right-click in a field: "Fill with Litewarden" opens the in-page menu there. Right-click on the page (the field
  // icon too) or the toolbar button: "Show Litewarden icons in fields" hides or shows every field icon at once, for
  // screenshots. Chrome keeps the items across restarts, so they're made once per install or update.
  chrome.runtime.onInstalled.addListener(({ reason }) => {
    if (reason === 'update') restore();
    void getSettings().then((settings) => registerPasskeys(settings.passkeys));
    chrome.contextMenus.removeAll(() => {
      chrome.contextMenus.create({ id: 'open-menu', title: 'Fill with Litewarden', contexts: ['editable'], documentUrlPatterns: ['http://*/*', 'https://*/*'] });
      void getSettings().then((st) => {
        chrome.contextMenus.create({ id: 'fill-card', title: 'Fill with a saved card…', contexts: ['page', 'frame', 'editable'], documentUrlPatterns: ['http://*/*', 'https://*/*'], visible: st.fillForms });
        chrome.contextMenus.create({ id: 'icons', type: 'checkbox', checked: st.fieldIcon, title: 'Show Litewarden icons in fields', contexts: ['page', 'frame', 'action'] });
      });
    });
  });
  chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId === 'open-menu' && tab?.id != null) void openMenuAt(tab.id, info.frameId ?? 0);
    if (info.menuItemId === 'fill-card' && tab?.id != null) void openMenuAt(tab.id, info.frameId ?? 0, 'card');
    if (info.menuItemId === 'icons') void patchSettings({ fieldIcon: !!info.checked });
  });
  // The checkbox follows the setting however it changed (Settings page, this menu, another window).
  chrome.storage.onChanged.addListener((ch, area) => {
    const next = area === 'local' ? (ch.settings?.newValue as Partial<Settings> | undefined) : undefined;
    if (next && 'fieldIcon' in next) chrome.contextMenus.update('icons', { checked: !!next.fieldIcon }, () => void chrome.runtime.lastError);
    if (next && 'fillForms' in next) chrome.contextMenus.update('fill-card', { visible: !!next.fillForms }, () => void chrome.runtime.lastError);
  });

  chrome.alarms.onAlarm.addListener((a) => {
    if (a.name === 'autolock') void S.lock();
    // A clear that couldn't be confirmed tries again shortly: a secret must not stay on the clipboard.
    if (a.name === 'clipclear') void clearClipboard().then((ok) => {
      if (!ok) void chrome.alarms.create('clipclear', { when: Date.now() + 5000 });
    });
    if (a.name === 'sync') {
      void S.syncNow(false).catch(() => {});
      // The live connection may have died with a sleeping worker: bring it back.
      void startLive().catch(() => {});
    }
  });

  chrome.windows.onBoundsChanged?.addListener(async (w) => {
    const { popoutId } = await mem.get('popoutId');
    if (w.id == null || w.id !== popoutId || w.state !== 'normal') return;
    await local.set({ popoutBounds: { left: w.left!, top: w.top!, width: w.width!, height: w.height! } });
  });
  chrome.windows.onRemoved.addListener(async (id) => {
    const { popoutId } = await mem.get('popoutId');
    if (id === popoutId) await mem.set({ popoutId: null });
  });

  chrome.tabs.onActivated.addListener(({ tabId }) => {
    chrome.tabs
      .get(tabId)
      .then((t) => (t.url ? matchTab(tabId, t.url) : undefined))
      .catch(() => {});
  });
  chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
    if (info.url || info.status === 'complete') if (tab.active && tab.url) void matchTab(tabId, tab.url).catch(() => {});
    if (info.status === 'complete') void pushPrompt(tabId).catch(() => {});
    // Another site in the tab: a 2FA key offered on the old one goes.
    if (info.url) void forgetTotpTab(tabId, info.url).catch(() => {});
  });
  chrome.tabs.onRemoved.addListener((tabId) => void forgetTab(tabId).catch(() => {}));
  chrome.tabs.onRemoved.addListener(async (tabId) => {
    const e = S.epoch();
    const { tabMatches } = await mem.get('tabMatches');
    if (tabMatches?.[tabId]) {
      delete tabMatches[tabId];
      await S.writeIfUnlocked(e, { tabMatches });
    }
  });

  // On every worker start (install, browser start, wake after being killed) make the icon match the state.
  void S.state().then((s) => setIcon(s.status === 'unlocked')).catch(() => {});
  void S.armAutoLock().catch(() => {});
  // A woken worker (Chrome stops idle ones) reconnects live updates if the vault is still unlocked.
  void startLive().catch(() => {});
});
