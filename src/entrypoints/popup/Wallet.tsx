// SPDX-License-Identifier: GPL-3.0-only
// Crypto wallets (mockup "wallet", view A): the address card, the private key and seed phrase, and the wallet form.
// Also the master password box that items with Bitwarden's re-prompt show before their secrets.
import { t } from '../../shared/i18n';
import { useEffect, useRef, useState } from 'preact/hooks';
import { Check, Copy, Eye, EyeOff, LockKeyhole, Sparkles, Timer } from 'lucide-preact';
import type { Draft, FieldDraft } from '../../core/edit';
import { addressProblem, guessNetwork, networkById, NETWORKS, normalizeSeed, OTHER_COLORS, seedWords, WALLET_FIELDS, WALLET_PARTS, walletOf, type Wallet, type WalletPart } from '../../core/wallet';
import { RemoteError, send } from '../../shared/messages';
import { Busy, Coin } from '../../ui/bits';
import { CopyBtn, EyeBtn, Kv, type CopyFn } from './ItemForms';

const val = (e: Event) => (e.currentTarget as HTMLInputElement).value;

// ---------- master password re-prompt ----------

/**
 * The box a re-prompt item shows in place of its secrets. `closed`: a Show button first (wallets, whose address
 * is useful without it); otherwise the password box is ready to type in.
 */
export function RepromptBox({ id, title, text, closed, onDone }: { id: string; title: string; text: string; closed?: boolean; onDone: () => void }) {
  const [open, setOpen] = useState(!closed);
  const [pw, setPw] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (open) input.current?.focus();
  }, [open]);
  async function go() {
    if (!pw || busy) return;
    setBusy(true);
    setErr(null);
    try {
      await send('confirmItem', { id, password: pw });
      setPw('');
      onDone();
    } catch (e) {
      setErr((e as RemoteError).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div class={`lockbox${err ? ' field err' : ''}`} role="group" aria-label={t("Master password")}>
      <div class="h">
        <LockKeyhole />
        {open ? t("Type your master password") : title}
      </div>
      {!open ? (
        <>
          <p>{text}</p>
          <button type="button" class="btn sec" onClick={() => setOpen(true)}>
            <Eye />
            {t("Show")}</button>
        </>
      ) : (
        <>
          {closed ? null : <p>{text}</p>}
          <span class="inp">
            <input
              id="f-reprompt"
              type="password"
              aria-label={t("Master password")}
              autocomplete="off"
              ref={input}
              value={pw}
              onInput={(e) => setPw(val(e))}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void go();
                }
              }}
            />
          </span>
          {err && <span class="f-msg">{err}</span>}
          <div class="acts">
            <Busy busy={busy} label={t("Checking")} class="btn" type="button" onClick={() => void go()}>
              {t("Show")}</Busy>
            {closed && (
              <button type="button" class="btn ghost" onClick={() => (setOpen(false), setErr(null), setPw(''))}>
                {t("Cancel")}</button>
            )}
          </div>
          <p>{t("It's checked on this computer. Nothing is sent to the server.")}</p>
        </>
      )}
    </div>
  );
}

// ---------- view ----------

/** The network's card: logo, name and the full address with the first and last characters in bold. */
export function AddressCard({ wallet, copy }: { wallet: Pick<Wallet, 'network' | 'address'>; copy: CopyFn }) {
  const net = networkById(wallet.network);
  const [a, b] = net?.colors ?? OTHER_COLORS;
  const s = wallet.address ?? '';
  return (
    <div class="addr-card" style={{ background: `linear-gradient(135deg, ${a}, ${b} 75%)` }}>
      <div class="t">
        <Coin network={wallet.network} />
        {net?.name ?? (wallet.network || t("Wallet"))}
      </div>
      {s && (
        <button type="button" class="ib" aria-label={t("Copy address")} title={t("Copy address")} onClick={() => copy(s, 'Address', false)}>
          <Copy />
        </button>
      )}
      <small>{t("Public address")}</small>
      {s.length > 14 ? (
        <div class="a">
          <b>{s.slice(0, 6)}</b>
          {s.slice(6, -4)}
          <b>{s.slice(-4)}</b>
        </div>
      ) : (
        <div class={`a${s ? '' : ' none'}`}>{s || t("None saved")}</div>
      )}
    </div>
  );
}

