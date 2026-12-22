// SPDX-License-Identifier: GPL-3.0-only
// Settings, r4 variant B: a list of categories, then one page per category. Every setting has an icon and a
// one-line description, and takes effect the moment it changes.
import { t, setLang, type Lang } from '../../shared/i18n';
import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import {
  ArrowLeft,
  CreditCard,
  Hash,
  PanelTop,
  Bug,
  BellOff,
  Crosshair,
  EyeOff,
  MousePointerClick,
  Save,
  ScanLine,
  TextCursorInput,
  X,
  ChevronRight,
  ClipboardX,
  Clock,
  CodeXml,
  ExternalLink,
  Frame,
  Globe,
  Grid3x3,
  Info,
  Keyboard,
  Languages,
  List,
  Lock,
  LogOut,
  PencilLine,
  Power,
  Radio,
  RefreshCw,
  RotateCcw,
  Rows3,
  Scaling,
  ShieldAlert,
  ShieldCheck,
  SunMoon,
  Timer,
  UserRound,
} from 'lucide-preact';
import { RemoteError, send } from '../../shared/messages';
import type { SiteRule } from '../../shared/rules';
import { POPUP_SIZES, type LiveState, type Settings } from '../../shared/store';
import { Busy, CodeBoxes, Favicon, ago, agoShort, initIcons } from '../../ui/bits';
import { HelpRows } from '../../ui/help';
import type { Boot } from './boot';

export const SOURCE_URL = 'https://github.com/Concept211/Litewarden';

type Page = 'home' | 'autofill' | 'security' | 'keyboard' | 'shortcuts' | 'appearance' | 'sync' | 'account' | 'about' | 'iconsites' | 'neversites' | 'never2fa' | 'rules' | 'payframes';
const SUB: Partial<Record<Page, Page>> = { shortcuts: 'keyboard', iconsites: 'autofill', neversites: 'autofill', never2fa: 'autofill', rules: 'autofill', payframes: 'autofill' };

function Row({ icon, title, desc, children, onClick }: { icon: ComponentChildren; title: string; desc: ComponentChildren; children?: ComponentChildren; onClick?: () => void }) {
  return (
    <div
      class={`set${onClick ? ' link-row' : ''}`}
      onClick={onClick}
      role={onClick ? 'button' : undefined}
      tabIndex={onClick ? 0 : undefined}
      onKeyDown={onClick ? (e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), onClick()) : undefined}
    >
      <span class="si">{icon}</span>
      <span class="st-t">
        <b>{title}</b>
        <span>{desc}</span>
      </span>
      {children}
    </div>
  );
}

function Switch({ on, label, disabled, onChange }: { on: boolean; label: string; disabled?: boolean; onChange: (v: boolean) => void }) {
  return (
    <label class="sw">
      <input type="checkbox" role="switch" aria-label={label} checked={on} disabled={disabled} onChange={(e) => onChange((e.currentTarget as HTMLInputElement).checked)} />
      <i />
    </label>
  );
}

function Seg<T extends string>({ value, options, label, onChange }: { value: T; options: Array<[T, string]>; label: string; onChange: (v: T) => void }) {
  return (
    <div class="seg" role="radiogroup" aria-label={label}>
      {options.map(([v, l]) => (
        <button type="button" role="radio" aria-checked={v === value} aria-pressed={v === value} onClick={() => onChange(v)}>
          {l}
        </button>
      ))}
    </div>
  );
}

const mins = (m: number) => (m === 0 ? t("Never") : m < 60 ? t("{n} min", { n: m }) : t("{n} hour{plural}", { n: m / 60, plural: m > 60 ? 's' : '' }));
const liveText = (status: LiveState['status']): string =>
  ({
    connected: t('Connected. Changes from your other devices arrive within seconds.'),
    connecting: t('Connecting…'),
    unavailable: t("Your server didn't accept a live connection, so Litewarden checks on the timer below."),
    error: t('The connection dropped. Litewarden retries on its own and checks on the timer meanwhile.'),
    off: t('Off. Litewarden checks on the timer below.'),
  })[status];

