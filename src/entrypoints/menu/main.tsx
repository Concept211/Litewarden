// SPDX-License-Identifier: GPL-3.0-only
// The in-page menu: an extension page framed next to a login field (or a card or address field). Type to filter,
// arrows and Enter fill, Esc closes. Locked, it takes the PIN itself; the master password stays in the toolbar popup.
// The page can't read or script it; clicks only count while it's fully visible (useGuard).
import { t, setLang } from '../../shared/i18n';
import { render } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import '@fontsource/hanken-grotesk/latin-500.css';
import '@fontsource/hanken-grotesk/latin-700.css';
import '@fontsource/fragment-mono/latin-400.css';
import '../../ui/slip.css';
import '../../ui/inpage.css';
import { Check, RefreshCw, SlidersHorizontal, X } from 'lucide-preact';
import { expiredMMYY } from '../../core/cards';
import { generatePassword, GEN_MAX, GEN_MIN, type GenOptions } from '../../core/generator';
import { secondsRemaining, totp } from '../../core/totp';
import { send, type MenuData, type RemoteError } from '../../shared/messages';
import type { IndexItem } from '../../shared/store';
import { CodeBoxes, Keep, Site, Tile, initIcons } from '../../ui/bits';

const WORDS = {
  login: { filter: 'Filter logins', what: 'a login', none: 'No logins saved for', hint: 'Sign in once and Litewarden offers to save it.' },
  card: { filter: 'Filter cards', what: 'a card', none: 'No cards saved yet', hint: 'Add one with + in the toolbar popup.' },
  identity: { filter: 'Filter addresses', what: 'an address', none: 'No addresses saved yet', hint: 'Add an identity with + in the toolbar popup.' },
} as const;
import { applyFrameTheme, useAutoSize, useGuard, useHash } from '../../ui/frame';

const ago = (at: number) => {
  const m = Math.floor((Date.now() - at) / 60_000);
  if (m < 1) return t('just now');
  if (m < 60) return t('{n} min ago', { n: m });
  if (m < 1440) return t('{n} hr ago', { n: Math.floor(m / 60) });
  const d = Math.floor(m / 1440);
  return t('{n} day{plural} ago', { n: d, plural: d === 1 ? '' : 's' });
};