const HIDE_AFTER = 60;

/** The private key row and the seed phrase grid. Shown words hide again after a minute. */
export function WalletSecrets({ wallet, copy }: { wallet: Wallet; copy: CopyFn }) {
  const [showKey, setShowKey] = useState(false);
  const [left, setLeft] = useState(0);
  const words = seedWords(wallet.seed);
  useEffect(() => {
    if (left <= 0) return;
    const h = setTimeout(() => setLeft((n) => n - 1), 1000);
    return () => clearTimeout(h);
  }, [left]);
  useEffect(() => {
    if (!showKey) return;
    const h = setTimeout(() => setShowKey(false), HIDE_AFTER * 1000);
    return () => clearTimeout(h);
  }, [showKey]);
  const shown = left > 0;
  return (
    <>
      {wallet.at.privateKey !== undefined && (
        <div class="group" style={{ marginTop: '10px' }}>
          <Kv
            label={t("Private key")}
            actions={
              wallet.privateKey && (
                <>
                  <EyeBtn on={showKey} what="private key" onClick={() => setShowKey(!showKey)} />
                  <CopyBtn what="Private key" onClick={() => copy(wallet.privateKey, 'Private key', true)} />
                </>
              )
            }
          >
            <div class="mono pw">{wallet.privateKey ? (showKey ? wallet.privateKey : '•'.repeat(16)) : <span class="muted">{t("None")}</span>}</div>
          </Kv>
        </div>
      )}
      {wallet.at.seed !== undefined && (
        <>
          <div class="g-title">{t("Seed phrase")}{words.length ? ` · ${t("{n} words", { n: words.length })}` : ''}</div>
          <div class="group">
            {words.length ? (
              <>
                <div class="seed" aria-label={t("Seed phrase")}>
                  {words.map((w, i) => (
                    <span>
                      <i>{i + 1}</i>
                      {shown ? w : '••••••'}
                    </span>
                  ))}
                </div>
                <div class="seed-bar">
                  <button type="button" class="btn sec" onClick={() => setLeft(shown ? 0 : HIDE_AFTER)}>
                    {shown ? <EyeOff /> : <Eye />}
                    {shown ? t("Hide") : t("Show")}
                  </button>
                  <button type="button" class="btn ghost" onClick={() => copy(words.join(' '), 'Seed phrase', true)}>
                    <Copy />
                    {t("Copy all")}</button>
                  {shown && (
                    <span class="timer" aria-label={t("Hides in {n} seconds", { n: left })}>
                      <Timer />
                      {t("Hides in {time}", { time: `0:${String(left).padStart(2, '0')}` })}
                    </span>
                  )}
                </div>
              </>
            ) : (
              <Kv label={t("Seed phrase")}>
                <div class="muted">{t("None")}</div>
              </Kv>
            )}
          </div>
        </>
      )}
    </>
  );
}

// ---------- form ----------

/** Set one wallet part in the item's custom fields, adding the field (with its standard name) if it isn't there. */
export function withPart(fields: FieldDraft[], part: WalletPart, value: string): FieldDraft[] {
  const at = walletOf(fields)?.at[part];
  if (at !== undefined) return fields.map((f, i) => (i === at ? { ...f, value } : f));
  return [...fields, { name: WALLET_FIELDS[part].name, value, type: WALLET_FIELDS[part].type }];
}

/** The custom fields a new wallet starts with. */
export const newWalletFields = (): FieldDraft[] => (['network', 'address', 'privateKey', 'seed'] as const).map((p) => ({ name: WALLET_FIELDS[p].name, value: '', type: WALLET_FIELDS[p].type }));

/**
 * A note's draft as a wallet. The fields it already has stay; the missing wallet fields are added, filled from the
 * notes where they clearly hold an address, key or phrase. Like a new wallet, it asks for the master password.
 */
