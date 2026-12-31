// SPDX-License-Identifier: GPL-3.0-only
import { createPublicKey, randomBytes, verify } from 'node:crypto';
import { test, expect } from './fixtures';
import { CORPUS_PORT, e2eCreds } from './accounts';
import { finishFirstRun, shot, signIn, signOut } from './helpers';
import { clickIcon, deleteItems, icons, surface } from './inpage-helpers';

const origin = `http://localhost:${CORPUS_PORT}`;

test('website passkeys: consent, vault round trip, conditional sign-in and native fallback', async ({ ctx, popup }) => {
  await signOut(popup);
  const account = e2eCreds().main;
  const openVault = async () => {
    const p = await popup();
    await signIn(p, account.email, account.password);
    await finishFirstRun(p);
    await p.click('button[aria-label="Settings"]');
    await p.click('[data-cat=autofill]');
    const toggle = p.locator('.set', { hasText: 'Offer passkeys' }).locator('.sw');
    if (!(await toggle.locator('input').isChecked())) await toggle.click();
    await expect(toggle.locator('input')).toBeChecked();
    return p;
  };
  const p = await openVault();
  const page = await ctx.newPage();
  await page.goto(`${origin}/stacked.html`);
  const rpName = `passkey-${crypto.randomUUID()}`;
  const username = `${rpName}@example.test`;
  const opened = ctx.waitForEvent('page');
  const registration = page.evaluate(async ({ name, rpName }) => {
    // Sites such as Google offer a passkey only when this is true, which Chrome on Linux alone never says.
    const available = await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
    const result = await navigator.credentials.create({ publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)), rp: { name: rpName },
      user: { id: crypto.getRandomValues(new Uint8Array(16)), name, displayName: 'Test' },
      pubKeyCredParams: [{ alg: -7, type: 'public-key' }], authenticatorSelection: { userVerification: 'required' }, attestation: 'direct',
      // As Google sends them: legacy U2F extensions the vault can ignore.
      extensions: { appidExclude: 'https://www.gstatic.com/securitykey/origins.json', googleLegacyAppidSupport: false } as AuthenticationExtensionsClientInputs,
    } }) as PublicKeyCredential;
    const response = result.response as AuthenticatorAttestationResponse;
    return { available, id: result.id, key: Array.from(new Uint8Array(response.getPublicKey()!)), type: JSON.parse(new TextDecoder().decode(response.clientDataJSON)).type };
  }, { name: username, rpName });
  const prompt = await opened;
  await prompt.setViewportSize({ width: 410, height: 510 });
  await expect(prompt.getByText(origin)).toBeVisible();
  await expect(prompt.getByRole('button', { name: 'Save passkey' })).toBeDisabled();
  await prompt.getByText('Create a new login').click();
  await shot(prompt, 'passkey-register', 1);
  await prompt.getByLabel('Master password').fill(account.password);
  await prompt.getByRole('button', { name: 'Save passkey' }).click();
  const registered = await registration;
  expect(registered.type).toBe('webauthn.create');
  expect(registered.available).toBe(true);
  const key = createPublicKey({ key: Buffer.from(registered.key), format: 'der', type: 'spki' });

  // Sign out rather than merely lock so the assertion must use a fresh server copy.
  await p.evaluate(() => chrome.runtime.sendMessage({ type: 'logout' }));
  await p.close();
  const vault = await openVault();
  await vault.evaluate(() => chrome.runtime.sendMessage({ type: 'lock' }));
  for (const conditional of [false, true]) {
    await page.bringToFront();
    const challenge = randomBytes(32).toString('base64url');
    const shown = ctx.waitForEvent('page');
    const assertion = page.evaluate(async ({ id, challenge, conditional }) => {
      const bytes = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
      const c = await navigator.credentials.get({ mediation: conditional ? 'conditional' : 'optional', publicKey: {
        challenge: bytes(challenge), allowCredentials: conditional ? [] : [{ id: bytes(id), type: 'public-key' }], userVerification: 'required',
      } }) as PublicKeyCredential;
      const a = c.response as AuthenticatorAssertionResponse;
      const hash = await crypto.subtle.digest('SHA-256', a.clientDataJSON);
      return { id: c.id, data: JSON.parse(new TextDecoder().decode(a.clientDataJSON)), signed: [...new Uint8Array(a.authenticatorData), ...new Uint8Array(hash)], signature: Array.from(new Uint8Array(a.signature)) };
    }, { id: registered.id, challenge, conditional });
    if (conditional) {
      await expect.poll(async () => (await icons(page)).length).toBeGreaterThan(0);
      await clickIcon(page, '#u');
      const menu = await surface(page, 'menu');
      const offer = menu.getByRole('button', { name: 'Use a passkey' });
      await expect(offer).toBeVisible();
      await page.waitForTimeout(500); // The menu ignores clicks until visibly unobstructed for 250 ms.
      // Headless Chromium can hit the closed shadow host rather than the cross-process iframe.
      if (process.env.HEADED) await offer.click();
      else await offer.press('Enter');
    }
    const approval = await shown;
    if (!conditional) {
      await approval.getByLabel('Master password').fill(account.password);
      await approval.getByRole('button', { name: 'Unlock' }).click();
    }
    await approval.getByText(username, { exact: true }).last().click();
    if (conditional) await approval.getByLabel('Master password').fill(account.password);
    else await expect(approval.getByLabel('Master password')).toHaveCount(0);
    await approval.getByRole('button', { name: 'Sign in' }).click();
    const result = await assertion;
    expect(result.id).toBe(registered.id);
    expect(result.data).toMatchObject({ type: 'webauthn.get', challenge, origin });
    expect(result.signed[32]! & 5).toBe(5);
    expect(verify('sha256', Buffer.from(result.signed), key, Buffer.from(result.signature))).toBe(true);
  }

  // An external security key must stay on the native path.
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: {
    protocol: 'ctap2', transport: 'usb', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true,
  } });
  await page.bringToFront();
  const nativeId = await page.evaluate(async () => (await navigator.credentials.create({ publicKey: {
    challenge: crypto.getRandomValues(new Uint8Array(32)), rp: { name: 'Local test' },
    user: { id: new Uint8Array([5]), name: 'USB', displayName: 'Hardware' },
    pubKeyCredParams: [{ alg: -7, type: 'public-key' }], authenticatorSelection: { authenticatorAttachment: 'cross-platform' },
  } }))!.id);
  const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
  expect(credentials.some((c) => Buffer.from(c.credentialId, 'base64').toString('base64url') === nativeId)).toBe(true);
  await cdp.detach();
  await vault.close();
  await page.close();
  expect(await deleteItems(new RegExp(`^${rpName}$`))).toBe(1);
});
