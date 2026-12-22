// SPDX-License-Identifier: GPL-3.0-only
// Save / update-password prompt (variant C: a card next to the form; a slim bar when the card fits nowhere).
// Never blocks the page: it sits in its own frame, covers nothing, and goes away with Esc or "Not now".
import { t, setLang } from '../../shared/i18n';
import { render } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import '@fontsource/hanken-grotesk/latin-500.css';
import '@fontsource/hanken-grotesk/latin-700.css';
import '@fontsource/hanken-grotesk/latin-800.css';
import '@fontsource/fragment-mono/latin-400.css';
import '../../ui/slip.css';
import '../../ui/inpage.css';
import { BellOff, Check, Eye, EyeOff, X } from 'lucide-preact';
import { send, type PromptData, type RemoteError } from '../../shared/messages';
import { Keep, Site, initIcons } from '../../ui/bits';
import { applyFrameTheme, useAutoSize, useGuard, useHash } from '../../ui/frame';
import { tidyPaste } from '../../ui/paste';

tidyPaste();

type Act = 'save' | 'notnow' | 'never' | 'undo' | 'unlock';

function Prompt() {
  const { token, bar } = useHash();
  const [d, setD] = useState<PromptData | null>(null);
  const [user, setUser] = useState('');
  const [pw, setPw] = useState('');
  const [folder, setFolder] = useState<string>('');
  const [reveal, setReveal] = useState(false);
  const [busy, setBusy] = useState<Act | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const { can, blocked } = useGuard(root);

  const take = (x: PromptData) => {
    applyFrameTheme(x.theme);
    setLang(x.lang);
    if (x.server) void initIcons(x.server);
    setD(x);
    setUser(x.username);
    setPw(x.password);
    setErr(x.error ?? null);
  };
  useEffect(() => {
    send('promptData', { token })
      .then(take)
      .catch((e: RemoteError) => setErr(e.message));
    // Unlocked from "Unlock to save": the worker re-decides and reloads us; also pick it up here.
    const on = (ch: Record<string, chrome.storage.StorageChange>, area: string) => area === 'session' && ch.pendingSaves && void send('promptData', { token }).then(take).catch(() => {});
    chrome.storage.onChanged.addListener(on);
    return () => chrome.storage.onChanged.removeListener(on);
  }, [token]);

  useAutoSize(token, !!d);

  // A saved / never confirmation goes away by itself after a few seconds, unless the user starts something
  // (Undo): act() cancels it at once, so a slow server can't let the timer close the card mid-Undo.
  const dismiss = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (d?.state !== 'saved' && d?.state !== 'never') return;
    const h = setTimeout(() => void send('promptAct', { token, act: 'notnow' }).catch(() => {}), 8000);
    dismiss.current = h;
    return () => {
      clearTimeout(h);
      if (dismiss.current === h) dismiss.current = null;
    };
  }, [d?.state]);

  async function act(a: Act, ev: { isTrusted: boolean; type: string }) {
    if (busy || !can(ev)) return;
    // Opening the popup is fire and forget: the card updates by itself once the vault is unlocked.
    if (a === 'unlock') return void send('promptAct', { token, act: 'unlock' }).catch(() => {});
    if (dismiss.current) clearTimeout(dismiss.current);
    dismiss.current = null;
    setBusy(a);
    try {
      const r = await send('promptAct', { token, act: a, username: user, password: pw, folderId: folder || null });
      if (a !== 'notnow') take(r);
    } catch (e) {
      setErr((e as RemoteError).message);
    } finally {
      setBusy(null);
    }
  }

  // Esc anywhere in the frame (focus may be on <body>).
  useEffect(() => {
    const on = (e: KeyboardEvent) => e.key === 'Escape' && void send('promptAct', { token, act: 'notnow' }).catch(() => {});
    document.addEventListener('keydown', on);
    return () => document.removeEventListener('keydown', on);
  }, [token]);
  if (!d) return <div ref={root}>{err && <div class="conf"><div class="t"><b>{err}</b></div></div>}</div>;

  const upd = d.kind === 'update';
  const locked = d.kind === 'locked';
  const title = upd ? t('Update password for {who}?', { who: d.username || t('this login') }) : t('Save login for {site}?', { site: d.site });
  const site = <Site host={d.site} />;
  const heading = upd ? title : <>{t("Save login for")} {site}?</>;
  const X_ = (
    <button class="ib x" aria-label={t("Not now")} title={t("Not now (Esc)")} onClick={(e) => void act('notnow', e)}>
      <X />
    </button>
  );

  if (d.state === 'saved' || d.state === 'never') {
    const never = d.state === 'never';
    return (
      <div ref={root}>
        <div class="conf" role="status">
          <span class={`ok-dot${never ? ' off' : ''}`}>{never ? <BellOff /> : <Check />}</span>
          <div class="t">
            <b>{never ? <>{t("Won't ask on")} {site}</> : upd ? t('Password updated') : t('Login saved')}</b>
            <span>{never ? t('Change it in Settings, Autofill.') : <>{upd ? d.username : d.username || t('No username')}  {t("on")} {site}</>}</span>
          </div>
          <button class="btn ghost" onClick={(e) => void act('undo', e)}>
            {t("Undo")}</button>
          {X_}
        </div>
        {err && <p class="p-err">{err}</p>}
      </div>
    );
  }

  const primary = locked ? t('Unlock to save') : upd ? t('Update') : t('Save');
  const primaryAct: Act = locked ? 'unlock' : 'save';

  if (bar)
    return (
      <div ref={root}>
        <div class="bar">
          <Keep />
          <div class="t">
            <b>{heading}</b>
            <span>{locked ? t('Litewarden is locked') : upd ? t('The password you just used is new') : `${d.username || t('No username')} · ••••••••••`}</span>
          </div>
          <button class="btn" disabled={!!busy} onClick={(e) => void act(primaryAct, e)}>
            {primary}
          </button>
          {X_}
        </div>
      </div>
    );

  return (
    <div ref={root}>
      <div class="prompt" role="dialog" aria-label={title}>
        <div class="p-head">
          <Keep />
          <b>
            {heading}
            {upd && <span class="p-sub">{site}</span>}
          </b>
          {X_}
        </div>
        {blocked && <div class="blocked">{t("Part of this card is hidden by the page, so clicks are ignored.")}</div>}
        <div class="p-body">
          {locked ? (
            <p class="p-text">{t("Litewarden is locked. Unlock it to save")} {d.username ? <b>{d.username}</b> : t('this login')}  {t("for")} {site}.</p>
          ) : upd ? (
            <div class="diff">
              <div>
                <small>{t("Saved")}</small>
                <span class="mono">••••••••••</span>
              </div>
              <div>
                <small>{t("New")}</small>
                <span class="mono">{reveal ? pw : '•'.repeat(Math.min(16, pw.length))}</span>
                <button class="ib" aria-label={reveal ? t('Hide new password') : t('Show new password')} onClick={() => setReveal(!reveal)}>
                  {reveal ? <EyeOff /> : <Eye />}
                </button>
              </div>
            </div>
          ) : (
            <>
              <label class="field">
                <span class="l">{t("Username")}</span>
                <span class="inp">
                  <input value={user} spellcheck={false} aria-label={t("Username")} onInput={(e) => setUser((e.currentTarget as HTMLInputElement).value)} />
                </span>
              </label>
              <label class="field">
                <span class="l">{t("Password")}</span>
                <span class="inp">
                  <input class="mono" {...({ type: reveal ? 'text' : 'password' } as { type: 'password' })} value={pw} aria-label={t("Password")} onInput={(e) => setPw((e.currentTarget as HTMLInputElement).value)} />
                  <button type="button" class="ib" aria-label={reveal ? t('Hide password') : t('Show password')} onClick={() => setReveal(!reveal)}>
                    {reveal ? <EyeOff /> : <Eye />}
                  </button>
                </span>
              </label>
              {d.folders.length > 0 && (
                <label class="field">
                  <span class="l">{t("Folder")}</span>
                  <select class="sel full" aria-label={t("Folder")} value={folder} onChange={(e) => setFolder((e.currentTarget as HTMLSelectElement).value)}>
                    <option value="">{t("No folder")}</option>
                    {d.folders.map((f) => (
                      <option value={f.id}>{f.name}</option>
                    ))}
                  </select>
                </label>
              )}
            </>
          )}
          {err && <p class="p-err">{err}</p>}
        </div>
        <div class="p-acts">
          <button class="never" onClick={(e) => void act('never', e)}>
            {t("Never for this site")}</button>
          <button class="btn sec" onClick={(e) => void act('notnow', e)}>
            {t("Not now")}</button>
          <button class="btn" disabled={!!busy} onClick={(e) => void act(primaryAct, e)}>
            {busy === primaryAct ? <span class="spinner" /> : locked ? t('Unlock') : primary}
          </button>
        </div>
      </div>
    </div>
  );
}

render(<Prompt />, document.getElementById('app')!);
