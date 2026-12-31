// SPDX-License-Identifier: GPL-3.0-only
// Adapted from Firnkey v1.0.0 (emreakca/firnkey, src/site/passkey-bridge.ts).
// The page controls the request, never its origin. The worker validates the request against the port sender.
import type { PasskeyRequest, PasskeyResult } from '../shared/passkeys';

export default defineContentScript({
  registration: 'runtime',
  main(ctx) {
    if (window !== window.top || !isSecureContext || window.origin === 'null') return;
    const pending = new Map<string, (result?: PasskeyResult) => void>();

    function onMessage(event: MessageEvent) {
      if (!event.isTrusted || event.source !== window || event.origin !== location.origin) return;
      const data = event.data as { litewarden?: string; id?: string; request?: PasskeyRequest } | null;
      if (typeof data?.id !== 'string') return;
      const { id, request } = data;
      if (data.litewarden === 'passkey-probe') {
        window.postMessage({ litewarden: 'passkey-ready', id }, location.origin);
        return;
      }
      if (data.litewarden === 'passkey-abort') {
        pending.get(id)?.();
        return;
      }
      if (data.litewarden !== 'passkey-request' || pending.has(id) || !request || typeof request !== 'object' || 'ping' in request ||
          (request.kind !== 'create' && request.kind !== 'get')) return;

      let port: chrome.runtime.Port | undefined;
      let timer: number;
      const finish = (result?: PasskeyResult) => {
        if (pending.get(id) !== finish) return;
        pending.delete(id);
        clearInterval(timer);
        if (result) window.postMessage({ litewarden: 'passkey-response', id, result }, location.origin);
        if (chrome.runtime?.id) port?.disconnect();
      };
      pending.set(id, finish);
      try {
        const connection = chrome.runtime.connect({ name: 'litewarden-passkey' });
        port = connection;
        connection.onMessage.addListener(finish);
        connection.onDisconnect.addListener(() => {
          void chrome.runtime.lastError;
          finish({ fallback: true });
        });
        connection.postMessage(request);
        // A prompt (especially conditional autofill) may outlive the MV3 worker's idle timeout.
        timer = window.setInterval(() => {
          try {
            connection.postMessage({ ping: true });
          } catch {
            finish({ fallback: true });
          }
        }, 20_000);
      } catch {
        finish({ fallback: true }); // Extension reloaded or unavailable.
      }
    }

    window.addEventListener('message', onMessage);
    window.addEventListener('pagehide', () => {
      for (const finish of pending.values()) finish();
    });
    ctx.onInvalidated(() => {
      window.removeEventListener('message', onMessage);
      for (const finish of pending.values()) finish({ fallback: true });
    });
  },
});
