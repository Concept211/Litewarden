// SPDX-License-Identifier: GPL-3.0-only
// Main popup (Slip): this site's logins as cards on top, recents below, search over everything.
// Enter fills the selected login, a click fills, the stubs copy. Edit is a separate control.
import { t } from '../../shared/i18n';
import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { AppWindow, CloudOff, Copy, CreditCard, Folder as FolderIcon, Hash, IdCard, ShieldAlert, Keyboard, KeyRound, Lock, NotebookText, Pencil, Plus, RefreshCw, ScanLine, Search, Send, Settings, SquareArrowOutUpRight, StickyNote, Timer, User, Wallet, X } from 'lucide-preact';
import type { ComponentType } from 'preact';
import { expiredMMYY } from '../../core/cards';
import { SearchIndex, type Range, type SearchHit } from '../../core/search';
import { secondsRemaining, totp } from '../../core/totp';
import { launchUrl } from '../../core/uri';
import { networkById, WALLET_KIND } from '../../core/wallet';
import { RemoteError, send, type FillResult, type Folder, type TotpData } from '../../shared/messages';
import { clipHash } from '../../shared/cliphash';
import { kdfSignature } from '../../core/kdf';
import { local, mem, type IndexItem } from '../../shared/store';
import { Keep, Site, Tile, Toast, ago, agoShort, useToast } from '../../ui/bits';
import { HelpRows } from '../../ui/help';
import { VList } from '../../ui/vlist';
import { targetTab, type Boot, type Tab } from './boot';

interface Doc {
  id: string;
  name: string;
  username: string | null;
  urls: string[];
  notes: string | null;
  folder: string | null;
  favorite: boolean;
  item: IndexItem;
}

type Entry = { item: IndexItem; hit?: SearchHit<Doc> };

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
};

function Hl({ text, ranges }: { text: string; ranges?: Range[] }) {
  if (!ranges?.length) return <>{text}</>;
  const out: ComponentChildren[] = [];
  let at = 0;
  for (const [a, b] of ranges) {
    if (a > at) out.push(text.slice(at, a));
    out.push(<mark>{text.slice(a, b)}</mark>);
    at = b;
  }
  out.push(text.slice(at));
  return <>{out}</>;
}

/** A short window of the notes around the first match, so a notes hit is readable on one line. */
function notesSnippet(notes: string, ranges: Range[]): { text: string; ranges: Range[] } {
  const first = ranges[0]?.[0] ?? 0;
  let start = Math.max(0, notes.lastIndexOf('\n', first) + 1, first - 24);
  // Begin on a whole word so the snippet doesn't open mid-word.
  if (start > 0 && notes[start - 1] !== '\n') {
    const sp = notes.indexOf(' ', start);
    if (sp >= 0 && sp < first) start = sp + 1;
  }
  const line = notes.slice(start).split('\n')[0] ?? '';
  return { text: (start > 0 ? '…' : '') + line, ranges: ranges.map(([a, b]) => [a - start + (start > 0 ? 1 : 0), b - start + (start > 0 ? 1 : 0)] as Range).filter(([a]) => a >= 0 && a < line.length + 1) };
}

interface Chip {
  key: string;
  label: string;
  n: number;
}

