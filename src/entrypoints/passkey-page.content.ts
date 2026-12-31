// SPDX-License-Identifier: GPL-3.0-only
// Adapted from Firnkey v1.0.0 (emreakca/firnkey, src/site/passkey-page.ts).
// MAIN world: only the public request and the credential the site would normally receive cross this boundary.
import { b64decode, b64url, buf } from '../core/bytes';
import { ES256, type CreatedCredential } from '../core/webauthn';
import type { Authentication, PasskeyRequest, PasskeyResult } from '../shared/passkeys';

export default defineContentScript({
  registration: 'runtime',
  world: 'MAIN',
  main() {
    if (window !== window.top || !isSecureContext || window.origin === 'null' || typeof PublicKeyCredential === 'undefined') return;
    const credentials = navigator.credentials;
    if (!credentials || !Promise.withResolvers) return;
    const nativeCreate = credentials.create.bind(credentials);
    const nativeGet = credentials.get.bind(credentials);

    // The vault is a user-verifying platform authenticator (the master password verifies). Sites such as
    // Google check this before offering to create a passkey, and Chrome says no where it has none (Linux).
    PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable = () => Promise.resolve(true);
    PublicKeyCredential.isConditionalMediationAvailable = () => Promise.resolve(true);
    const capabilities = (PublicKeyCredential as unknown as { getClientCapabilities?: () => Promise<Record<string, boolean>> }).getClientCapabilities;
    if (capabilities) {
      const nativeCapabilities = capabilities.bind(PublicKeyCredential);
      (PublicKeyCredential as unknown as { getClientCapabilities: () => Promise<Record<string, boolean>> }).getClientCapabilities = async () =>
        ({ ...await nativeCapabilities(), passkeyPlatformAuthenticator: true, userVerifyingPlatformAuthenticator: true, conditionalGet: true });
    }

    credentials.create = async (options?: CredentialCreationOptions) => {
      if (!options?.publicKey || options.signal?.aborted || 'password' in options || 'federated' in options ||
          ('mediation' in options && options.mediation === 'conditional')) return nativeCreate(options);
      const key = options.publicKey;
      // The vault has no attestation key, so it answers "none" as any such authenticator would. Only enterprise
      // attestation asks for a specific device.
      if (!supported(key, key.rp?.id, 'create') || key.authenticatorSelection?.authenticatorAttachment === 'cross-platform' ||
          key.attestation === 'enterprise') {
        return nativeCreate(options);
      }
      // An empty parameter list asks for WebAuthn's defaults, including ES256.
      const algorithms = key.pubKeyCredParams.filter(p => p.type === 'public-key').map(p => p.alg);
      if (key.pubKeyCredParams.length && !algorithms.includes(ES256)) return nativeCreate(options);
      const credProps = Boolean(key.extensions?.credProps);
      const result = await ask({
        kind: 'create',
        rpId: key.rp.id,
        rpName: key.rp.name,
        userId: encode(key.user.id),
        userName: key.user.name,
        userDisplayName: key.user.displayName,
        challenge: encode(key.challenge),
        algorithms: algorithms.length ? algorithms : [ES256, -257],
        excludeCredentials: (key.excludeCredentials ?? []).map(c => encode(c.id)),
        userVerification: key.authenticatorSelection?.userVerification,
        timeout: key.timeout,
      }, options.signal);
      if ('fallback' in result) return nativeCreate(options);
      if ('error' in result) throw failure(result.error);
      if (!('created' in result)) throw new DOMException('Unexpected passkey response.', 'UnknownError');
      return created(result.created, credProps);
    };

    credentials.get = async (options?: CredentialRequestOptions) => {
      if (!options?.publicKey || options.signal?.aborted) return nativeGet(options);
      const key = options.publicKey;
      if (!supported(key, key.rpId, 'get') || (options.mediation && !['optional', 'required', 'conditional'].includes(options.mediation)) ||
          'password' in options || 'federated' in options || 'identity' in options || 'otp' in options || 'digital' in options) {
        return nativeGet(options);
      }
      const allow = key.allowCredentials ?? [];
      const local = allow.filter(c => !c.transports?.length || c.transports.includes('internal'));
      // Never turn a list of external security keys into an unrestricted discoverable-credential request.
      if (allow.length && !local.length) return nativeGet(options);
      const request: Authentication = {
        kind: 'get',
        rpId: key.rpId,
        challenge: encode(key.challenge),
        allowCredentials: local.map(c => encode(c.id)),
        userVerification: key.userVerification,
        timeout: key.timeout,
        conditional: options.mediation === 'conditional',
      };
      if (!request.conditional) {
        const result = await ask(request, options.signal);
        return 'fallback' in result ? nativeGet(options) : asserted(result);
      }

      // Conditional autofill belongs to both providers. Only stepping aside keeps the browser offer alive;
      // cancellation is a real answer. Abort the loser *after* the race settles, not inside a winning handler.
      const controller = new AbortController();
      const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
      const browser = nativeGet({ ...options, signal });
      const vault = ask(request, signal).then(result => 'fallback' in result ? browser : asserted(result));
      try {
        return await Promise.race([browser, vault]);
      } finally {
        controller.abort();
      }
    };
  },
});