export function noteToWallet(d: Draft, chk: Checks | null): Draft {
  const had = d.fields ?? [];
  // With a key field at the end it always reads as a wallet, so this finds the parts the note has ("Network" alone too).
  const at = walletOf([...had, { name: WALLET_FIELDS.privateKey.name, value: '', type: 1 }])!.at;
  const missing = newWalletFields().filter((_, i) => (at[WALLET_PARTS[i]!] ?? had.length) === had.length);
  let fields = [...missing, ...had];
  const { rest, ...found } = chk?.walletInNotes(d.notes ?? '', walletOf(fields)?.address) ?? { rest: d.notes };
  // When the notes and the note's own fields disagree, both stay as they were.
  const own = walletOf(fields)!;
  const clash = (Object.entries(found) as Array<[WalletPart, string]>).some(([p, v]) => own[p] && own[p] !== v);
  if (!clash) for (const [p, v] of Object.entries(found)) fields = withPart(fields, p as WalletPart, v);
  const w = walletOf(fields);
  const g = w?.network ? null : guessNetwork({ address: w?.address, name: d.name });
  if (g) fields = withPart(fields, 'network', networkById(g.id)!.name);
  return { ...d, fields, notes: clash ? d.notes : rest || null, reprompt: 1 };
}

type Checks = typeof import('../../shared/walletcheck');
const OTHER = '__other';

