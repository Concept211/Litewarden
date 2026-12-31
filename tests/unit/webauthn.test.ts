// SPDX-License-Identifier: GPL-3.0-only
import { createHash, createPublicKey, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createPasskey, credentialIdBase64Url, isValidRpId, signAssertion } from '../../src/core/webauthn';

const registration = {
  origin: 'https://login.example.com:8443', rpId: 'example.com', rpName: 'Example',
  userId: '-_8', userName: 'alice', userDisplayName: 'Alice',
  challenge: 'AAECAwQFBgcICQoLDA0ODw', userVerified: true,
};
const decode = (value: string) => Buffer.from(value, 'base64url');
const rpHash = createHash('sha256').update(registration.rpId).digest();

describe('WebAuthn synced credentials', () => {
  it('registers a none attestation and verifies DER assertions with the attested COSE key', async () => {
    const { credential, passkey } = await createPasskey(registration);
    expect(passkey).toMatchObject({
      discoverable: true, counter: 0, rpId: 'example.com', userHandle: '-_8', userName: 'alice',
    });
    expect(credential.publicKeyAlgorithm).toBe(-7);
    expect(credential.id).toBe(credentialIdBase64Url(passkey.credentialId));
    expect(JSON.parse(decode(credential.clientDataJSON).toString())).toEqual({
      type: 'webauthn.create', challenge: registration.challenge, origin: registration.origin, crossOrigin: false,
    });
    const auth = decode(credential.authenticatorData);
    // CBOR {fmt: none, attStmt: {}, authData: bstr(148)} followed by the exact authData.
    const prefix = Buffer.from('a363666d74646e6f6e656761747453746d74a06861757468446174615894', 'hex');
    expect(decode(credential.attestationObject)).toEqual(Buffer.concat([prefix, auth]));
    expect(auth.subarray(0, 32)).toEqual(rpHash);
    expect(auth[32]).toBe(0x5d); // UP, UV, BE, BS, AT
    expect(auth.readUInt32BE(33)).toBe(0);
    expect(auth.subarray(37, 53)).toEqual(Buffer.alloc(16));
    expect(auth.readUInt16BE(53)).toBe(16);
    expect(auth.subarray(55, 71)).toEqual(decode(credential.id));
    const cose = auth.subarray(71);
    expect(cose.length).toBe(77);
    expect(cose.subarray(0, 10).toString('hex')).toBe('a5010203262001215820');
    expect(cose.subarray(42, 45).toString('hex')).toBe('225820');
    const key = createPublicKey({ format: 'jwk', key: {
      kty: 'EC', crv: 'P-256', x: cose.subarray(10, 42).toString('base64url'), y: cose.subarray(45).toString('base64url'),
    } });
    expect(key.export({ type: 'spki', format: 'der' })).toEqual(decode(credential.publicKey));

    for (const userVerified of [false, true]) {
      const request = { origin: 'https://example.com', challenge: 'EBESExQVFhcYGRobHB0eHw', userVerified };
      const assertion = await signAssertion(passkey, request);
      expect(assertion.id).toBe(credential.id);
      expect(assertion.userHandle).toBe(registration.userId);
      const client = decode(assertion.clientDataJSON);
      expect(JSON.parse(client.toString())).toEqual({
        type: 'webauthn.get', challenge: request.challenge, origin: request.origin, crossOrigin: false,
      });
      const data = decode(assertion.authenticatorData);
      expect(data).toEqual(Buffer.concat([rpHash, Buffer.from([userVerified ? 0x1d : 0x19, 0, 0, 0, 0])]));
      const message = Buffer.concat([data, createHash('sha256').update(client).digest()]);
      expect(verify('sha256', message, key, decode(assertion.signature))).toBe(true);
    }
  });

  it('does not set UV without verification and refuses cross-site use of the stored key', async () => {
    const { credential, passkey } = await createPasskey({ ...registration, userVerified: false });
    expect(decode(credential.authenticatorData)[32]).toBe(0x59);
    const unrelated = { ...registration, origin: 'https://notexample.com' };
    await expect(signAssertion(passkey, unrelated)).rejects.toThrow('Invalid RP ID');
    await expect(createPasskey(unrelated)).rejects.toThrow('Invalid RP ID');
  });

  it.each(['', Buffer.alloc(65).toString('base64url')])('rejects user handles outside 1–64 bytes', async (userId) => {
    await expect(createPasskey({ ...registration, userId })).rejects.toThrow('user handle');
  });

  it('preserves UUID byte order and normalizes imported IDs', () => {
    expect(credentialIdBase64Url('00112233-4455-6677-8899-AABBCCDDEEFF')).toBe('ABEiM0RVZneImaq7zN3u_w');
    expect(credentialIdBase64Url('b64.+/8=')).toBe('-_8');
    expect(credentialIdBase64Url('b64.-_8')).toBe('-_8');
    expect(() => credentialIdBase64Url('b64.')).toThrow();
    expect(() => credentialIdBase64Url('not-a-uuid')).toThrow();
  });
});

describe('RP ID scope', () => {
  it.each([
    ['localhost', 'http://localhost:3000', true],
    ['example.com', 'https://example.com', true],
    ['EXAMPLE.COM', 'https://login.example.com', true],
    ['a.github.io', 'https://login.a.github.io', true],
    ['github.io', 'https://a.github.io', false],
    ['co.uk', 'https://example.co.uk', false],
    ['foo.ck', 'https://tenant.foo.ck', false],
    ['www.ck', 'https://login.www.ck', true],
    ['example.com', 'http://example.com', false],
    ['example.com', 'https://badexample.com', false],
    ['example.com', 'https://example.com.attacker.test', false],
    ['127.0.0.1', 'https://127.0.0.1', false],
    ['[::1]', 'https://[::1]', false],
    ['example.com', 'not an origin', false],
  ] as const)('checks %s against %s', async (id, origin, allowed) => {
    expect(await isValidRpId(id, origin)).toBe(allowed);
  });
});