function Menu() {
  const { token } = useHash();
  const [data, setData] = useState<MenuData | null>(null);
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const [msg, setMsg] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [codes, setCodes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [pin, setPin] = useState('');
  const [pinErr, setPinErr] = useState<string | null>(null);
  /** Payment frames from other origins the fill wants to use: asked once per shop. */
  const [frameAsk, setFrameAsk] = useState<{ id: string; origins: string[] } | null>(null);
  /** "Unlocked and filled": shown for a moment, then the menu closes. */
  const [done, setDone] = useState<{ title: string; line: string } | null>(null);
  /** The generator was asked for on a sign-in box (a new password box starts there). */
  const [genAsked, setGenAsked] = useState(false);
  const [gen, setGen] = useState<GenOptions | null>(null);
  const [genPw, setGenPw] = useState('');
  const [genTune, setGenTune] = useState(false);
  const fillBtn = useRef<HTMLButtonElement>(null);
  /**
   * Until when (ms) an unlock counts as asked from this menu (PIN here, or Unlock and the popup): the first list
   * that arrives after it fills at once when it has one choice. The list can take a moment (the vault's index is
   * rebuilt after the session starts), so it waits for one with something in it.
   */
  const wantFill = useRef(0);
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const unlockBtn = useRef<HTMLButtonElement>(null);
  const { can, blocked } = useGuard(root);

  async function load() {
    try {
      const d = await send('menuData', { token });
      applyFrameTheme(d.theme);
      setLang(d.lang);
      if (d.server) await initIcons(d.server);
      setData(d);
      if (d.gen) setGen((g) => g ?? d.gen!.options);
      if (d.status === 'unlocked' && d.items.length && wantFill.current > Date.now()) {
        wantFill.current = 0;
        const one = d.items.length === 1 ? d.items[0]! : null;
        if (one) void fillNow(one, d.site);
      }
    } catch (e) {
      // Not "locked": the vault may well be open. Say what failed; Esc and the footer still close the frame.
      setMsg((e as RemoteError).message);
    }
  }
  useEffect(() => {
    void load();
    // Unlocked in the popup while the menu is open (or the list was rebuilt after an unlock): show the logins.
    const on = (ch: Record<string, chrome.storage.StorageChange>, area: string) => area === 'session' && (ch.session || ch.index) && void load();
    chrome.storage.onChanged.addListener(on);
    return () => chrome.storage.onChanged.removeListener(on);
  }, [token]);

  const items = useMemo(() => {
    const all = data?.items ?? [];
    const t = q.trim().toLowerCase();
    return t ? all.filter((i) => `${i.name} ${i.username ?? ''} ${i.subtitle ?? ''}`.toLowerCase().includes(t)) : all;
  }, [data, q]);

  // live 2FA codes
  useEffect(() => {
    const secrets = data?.totp ?? {};
    if (!Object.keys(secrets).length) return;
    let live = true;
    const tick = async () => {
      const out: Record<string, string> = {};
      for (const [id, s] of Object.entries(secrets)) out[id] = await totp(s).catch(() => '');
      if (live) setCodes(out);
    };
    void tick();
    const h = setInterval(tick, Math.min(1000, secondsRemaining() * 1000));
    return () => {
      live = false;
      clearInterval(h);
    };
  }, [data]);

  // The frame on the page hugs the menu. Not while filtering: a menu that shrinks as you type would jump around.
  // A question (fill on another site, fill payment frames) resizes it even then: it must not push the list out.
  useAutoSize(token, (!!data || !!msg || !!done) && (!q || !!frameAsk || !!confirm));

  useEffect(() => setSel((s) => Math.min(s, Math.max(0, items.length - 1))), [items.length]);

  // Autofocus is blocked in a cross-origin frame; the page's content script focuses this frame instead, and the
  // filter box takes the focus from there.
  useEffect(() => {
    // Locked: the PIN boxes have the focus (or, without a PIN, the Unlock button, so Enter unlocks).
    const f = () => {
      if (!data || data.status === 'unlocked') return (fillBtn.current ?? input.current)?.focus();
      const box = root.current?.querySelectorAll<HTMLInputElement>('.m-pin input')[Math.min(pin.length, 5)];
      (box ?? unlockBtn.current)?.focus();
    };
    if (document.hasFocus()) f();
    addEventListener('focus', f);
    return () => removeEventListener('focus', f);
  }, [data, genAsked, frameAsk, confirm]);

  const lengthFor = (o: GenOptions) => Math.min(data?.gen?.max ?? GEN_MAX, GEN_MAX, Math.max(data?.gen?.min ?? GEN_MIN, GEN_MIN, o.length));
  const showGen = data?.status === 'unlocked' && !!data.gen && (data.gen.kind === 'new' || genAsked);
  // A box's limits decide the length, without changing what's remembered for other sites.
  useEffect(() => {
    if (showGen && gen && !genPw) setGenPw(generatePassword({ ...gen, length: lengthFor(gen) }));
  }, [showGen, gen]);

  function tune(patch: Partial<GenOptions>) {
    const next = { ...gen!, ...patch };
    setGen(next);
    setGenPw(generatePassword({ ...next, length: lengthFor(next) }));
    void send('setSettings', { gen: next }).catch(() => {});
  }

  function filledNew(n: number) {
    if (!n) return setMsg(t('The password box is no longer on the page, so nothing was filled.'));
    setDone({ title: t('New password filled'), line: n > 1 ? t('In {n} boxes. Submit the form to save it.', { n }) : t('Submit the form to save it.') });
    setTimeout(close, 1400);
  }

  async function fillGenerated(ev: { isTrusted: boolean; type: string }) {
    if (busy || !genPw || !can(ev)) return;
    setBusy(true);
    setMsg(null);
    try {
      filledNew((await send('menuGenFill', { token, password: genPw })).filled);
    } catch (e) {
      setMsg((e as RemoteError).message);
    } finally {
      setBusy(false);
    }
  }

  async function missedAct(act: 'fill' | 'save' | 'forget', ev: { isTrusted: boolean; type: string }) {
    const id = data?.missed?.id;
    if (busy || !id || !can(ev)) return;
    setBusy(true);
    setMsg(null);
    try {
      const { filled } = await send('menuMissed', { token, id, act });
      if (act === 'fill') filledNew(filled);
      if (act === 'forget') void load();
    } catch (e) {
      setMsg((e as RemoteError).message);
    } finally {
      setBusy(false);
    }
  }

  const close = () => void send('surfaceAct', { token, act: 'close' }).catch(() => {});
  const unlock = () => {
    wantFill.current = Date.now() + 120_000;
    void send('openPopup').catch(() => {});
  };

  async function pinUnlock(v: string) {
    if (busy) return;
    setBusy(true);
    setPinErr(null);
    wantFill.current = Date.now() + 30_000;
    try {
      await send('menuUnlock', { token, pin: v });
    } catch (e) {
      wantFill.current = 0;
      setPin('');
      const err = e as RemoteError;
      setPinErr(err.message);
      // Too many wrong PINs turned the PIN off: the menu falls back to Unlock (the popup, master password).
      if (err.data === 'disabled') void load();
      return;
    } finally {
      // Not held while the list loads: the list shows (from the storage change) and Enter must work at once.
      setBusy(false);
    }
    void load();
  }

  function outcome(r: { outcome: string; frameOrigins?: string[] }, id: string) {
    const offer = data?.offer ?? 'login';
    if (r.outcome === 'confirm-site') setConfirm(id);
    else if (r.outcome === 'confirm-frame' && r.frameOrigins?.length) setFrameAsk({ id, origins: r.frameOrigins });
    else if (r.outcome === 'no-fields')
      setMsg(offer === 'login' ? t('No login fields found here. Use "Wrong fields?" to point at them.') : t('No {type} fields found here to fill.', { type: t(offer === 'card' ? 'card' : 'address') }));
    else if (r.outcome === 'blocked-page') setMsg(t("Litewarden can't fill on this page."));
    else if (r.outcome === 'reprompt')
      setMsg(
        t('This {type} asks for your master password. Open Litewarden from the toolbar, open the item and type it there, then fill again.', {
          type: t(offer === 'login' ? 'login' : offer === 'card' ? 'card' : 'address'),
        }),
      );
  }

  async function fill(id: string, force: boolean, ev: { isTrusted: boolean; type: string }) {
    if (busy || !can(ev)) return;
    setBusy(true);
    setMsg(null);
    setFrameAsk(null);
    setConfirm(null);
    try {
      outcome(await send('menuFill', { token, id, force }), id);
    } catch (e) {
      setMsg((e as RemoteError).message);
    } finally {
      setBusy(false);
    }
  }

  /** Right after an unlock from this menu, with one thing to fill: fill it, say so, close. */
  async function fillNow(it: IndexItem, site: string) {
    setBusy(true);
    try {
      const r = await send('menuFill', { token, id: it.id, stay: true });
      if (r.outcome !== 'filled') return outcome(r, it.id);
      setDone({ title: t('Unlocked and filled'), line: t('{who} on {site}', { who: it.type === 1 ? (it.username ?? it.name) : it.name, site }) });
      setTimeout(close, 1400);
    } catch (e) {
      setMsg((e as RemoteError).message);
    } finally {
      setBusy(false);
    }
  }

  function onKey(e: KeyboardEvent) {
    if (e.key === 'Escape') return (e.preventDefault(), close());
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setSel((s) => Math.max(0, Math.min(items.length - 1, s + (e.key === 'ArrowDown' ? 1 : -1))));
    }
    if (e.key === 'Enter' && data && data.status !== 'unlocked') {
      e.preventDefault();
      // The PIN boxes unlock on the 6th digit; Enter there only resends a full PIN.
      if (data.pin) return void (pin.length === 6 && pinUnlock(pin));
      return unlock();
    }
    if (e.key === 'Enter') {
      // One of these buttons has the focus (Tab got there): Enter is its own click.
      if ((e.target as Element | null)?.closest?.('.m-foot, .m-tools, .m-opts, .m-missed, .m-ask-acts')) return;
      e.preventDefault();
      if (showGen) return void fillGenerated(e);
      const ask = frameAsk?.id ?? confirm;
      const it = ask ? data?.items.find((i) => i.id === ask) : items[sel];
      if (it) void fill(it.id, !!ask, e);
    }
  }

  // Keys are handled for the whole frame: right after it opens, the focus can still be on <body> rather than the
  // filter box, and Esc, the arrows and Enter must work then too.
  const keys = useRef(onKey);
  keys.current = onKey;
  useEffect(() => {
    const on = (e: KeyboardEvent) => keys.current(e);
    document.addEventListener('keydown', on);
    return () => document.removeEventListener('keydown', on);
  }, []);

  const foot = (
    <div class="m-foot">
      {showGen && data?.gen?.kind === 'signin' ? (
        <span class="sp">
          <button onClick={(e) => can(e) && setGenAsked(false)}>{t("Back to logins")}</button>
        </span>
      ) : data?.status === 'unlocked' && data.gen && !showGen ? (
        <span class="sp">
          <button
            onClick={(e) => {
              if (!can(e)) return;
              setQ('');
              setGenAsked(true);
            }}
          >
            {t("Generate password")}</button>
        </span>
      ) : (
        <span class="sp">{t("Esc to close")}</span>
      )}
      <button onClick={(e) => can(e) && void send('surfaceAct', { token, act: 'teach' })}>{t("Wrong fields?")}</button>
      <button onClick={(e) => can(e) && void send('surfaceAct', { token, act: 'hide' })}>{t("Hide here")}</button>
    </div>
  );
  if (!data)
    return (
      <div class="menu" ref={root}>
        {msg && (
          <>
            <div class="m-msg">{msg}</div>
            <div class="m-foot">
              <span class="sp">{t("Esc to close")}</span>
              <button onClick={close}>{t("Close")}</button>
            </div>
          </>
        )}
      </div>
    );
  if (done)
    return (
      <div ref={root}>
        <div class="conf" role="status">
          <span class="ok-dot">
            <Check />
          </span>
          <div class="t">
            <b>{done.title}</b>
            <span>{done.line}</span>
          </div>
        </div>
      </div>
    );
  const locked = data.status !== 'unlocked';
  const w = WORDS[data.offer];
  const missedRow = data.missed && !genTune && (
    <div class="m-missed">
      <div>
        <b>{t("Generated here")} {ago(data.missed.at)}</b>
        <span>{t("Not saved as a login")}</span>
      </div>
      <button onClick={(e) => void missedAct('fill', e)}>{t("Fill")}</button>
      <button onClick={(e) => void missedAct('save', e)}>{t("Save")}</button>
      <button class="ib" aria-label={t("Forget this password")} title={t("Forget this password")} onClick={(e) => void missedAct('forget', e)}>
        <X />
      </button>
    </div>
  );
  if (showGen && gen) {
    const len = lengthFor(gen);
    const boxes = data.gen!.boxes;
    return (
      <div class="menu" ref={root}>
        {blocked && <div class="blocked">{t("Part of this menu is hidden by the page, so clicks are ignored.")}</div>}
        <div class="m-gen">
          <button ref={fillBtn} class="m-use" onClick={(e) => void fillGenerated(e)}>
            <b>{t("Use this new password")}</b>
            <span data-pw>{genPw}</span>
          </button>
          <div class="m-tools">
            <button class={`ib${genTune ? ' on' : ''}`} aria-label={t("Options")} title={t("Options")} aria-expanded={genTune} onClick={() => setGenTune(!genTune)}>
              <SlidersHorizontal />
            </button>
            <button class="ib" aria-label={t("Another one")} title={t("Another one")} onClick={() => setGenPw(generatePassword({ ...gen, length: len }))}>
              <RefreshCw />
            </button>
          </div>
        </div>
        {genTune ? (
          <div class="m-opts">
            <div class="r">
              <span>{t("Length")}</span>
              <span class="m-step">
                <button aria-label={t("Shorter")} disabled={len <= Math.max(data.gen!.min ?? GEN_MIN, GEN_MIN)} onClick={() => tune({ length: len - 1 })}>
                  −
                </button>
                <span data-len>{len}</span>
                <button aria-label={t("Longer")} disabled={len >= Math.min(data.gen!.max ?? GEN_MAX, GEN_MAX)} onClick={() => tune({ length: len + 1 })}>
                  +
                </button>
              </span>
            </div>
            <div class="r">
              <span>{t("Symbols")}</span>
              <label class="sw">
                <input type="checkbox" role="switch" aria-label={t("Symbols")} checked={gen.symbols} onChange={(e) => tune({ symbols: (e.currentTarget as HTMLInputElement).checked })} />
                <i />
              </label>
            </div>
            <div class="r">
              <span>{t("Numbers")}</span>
              <label class="sw">
                <input type="checkbox" role="switch" aria-label={t("Numbers")} checked={gen.digits} onChange={(e) => tune({ digits: (e.currentTarget as HTMLInputElement).checked })} />
                <i />
              </label>
            </div>
          </div>
        ) : (
          !data.missed && <div class="m-note">{boxes === 1 ? t('Fills this box.') : boxes === 2 ? t('Fills both boxes.') : t('Fills all {n} boxes.', { n: boxes })}  {t("Litewarden offers to save it when you submit.")}</div>
        )}
        {missedRow}
        {msg && <div class="m-msg">{msg}</div>}
        {foot}
      </div>
    );
  }
  // A question before filling takes the list's place: below a list, the compact menu beside a box cut it off.
  const askId = !locked ? (frameAsk?.id ?? confirm) : null;
  if (askId) {
    const it = data.items.find((i) => i.id === askId);
    const hosts = frameAsk?.origins.map((o) => o.replace(/^https?:\/\//, '')) ?? [];
    const from = hosts.length > 2 ? t('{list} and {n} more', { list: hosts.slice(0, 2).join(', '), n: hosts.length - 2 }) : hosts.join(t(' & '));
    return (
      <div class="menu" ref={root}>
        {blocked && <div class="blocked">{t("Part of this menu is hidden by the page, so clicks are ignored.")}</div>}
        <div class="m-ask" role="alertdialog" aria-labelledby="m-ask-t" aria-describedby="m-ask-d">
          <b id="m-ask-t">{t("Fill")} {it?.name ?? (frameAsk ? t('this {type}', { type: t(data.offer === 'card' ? 'card' : 'address') }) : t('this login'))}?</b>
          <p id="m-ask-d">
            {frameAsk ? (
              <>
                {t('The {type} boxes are in frames from', { type: t(data.offer === 'card' ? 'card' : 'address') })} <span class="h">{from}</span>{t(", not")} {data.site}.
              </>
            ) : (
              <>{t("This login is saved for another site, not")} {data.site}.</>
            )}
          </p>
          <div class="m-ask-acts">
            <button
              class="btn sec"
              onClick={(e) => {
                if (!can(e)) return;
                setFrameAsk(null);
                setConfirm(null);
              }}
            >
              {t("Back")}</button>
            <button ref={fillBtn} class="btn" onClick={(e) => void fill(askId, true, e)}>
              {frameAsk ? t('Fill') : t('Fill anyway')}
            </button>
          </div>
        </div>
        {msg && <div class="m-msg">{msg}</div>}
      </div>
    );
  }
  return (
    <div class="menu" ref={root}>
      <label class="m-top">
        <Keep />
        <input ref={input} placeholder={locked ? t('Litewarden is locked') : data.offer === 'login' ? t('Filter {site}', { site: data.site }) : t(w.filter)} aria-label={data.offer === 'login' ? t('Filter {site}', { site: data.site }) : t(w.filter)} value={q} disabled={locked} onInput={(e) => setQ((e.currentTarget as HTMLInputElement).value)} />
      </label>
      {blocked && <div class="blocked">{t("Part of this menu is hidden by the page, so clicks are ignored.")}</div>}
      {locked && data.pin ? (
        <div class={`m-msg m-pin${pinErr ? ' err' : ''}`}>
          <b>{t("Type your PIN to unlock")}</b>
          <CodeBoxes cls="pin" mask label={t("PIN")} value={pin} onChange={(v) => (setPin(v), setPinErr(null))} autoFocus disabled={busy} onComplete={(v) => void pinUnlock(v)} />
          {pinErr && (
            <span class="m-err" role="alert">
              {pinErr}
            </span>
          )}
          <button class="m-link" onClick={(e) => can(e) && unlock()}>
            {t("or use the master password")}</button>
        </div>
      ) : locked ? (
        <div class="m-msg">
          <b>{t("Litewarden is locked")}</b>
          {data.gen?.kind === 'new' ? t('Unlock it to generate a password here.') : t('Unlock it to fill {what} here.', { what: t(w.what) })}
          {pinErr && (
            <span class="m-err" role="alert">
              {pinErr}
            </span>
          )}
          <br />
          <span class="m-unlock">
            <button ref={unlockBtn} class="btn" onClick={(e) => can(e) && unlock()}>
              {t("Unlock")}</button>
            {t("or press")}<kbd>{t("Enter")}</kbd>
          </span>
        </div>
      ) : (
        <div id="mlist" data-scroll role="listbox" aria-label={data.offer === 'login' ? t('Logins for {site}', { site: data.site }) : t(data.offer === 'card' ? 'Cards' : 'Addresses')}>
          {data.offer !== 'login' && !!items.length && <div class="m-sec">{t(data.offer === 'card' ? 'Cards' : 'Addresses')}</div>}
          {items.map((it, i) => {
            const old = it.type === 3 && !!it.exp && expiredMMYY(it.exp);
            return (
              <div class={`m-row${i === sel ? ' is-sel' : ''}`} role="option" aria-selected={i === sel} data-id={it.id} onMouseEnter={() => setSel(i)} onClick={(e) => void fill(it.id, false, e)}>
                <Tile item={it} />
                <div class="who">
                  <div class="nm">{it.name}</div>
                  <div class="un">{it.type === 1 ? (it.username ?? t('No username')) : (it.subtitle ?? '')}</div>
                </div>
                {codes[it.id] && (
                  <span class="code">
                    {codes[it.id]!.slice(0, 3)} {codes[it.id]!.slice(3)}
                  </span>
                )}
                {it.type === 3 && it.exp && (old ? <span class="pill bad">{t("expired")}</span> : <span class="code">{it.exp}</span>)}
              </div>
            );
          })}
          {!items.length && (
            <div class="m-msg">
              <b>
                {q ? (
                  t('No match for "{query}"', { query: q })
                ) : data.offer === 'login' ? (
                  <>
                    {t("No logins saved for")}<Site host={data.site} />
                  </>
                ) : (
                  t(w.none)
                )}
              </b>
              {q ? t('Try another word.') : t(w.hint)}
            </div>
          )}
        </div>
      )}
      {!locked && missedRow}
      {msg && <div class="m-msg">{msg}</div>}
      {foot}
    </div>
  );
}

render(<Menu />, document.getElementById('app')!);
