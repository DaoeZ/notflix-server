import {
  NO_CDN_ORIGIN_HEADERS,
  checkRateLimit,
  isSameOriginOrAllowedRequest,
  jsonResponse,
} from '../../_shared.js';

const APP_VERSION = '1.0';
const USER_CODE_RE = /^[A-Za-z0-9]{4,12}$/;
const SCROBBLE_ACTIONS = new Set(['start', 'pause', 'stop']);

function simklFetch(path, clientId, { method = 'GET', accessToken, body } = {}) {
  const url = new URL(`https://api.simkl.com${path}`);
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('app-name', 'notflix-web');
  url.searchParams.set('app-version', APP_VERSION);
  return fetch(url, {
    method,
    headers: {
      Accept: 'application/json',
      'User-Agent': `NotflixWeb/${APP_VERSION}`,
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(12_000),
  });
}

/** Simkl PIN sign-in and scrobble (same contract as the TV/Mobile apps). No client secret involved. */
export async function onRequestPost({ request, env, params }) {
  const reply = (data, status = 200) => jsonResponse(data, status, NO_CDN_ORIGIN_HEADERS);
  if (!isSameOriginOrAllowedRequest(request)) {
    return reply({ error: 'Cross-origin Simkl request forbidden' }, 403);
  }
  const rl = checkRateLimit(request, 'simkl', 60);
  if (!rl.allowed) return rl.response;

  const clientId = env.SIMKL_CLIENT_ID || '';
  if (!clientId) return reply({ error: 'Simkl no está configurado en el servidor.' }, 503);

  const raw = params.action;
  const action = Array.isArray(raw) ? raw.join('/') : String(raw || '');
  const input = (await request.json().catch(() => null)) || {};

  try {
    if (action === 'pin') {
      const res = await simklFetch('/oauth/pin', clientId);
      const pin = await res.json().catch(() => null);
      if (!res.ok || !USER_CODE_RE.test(pin?.user_code || '')) {
        return reply({ error: 'Simkl no ha devuelto un código.' }, 502);
      }
      return reply({
        user_code: pin.user_code,
        expires_in: Number(pin.expires_in) || 900,
        interval: Number(pin.interval) || 5,
      });
    }

    if (action === 'pin/poll') {
      const userCode = String(input.userCode || '');
      if (!USER_CODE_RE.test(userCode)) return reply({ error: 'Invalid userCode' }, 400);
      const res = await simklFetch(`/oauth/pin/${userCode}`, clientId);
      if (!res.ok) return reply({ status: 'pending' });
      const data = await res.json();
      // Simkl answers an expired code with a brand new one instead of an error.
      if (data?.device_code) return reply({ status: 'expired' });
      if (data?.result !== 'OK' || !data.access_token) return reply({ status: 'pending' });

      let username;
      try {
        const settings = await simklFetch('/users/settings', clientId, {
          method: 'POST',
          accessToken: data.access_token,
        });
        if (settings.ok) username = (await settings.json())?.user?.name;
      } catch {}
      return reply({ status: 'connected', access_token: data.access_token, username });
    }

    if (action === 'scrobble') {
      const accessToken = String(input.accessToken || '').trim();
      if (!SCROBBLE_ACTIONS.has(input.action) || !accessToken || !input.payload) {
        return reply({ error: 'Missing Simkl scrobble fields' }, 400);
      }
      const res = await simklFetch(`/scrobble/${input.action}`, clientId, {
        method: 'POST',
        accessToken,
        body: input.payload,
      });
      // 409 = already marked as watched within the last hour: nothing left to do.
      const ok = res.ok || res.status === 409;
      return reply({ ok }, ok ? 200 : res.status);
    }
  } catch {
    return reply({ error: 'Simkl request failed' }, 502);
  }
  return reply({ error: 'Unknown Simkl action' }, 404);
}
