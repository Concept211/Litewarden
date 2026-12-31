// SPDX-License-Identifier: GPL-3.0-only
// Bitwarden FIDO2 field encoding adapted from emreakca/firnkey v1.0.0.
import type { Passkey, PasskeyChoice } from '../shared/passkeys';
import type { Cipher } from './api';
import type { Crypto, SymKey } from './crypto/types';
import { cipherWriteBody, encryptDraft, type EncryptOptions } from './edit';
import { matchesPage } from './urlmatch';
import { CipherType, cipherKey, decryptListItem, type Keys } from './vault';
import { credentialIdBase64Url } from './webauthn';

function usableLogin(item: Cipher) {
  return item.type === CipherType.Login && !!item.login && !item.deletedDate && !item.archivedDate && item.viewPassword !== false;
}

export function canAddPasskey(item: Cipher): boolean {
  const stored = item.login?.fido2Credentials;
  return usableLogin(item) && item.edit !== false && (!item.organizationId || item.edit === true) && (stored == null || (Array.isArray(stored) && !stored.length));
}

type StoredCredential = Record<keyof Passkey | 'keyType' | 'keyAlgorithm' | 'keyCurve', string | null> & { creationDate: string };

async function encryptCredential(c: Crypto, key: SymKey, passkey: Passkey): Promise<StoredCredential> {
  const encrypt = (v?: string) => (v == null ? null : c.encryptString(v, key));
  return {
    credentialId: await encrypt(passkey.credentialId),
    keyType: await encrypt('public-key'),
    keyAlgorithm: await encrypt('ECDSA'),
    keyCurve: await encrypt('P-256'),
    keyValue: await encrypt(passkey.keyValue),
    rpId: await encrypt(passkey.rpId),
    userHandle: await encrypt(passkey.userHandle),
    userName: await encrypt(passkey.userName),
    counter: await encrypt(String(passkey.counter)),
    rpName: await encrypt(passkey.rpName),
    userDisplayName: await encrypt(passkey.userDisplayName),
    discoverable: await encrypt(String(passkey.discoverable)),
    creationDate: passkey.creationDate,
  };
}

/** Never turn a password, TOTP or custom field into plaintext to add a passkey. */
export async function encryptPasskey(c: Crypto, passkey: Passkey, origin: string, keys: Keys, options: EncryptOptions) {
  const { original } = options;
  let body: Record<string, unknown>;
  if (original) {
    if (!canAddPasskey(original) || !matchesPage((await decryptListItem(c, original, keys)).uris, origin)) throw new Error('This login can no longer accept a passkey.');
    body = cipherWriteBody(options);
  } else {
    const draft = {
      type: CipherType.Login,
      name: passkey.rpName?.trim() || passkey.rpId,
      notes: null,
      folderId: null,
      login: { username: passkey.userName ?? null, password: null, totp: null, uris: [{ uri: origin, match: null }] },
    };
    body = await encryptDraft(c, draft, keys, options);
  }
  const key = original ? await cipherKey(c, original, keys) : keys.userKey;
  const credential = await encryptCredential(c, key, passkey);
  const login = { ...(body.login as NonNullable<Cipher['login']>), fido2Credentials: [credential] };
  return Object.assign(body, { login });
}

/** The credential's RP, not the login's URLs, scopes authentication. Only open the key after approval. */
async function matchCredential(c: Crypto, item: Cipher, keys: Keys, rpId: string, allow: string[]) {
  const stored = item.login?.fido2Credentials;
  if (!usableLogin(item) || !Array.isArray(stored) || !stored.length) return null;
  const key = await cipherKey(c, item, keys);
  const decrypt = (value: string | null) => c.decryptString(value, key);
  for (const field of stored as StoredCredential[]) {
    if (!field?.keyValue || (await decrypt(field.rpId)) !== rpId) continue;
    const discoverable = (await decrypt(field.discoverable)) === 'true';
    if (!allow.length && !discoverable) continue;
    const credentialId = await decrypt(field.credentialId);
    if (!credentialId) continue;
    const rawId = credentialIdBase64Url(credentialId);
    if (!rawId || (allow.length && !allow.includes(rawId))) continue;
    if ((await decrypt(field.keyType)) !== 'public-key' || (await decrypt(field.keyAlgorithm)) !== 'ECDSA' || (await decrypt(field.keyCurve)) !== 'P-256') continue;
    return { field, credentialId, discoverable, decrypt };
  }
  return null;
}

export async function passkeyChoice(c: Crypto, item: Cipher, keys: Keys, rpId: string, allow: string[]): Promise<PasskeyChoice | null> {
  const match = await matchCredential(c, item, keys, rpId, allow);
  if (!match) return null;
  const { field, decrypt } = match;
  const username = (await decrypt(field.userName)) || (await decrypt(item.login?.username ?? null)) || (await decrypt(field.userDisplayName)) || '';
  return { id: item.id, name: (await decrypt(item.name)) || rpId, username, reprompt: item.reprompt === 1 };
}

export async function decryptPasskey(c: Crypto, item: Cipher, keys: Keys, rpId: string, allow: string[]): Promise<Passkey> {
  const match = await matchCredential(c, item, keys, rpId, allow);
  if (!match) throw new Error('This passkey is no longer available.');
  const { field, credentialId, discoverable, decrypt } = match;
  const userHandle = await decrypt(field.userHandle);
  const keyValue = await decrypt(field.keyValue);
  if (!keyValue || !userHandle) throw new Error('This passkey is incomplete.');
  return {
    credentialId, keyValue, rpId, userHandle, discoverable,
    userName: (await decrypt(field.userName)) ?? undefined,
    userDisplayName: (await decrypt(field.userDisplayName)) ?? undefined,
    rpName: (await decrypt(field.rpName)) ?? undefined,
    counter: Number(await decrypt(field.counter)),
    creationDate: field.creationDate,
  };
}
