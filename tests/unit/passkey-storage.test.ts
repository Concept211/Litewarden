// SPDX-License-Identifier: GPL-3.0-only
import { describe, expect, it } from 'vitest';
import type { Cipher } from '../../src/core/api';
import { randomBytes } from '../../src/core/bytes';
import { webCrypto as C } from '../../src/core/crypto';
import { encryptDraft } from '../../src/core/edit';
import { canAddPasskey, decryptPasskey, encryptPasskey, passkeyChoice } from '../../src/core/passkeys';
import { decryptListItem, type Keys } from '../../src/core/vault';
import type { Passkey } from '../../src/shared/passkeys';

const origin = 'https://login.example.com';
const keys: Keys = { userKey: C.symKey(randomBytes(64)), orgKeys: new Map(), orgKeyErrors: new Map(), privateKeys: null };
const create = { original: null, encryptedFor: 'user' };
const passkey: Passkey = {
  credentialId: '00010203-0405-4607-8809-0a0b0c0d0e0f',
  keyValue: 'private-key-material',
  rpId: 'example.com',
  rpName: 'Example',
  userHandle: 'AQID',
  userName: 'alice',
  userDisplayName: 'Alice',
  counter: 0,
  discoverable: true,
  creationDate: '2026-02-01T10:00:00.000Z',
};

async function login(credential = passkey) {
  const body: Record<string, unknown> = await encryptPasskey(C, credential, origin, keys, create);
  return { ...body, id: 'login' } as Cipher;
}

describe('Bitwarden passkeys', () => {
  it('encrypts each FIDO2 field except the creation date and keeps the login usable in the list', async () => {
    const item = await login();
    const [wire] = item.login!.fido2Credentials as [Record<string, string>];
    const expected = { ...passkey, keyType: 'public-key', keyAlgorithm: 'ECDSA', keyCurve: 'P-256' };
    for (const [field, value] of Object.entries(expected)) {
      if (field === 'creationDate') expect(wire[field]).toBe(value);
      else expect(await C.decryptString(wire[field], keys.userKey)).toBe(String(value));
    }
    const index = await decryptListItem(C, item, keys);
    expect(index).toMatchObject({ name: 'Example', username: 'alice', uris: [{ uri: origin, match: null }] });
    expect(JSON.stringify(index)).not.toContain(passkey.keyValue);
    expect(await decryptPasskey(C, item, keys, passkey.rpId, [])).toEqual(passkey);
  });

  it('matches exact RPs and raw credential IDs without opening the private key for the chooser', async () => {
    const item = await login();
    item.reprompt = 1;
    const [wire] = item.login!.fido2Credentials as [Record<string, string>];
    const opened: Array<string | null | undefined> = [];
    const observe = {
      ...C,
      decryptString: (value: string | null | undefined, key: typeof keys.userKey) => {
        opened.push(value);
        return C.decryptString(value, key);
      },
    };
    const allow = ['AAECAwQFRgeICQoLDA0ODw'];
    expect(await passkeyChoice(observe, item, keys, passkey.rpId, allow)).toEqual({ id: 'login', name: 'Example', username: 'alice', reprompt: true });
    expect(opened).not.toContain(wire.keyValue);
    expect(await passkeyChoice(C, item, keys, 'login.example.com', allow)).toBeNull();
    await expect(decryptPasskey(C, item, keys, passkey.rpId, ['AQID'])).rejects.toThrow();
    await expect(decryptPasskey(C, { ...item, deletedDate: 'today' }, keys, passkey.rpId, allow)).rejects.toThrow();
    await expect(decryptPasskey(C, { ...item, viewPassword: false }, keys, passkey.rpId, allow)).rejects.toThrow();
  });

  it('only offers a non-discoverable imported credential when explicitly allowed', async () => {
    const imported = { ...passkey, credentialId: 'b64.AQIDBA', discoverable: false };
    const item = await login(imported);
    expect(await passkeyChoice(C, item, keys, passkey.rpId, [])).toBeNull();
    expect(await decryptPasskey(C, item, keys, passkey.rpId, ['AQIDBA'])).toEqual(imported);
  });

  it('adds under an organization item key without rewriting existing fields or replacing a passkey', async () => {
    const org = C.symKey(randomBytes(64));
    const itemKey = C.symKey(randomBytes(64));
    const orgKeys = { ...keys, orgKeys: new Map([['org', org]]) };
    const original: Cipher = {
      id: 'old', type: 1, name: await C.encryptString('Work', itemKey), organizationId: 'org', edit: true, folderId: 'folder',
      key: await C.encryptBytes(itemKey.raw, org), reprompt: 1, notes: await C.encryptString('keep', itemKey), revisionDate: passkey.creationDate,
      login: { username: null, password: await C.encryptString('keep', itemKey), totp: null, uris: [{ uri: await C.encryptString(origin, itemKey), match: 3 }], autofillOnPageLoad: false },
    };
    const options = { original, encryptedFor: 'user' };
    const body = await encryptPasskey(C, passkey, origin, orgKeys, options);
    expect(body).toMatchObject({ key: original.key, login: original.login, notes: original.notes, reprompt: 1, folderId: 'folder', lastKnownRevisionDate: original.revisionDate, encryptedFor: 'user' });
    expect(body).not.toHaveProperty('edit');
    const saved = { ...original, ...body };
    expect(await decryptPasskey(C, saved, orgKeys, passkey.rpId, [])).toEqual(passkey);
    await expect(encryptPasskey(C, passkey, origin, orgKeys, { ...options, original: saved })).rejects.toThrow();
    await expect(encryptPasskey(C, passkey, 'https://other.example.com', orgKeys, options)).rejects.toThrow();
    expect(canAddPasskey({ ...original, edit: false })).toBe(false);
    expect(canAddPasskey({ ...original, deletedDate: 'today' })).toBe(false);
    const edited = await encryptDraft(C, { type: 1, name: 'Renamed', notes: null, folderId: null, login: { username: null, password: 'keep', totp: null, uris: [] } }, orgKeys, { ...options, original: saved });
    expect(await decryptPasskey(C, { ...saved, ...edited }, orgKeys, passkey.rpId, [])).toEqual(passkey);
  });
});