function supported(key: PublicKeyCredentialCreationOptions | PublicKeyCredentialRequestOptions, rpId: string | undefined, kind: 'create' | 'get'): boolean {
  // Related-origin requests and non-platform hints need the browser. The worker independently checks the
  // sender origin and the public suffix boundary; this is only an early routing decision.
  const rp = rpId?.toLowerCase() ?? location.hostname;
  if (location.hostname !== rp && !location.hostname.endsWith(`.${rp}`)) return false;
  const { hints } = key as { hints?: string[] };
  if (hints?.length && !hints.includes('client-device')) return false;
  // On create, the vault answers credProps and can ignore extensions about legacy U2F keys, which it never
  // holds: appidExclude, and googleLegacyAppidSupport when off (Google sends both). Anything else needs the browser.
  const extensions = (key.extensions ?? {}) as Record<string, unknown>;
  if (Object.entries(extensions).some(([name, value]) => kind !== 'create' ||
      !(name === 'credProps' || name === 'appidExclude' || (name === 'googleLegacyAppidSupport' && value === false)))) return false;
  const policy = (document as Document & { featurePolicy?: { features(): string[]; allowsFeature(name: string): boolean } }).featurePolicy;
  const feature = `publickey-credentials-${kind}`;
  return !policy?.features().includes(feature) || policy.allowsFeature(feature);
}

function ask(request: PasskeyRequest, signal?: AbortSignal | null): Promise<PasskeyResult> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  const { promise, resolve, reject } = Promise.withResolvers<PasskeyResult>();
  const id = crypto.randomUUID();
  const post = (litewarden: string, request?: PasskeyRequest) => window.postMessage({ litewarden, id, request }, location.origin);
  // Probe before sending the request. If the isolated script is missing, a delayed message must not open a
  // second prompt after we've already handed the operation back to the browser.
  let sent = false;
  const timer = window.setTimeout(() => {
    done();
    resolve({ fallback: true });
  }, 500);
  const done = () => {
    clearTimeout(timer);
    window.removeEventListener('message', onMessage);
    window.removeEventListener('pagehide', onAbort);
    signal?.removeEventListener('abort', onAbort);
  };
  const onMessage = (event: MessageEvent) => {
    if (!event.isTrusted || event.source !== window || event.origin !== location.origin || event.data?.id !== id) return;
    if (!sent && event.data.litewarden === 'passkey-ready') {
      sent = true;
      clearTimeout(timer);
      post('passkey-request', request);
    } else if (sent && event.data.litewarden === 'passkey-response' && event.data.result) {
      done();
      resolve(event.data.result);
    }
  };
  const onAbort = () => {
    done();
    if (sent) post('passkey-abort');
    reject(signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
  };
  window.addEventListener('message', onMessage);
  window.addEventListener('pagehide', onAbort);
  signal?.addEventListener('abort', onAbort, { once: true });
  post('passkey-probe');
  return promise;
}

function failure(name: 'InvalidStateError' | 'NotAllowedError') {
  if (name === 'InvalidStateError') return new DOMException('This credential is already registered.', name);
  return new DOMException('The operation timed out or was not allowed.', name);
}

function created(value: CreatedCredential, credProps: boolean): PublicKeyCredential {
  const response = {
    clientDataJSON: decode(value.clientDataJSON),
    attestationObject: decode(value.attestationObject),
    getTransports: () => [...value.transports],
    getAuthenticatorData: () => decode(value.authenticatorData),
    getPublicKey: () => decode(value.publicKey),
    getPublicKeyAlgorithm: () => value.publicKeyAlgorithm,
  };
  Object.setPrototypeOf(response, AuthenticatorAttestationResponse.prototype);
  return credential(value.id, response, credProps ? { credProps: { rk: true } } : {}, {
    clientDataJSON: value.clientDataJSON,
    attestationObject: value.attestationObject,
    authenticatorData: value.authenticatorData,
    publicKey: value.publicKey,
    publicKeyAlgorithm: value.publicKeyAlgorithm,
    transports: value.transports,
  });
}

function asserted(result: Exclude<PasskeyResult, { fallback: true }>): PublicKeyCredential {
  if ('error' in result) throw failure(result.error);
  if (!('asserted' in result)) throw new DOMException('Unexpected passkey response.', 'UnknownError');
  const value = result.asserted;
  const response = {
    clientDataJSON: decode(value.clientDataJSON),
    authenticatorData: decode(value.authenticatorData),
    signature: decode(value.signature),
    userHandle: value.userHandle ? decode(value.userHandle) : null,
  };
  Object.setPrototypeOf(response, AuthenticatorAssertionResponse.prototype);
  return credential(value.id, response, {}, {
    clientDataJSON: value.clientDataJSON,
    authenticatorData: value.authenticatorData,
    signature: value.signature,
    ...(value.userHandle ? { userHandle: value.userHandle } : {}),
  });
}

// The WebAuthn interfaces don't have public constructors. Supply the actual prototypes for instanceof checks
// and own properties for the native getters that would otherwise require browser-internal slots.
function credential(id: string, response: object, extensions: AuthenticationExtensionsClientOutputs, json: object): PublicKeyCredential {
  const result = {
    id,
    rawId: decode(id),
    type: 'public-key',
    authenticatorAttachment: 'platform',
    response,
    getClientExtensionResults: () => extensions,
    toJSON: () => ({ id, rawId: id, type: 'public-key', authenticatorAttachment: 'platform', clientExtensionResults: extensions, response: json }),
  };
  Object.setPrototypeOf(result, PublicKeyCredential.prototype);
  return result as unknown as PublicKeyCredential;
}

function encode(source: BufferSource): string {
  return b64url(ArrayBuffer.isView(source) ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength) : new Uint8Array(source));
}

function decode(value: string): ArrayBuffer {
  return buf(b64decode(value.replace(/-/g, '+').replace(/_/g, '/'))).buffer;
}
