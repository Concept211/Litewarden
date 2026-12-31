// SPDX-License-Identifier: GPL-3.0-only
// Adapted from Firnkey v1.0.0 (emreakca/firnkey, src/passkey/webauthn.ts).
import { getDomain } from 'tldts';
import type { Passkey } from '../shared/passkeys';
import { b64decode, b64url, buf, concat, utf8 } from './bytes';

export const ES256 = -7;
const EC_P256 = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const UP = 0x01, UV = 0x04, BE = 0x08, BS = 0x10, AT = 0x40;
const AAGUID = new Uint8Array(16); // No authenticator identity for none attestation.

// Binary fields cross extension boundaries as unpadded base64url.
export interface CreatedCredential {
  id: string;
  clientDataJSON: string;
  attestationObject: string;
  authenticatorData: string;
  publicKey: string; // SPKI
  publicKeyAlgorithm: number;
  transports: string[];
}

export interface AssertedCredential {
  id: string;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string; // DER
  userHandle?: string;
}

const decode = (value: string) => b64decode(value.replace(/-/g, '+').replace(/_/g, '/'));

// Bitwarden stores UUIDs in network byte order or imported IDs as b64.<encoded bytes>.
function credentialIdBytes(id: string): Uint8Array {
  if (id.startsWith('b64.') && id.length > 4) {
    const bytes = decode(id.slice(4));
    if (bytes.length > 0 && bytes.length <= 1023) return bytes;
  }
  if (!/^(?:[\da-f]{32}|[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})$/i.test(id)) {
    throw new Error('Invalid passkey credential ID');
  }
  return Uint8Array.from(id.replace(/-/g, '').match(/../g)!, (byte) => Number.parseInt(byte, 16));
}

export function credentialIdBase64Url(id: string): string {
  return b64url(credentialIdBytes(id));
}

export async function isValidRpId(rpId: string, origin: string): Promise<boolean> {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  const host = url.hostname;
  const id = rpId.toLowerCase();
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && host === 'localhost')) return false;
  // URL canonicalizes IPv4 (including abbreviated forms) and brackets IPv6.
  if (/^[\d.]+$|^\[/.test(host)) return false;
  if (host === id) return true;
  if (!host.endsWith(`.${id}`)) return false;
  // Do not let one tenant claim its hosting provider or a wildcard public suffix.
  const domain = getDomain(host, { allowPrivateDomains: true });
  return domain !== null && (id === domain || id.endsWith(`.${domain}`));
}

export async function createPasskey(request: {
  origin: string;
  rpId: string;
  rpName?: string;
  userId: string;
  userName?: string;
  userDisplayName?: string;
  challenge: string;
  userVerified: boolean;
}): Promise<{ passkey: Passkey; credential: CreatedCredential }> {
  if (!(await isValidRpId(request.rpId, request.origin))) throw new Error('Invalid RP ID');
  const handle = decode(request.userId);
  if (!handle.length || handle.length > 64) throw new Error('Invalid passkey user handle');
  const pair = await crypto.subtle.generateKey(EC_P256, true, ['sign', 'verify']);
  const credentialId = crypto.randomUUID();
  const id = credentialIdBytes(credentialId);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey));
  const attested = concat(AAGUID, Uint8Array.of(0, id.length), id, coseEs256(raw));
  const authData = await authenticatorData(request.rpId, request.userVerified, attested);
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  const keyValue = b64url(pkcs8);
  pkcs8.fill(0);
  return {
    passkey: {
      credentialId, keyValue, rpId: request.rpId, userHandle: request.userId,
      counter: 0, discoverable: true, creationDate: new Date().toISOString(),
      ...(request.userName ? { userName: request.userName } : {}),
      ...(request.userDisplayName ? { userDisplayName: request.userDisplayName } : {}),
      ...(request.rpName ? { rpName: request.rpName } : {}),
    },
    credential: {
      id: b64url(id),
      clientDataJSON: b64url(clientData('webauthn.create', request.challenge, request.origin)),
      attestationObject: b64url(attestationObject(authData)),
      authenticatorData: b64url(authData),
      publicKey: b64url(spki),
      publicKeyAlgorithm: ES256,
      transports: ['internal', 'hybrid'],
    },
  };
}

export async function signAssertion(
  passkey: Passkey,
  request: { origin: string; challenge: string; userVerified: boolean },
): Promise<AssertedCredential> {
  if (!(await isValidRpId(passkey.rpId, request.origin))) throw new Error('Invalid RP ID');
  const id = credentialIdBase64Url(passkey.credentialId);
  const bytes = decode(passkey.keyValue);
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey('pkcs8', buf(bytes), EC_P256, false, ['sign']);
  } finally {
    bytes.fill(0);
  }
  const authData = await authenticatorData(passkey.rpId, request.userVerified);
  const clientDataJSON = clientData('webauthn.get', request.challenge, request.origin);
  const signed = concat(authData, await sha256(clientDataJSON));
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, buf(signed));
  return {
    id,
    clientDataJSON: b64url(clientDataJSON),
    authenticatorData: b64url(authData),
    signature: b64url(derSignature(new Uint8Array(signature))),
    ...(passkey.userHandle ? { userHandle: passkey.userHandle } : {}),
  };
}

function clientData(type: string, challenge: string, origin: string): Uint8Array {
  // The WebAuthn limited verification algorithm relies on this field order.
  return utf8(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
}

async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', buf(data)));
}

async function authenticatorData(rpId: string, verified: boolean, attested?: Uint8Array): Promise<Uint8Array> {
  // Synced credentials report no monotonic counter, encoded as four zero bytes.
  const flags = UP | BE | BS | (verified ? UV : 0) | (attested ? AT : 0);
  const header = Uint8Array.of(flags, 0, 0, 0, 0);
  const hash = await sha256(utf8(rpId));
  return attested ? concat(hash, header, attested) : concat(hash, header);
}

// CBOR COSE_Key {1: 2 (EC2), 3: -7 (ES256), -1: 1 (P-256), -2: x, -3: y}.
function coseEs256(raw: Uint8Array): Uint8Array {
  return concat(
    Uint8Array.of(0xa5, 1, 2, 3, 0x26, 0x20, 1, 0x21, 0x58, 32), raw.subarray(1, 33),
    Uint8Array.of(0x22, 0x58, 32), raw.subarray(33),
  );
}

// CBOR none attestation. ES256 with a UUID always produces 148 bytes of authData.
function attestationObject(data: Uint8Array): Uint8Array {
  const text = (value: string) => concat(Uint8Array.of(0x60 + value.length), utf8(value));
  return concat(
    Uint8Array.of(0xa3), text('fmt'), text('none'), text('attStmt'), Uint8Array.of(0xa0),
    text('authData'), Uint8Array.of(0x58, data.length), data,
  );
}

// WebCrypto returns r || s; WebAuthn expects a DER sequence of positive integers.
function derSignature(raw: Uint8Array): Uint8Array {
  const integer = (bytes: Uint8Array) => {
    let start = 0;
    while (start < bytes.length - 1 && bytes[start] === 0) start++;
    const value = bytes.subarray(start);
    const header = value[0]! & 0x80 ? Uint8Array.of(2, value.length + 1, 0) : Uint8Array.of(2, value.length);
    return concat(header, value);
  };
  const r = integer(raw.subarray(0, 32));
  const s = integer(raw.subarray(32));
  return concat(Uint8Array.of(0x30, r.length + s.length), r, s);
}