const PAGES: Page[] = ['home', 'autofill', 'security', 'keyboard', 'shortcuts', 'appearance', 'sync', 'account', 'about', 'iconsites', 'neversites', 'never2fa', 'rules', 'payframes'];

export function SettingsView({
  boot: b,
  page0,
  onPage,
  onBack,
  onLoggedOut,
}: {
  boot: Boot;
  /** The page to open on (the one the popup was on when it closed). */
  page0?: string;
  onPage?: (page: Page) => void;
  onBack: () => void;
  onChanged?: () => void;
  onLoggedOut: () => void;
}) {
  const [page, setPage] = useState<Page>(PAGES.includes(page0 as Page) ? (page0 as Page) : 'home');
  useEffect(() => onPage?.(page), [page]);
  const [s, setS] = useState(b.settings);
  const [pinOn, setPinOn] = useState(b.pinEnabled);
  const [sheet, setSheet] = useState<'pin' | 'logout' | null>(null);
  const [pin1, setPin1] = useState('');
  const [pin2, setPin2] = useState('');
  const [pinErr, setPinErr] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [live, setLive] = useState<LiveState | null>(null);
  const [lastSync, setLastSync] = useState(b.lastSync);
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncMsg, setSyncMsg] = useState<string | null>(null);
  const [defUser, setDefUser] = useState(b.settings.defaultUsername);
  const [rules, setRules] = useState<Record<string, SiteRule> | null>(null);
  useEffect(() => void send('siteRules').then(setRules).catch(() => setRules({})), [page === 'rules' || page === 'autofill']);

  const toast = (msg: string) => {
    setSaved(msg);
    setTimeout(() => setSaved((m) => (m === msg ? null : m)), 1800);
  };
  const save = async (patch: Partial<Settings>, msg = t('Saved')) => {
    if ('language' in patch) setLang(patch.language);
    setS((cur) => ({ ...cur, ...patch }));
    try {
      setS(await send('setSettings', patch));
      toast(msg);
    } catch (e) {
      toast((e as RemoteError).message);
    }
  };

  useEffect(() => {
    void send('liveState').then(setLive).catch(() => {});
    const on = (ch: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'session' && ch.live) setLive((ch.live.newValue as LiveState) ?? null);
      if (area === 'local' && ch.lastSync?.newValue) setLastSync(ch.lastSync.newValue as number);
    };
    chrome.storage.onChanged.addListener(on);
    return () => chrome.storage.onChanged.removeListener(on);
  }, []);

  // Esc goes up one level; from the category list it goes back to the vault. Reads the latest page through a
  // ref so two quick presses walk up two levels.
  const at = useRef({ page, sheet });
  at.current = { page, sheet };
  // Attached before the screen paints, so a key pressed the moment it shows isn't lost.
  useLayoutEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      const { page, sheet } = at.current;
      const up = (p: Page) => {
        at.current = { page: p, sheet: null };
        setPage(p);
      };
      if (sheet) {
        at.current = { page, sheet: null };
        return setSheet(null);
      }
      if (SUB[page]) return up(SUB[page]!);
      if (page !== 'home') return up('home');
      onBack();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);
  // Keyboard users land on the first control of a new page, unless something already has focus.
  useEffect(() => {
    const a = document.activeElement;
    if (a && a !== document.body && document.contains(a)) return;
    (document.querySelector('.body .link-row, .body input, .body select, .body .seg button') as HTMLElement | null)?.focus();
  }, [page]);

  async function savePin() {
    if (pin1.length !== 6) return setPinErr(t('Enter 6 digits.'));
    if (pin1 !== pin2) {
      setPin2('');
      return setPinErr(t("The two PINs don't match. Enter it again."));
    }
    try {
      await send('setPin', { pin: pin1 });
      setPinOn(true);
      setSheet(null);
      toast(t('PIN unlock is on'));
    } catch (e) {
      setPinErr((e as RemoteError).message);
    }
  }

  async function syncNow() {
    setSyncBusy(true);
    setSyncMsg(null);
    try {
      const r = await send('sync');
      setLastSync(Date.now());
      setSyncMsg(r.changed ? t('{count} items. {changed} changed.', { count: r.count.toLocaleString(), changed: r.changed }) : t('{count} items. Nothing changed.', { count: r.count.toLocaleString() }));
    } catch (e) {
      setSyncMsg(t("Didn't work: {message}", { message: (e as RemoteError).message }));
    } finally {
      setSyncBusy(false);
    }
  }

  const hostName = b.account?.server.replace(/^https?:\/\//, '') ?? '';
  const ver = b.account?.serverInfo.version ? `${b.account.serverInfo.name} ${b.account.serverInfo.version}` : (b.account?.serverInfo.name ?? '');
  const { version, version_name } = chrome.runtime.getManifest();
  // "0.1.0-beta" reads as "0.1.0 beta".
  const shownVersion = (version_name ?? version).replace('-', ' ');
  const liveWord = !s.liveSync ? t('Live updates off') : live?.status === 'connected' ? t('Live') : live?.status === 'connecting' ? t('Connecting') : t('Timer only');
  const onOff = (v: boolean) => (v ? t('on') : t('off'));

  const CATS: Array<[Exclude<Page, 'home' | 'shortcuts'>, string, ComponentChildren, string]> = [
    [
      'autofill',
      'Autofill',
      <PencilLine />,
      t('Field icon {fieldIcon}, save prompts {savePrompt}, 2FA copy {copyTotp}, 2FA setup {totp}', {
        fieldIcon: onOff(s.fieldIcon),
        savePrompt: onOff(s.savePrompt),
        copyTotp: onOff(s.copyTotpAfterFill),
        totp: onOff(s.totpPrompt),
      }),
    ],
    ['security', 'Security', <ShieldCheck />, t('Locks after {time}{close}, PIN {pin}', { time: mins(s.lockMinutes), close: s.lockOnClose ? t(' and on close') : '', pin: onOff(pinOn) })],
    ['keyboard', 'Keyboard', <Keyboard />, t('Shortcuts and how to change them')],
    [
      'appearance',
      'Appearance',
      <SunMoon />,
      t('{theme} theme, {size} size, {density}', {
        theme: t(s.theme === 'system' ? 'System' : s.theme === 'dark' ? 'Dark' : 'Light'),
        size: t(POPUP_SIZES[s.popupSize].label.toLowerCase()),
        density: t(s.density === 'roomy' ? 'Roomy' : 'Compact'),
      }),
    ],
    ['sync', 'Sync', <RefreshCw />, t('{ago}. {live}', { ago: ago(lastSync), live: liveWord })],
    ['account', 'Account', <UserRound />, t('{email} on {host}', { email: b.account?.email ?? '', host: hostName })],
    ['about', 'About', <Info />, t('Version {version}, GPLv3', { version: shownVersion })],
  ];
  const SUBTITLE: Partial<Record<Page, string>> = { shortcuts: 'All shortcuts', iconsites: 'Sites without the icon', neversites: 'Never asks to save', never2fa: 'Never offers 2FA', rules: 'Site rules', payframes: 'Payment frames' };
  const title = page === 'home' ? t('Settings') : t(SUBTITLE[page] ?? CATS.find(([k]) => k === page)![1]);
  const n = (k: number, one: string, many: string) => t('{n} {thing}', { n: k, thing: t(k === 1 ? one : many) });
  const ruleCount = Object.keys(rules ?? {}).length;
  const frameShops = Object.entries(s.cardFrames).filter(([, o]) => o.length);
  const NOTE = <p class="about">{t("Works with Vaultwarden and Bitwarden servers. Not affiliated with Bitwarden, Inc. or the Vaultwarden project.")}</p>;

  let body: ComponentChildren;
  if (page === 'home')
    body = (
      <>
        <div class="group">
          {CATS.map(([k, nm, ic, d]) => (
            <div class="set link-row cat" role="button" tabIndex={0} data-cat={k} onClick={() => setPage(k)} onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), setPage(k))}>
              <span class="si">{ic}</span>
              <span class="st-t">
                <b>{t(nm)}</b>
                <span>{d}</span>
              </span>
              <span class="chev">
                <ChevronRight />
              </span>
            </div>
          ))}
        </div>
        {NOTE}
      </>
    );
  else if (page === 'iconsites' || page === 'neversites' || page === 'never2fa') {
    const key = page === 'iconsites' ? 'iconOffSites' : page === 'neversites' ? 'neverSaveSites' : 'neverTotpSites';
    const list = s[key];
    body = list.length ? (
      <div class="group" data-list={key}>
        {list.map((h) => (
          <Row
            icon={<Favicon host={h} fallback={<Globe />} />}
            title={h}
            desc={page === 'iconsites' ? t('No icon in its login fields') : page === 'neversites' ? t('Litewarden never offers to save here') : t('Litewarden never offers to add a 2FA key here')}
          >
            <button class="ib" aria-label={t("Remove {what}", { what: h })} title={t("Remove")} onClick={() => void save({ [key]: list.filter((x) => x !== h) } as Partial<Settings>, t('Removed'))}>
              <X />
            </button>
          </Row>
        ))}
      </div>
    ) : (
      <p class="about">{page === 'iconsites' ? t('Every site shows the icon. Use "Hide here" in the in-page menu to turn it off for one site.') : page === 'neversites' ? t('No sites. "Never for this site" on a save prompt adds one here.') : t('No sites. "Never for this site" on the 2FA card adds one here.')}</p>
    );
  } else if (page === 'payframes')
    body = frameShops.length ? (
      <div class="group" data-list="cardFrames">
        {frameShops.map(([h, origins]) => (
          <Row icon={<Favicon host={h} fallback={<Globe />} />} title={h} desc={t('Fills cards and addresses into frames from {origins}', { origins: origins.map((o) => o.replace(/^https?:\/\//, '')).join(', ') })}>
            <button
              class="ib"
              aria-label={t("Remove {what}", { what: h })}
              title={t("Remove")}
              onClick={() => {
                const next = { ...s.cardFrames };
                delete next[h];
                void save({ cardFrames: next }, t('Removed'));
              }}
            >
              <X />
            </button>
          </Row>
        ))}
      </div>
    ) : (
      <p class="about">{t("No shops yet. When a shop's card boxes come from a payment company's frames (Stripe, Braintree, Adyen), the menu asks once before filling them, and the shop shows up here.")}</p>
    );
  else if (page === 'rules')
    body = ruleCount ? (
      <div class="group" data-list="rules">
        {Object.entries(rules!).map(([h, r]) => (
          <Row icon={<Favicon host={h} fallback={<Crosshair />} />} title={h} desc={[r.username && t('username {label}', { label: r.username.label }), r.password && t('password {label}', { label: r.password.label }), r.totp && t('2FA {label}', { label: r.totp.label })].filter(Boolean).join(', ')}>
            <button
              class="ib"
              aria-label={t('Remove the rule for {host}', { host: h })}
              title={t("Remove")}
              onClick={async () => {
                await send('removeRule', { host: h });
                setRules(await send('siteRules'));
                toast(t('Rule removed'));
              }}
            >
              <X />
            </button>
          </Row>
        ))}
      </div>
    ) : (
      <p class="about">{t("No rules yet. When Litewarden can't find a site's login fields, \"Teach this site\" lets you point at them once.")}</p>
    );
  else if (page === 'autofill')
    body = (
      <div class="group">
        <Row icon={<TextCursorInput />} title={t("Icon in login fields")} desc={t("Click it to open the menu. Also on the right-click menu of any page and of the toolbar button, to hide the icons for a screenshot.")}>
          <Switch on={s.fieldIcon} label={t("Icon in login fields")} onChange={(v) => void save({ fieldIcon: v }, v ? t('Turned on') : t('Turned off'))} />
        </Row>
        <Row icon={<EyeOff />} title={t("Sites without the icon")} desc={s.iconOffSites.length ? t('{n}. Remove one to bring the icon back there.', { n: n(s.iconOffSites.length, 'site', 'sites') }) : t('None. "Hide here" in the menu adds a site.')} onClick={() => setPage('iconsites')}>
          <span class="chev">
            <ChevronRight />
          </span>
        </Row>
        <Row icon={<MousePointerClick />} title={t("Open the menu when a field gets focus")} desc={t("Off: the menu opens only from the icon or Alt+Shift+L.")}>
          <Switch on={s.menuOnFocus} label={t("Open the menu when a field gets focus")} onChange={(v) => void save({ menuOnFocus: v }, v ? t('Turned on') : t('Turned off'))} />
        </Row>
        <Row icon={<Save />} title={t("Offer to save logins")} desc={t("After you sign in with a new login or a changed password.")}>
          <Switch on={s.savePrompt} label={t("Offer to save logins")} onChange={(v) => void save({ savePrompt: v }, v ? t('Turned on') : t('Turned off'))} />
        </Row>
        <Row icon={<BellOff />} title={t("Sites that never ask to save")} desc={s.neverSaveSites.length ? n(s.neverSaveSites.length, 'site', 'sites') : t('None')} onClick={() => setPage('neversites')}>
          <span class="chev">
            <ChevronRight />
          </span>
        </Row>
        <Row icon={<ScanLine />} title={t("Offer to add 2FA keys")} desc={t("When a site shows its 2FA setup (a QR code or a key), add the key to the login and type the code in.")}>
          <Switch on={s.totpPrompt} label={t("Offer to add 2FA keys")} onChange={(v) => void save({ totpPrompt: v }, v ? t('Turned on') : t('Turned off'))} />
        </Row>
        <Row icon={<BellOff />} title={t("Sites that never offer 2FA")} desc={s.neverTotpSites.length ? n(s.neverTotpSites.length, 'site', 'sites') : t('None')} onClick={() => setPage('never2fa')}>
          <span class="chev">
            <ChevronRight />
          </span>
        </Row>
        <Row icon={<Crosshair />} title={t("Site rules")} desc={ruleCount ? t('{n} taught by hand: {list}{more}', { n: n(ruleCount, 'site', 'sites'), list: Object.keys(rules!).slice(0, 2).join(', '), more: ruleCount > 2 ? '…' : '' }) : t('None. Taught with "Teach this site".')} onClick={() => setPage('rules')}>
          <span class="chev">
            <ChevronRight />
          </span>
        </Row>
        <Row icon={<Timer />} title={t("Copy the 2FA code after filling")} desc={t("Ready to paste on the next page. Cleared with the clipboard.")}>
          <Switch on={s.copyTotpAfterFill} label={t("Copy the 2FA code after filling")} onChange={(v) => void save({ copyTotpAfterFill: v }, v ? t('Turned on') : t('Turned off'))} />
        </Row>
        <Row icon={<Frame />} title={t("Ask before filling embedded forms")} desc={t("For login forms, card boxes and addresses loaded from another site inside the page.")}>
          <Switch on={s.askFrames} label={t("Ask before filling embedded forms")} onChange={(v) => void save({ askFrames: v }, v ? t('Turned on') : t('Turned off'))} />
        </Row>
        <Row icon={<CreditCard />} title={t("Cards and addresses on forms")} desc={t("The icon in card and address fields on checkout and shipping forms. Its menu fills a whole card or address.")}>
          <Switch on={s.fillForms} label={t("Cards and addresses on forms")} onChange={(v) => void save({ fillForms: v }, v ? t('Turned on') : t('Turned off'))} />
        </Row>
        <Row icon={<Hash />} title={t("Fill the security code")} desc={t("Off: the card fills without its code, and you type it.")}>
          <Switch on={s.fillCardCode} label={t("Fill the security code")} disabled={!s.fillForms} onChange={(v) => void save({ fillCardCode: v }, v ? t('Turned on') : t('Turned off'))} />
        </Row>
        <Row icon={<PanelTop />} title={t("Payment frames")} desc={frameShops.length ? n(frameShops.length, 'shop', 'shops') : t('None. The menu asks once per shop.')} onClick={() => setPage('payframes')}>
          <span class="chev">
            <ChevronRight />
          </span>
        </Row>
        <div class="set stack">
          <span class="si">
            <UserRound />
          </span>
          <span class="st-t">
            <b>{t("Default username")}</b>
            <span>{t('New logins start with this. Empty uses {email}.', { email: b.account?.email ?? t('your account email') })}</span>
            <span class="inp sm">
              <input
                aria-label={t("Default username")}
                value={defUser}
                placeholder={b.account?.email ?? ''}
                spellcheck={false}
                onInput={(e) => setDefUser((e.currentTarget as HTMLInputElement).value)}
                onBlur={() => defUser !== s.defaultUsername && void save({ defaultUsername: defUser.trim() })}
                onKeyDown={(e) => e.key === 'Enter' && (e.currentTarget as HTMLInputElement).blur()}
              />
            </span>
          </span>
        </div>
      </div>
    );
  else if (page === 'security')
    body = (
      <div class="group">
        <Row icon={<Lock />} title={t("Lock after")} desc={t("How long Litewarden can sit unused before it locks.")}>
          <select class="sel" aria-label={t("Lock after")} value={s.lockMinutes} onChange={(e) => void save({ lockMinutes: Number((e.currentTarget as HTMLSelectElement).value) })}>
            {[1, 5, 15, 30, 60, 240].map((m) => (
              <option value={m}>{mins(m)}</option>
            ))}
            <option value={0}>{t("Never")}</option>
          </select>
        </Row>
        <Row icon={<Power />} title={t("Lock when the browser closes")} desc={t("Works on its own, separate from the timer. Off keeps the key on this device across restarts.")}>
          <Switch on={s.lockOnClose} label={t("Lock when the browser closes")} onChange={(v) => void save({ lockOnClose: v }, v ? t('Turned on') : t('Turned off'))} />
        </Row>
        <Row icon={<ClipboardX />} title={t("Clear the clipboard after")} desc={t("Copied passwords and codes get wiped.")}>
          <select class="sel" aria-label={t("Clear the clipboard after")} value={s.clipboardSeconds} onChange={(e) => void save({ clipboardSeconds: Number((e.currentTarget as HTMLSelectElement).value) })}>
            {[10, 30, 60, 120, 300].map((n) => (
              <option value={n}>{n < 60 ? t('{n} s', { n }) : t('{n} min', { n: n / 60 })}</option>
            ))}
            <option value={0}>{t("Never")}</option>
          </select>
        </Row>
        <Row icon={<Grid3x3 />} title={t("Unlock with a PIN")} desc={t("6 digits instead of the master password.")}>
          <Switch
            on={pinOn}
            label={t("Unlock with a PIN")}
            onChange={async (v) => {
              if (v) {
                setPin1('');
                setPin2('');
                setPinErr(null);
                setSheet('pin');
              } else {
                await send('setPin', { pin: null });
                setPinOn(false);
                toast(t('PIN unlock is off'));
              }
            }}
          />
        </Row>
        <Row icon={<RotateCcw />} title={t("Keep the PIN after a restart")} desc={t("Off: after the browser restarts, use the master password once. On: the PIN-wrapped key is stored on this device.")}>
          <Switch on={s.pinSurvivesRestart} label={t("Keep the PIN after a restart")} disabled={!pinOn} onChange={(v) => void save({ pinSurvivesRestart: v }, v ? t('Turned on') : t('Turned off'))} />
        </Row>
        <Row icon={<PanelTop />} title={t("Type the PIN in the page's menu")} desc={t("When locked, the menu by a login field takes your PIN. Off: unlock in the toolbar popup. The master password always goes in the popup.")}>
          <Switch on={s.pinInMenu} label={t("Type the PIN in the page's menu")} disabled={!pinOn} onChange={(v) => void save({ pinInMenu: v }, v ? t('Turned on') : t('Turned off'))} />
        </Row>
      </div>
    );
  else if (page === 'keyboard')
    body = (
      <div class="group">
        <Row icon={<Keyboard />} title={t("Change shortcuts")} desc={t("Open: Ctrl Shift L. Chrome keeps the list; change it there.")} onClick={() => void chrome.tabs.create({ url: 'chrome://extensions/shortcuts' })}>
          <span class="chev">
            <ExternalLink />
          </span>
        </Row>
        <Row icon={<List />} title={t("All shortcuts")} desc={t("Fill, copy username, password and code, open an item.")} onClick={() => setPage('shortcuts')}>
          <span class="chev">
            <ChevronRight />
          </span>
        </Row>
      </div>
    );
  else if (page === 'shortcuts')
    body = (
      <div class="group pad">
        <HelpRows />
      </div>
    );
  else if (page === 'appearance')
    body = (
      <div class="group">
        <Row icon={<SunMoon />} title={t("Theme")} desc={t("System follows your computer.")}>
          <Seg
            label={t("Theme")}
            value={s.theme}
            options={[
              ['system', t('System')],
              ['light', t('Light')],
              ['dark', t('Dark')],
            ]}
            onChange={(v) => void save({ theme: v })}
          />
        </Row>
        <Row icon={<Scaling />} title={t("Popup size")} desc={t("Wider shows longer names.")}>
          <select class="sel" aria-label={t("Popup size")} value={s.popupSize} onChange={(e) => void save({ popupSize: (e.currentTarget as HTMLSelectElement).value as Settings['popupSize'] })}>
            {(Object.keys(POPUP_SIZES) as Array<Settings['popupSize']>).map((k) => (
              <option value={k}>{t(POPUP_SIZES[k].label)}</option>
            ))}
          </select>
        </Row>
        <Row icon={<Rows3 />} title={t("Density")} desc={t("Compact fits more logins on screen.")}>
          <Seg
            label={t("Density")}
            value={s.density}
            options={[
              ['roomy', t('Roomy')],
              ['compact', t('Compact')],
            ]}
            onChange={(v) => void save({ density: v })}
          />
        </Row>
        <Row icon={<Languages />} title={t("Language")} desc={t("Choose the language of Litewarden. System follows your browser.")}>
          <Seg
            label={t("Language")}
            value={s.language}
            options={[
              ['auto', t('System')],
              ['en', 'English'],
              ['zh', '简体中文'],
            ]}
            onChange={(v) => void save({ language: v as Lang })}
          />
        </Row>
      </div>
    );
  else if (page === 'sync')
    body = (
      <div class="group">
        <Row icon={<RefreshCw />} title={t("Last synced")} desc={<span id="ls">{syncMsg ?? agoShort(lastSync)}</span>}>
          <Busy busy={syncBusy} label={t("Syncing")} class="btn sec" onClick={syncNow}>
            {t("Sync now")}</Busy>
        </Row>
        <Row icon={<Radio />} title={t("Live updates")} desc={<span data-live={s.liveSync ? (live?.status ?? 'off') : 'off'}>{liveText(s.liveSync ? (live?.status ?? 'connecting') : 'off')}</span>}>
          <Switch on={s.liveSync} label={t("Live updates")} onChange={(v) => void save({ liveSync: v }, v ? t('Turned on') : t('Turned off'))} />
        </Row>
        <Row icon={<Clock />} title={t("Check for changes every")} desc={t("Also catches anything live updates missed.")}>
          <select class="sel" aria-label={t("Check for changes every")} value={s.syncMinutes} onChange={(e) => void save({ syncMinutes: Number((e.currentTarget as HTMLSelectElement).value) })}>
            {[5, 15, 30, 60].map((m) => (
              <option value={m}>{mins(m)}</option>
            ))}
            <option value={0}>{t("Never")}</option>
          </select>
        </Row>
      </div>
    );
  else if (page === 'account')
    body = (
      <div class="group">
        <Row icon={<UserRound />} title={b.account?.email ?? ''} desc={`${hostName}${ver ? ` · ${ver}` : ''}`}>
          <button class="btn sec" onClick={() => setSheet('logout')}>
            {t("Log out")}</button>
        </Row>
        {b.kdfWeak.length > 0 && (
          <Row icon={<ShieldAlert />} title={t("Weak encryption settings")} desc={t('{list}. Raise them in the web vault under Account security. Your master password stays the same.', { list: b.kdfWeak.join('. ') })} />
        )}
        <Row icon={<Globe />} title={t("Open the web vault")} desc={t("For things Litewarden doesn't do yet: attachments, sharing, two-step setup.")} onClick={() => void chrome.tabs.create({ url: b.account?.server ?? '' })}>
          <span class="chev">
            <ExternalLink />
          </span>
        </Row>
      </div>
    );
  else if (page === 'about')
    body = (
      <>
        <div class="group">
          <Row icon={<Info />} title={`Litewarden ${shownVersion}`} desc={t("What changed in this version")} onClick={() => void chrome.tabs.create({ url: `${SOURCE_URL}/releases` })}>
            <span class="chev">
              <ExternalLink />
            </span>
          </Row>
          <Row icon={<Bug />} title={t("Report a bug")} desc={t("Litewarden is in beta. Tell us what broke on GitHub.")} onClick={() => void chrome.tabs.create({ url: `${SOURCE_URL}/issues/new/choose` })}>
            <span class="chev">
              <ExternalLink />
            </span>
          </Row>
          <Row icon={<CodeXml />} title={t("Free and open source")} desc={t("GPLv3. Read the code on GitHub.")} onClick={() => void chrome.tabs.create({ url: SOURCE_URL })}>
            <span class="chev">
              <ExternalLink />
            </span>
          </Row>
        </div>
        {NOTE}
      </>
    );

  return (
    <div class="scr settings">
      <div class="hdr">
        <button class="ib" aria-label={t("Back")} title={t("Back (Esc)")} onClick={() => (page === 'home' ? onBack() : setPage(SUB[page] ?? 'home'))}>
          <ArrowLeft />
        </button>
        <h1>{title}</h1>
      </div>
      <div class="body" data-page={page}>
        {body}
      </div>
      <div id="toast" class={saved ? 'show' : ''} role="status">
        {saved && <span class="t-msg">{saved}</span>}
      </div>
      {sheet === 'pin' && (
        <div class="sheet" onClick={(e) => e.target === e.currentTarget && setSheet(null)}>
          <form class="h-card" aria-label={t("Set a PIN")} onSubmit={(e) => (e.preventDefault(), void savePin())}>
            <div class="h-head">
              <b>{t("Set a 6-digit PIN")}</b>
            </div>
            <p>{pin1.length < 6 ? t('Pick a PIN you don’t use anywhere else.') : t('Type it once more.')}</p>
            <div class={`field${pinErr ? ' err' : ''}`}>
              {pin1.length < 6 ? (
                <CodeBoxes cls="pin" mask label={t("New PIN")} value={pin1} onChange={(v) => (setPin1(v), setPinErr(null))} autoFocus />
              ) : (
                <CodeBoxes key="again" cls="pin" mask label={t("Repeat PIN")} value={pin2} onChange={(v) => (setPin2(v), setPinErr(null))} autoFocus />
              )}
              {pinErr && <span class="f-msg">{pinErr}</span>}
            </div>
            <div class="c-actions" style={{ marginTop: '12px' }}>
              <button type="button" onClick={() => setSheet(null)}>
                {t("Cancel")}</button>
              <button type="submit" class="c-ok" disabled={pin2.length < 6}>
                {t("Turn on PIN")}</button>
            </div>
          </form>
        </div>
      )}
      {sheet === 'logout' && (
        <div class="sheet" onClick={(e) => e.target === e.currentTarget && setSheet(null)}>
          <div class="h-card" role="dialog" aria-label={t("Log out")}>
            <div class="h-head">
              <b>{t('Log out of {email}?', { email: b.account?.email ?? '' })}</b>
            </div>
            <p>{t("This removes the encrypted vault copy and your PIN from this browser. Your items stay on {host}. You'll need your master password to sign back in.", { host: hostName })}</p>
            <div class="c-actions">
              <button class="btn sec" onClick={() => setSheet(null)}>
                {t("Cancel")}</button>
              <button
                class="btn danger"
                onClick={async () => {
                  await send('logout');
                  onLoggedOut();
                }}
              >
                <LogOut />
                {t("Log out")}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