/** The folder rail under the search box: All, each folder, then No folder. Scrolls sideways (the wheel too). */
function Rail({ chips, pick, onPick }: { chips: Chip[]; pick: string; onPick: (key: string) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [edge, setEdge] = useState({ l: false, r: false });
  const measure = () => {
    const el = ref.current;
    if (el) setEdge({ l: el.scrollLeft > 2, r: el.scrollLeft + el.clientWidth < el.scrollWidth - 2 });
  };
  useEffect(() => {
    ref.current?.querySelector('.on')?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
    measure();
  }, [pick, chips.length]);
  return (
    <div
      ref={ref}
      class={`rail${edge.l ? ' more-l' : ''}${edge.r ? ' more-r' : ''}`}
      role="tablist"
      aria-label={t("Folders")}
      onScroll={measure}
      onWheel={(e) => {
        if (!ref.current || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
        ref.current.scrollLeft += e.deltaY;
        e.preventDefault();
      }}
    >
      {chips.map((c) => (
        <button class={`chip${c.key === pick ? ' on' : ''}`} role="tab" aria-selected={c.key === pick} data-folder={c.key} title={c.label} onClick={() => onPick(c.key)}>
          {c.key !== 'all' && c.key !== 'none' && <FolderIcon />}
          <span class="lbl">{c.label}</span>
          <span class="n">{c.n.toLocaleString()}</span>
        </button>
      ))}
    </div>
  );
}

/** What the new-item form starts from: the site in the tab, if any, the type picked from "+", and the folder. */
export interface NewPrefill {
  host: string | null;
  origin: string | null;
  type?: number;
  folderId?: string | null;
}

/** Item types in the "+" menu and the list's type buttons, in that order. Alt+1 to Alt+5 pick them. A wallet is a
 * secure note underneath (see core/wallet.ts), but it gets a type of its own here. */
const TYPES: Array<{ t: number; one: string; many: string; menu: string; key: string; Icon: ComponentType }> = [
  { t: 1, one: 'login', many: 'Logins', menu: 'Login', key: 'l', Icon: KeyRound },
  { t: 3, one: 'card', many: 'Cards', menu: 'Card', key: 'c', Icon: CreditCard },
  { t: 4, one: 'identity', many: 'Identities', menu: 'Identity', key: 'i', Icon: IdCard },
  { t: 2, one: 'note', many: 'Notes', menu: 'Secure note', key: 'n', Icon: StickyNote },
  { t: WALLET_KIND, one: 'wallet', many: 'Wallets', menu: 'Wallet', key: 'w', Icon: Wallet },
];
const kindOf = (it: IndexItem) => (it.wallet ? WALLET_KIND : it.type);

/** Kept by App while an item or Settings is open, so coming back lands where you were. */
export interface MainKeep {
  query: string;
}

export function Main({
  boot: b,
  keep,
  flashMsg,
  onLocked,
  onSettings,
  onOpen,
  onNew,
  onShares,
  onSignIn,
}: {
  boot: Boot;
  keep: MainKeep;
  flashMsg?: string | null;
  onLocked: () => void;
  onSettings: () => void;
  onOpen: (id: string) => void;
  onNew: (p: NewPrefill) => void;
  onShares: () => void;
  onSignIn: () => void;
}) {
  const [index, setIndex] = useState<IndexItem[] | null>(null);
  const [count, setCount] = useState(b.count);
  const [site0, setSite0] = useState<IndexItem[] | null>(b.siteItems);
  const [query, setQueryRaw] = useState(keep.query);
  const setQuery = (q: string) => {
    keep.query = q;
    setQueryRaw(q);
  };
  const [sel, setSel] = useState(0);
  const [moved, setMoved] = useState(false);
  const [help, setHelp] = useState(false);
  const [confirm, setConfirm] = useState<{ item: IndexItem; kind: 'site' | 'frame' | 'nofields'; origin?: string } | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [codes, setCodes] = useState<Record<string, string>>({});
  const [secs, setSecs] = useState(secondsRemaining());
  const [kdfHidden, setKdfHidden] = useState(b.kdfDismissed);
  const [sync, setSync] = useState({ at: b.lastSync, err: b.lastSyncError, errName: b.lastSyncErrorName, busy: false });
  const [notes, setNotes] = useState<Record<string, string> | null>(null);
  const [folders, setFolders] = useState<Folder[] | null>(null);
  const [pick, setPickRaw] = useState(b.listFolder);
  const setPick = (f: string) => {
    setPickRaw(f);
    setSel(0);
    void local.set({ listFolder: f });
  };
  const [kind, setKindRaw] = useState(b.listType);
  /** Pick a type, or the same one again for every type. */
  const setKind = (t: number) => {
    const next = kindRef.current === t ? 0 : t;
    kindRef.current = next;
    setKindRaw(next);
    setSel(0);
    void local.set({ listType: next });
  };
  const kindRef = useRef(kind);
  const [newMenu, setNewMenu] = useState<number | null>(null);
  const loadFolders = () => void send('folders').then(setFolders).catch(() => {});
  const { toast, show, hide } = useToast();
  const inputRef = useRef<HTMLInputElement>(null);
  const secrets = useRef<Record<string, string>>({});
  const [tab, setTab] = useState<Tab | null>(b.tab);
  const site = tab && /^https?:/i.test(tab.url) ? hostOf(tab.url) : null;
  const origin = site && tab ? new URL(tab.url).origin : null;
  const tabRef = useRef(tab);
  tabRef.current = tab;
  /** A 2FA key on this tab's setup page, waiting to be added (the page's card may have been dismissed). */
  const [tfa, setTfa] = useState<(TotpData & { token: string }) | null>(null);
  const loadTfa = () => {
    const t = tabRef.current;
    if (t && /^https?:/i.test(t.url)) void send('totpForTab', { tabId: t.id }).then(setTfa).catch(() => setTfa(null));
    else setTfa(null);
  };

  // ----- start-up: focus, icons, auto-lock touch, matches when the worker hadn't computed them -----
  useEffect(() => {
    inputRef.current?.focus();
    void send('touch').catch(() => {});
    if (site0 == null && tab && site) void send('matchTab', { tabId: tab.id, url: tab.url }).then((r) => setSite0(r.items)).catch(() => setSite0([]));
    else if (!site) setSite0([]);
    performance.mark('lw-interactive');
    if (flashMsg) show(flashMsg);
    // The full index (search, counts) loads right after the first paint.
    setTimeout(() => {
      void mem.get('index').then((r) => setIndex(r.index ?? []));
      loadFolders();
      loadTfa();
    }, 0);
    const onStore = (ch: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'session' && ch.index?.newValue) {
        setIndex(ch.index.newValue as IndexItem[]);
        setCount((ch.index.newValue as IndexItem[]).length);
        loadFolders();
        // The vault changed (sync, a live update, an edit): re-match this page. The worker does the same for the
        // active tab, but the pop-out's page and a test's target tab aren't always the active one.
        const t = tabRef.current;
        if (t && /^https?:/i.test(t.url)) void send('matchTab', { tabId: t.id, url: t.url }).then((r) => tabRef.current?.id === t.id && setSite0(r.items)).catch(() => {});
      }
      if (area === 'session' && ch.tabMatches?.newValue) {
        const t = tabRef.current;
        const m = t && (ch.tabMatches.newValue as Record<string, { url: string; items?: IndexItem[] }>)[t.id];
        if (t && m && m.url === t.url && m.items) setSite0(m.items);
      }
      if (area === 'session' && ch.pendingTotps) loadTfa();
      if (area === 'session' && ch.session && !ch.session.newValue) onLocked();
      if (area === 'session' && ch.notes?.newValue && notes) setNotes(ch.notes.newValue as Record<string, string>);
      // Written only when a sync worked, so an error still showing is over.
      if (area === 'local' && ch.lastSync?.newValue) setSync((s) => ({ ...s, at: ch.lastSync!.newValue as number, err: null, errName: null }));
    };
    chrome.storage.onChanged.addListener(onStore);
    return () => chrome.storage.onChanged.removeListener(onStore);
  }, []);

  // The pop-out stays open: follow whichever tab is active in the browser window behind it.
  useEffect(() => {
    if (!b.popout) return;
    let t = 0;
    const follow = () => {
      clearTimeout(t);
      t = window.setTimeout(async () => {
        const next = await targetTab();
        const cur = tabRef.current;
        if (!next || (cur && next.id === cur.id && next.url === cur.url)) return;
        setTab(next);
        tabRef.current = next;
        setSel(0);
        loadTfa();
        if (!/^https?:/i.test(next.url)) return setSite0([]);
        const { tabMatches } = await mem.get('tabMatches');
        const m = tabMatches?.[next.id];
        if (m && m.url === next.url) setSite0(m.items);
        else setSite0(await send('matchTab', { tabId: next.id, url: next.url }).then((r) => r.items).catch(() => []));
      }, 120);
    };
    chrome.tabs.onActivated.addListener(follow);
    chrome.tabs.onUpdated.addListener(follow);
    chrome.windows.onFocusChanged.addListener(follow);
    return () => {
      chrome.tabs.onActivated.removeListener(follow);
      chrome.tabs.onUpdated.removeListener(follow);
      chrome.windows.onFocusChanged.removeListener(follow);
    };
  }, []);

  // ----- folders: the rail filters the list and search; this site's cards always show -----
  const folderName = useMemo(() => new Map((folders ?? []).map((f) => [f.id, f.name])), [folders]);
  const folderCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const it of index ?? []) m.set(it.folderId ?? 'none', (m.get(it.folderId ?? 'none') ?? 0) + 1);
    return m;
  }, [index]);
  useEffect(() => document.getElementById('list')?.scrollTo(0, 0), [pick]);
  // A folder deleted elsewhere: back to everything.
  useEffect(() => {
    if (folders && pick !== 'all' && pick !== 'none' && !folderName.has(pick)) setPick('all');
  }, [folders]);
  const inFolder = (it: IndexItem) => pick === 'all' || (pick === 'none' ? !it.folderId : it.folderId === pick);
  const inPick = (it: IndexItem) => inFolder(it) && (!kind || kindOf(it) === kind);
  const pickName = pick === 'all' ? null : pick === 'none' ? t('No folder') : (folderName.get(pick) ?? t('Folder'));
  const kindMeta = TYPES.find((x) => x.t === kind) ?? null;
  /** What the list shows, in words: "Cards in Work", "Work", "Cards", or null for everything. */
  const viewName = kindMeta ? (pickName ? t('{type} in {folder}', { type: t(kindMeta.many), folder: pickName }) : t(kindMeta.many)) : pickName;
  // How many of each type the picked folder holds; a type with none is dimmed (not hidden, so nothing shifts).
  const typeCounts = useMemo(() => {
    const m = new Map<number, number>();
    for (const it of index ?? []) if (inFolder(it)) m.set(kindOf(it), (m.get(kindOf(it)) ?? 0) + 1);
    return m;
  }, [index, pick]);
  const chips: Chip[] = folders?.length
    ? [
        { key: 'all', label: t('All'), n: count },
        ...folders.map((f) => ({ key: f.id, label: f.name, n: folderCounts.get(f.id) ?? 0 })),
        ...(folderCounts.get('none') || pick === 'none' ? [{ key: 'none', label: t('No folder'), n: folderCounts.get('none') ?? 0 }] : []),
      ]
    : [];

  const matches = site0;
  const showSite = !kind || kind === 1;
  const siteItems = showSite ? (site0 ?? []) : [];
  const recentItems = useMemo(() => {
    if (pick !== 'all' || kind) return [];
    const skip = new Set(siteItems.map((i) => i.id));
    return b.recentItems.filter((x) => !skip.has(x.id)).slice(0, 5);
  }, [siteItems, pick, kind]);

  // ----- search (built on first keystroke; notes load then too) -----
  const searchIndex = useMemo(() => {
    if (!query.trim() || !index) return null;
    // A wallet is found by its network and its full address (the list shows it shortened).
    const second = (it: IndexItem) => (it.wallet ? [networkById(it.wallet.network)?.name ?? it.wallet.network, it.wallet.address].filter(Boolean).join(' ') || null : (it.username ?? it.subtitle ?? null));
    const docs: Doc[] = index.map((it) => ({ id: it.id, name: it.name, username: second(it), urls: it.hosts, notes: notes?.[it.id] ?? null, folder: it.folderId ? (folderName.get(it.folderId) ?? null) : null, favorite: it.favorite, item: it }));
    return new SearchIndex(docs);
  }, [index, notes, folderName, !!query.trim()]);
  useEffect(() => {
    if (query.trim() && notes == null) void mem.get('notes').then((r) => setNotes(r.notes ?? {}));
  }, [query]);
  const hits = useMemo(() => (searchIndex && query.trim() ? searchIndex.search(query).filter((h) => inPick(h.doc.item)) : []), [searchIndex, query, pick, kind]);

  // Below this site's cards and the recents: every item A to Z (virtualized), so the popup is never a void.
  const allItems = useMemo(() => (pick === 'all' && !kind ? (index ?? []) : (index ?? []).filter(inPick)), [index, pick, kind]);
  const flat: Entry[] = query.trim() ? hits.slice(0, 60).map((h) => ({ item: h.doc.item, hit: h })) : [...siteItems, ...recentItems, ...allItems].map((item) => ({ item }));
  const selIdx = Math.min(sel, flat.length - 1);

  // ----- live 2FA codes for the visible cards -----
  const totpIds = useMemo(() => (query.trim() ? [] : siteItems.filter((i) => i.hasTotp).map((i) => i.id)), [siteItems, query]);
  useEffect(() => {
    if (!totpIds.length) return;
    let live = true;
    const missing = totpIds.filter((id) => !secrets.current[id]);
    const tick = async () => {
      const out: Record<string, string> = {};
      for (const id of totpIds) if (secrets.current[id]) out[id] = await totp(secrets.current[id]!).catch(() => '');
      if (live) {
        setCodes(out);
        setSecs(secondsRemaining());
      }
    };
    void (missing.length ? send('getTotpSecrets', { ids: missing }).then((s) => Object.assign(secrets.current, s)) : Promise.resolve()).then(tick);
    const t = setInterval(tick, 1000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [totpIds.join()]);

  // ----- actions -----
  const flash = (key: string) => {
    setDone(key);
    setTimeout(() => setDone((d) => (d === key ? null : d)), 1200);
  };

  async function copy(item: IndexItem, field: 'username' | 'password' | 'totp' | 'number' | 'code') {
    try {
      let value: string | null;
      if (field === 'totp') {
        const secret = secrets.current[item.id] ?? (await send('getSecret', { id: item.id, field: 'totp' })).value;
        if (!secret) return show(t('This login has no 2FA code.'));
        secrets.current[item.id] = secret;
        value = await totp(secret);
      } else value = (await send('getSecret', { id: item.id, field })).value;
      const what = { username: 'username', password: 'password', totp: '2FA code', number: 'number', code: 'security code' }[field];
      if (!value) return show(t('This {item} has no {what}.', { item: t(item.type === 3 ? 'card' : 'login'), what: t(what) }));
      await navigator.clipboard.writeText(value);
      flash(`${item.id}:${field}`);
      if (field === 'username') return show(t('Username copied'));
      await send('clipboardCopied', { hash: await clipHash(value) });
      const s = b.settings.clipboardSeconds;
      show(field === 'totp' ? t('Code {code} copied', { code: `${value.slice(0, 3)} ${value.slice(3)}` }) : t('{what} copied', { what: t(`${what[0]!.toUpperCase()}${what.slice(1)}`) }), s);
    } catch (e) {
      // Asks for the master password: the item's page has the box for it.
      if ((e as RemoteError).name === 'RepromptNeeded') return open(item);
      show((e as Error).message);
    }
  }

  /** A wallet's public address, straight from the list (it isn't a secret, so the clipboard isn't cleared). */
  async function copyAddress(item: IndexItem) {
    if (!item.wallet?.address) return show(t('This wallet has no address saved.'));
    await navigator.clipboard.writeText(item.wallet.address);
    flash(`${item.id}:address`);
    show(t('Address copied'));
  }

  async function fill(item: IndexItem, opts: { force?: boolean; allowFrame?: boolean } = {}) {
    if (item.type !== 1) return open(item);
    if (!tab) return show(t('No page to fill. Open the site first.'));
    let r: FillResult;
    try {
      r = await send('fill', { tabId: tab.id, id: item.id, ...opts });
    } catch (e) {
      return show((e as RemoteError).message);
    }
    if (r.outcome === 'confirm-site') return setConfirm({ item, kind: 'site' });
    if (r.outcome === 'confirm-frame') return setConfirm({ item, kind: 'frame', origin: r.frameOrigin! });
    setConfirm(null);
    if (r.outcome === 'blocked-page') return show(t("Litewarden can't fill on this page. Browser pages and the Chrome Web Store are off limits."));
    if (r.outcome === 'no-fields') return setConfirm({ item, kind: 'nofields' });
    if (r.outcome === 'reprompt') return open(item);
    let copied = false;
    if (item.hasTotp && b.settings.copyTotpAfterFill) {
      try {
        const secret = secrets.current[item.id] ?? (await send('getSecret', { id: item.id, field: 'totp' })).value;
        if (secret) {
          const code = await totp(secret);
          await navigator.clipboard.writeText(code);
          await send('clipboardCopied', { hash: await clipHash(code) });
          copied = true;
        }
      } catch {
        // filling worked; the code copy is a bonus
      }
    }
    if (b.popout) {
      const who = item.username ?? item.name;
      return show(copied ? t('Filled {who}. 2FA code copied', { who }) : t('Filled {who}', { who }), copied ? b.settings.clipboardSeconds : 0);
    }
    window.close();
  }

  /** Open the login's site in a new tab; the background fills it when the form shows up. */
  async function launch(item: IndexItem) {
    setConfirm(null);
    if (item.type !== 1 || !launchUrl(item.uris)) return show(t('This login has no web address to open.'));
    try {
      const r = await send('launch', { id: item.id, tabId: tab?.id });
      if (b.popout) return show(t('Opening {host}', { host: r.host }));
      window.close();
    } catch (e) {
      if ((e as RemoteError).name === 'RepromptNeeded') return open(item);
      show((e as RemoteError).message);
    }
  }

  function open(item: IndexItem) {
    keep.query = query;
    onOpen(item.id);
  }

  /** Add the 2FA key from this tab's setup page to a login (null: a new login), and type the code into the page. */
  async function addTotp(itemId: string | null) {
    if (!tfa) return;
    try {
      const r = await send('totpAct', { token: tfa.token, act: 'add', itemId });
      if (r.error) return show(r.error);
      const t2 = r.targets.find((x) => x.id === r.itemId);
      const who = t2 ? t2.username || t2.name : t('the new login');
      setTfa(null);
      show(r.filled ? t('2FA added to {who}. The code is typed into the page.', { who }) : t('2FA added to {who}. Type {code} into the page.', { who, code: r.code ?? t('the code') }));
    } catch (e) {
      show((e as RemoteError).message);
    }
  }

  async function popOut() {
    try {
      await send('popout', {});
      window.close();
    } catch (e) {
      show((e as Error).message);
    }
  }

  async function doSync() {
    setSync((s) => ({ ...s, busy: true }));
    try {
      const r = await send('sync');
      setSync({ at: Date.now(), err: null, errName: null, busy: false });
      show(t('Vault synced. {count} items, {what}', { count: r.count.toLocaleString(), what: r.changed ? t('{n} changed', { n: r.changed }) : t('nothing changed') }));
    } catch (e) {
      setSync((s) => ({ ...s, err: (e as Error).message, errName: (e as RemoteError).name, busy: false }));
      show(t("Sync didn't work. Your vault on this device is unchanged."));
    }
  }

  async function lockNow() {
    await send('lock');
    onLocked();
  }

  // ----- keyboard -----
  // One listener for the popup's life; it reads the latest render through a ref, so a fast second key press
  // (Enter on the confirm sheet) never lands on a stale handler.
  // "Teach this site": the page shows a panel and the user points at the fields once.
  async function teach() {
    setConfirm(null);
    if (!tab) return;
    const r = await send('startTeach', { tabId: tab.id }).catch(() => ({ ok: false }));
    if (!r.ok) return show(t("Litewarden can't reach this page. Reload it and try again."));
    if (b.popout) return show(t('Click the login fields on the page.'));
    window.close();
  }
  function confirmOk(c: { item: IndexItem; kind: 'site' | 'frame' | 'nofields' }) {
    if (c.kind === 'nofields') return teach();
    return fill(c.item, c.kind === 'site' ? { force: true } : { force: true, allowFrame: true });
  }

  /** Alt+Left / Alt+Right: the previous or next folder on the rail, wrapping around. */
  function stepFolder(d: number) {
    if (!chips.length) return;
    const i = chips.findIndex((c) => c.key === pick);
    setPick(chips[(i + d + chips.length) % chips.length]!.key);
  }

  const live = useRef({ help, confirm, flat, selIdx, query, fill, copy, open, launch, stepFolder, newMenu, startNew, setKind });
  live.current = { help, confirm, flat, selIdx, query, fill, copy, open, launch, stepFolder, newMenu, startNew, setKind };
  // Attached before the screen paints, so a key pressed the moment it shows isn't lost.
  useLayoutEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const { help, confirm, flat, selIdx, query, fill, copy, open, launch, stepFolder, newMenu, startNew, setKind } = live.current;
      // The "+" menu: arrows and Enter, or a type's letter. Nothing typed reaches the search box while it's open.
      if (newMenu != null) {
        e.preventDefault();
        const byKey = TYPES.findIndex((x) => x.key === e.key.toLowerCase());
        if (e.key === 'Escape') return setNewMenu(null);
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') return setNewMenu((newMenu + (e.key === 'ArrowDown' ? 1 : TYPES.length - 1)) % TYPES.length);
        if (e.key === 'Enter') return startNew(TYPES[newMenu]!.t);
        if (byKey >= 0 && !e.altKey && !e.ctrlKey && !e.metaKey) return startNew(TYPES[byKey]!.t);
        return;
      }
      if (e.altKey && /^n$/i.test(e.key)) {
        e.preventDefault();
        return setNewMenu(0);
      }
      if (e.altKey && /^s$/i.test(e.key)) {
        e.preventDefault();
        return onShares();
      }
      if (e.altKey && /^[1-5]$/.test(e.key)) {
        e.preventDefault();
        return setKind(TYPES[Number(e.key) - 1]!.t);
      }
      if (help && (e.key === 'Escape' || e.key === '?')) {
        e.preventDefault();
        return setHelp(false);
      }
      if (confirm) {
        if (e.key === 'Enter') {
          e.preventDefault();
          return void (confirm.kind === 'site' && launchUrl(confirm.item.uris) ? launch(confirm.item) : confirmOk(confirm));
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          return setConfirm(null);
        }
        return;
      }
      if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault();
        return stepFolder(e.key === 'ArrowRight' ? 1 : -1);
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (!flat.length) return;
        setMoved(true);
        setSel((s) => (e.key === 'ArrowDown' ? Math.min(flat.length - 1, Math.max(0, s) + 1) : Math.max(0, s - 1)));
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        const it = flat[selIdx]?.item;
        if (it) void fill(it);
        return;
      }
      if (e.altKey && /^e$/i.test(e.key)) {
        e.preventDefault();
        const it = flat[selIdx]?.item;
        if (it) open(it);
        return;
      }
      if (e.altKey && /^o$/i.test(e.key)) {
        e.preventDefault();
        const it = flat[selIdx]?.item;
        if (it) void launch(it);
        return;
      }
      if (e.altKey && /^[upt]$/i.test(e.key)) {
        e.preventDefault();
        const it = flat[selIdx]?.item;
        if (it) void copy(it, ({ u: 'username', p: 'password', t: 'totp' } as const)[e.key.toLowerCase() as 'u' | 'p' | 't']);
        return;
      }
      if (e.key === '?' && !query) {
        e.preventDefault();
        return setHelp(true);
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        if (query) {
          setQuery('');
          setSel(0);
        } else if (!b.popout) window.close();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    // Rows in the virtual list scroll themselves into view (VList); the rest are always in the DOM.
    if (moved && (query.trim() || selIdx < siteItems.length + recentItems.length)) document.querySelector('.is-sel')?.scrollIntoView({ block: 'nearest' });
  }, [selIdx, moved]);

  // ----- render -----
  const isSel = (i: number) => i === selIdx;
  const card = (item: IndexItem, i: number) => (
    <div class={`card${isSel(i) ? ' is-sel' : ''}`} data-row data-id={item.id} onClick={() => (setSel(i), void fill(item))}>
      <div class="c-top">
        <Tile item={item} />
        <div class="who">
          <div class="nm">{item.name}</div>
          <div class="un">{item.username}</div>
        </div>
        <span class="go">{t("↵ Fill")}</span>
        <button
          class="ib"
          title={t("Open and edit (Alt E)")}
          aria-label={t('Open {name}', { name: item.name })}
          onClick={(e) => {
            e.stopPropagation();
            open(item);
          }}
        >
          <Pencil />
        </button>
      </div>
      <div class="stubs" onClick={(e) => e.stopPropagation()}>
        <button class={`stub${done === `${item.id}:username` ? ' done' : ''}`} onClick={() => copy(item, 'username')}>
          <span>{t("User")}</span>
        </button>
        <button class={`stub${done === `${item.id}:password` ? ' done' : ''}`} onClick={() => copy(item, 'password')}>
          <span>{t("Password")}</span>
        </button>
        {item.hasTotp ? (
          <button class={`stub${done === `${item.id}:totp` ? ' done' : ''}`} title={t("Copy 2FA code")} onClick={() => copy(item, 'totp')}>
            <span class="code">{codes[item.id] ? `${codes[item.id]!.slice(0, 3)} ${codes[item.id]!.slice(3)}` : '··· ···'}</span>
            <span class={`ring${secs <= 5 ? ' low' : ''}`} style={{ '--t': secs / 30 }} />
          </button>
        ) : tfa?.kind === 'add' && tfa.targets.some((t) => t.id === item.id) ? (
          <button class="stub add" title={t("Add the 2FA key from this page")} onClick={() => void addTotp(item.id)}>
            <Plus />
            {t("Add 2FA")}</button>
        ) : (
          <span class="stub none">{t("No 2FA")}</span>
        )}
      </div>
    </div>
  );

  const row = (e: Entry, i: number, style?: Record<string, string>) => {
    const { item, hit } = e;
    const login = item.type === 1;
    const go = login ? launchUrl(item.uris)?.hostname.replace(/^www\./, '') : undefined;
    const isCard = item.type === 3;
    const wallet = item.wallet;
    const old = isCard && item.exp ? expiredMMYY(item.exp) : false;
    const sub = login ? [item.username, item.hosts[0]].filter(Boolean) : [item.subtitle ?? (isCard ? t('Card') : item.type === 2 ? t('Note') : t('Identity'))];
    const r = hit?.ranges;
    const notesOnly = !!(r && r.notes.length && !r.name.length && !r.username.length && !r.url.size && notes?.[item.id]);
    const snip = notesOnly ? notesSnippet(notes![item.id]!, r!.notes) : null;
    // The folder shows in place of the site when it helps: a search that matched it, or the unfiltered list.
    const fname = item.folderId ? folderName.get(item.folderId) : undefined;
    const fd = fname && (r ? r.folder.length > 0 : pick === 'all') ? (
      <span class="fd">
        <FolderIcon />
        <Hl text={fname} ranges={r?.folder} />
      </span>
    ) : null;
    return (
      <div class={`row${isSel(i) ? ' is-sel' : ''}`} data-row data-id={item.id} style={style} onClick={() => (setSel(i), login ? void fill(item) : open(item))}>
        <Tile item={item} />
        <div class="who">
          <div class="nm">
            <Hl text={item.name} ranges={r?.name} />
          </div>
          <div class="un">
            {login ? (
              <>
                {item.username && <Hl text={item.username} ranges={r?.username} />}
                {item.username && (fd || item.hosts[0]) && ' · '}
                {fd ?? (item.hosts[0] && <Hl text={item.hosts[0]} ranges={r?.url.get(0)} />)}
              </>
            ) : (
              <>
                {sub[0]}
                {isCard && item.exp && (old ? <span class="bad">  {t("· expired")} {item.exp}</span> : ` · ${item.exp}`)}
                {fd && ' · '}
                {fd}
              </>
            )}
          </div>
          {snip && (
            <div class="un nt">
              <NotebookText />
              <Hl text={snip.text} ranges={snip.ranges} />
            </div>
          )}
        </div>
        {login && (
          <span style={{ display: 'contents' }} onClick={(ev) => ev.stopPropagation()}>
            {go && (
              <button class="ib launch" title={t('Open {host} and fill (Alt O)', { host: go })} aria-label={t('Open {host} and fill', { host: go })} onClick={() => void launch(item)}>
                <SquareArrowOutUpRight />
              </button>
            )}
            <button class={`ib${done === `${item.id}:username` ? ' done' : ''}`} title={t("Copy username")} aria-label={t("Copy username")} onClick={() => copy(item, 'username')}>
              <User />
            </button>
            <button class={`ib${done === `${item.id}:password` ? ' done' : ''}`} title={t("Copy password")} aria-label={t("Copy password")} onClick={() => copy(item, 'password')}>
              <KeyRound />
            </button>
            {item.hasTotp && (
              <button class={`ib${done === `${item.id}:totp` ? ' done' : ''}`} title={t("Copy 2FA code")} aria-label={t("Copy 2FA code")} onClick={() => copy(item, 'totp')}>
                <Timer />
              </button>
            )}
          </span>
        )}
        {wallet && (
          <span style={{ display: 'contents' }} onClick={(ev) => ev.stopPropagation()}>
            <button class={`ib${done === `${item.id}:address` ? ' done' : ''}`} title={t("Copy address")} aria-label={t("Copy address")} onClick={() => void copyAddress(item)}>
              <Copy />
            </button>
          </span>
        )}
        {isCard && (
          <span style={{ display: 'contents' }} onClick={(ev) => ev.stopPropagation()}>
            <button class={`ib${done === `${item.id}:number` ? ' done' : ''}`} title={t("Copy card number")} aria-label={t("Copy card number")} onClick={() => copy(item, 'number')}>
              <Hash />
            </button>
            <button class={`ib${done === `${item.id}:code` ? ' done' : ''}`} title={t("Copy security code")} aria-label={t("Copy security code")} onClick={() => copy(item, 'code')}>
              <KeyRound />
            </button>
          </span>
        )}
        <button
          class="ib"
          title={t("Open and edit (Alt E)")}
          aria-label={t('Open {name}', { name: item.name })}
          onClick={(ev) => {
            ev.stopPropagation();
            open(item);
          }}
        >
          <Pencil />
        </button>
      </div>
    );
  };

  /** New item of a type, in the folder the list shows. A login starts from the site in the tab. */
  function startNew(t: number) {
    setNewMenu(null);
    const folderId = pick !== 'all' && pick !== 'none' ? pick : null;
    onNew(t === 1 ? { host: site, origin, folderId } : { host: null, origin: null, type: t, folderId });
  }

  // The type buttons on the list's header line (mockup filters A): never scroll, add no height.
  const typeButtons = (
    <span class="types" role="group" aria-label={t("Show one type")}>
      {TYPES.map(({ t: ty, many, Icon }, k) => {
        const n = typeCounts.get(ty) ?? 0;
        return (
          <button
            class={`ib${kind === ty ? ' on' : ''}${!n && kind !== ty ? ' dim' : ''}`}
            aria-pressed={kind === ty}
            title={t(kind === ty ? 'Showing {type}{where} ({n}) · Alt {key}' : 'Show only {type}{where} ({n}) · Alt {key}', { type: t(many), where: pickName ? t(' in {folder}', { folder: pickName }) : '', n, key: k + 1 })}
            aria-label={t(many)}
            onClick={() => (setKind(ty), inputRef.current?.focus())}
          >
            <Icon />
          </button>
        );
      })}
    </span>
  );

  const confirmGo = confirm ? launchUrl(confirm.item.uris)?.hostname.replace(/^www\./, '') : undefined;
  const server = b.account?.server.replace(/^https?:\/\//, '') ?? '';
  let body: ComponentChildren;
  if (!count && !query.trim()) {
    body = (
      <div class="empty">
        <h3>{t("Your vault is empty")}</h3>
        <p>{t("Logins you save on")} {server}  {t("show up here, with the ones for the current site on top.")}</p>
        <div class="nm-acts">
          <button class="btn" onClick={() => onNew({ host: site, origin })}>
            <Plus />
            {site ? t('Save a login for {site}', { site }) : t('Add a login')}
          </button>
        </div>
      </div>
    );
  } else if (query.trim()) {
    body = hits.length ? (
      <>
        <div class="sec typed">
          <span>
            {hits.length.toLocaleString()} {kindMeta ? (hits.length === 1 ? t(kindMeta.one) : t(kindMeta.many)) : hits.length === 1 ? t('match') : t('matches')} <span class="q">{t("for “")}{query.trim()}”{pickName ? t(' in {folder}', { folder: pickName }) : ''}</span>
          </span>
          <span>{hits.length > 60 ? t('top 60') : ''}</span>
          {typeButtons}
        </div>
        <div class="list">{flat.map((e, i) => row(e, i))}</div>
      </>
    ) : (
      <div class="empty nomatch">
        <h3>{t("No match for “")}{query.trim()}”</h3>
        <p>
          {t('Searched names, usernames, sites{notes} and folders in {where}. Check the spelling.', {
            notes: notes ? t(', notes') : '',
            where: pickName ? `${pickName} (${t('{n} items', { n: allItems.length.toLocaleString() })})` : t('{n} items', { n: count.toLocaleString() }),
          })}
        </p>
        <div class="nm-acts">
          {pickName && (
            <button class="btn" onClick={() => (setPick('all'), inputRef.current?.focus())}>
              {t("Search all folders")}</button>
          )}
          {kindMeta && (
            <button class="btn" onClick={() => (setKind(kind), inputRef.current?.focus())}>
              {t("Search every type")}</button>
          )}
          <button class="btn sec" onClick={() => (setQuery(''), inputRef.current?.focus())}>
            {t("Clear search")}</button>
        </div>
      </div>
    );
  } else {
    body = (
      <>
        {site && showSite && (
          <>
            <div class="sec">
              <span>
                <Site host={site} />
              </span>
              <span>{matches == null ? '' : t('{n} {type}', { n: siteItems.length, type: t(siteItems.length === 1 ? 'login' : 'logins') })}</span>
            </div>
            {matches != null && !siteItems.length && (
              <div class="empty">
                <h3>{t("Nothing saved for this site")}</h3>
                <p>{t("Save one now with your default username and a new password, or search the vault and fill from there.")}</p>
                <button class="btn" onClick={() => onNew({ host: site, origin })}>
                  <Plus />
                  {t("Save a login for this site")}</button>
              </div>
            )}
            {siteItems.map((it, i) => card(it, i))}
          </>
        )}
        {recentItems.length > 0 && (
          <>
            <div class="sec">
              <span>{t("Recently used")}</span>
            </div>
            <div class="list">{recentItems.map((item, k) => row({ item }, siteItems.length + k))}</div>
          </>
        )}
        {index && (viewName || allItems.length > 0) && (
          <>
            <div class="sec typed">
              <span>{viewName ?? t('All items')}</span>
              <span>{allItems.length.toLocaleString()}</span>
              {typeButtons}
            </div>
            {!allItems.length && (
              <div class="empty">
                <h3>{kindMeta ? (pickName ? t('No {type} in {folder}', { type: t(kindMeta.many).toLowerCase(), folder: pickName }) : t('No {type} yet', { type: t(kindMeta.many).toLowerCase() })) : pick === 'none' ? t('Every item is in a folder') : t('{folder} is empty', { folder: pickName ?? '' })}</h3>
                {kindMeta ? (
                  <div class="nm-acts">
                    <button class="btn" onClick={() => startNew(kindMeta.t)}>
                      <Plus />
                      {t('New {type}', { type: t(kindMeta.one) })}
                    </button>
                    <button class="btn sec" onClick={() => setKind(kind)}>
                      {t("Show every type")}</button>
                  </div>
                ) : (
                  <p>{t("Move items here from the item editor (Folder) or the web vault.")}</p>
                )}
              </div>
            )}
          </>
        )}
        {allItems.length > 0 && (
          <>
            <VList
              count={allItems.length}
              offset={siteItems.length + recentItems.length}
              sel={selIdx}
              moved={moved}
              scroller="list"
              render={(k, style) => row({ item: allItems[k]! }, siteItems.length + recentItems.length + k, style)}
            />
          </>
        )}
      </>
    );
  }

  return (
    <>
      <div class="top">
        <label>
          <Search />
          <input
            id="q"
            ref={inputRef}
            placeholder={viewName ? t('Search {what}', { what: kindMeta ? viewName[0]!.toLowerCase() + viewName.slice(1) : viewName }) : count ? t('Search {n} items', { n: count.toLocaleString() }) : t('Search')}
            aria-label={t("Search vault")}
            autocomplete="off"
            spellcheck={false}
            value={query}
            onInput={(e) => {
              setQuery((e.currentTarget as HTMLInputElement).value);
              setSel(0);
            }}
          />
          {query && (
            <button class="ib" style={{ width: '24px', height: '24px' }} aria-label={t("Clear search")} onClick={() => (setQuery(''), inputRef.current?.focus())}>
              <X />
            </button>
          )}
        </label>
        <button class="ib" title={t("Shared links (Alt S)")} aria-label={t("Shared links")} onClick={onShares}>
          <Send />
        </button>
        <button class={`ib${newMenu != null ? ' on' : ''}`} title={t("New item (Alt N)")} aria-label={t("New item")} aria-haspopup="menu" aria-expanded={newMenu != null} onClick={() => setNewMenu(newMenu == null ? 0 : null)}>
          <Plus />
        </button>
        {!b.popout && (
          <button class="ib" title={t("Pop out (stays open)")} aria-label={t("Pop out")} onClick={popOut}>
            <AppWindow />
          </button>
        )}
      </div>
      {newMenu != null && (
        <div class="newmenu-scrim" onClick={() => setNewMenu(null)}>
          <div class="newmenu" role="menu" aria-label={t("New item")} onClick={(e) => e.stopPropagation()}>
            {TYPES.map(({ t: ty, menu, key, Icon }, k) => (
              <button role="menuitem" class={`it${newMenu === k ? ' sel' : ''}`} onMouseEnter={() => setNewMenu(k)} onClick={() => startNew(ty)}>
                <Icon />
                {t(menu)}
                <kbd>{key.toUpperCase()}</kbd>
              </button>
            ))}
          </div>
        </div>
      )}
      {chips.length > 0 && <Rail chips={chips} pick={pick} onPick={(k) => (setPick(k), inputRef.current?.focus())} />}
      <div id="list">
        {sync.err && (
          <div class="warn">
            <CloudOff />
            <div>
              <b>{sync.errName === 'ServerUnreachable' ? t("Can't reach {server}", { server }) : sync.errName === 'SessionEnded' ? t('Your sign-in has ended') : t("Sync didn't work")}</b>
              <p>
                {sync.errName === 'ServerUnreachable' || sync.errName === 'SessionEnded' ? '' : `${sync.err} `}
                {t('Showing what was synced {when}.', { when: agoShort(sync.at) })}
              </p>
            </div>
            {sync.errName === 'SessionEnded' ? (
              <button class="btn" onClick={onSignIn}>
                {t("Sign in")}</button>
            ) : (
              <button class="btn" onClick={doSync}>
                {t("Retry")}</button>
            )}
          </div>
        )}
        {b.kdfWeak.length > 0 && !kdfHidden && (
          <div class="warn" id="kdf-warn" role="status">
            <ShieldAlert />
            <div>
              <b>{t("Weak encryption settings")}</b>
              <p>{b.kdfWeak[0]}{t(". Raise them in the web vault under Account security. Your master password stays the same.")}</p>
            </div>
            <button
              class="btn"
              onClick={() => {
                setKdfHidden(true);
                if (b.account) void local.set({ kdfDismissed: kdfSignature(b.account.kdf) });
              }}
            >
              {t("Dismiss")}</button>
          </div>
        )}
        {b.failures > 0 && (
          <div class="warn">
            <div>
              <b>{t('{n} items couldn\'t be decrypted', { n: b.failures })}</b>
              <p>{t("They're unchanged on the server. Open the web vault to check them.")}</p>
            </div>
          </div>
        )}
        {tfa && site && (() => {
          const tg = tfa.targets.find((x) => x.id === tfa.itemId);
          const who = tg ? tg.username || tg.name : null;
          return (
            <div class="note det" id="tfa-note" role="status">
              <ScanLine />
              <div>
                <b>{t("2FA setup on this page")}</b>
                <p>{tfa.kind === 'new' ? t("Save its key as a new login for {site}", { site: String(site) }) : tg?.hasTotp ? t("{who} already has a 2FA key. Replace it only if you're setting up 2FA again.", { who: who ?? '' }) : t("Add its key to {who}", { who: who ?? '' })}</p>
              </div>
              <button class="btn" onClick={() => void addTotp(tfa.kind === 'new' ? null : tfa.itemId)}>
                {tfa.kind === 'new' ? t("Save") : tg?.hasTotp ? t("Replace") : t("Add")}
              </button>
            </div>
          );
        })()}
        {body}
      </div>
      <div class="foot">
        <span class="brand">
          <Keep />
          {t("Litewarden")}</span>
        <span class="st">
          <button class={`ib${sync.busy ? ' spin' : ''}`} aria-label={t("Sync now")} title={t("Sync now")} onClick={doSync} disabled={sync.busy}>
            <RefreshCw />
          </button>
          <span data-sync-label>{sync.busy ? t('Syncing…') : ago(sync.at)}</span>
        </span>
        <button class="ib" title={t("Lock")} aria-label={t("Lock")} onClick={lockNow}>
          <Lock />
        </button>
        <button class="ib" title={t("Settings")} aria-label={t("Settings")} onClick={onSettings}>
          <Settings />
        </button>
        <button class="ib" title={t("Keyboard shortcuts (?)")} aria-label={t("Keyboard shortcuts")} onClick={() => setHelp(true)}>
          <Keyboard />
        </button>
      </div>
      <Toast t={toast} onDone={hide} />
      {confirm && (
        <div id="confirm" class="show" role="dialog">
          <p>
            {confirm.kind === 'nofields' ? (
              <>
                {t("No login form found on this page. Point at the fields once and Litewarden fills them from then on.")}</>
            ) : confirm.kind === 'site' && confirmGo ? (
              <>
                {t("This is a")}<b><Site host={confirm.item.hosts[0]} /></b>  {t("login and you're on")} <b><Site host={site} /></b>.
              </>
            ) : confirm.kind === 'site' ? (
              <>
                {t("Fill a")}<b>{confirm.item.hosts[0] ? <Site host={confirm.item.hosts[0]} /> : t('non-web')}</b>  {t("login on")} <b><Site host={site} /></b>{t("? The sites don't match.")}</>
            ) : (
              <>
                {t("The login form on this page comes from")}<b><Site host={confirm.origin?.replace(/^https?:\/\//, '')} /></b>{t(", not")} <b><Site host={site} /></b>{t(". Fill it anyway?")}</>
            )}
          </p>
          {confirm.kind === 'site' && confirmGo ? (
            <div class="c-actions stack">
              <button class="c-ok c-go" title={t('Open {host} in a new tab and fill it', { host: confirmGo })} onClick={() => void launch(confirm.item)}>
                {t("Open")}{confirmGo}
              </button>
              <button class="c-cancel" onClick={() => setConfirm(null)}>
                {t("Cancel")}</button>
              <button class="c-alt" onClick={() => void confirmOk(confirm)}>
                {t("Fill here")}</button>
            </div>
          ) : (
            <div class="c-actions">
              <button class="c-cancel" onClick={() => setConfirm(null)}>
                {t("Cancel")}</button>
              <button class="c-ok" onClick={() => void confirmOk(confirm)}>
                {confirm.kind === 'nofields' ? t('Teach this site') : t('Fill anyway')}
              </button>
            </div>
          )}
        </div>
      )}
      {help && (
        <div id="help" class="open" onClick={(e) => e.target === e.currentTarget && setHelp(false)}>
          <div class="h-card" role="dialog" aria-label={t("Keyboard shortcuts")}>
            <div class="h-head">
              <b>{t("Keyboard shortcuts")}</b>
              <button class="h-x ib" aria-label={t("Close")} onClick={() => setHelp(false)}>
                <X />
              </button>
            </div>
            <HelpRows />
            <p class="h-foot">{t("Change the Chrome shortcut at chrome://extensions/shortcuts. Press Esc or ? to close.")}</p>
          </div>
        </div>
      )}
    </>
  );
}
