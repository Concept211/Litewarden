// SPDX-License-Identifier: GPL-3.0-only
import { render } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { KeyRound } from 'lucide-preact';
import '@fontsource/hanken-grotesk/latin-500.css';
import '@fontsource/hanken-grotesk/latin-700.css';
import '@fontsource/fragment-mono/latin-400.css';
import '../../ui/slip.css';
import './style.css';
import type { PromptAction, PromptDetails, PromptReply } from '../../shared/passkeys';

const token = location.hash.slice(1);
document.documentElement.dataset.theme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';

function PasskeyPrompt() {
  const [details, setDetails] = useState<PromptDetails>();
  // undefined means no decision; null explicitly creates a login.
  const [id, setId] = useState<string | null>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const password = useRef<HTMLInputElement>(null);

  async function act(action: PromptAction) {
    if (busy) return;
    setBusy(true);
    setError('');
    if (password.current) password.current.value = '';
    try {
      const reply: PromptReply = await chrome.runtime.sendMessage({ target: 'passkey-prompt', token, ...action });
      if ('done' in reply) return window.close();
      if ('error' in reply) setError(reply.error);
      else {
        setDetails(reply.details);
        setId(undefined);
      }
    } catch {
      setError('Could not reach Litewarden. Close this window and try again.');
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    void act({ action: 'details' });
  }, []);

  const create = details?.kind === 'create';
  const locked = details?.locked;
  const selected = id != null && details?.choices.find((choice) => choice.id === id);
  const choose = details && !locked && !details.alreadySaved && (create || details.choices.length > 0);
  const verify = locked || (choose && (details.verificationRequired || (selected && selected.reprompt)));
  const ready = locked || (choose && (selected || (create && id === null)));

  return (
    <main class="passkey">
      <header><KeyRound /> Litewarden</header>
      {details ? (
        <>
          <h1>{create ? 'Save a passkey?' : 'Sign in with a passkey?'}</h1>
          <dl>
            <dt>Request from</dt><dd dir="ltr">{details.origin}</dd>
            <dt>Passkey for</dt><dd dir="ltr">{details.rpId}</dd>
            {details.username && <><dt>Username</dt><dd><bdi>{details.username}</bdi></dd></>}
          </dl>
        </>
      ) : !error && <div role="status">Loading request…</div>}
      <form onSubmit={(event) => {
        event.preventDefault();
        if (!event.isTrusted || busy || !ready) return;
        const value = password.current?.value;
        if (locked) {
          if (value) void act({ action: 'unlock', password: value });
        } else if (id !== undefined && (!verify || value)) {
          void act({ action: 'approve', id, password: value });
        }
      }}>
        {locked ? <div>Unlock your vault to continue.</div> : details?.alreadySaved ? (
          <div class="notice" role="alert">A passkey for this account is already saved in Litewarden.</div>
        ) : choose ? (
          <fieldset disabled={busy}>
            <legend>{create ? 'Save to' : 'Choose a login'}</legend>
            <div class="list">
              {create && (
                <label class="row">
                  <input type="radio" name="login" checked={id === null} onChange={() => setId(null)} />
                  <strong>Create a new login</strong>
                </label>
              )}
              {details.choices.map((choice) => (
                <label key={choice.id} class="row">
                  <input type="radio" name="login" checked={id === choice.id} onChange={() => setId(choice.id)} />
                  <span class="who">
                    <strong><bdi>{choice.name}</bdi></strong>
                    <bdi>{choice.username || 'No username'}</bdi>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
        ) : details && <div>No matching passkeys in this vault.</div>}
        {verify && (
          <label class="verification">
            Master password
            <input ref={password} type="password" autoComplete="off" required disabled={busy} />
          </label>
        )}
        {error && <div class="notice" role="alert">{error}</div>}
        {(locked || choose) && (
          <button type="submit" class="btn" disabled={busy || !ready}>
            {locked ? 'Unlock' : create ? 'Save passkey' : 'Sign in'}
          </button>
        )}
      </form>
      <footer>
        <button class="btn ghost" disabled={busy} onClick={() => void act({ action: 'fallback' })}>Use browser instead</button>
        <button class="btn ghost" disabled={busy} onClick={() => void act({ action: 'cancel' })}>Cancel</button>
      </footer>
    </main>
  );
}

render(<PasskeyPrompt />, document.getElementById('app')!);