export function WalletForm({ fields, name, nameErr, onName, onFields }: { fields: FieldDraft[]; name: string; nameErr: string | null; onName: (v: string) => void; onFields: (f: FieldDraft[]) => void }) {
  const w = walletOf(fields);
  const network = w?.network ?? '';
  const address = w?.address ?? '';
  const key = w?.privateKey ?? '';
  // The boxes show what was typed: walletOf trims, and a trimmed value fed back would eat each space as it's typed.
  const typed = (p: WalletPart) => {
    const at = w?.at[p];
    return at === undefined ? '' : (fields[at]?.value ?? '');
  };
  const seed = typed('seed');
  const [auto, setAuto] = useState<'address' | 'name' | 'site' | null>(network ? null : 'address');
  const [other, setOther] = useState(!!network && !networkById(network));
  // Masked while typed too (someone may be looking over your shoulder); the eye shows them.
  const [showKey, setShowKey] = useState(false);
  const [showSeed, setShowSeed] = useState(false);
  const [chk, setChk] = useState<Checks | null>(null);
  useEffect(() => {
    void import('../../shared/walletcheck').then(setChk).catch(() => {});
  }, []);

  const set = (part: WalletPart, v: string) => onFields(withPart(fields, part, v));
  // Until the user picks one, the network follows the address and the name.
  function follow(f: FieldDraft[], next: { address: string; name: string }) {
    if (!auto) return onFields(f);
    const g = guessNetwork(next);
    setAuto(g?.from ?? 'address');
    onFields(withPart(f, 'network', g ? networkById(g.id)!.name : ''));
  }

  const net = networkById(network);
  const evm = !!net?.evm || (!net && /^0x/i.test(address.trim()));
  const addrBad = addressProblem(address, other ? null : net) ?? (chk && evm ? (chk.checkEvmAddress(address) as { bad?: string } | null)?.bad : null) ?? null;
  const keyCheck = chk ? chk.checkKey(key, address, evm) : null;
  const seedCheck = chk && seed.trim() ? chk.checkSeed(seed) : null;
  const pick = other ? OTHER : (net?.id ?? '');

  return (
    <>
      <label class={`field${nameErr ? ' err' : ''}`}>
        <span class="l">{t("Name")}</span>
        <span class="inp">
          <input
            id="f-name"
            value={name}
            maxLength={1000}
            placeholder={t("Hyperliquid main")}
            onInput={(e) => {
              onName(val(e));
              if (auto) follow(fields, { address, name: val(e) });
            }}
          />
        </span>
        {nameErr && <span class="f-msg">{nameErr}</span>}
      </label>
      <label class={`field${addrBad ? ' err' : ''}`}>
        <span class="l">
          {t("Public address")}<small>{t("Optional")}</small>
        </span>
        <span class="inp">
          <input id="f-address" class="mono" autocomplete="off" spellcheck={false} placeholder={t("0x…, bc1…")} value={address} onInput={(e) => follow(withPart(fields, 'address', val(e).trim()), { address: val(e).trim(), name })} />
        </span>
        {addrBad && <span class="f-msg">{addrBad}</span>}
      </label>
      <div class="field">
        <span class="l">{t("Network")}</span>
        <div class="net-pick">
          <Coin network={other ? null : network} />
          <select
            class="sel full"
            id="f-network"
            aria-label={t("Network")}
            value={pick}
            onChange={(e) => {
              const v = (e.currentTarget as HTMLSelectElement).value;
              setAuto(null);
              setOther(v === OTHER);
              set('network', v === OTHER ? (net ? '' : network) : (networkById(v)?.name ?? ''));
              if (v === OTHER) setTimeout(() => document.getElementById('f-network-other')?.focus(), 0);
            }}
          >
            <option value="">{t("Not set")}</option>
            <optgroup label={t("Same 0x address")}>
              {NETWORKS.filter((n) => n.evm).map((n) => (
                <option value={n.id}>{n.name}</option>
              ))}
            </optgroup>
            <optgroup label={t("Other networks")}>
              {NETWORKS.filter((n) => !n.evm).map((n) => (
                <option value={n.id}>{n.name}</option>
              ))}
            </optgroup>
            <option value={OTHER}>{t("Other…")}</option>
          </select>
        </div>
        {other && (
          <span class="inp" style={{ marginTop: '6px' }}>
            <input id="f-network-other" aria-label={t("Network name")} placeholder={t("Network name")} value={typed('network')} onInput={(e) => set('network', val(e))} />
          </span>
        )}
        {auto && net && (
          <span class="f-hint">
            <Sparkles />
            {t("Set from the {by}.", { by: t(auto === 'name' ? 'the name' : auto === 'site' ? 'the site' : 'the address') })}
            {evm ? ` ${t("A 0x address works on many networks.")}` : ''}
          </span>
        )}
      </div>
      <div class={`field${keyCheck && 'bad' in keyCheck ? ' err' : ''}`}>
        <span class="l">
          {t("Private key")}<small>{t("Optional")}</small>
        </span>
        <span class="inp">
          <input id="f-key" class={`mono${showKey ? '' : ' masked'}`} aria-label={t("Private key")} autocomplete="off" spellcheck={false} placeholder={t("Paste the key")} value={key} onInput={(e) => set('privateKey', val(e).trim())} />
          <EyeBtn on={showKey} what="private key" onClick={() => setShowKey(!showKey)} />
        </span>
        {keyCheck && ('bad' in keyCheck ? <span class="f-msg">{keyCheck.bad}</span> : <Ok text={keyCheck.ok} />)}
      </div>
      <div class={`field${seedCheck && 'bad' in seedCheck ? ' err' : ''}`}>
        <span class="l">
          {t("Seed phrase")}<small>{t("Optional")}</small>
        </span>
        <span class="inp ta">
          <textarea
            id="f-seed"
            class={`mono${showSeed ? '' : ' masked'}`}
            aria-label={t("Seed phrase")}
            rows={3}
            autocomplete="off"
            spellcheck={false}
            placeholder={t("12 or 24 words")}
            value={seed}
            onInput={(e) => set('seed', (e.currentTarget as HTMLTextAreaElement).value)}
            onBlur={(e) => {
              const v = (e.currentTarget as HTMLTextAreaElement).value;
              if (v.trim() && normalizeSeed(v) !== v) set('seed', normalizeSeed(v));
            }}
          />
          <EyeBtn on={showSeed} what="seed phrase" onClick={() => setShowSeed(!showSeed)} />
        </span>
        {seedCheck && ('bad' in seedCheck ? <span class="f-msg">{seedCheck.bad}</span> : <Ok text={seedCheck.ok} />)}
      </div>
    </>
  );
}

function Ok({ text }: { text: string }) {
  return (
    <span class="f-hint ok">
      <Check />
      {text}
    </span>
  );
}
