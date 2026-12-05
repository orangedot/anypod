import { hmacSha256, toHex } from './signing.js';

function isBillingConfigured(env) {
  return Boolean(env && (env.BILLING_SERVICE || env.BILLING_WEBHOOK_URL));
}

async function callBillingEndpoint(env, path, method = 'GET', bodyObj = null) {
  const bodyStr = bodyObj ? JSON.stringify(bodyObj) : '';
  const timestamp = String(Math.floor(Date.now() / 1000));
  const headers = {
    'Accept': 'application/json',
    'X-Billing-Timestamp': timestamp
  };
  if (bodyObj) {
    headers['Content-Type'] = 'application/json';
  }
  const secret = env && (env.BILLING_HMAC_SECRET || env.STUDIO_WEBHOOK_SECRET);
  if (secret) {
    const sigPayload = `${timestamp}.${method.toUpperCase()}.${path}.${bodyStr}`;
    headers['X-Billing-Signature'] = toHex(await hmacSha256(secret, sigPayload));
  }

  const init = { method, headers };
  if (bodyObj) {
    init.body = bodyStr;
  }

  if (env.BILLING_SERVICE && typeof env.BILLING_SERVICE.fetch === 'function') {
    const reqUrl = new URL(path, 'https://studio-billing.internal');
    return env.BILLING_SERVICE.fetch(reqUrl.toString(), init);
  }

  const baseUrl = String(env.BILLING_WEBHOOK_URL || '').replace(/\/+$/, '');
  return fetch(`${baseUrl}${path}`, init);
}

export function getSelfHostedEntitlements() {
  return {
    mode: 'self-hosted',
    allowed: true,
    tier: 'self-hosted',
    plan: {
      id: 'self-hosted',
      label: 'Self-Hosted',
      maxShows: Number.MAX_SAFE_INTEGER,
      maxStorageBytes: Number.MAX_SAFE_INTEGER,
      maxUploadBytes: Number.MAX_SAFE_INTEGER,
      maxRecordingSeconds: Number.MAX_SAFE_INTEGER,
      until: null
    }
  };
}

export async function getCreatorEntitlements(user, env) {
  if (!user || !user.id) {
    return { allowed: false, tier: 'anonymous', code: 'auth_required', reason: 'Authentication required' };
  }
  if (!isBillingConfigured(env)) {
    return getSelfHostedEntitlements();
  }
  try {
    const path = `/internal/entitlements?userId=${encodeURIComponent(user.id)}&email=${encodeURIComponent(user.email || '')}`;
    const res = await callBillingEndpoint(env, path, 'GET');
    if (!res || !res.ok) {
      return { allowed: false, tier: 'unknown', code: 'billing_unavailable', reason: 'Entitlement service unavailable' };
    }
    const data = await res.json();
    return { mode: 'hosted', ...data };
  } catch (_) {
    return { allowed: false, tier: 'unknown', code: 'billing_error', reason: 'Entitlement check failed' };
  }
}

export async function checkCreatorBillingQuota(user, env, requestedBytes = 0, options = {}) {
  if (!user || !user.id) {
    return { allowed: false, tier: 'anonymous', code: 'auth_required', reason: 'Authentication required' };
  }
  if (!isBillingConfigured(env)) {
    return {
      allowed: true,
      tier: 'self-hosted',
      plan: 'self-hosted',
      usedBytes: 0,
      maxBytes: Number.MAX_SAFE_INTEGER
    };
  }
  try {
    const res = await callBillingEndpoint(env, '/internal/check-quota', 'POST', {
      userId: user.id,
      email: user.email || '',
      requestedBytes: Number(requestedBytes || 0),
      newShow: Boolean(options && options.newShow),
      action: (options && options.action) || 'upload'
    });
    if (!res) {
      return { allowed: false, tier: 'unknown', code: 'billing_unavailable', reason: 'Billing quota service unavailable' };
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.allowed !== true) {
      return {
        allowed: false,
        tier: data.tier || 'free',
        plan: data.plan || data.tier || 'free',
        code: data.code || 'quota_denied',
        reason: data.reason || 'Quota check denied by billing service',
        usedBytes: Number(data.usedBytes || 0),
        maxBytes: Number(data.maxBytes || 0)
      };
    }
    return data;
  } catch (_) {
    return { allowed: false, tier: 'unknown', code: 'billing_error', reason: 'Quota check failed' };
  }
}

export async function recordStudioUsageEvent(user, env, event) {
  if (!isBillingConfigured(env) || !user || !user.id) {
    return { recorded: false, mode: 'self-hosted' };
  }
  try {
    const res = await callBillingEndpoint(env, '/internal/usage-event', 'POST', {
      userId: user.id,
      email: user.email || '',
      type: (event && event.type) || 'storage_upload',
      bytes: Number((event && event.bytes) || 0),
      showSlug: (event && event.showSlug) || null,
      episodeGuid: (event && event.episodeGuid) || null,
      timestamp: Math.floor(Date.now() / 1000)
    });
    return { recorded: Boolean(res && res.ok), status: res ? res.status : 0 };
  } catch (_) {
    return { recorded: false, status: 0 };
  }
}
