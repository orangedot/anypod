export async function hashToken(token) {
  const encoder = new TextEncoder();
  const data = encoder.encode(token);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

export function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const encoder = new TextEncoder();
  const aBuf = encoder.encode(a);
  const bBuf = encoder.encode(b);
  if (aBuf.byteLength !== bBuf.byteLength) return false;
  if (typeof crypto !== 'undefined' && typeof crypto.timingSafeEqual === 'function') {
    return crypto.timingSafeEqual(aBuf, bBuf);
  }
  let diff = 0;
  for (let i = 0; i < aBuf.byteLength; i++) {
    diff |= aBuf[i] ^ bBuf[i];
  }
  return diff === 0;
}

export async function getUserFromRequest(request, env, waitUntil = null) {
  if (!env || !env.DB) return null;

  const candidateTokens = [];

  // 1. Header token (from client localStorage)
  const headerToken = request.headers.get('X-Session-Token');
  if (headerToken && typeof headerToken === 'string') {
    const trimmed = headerToken.trim();
    if (trimmed) candidateTokens.push(trimmed);
  }

  // 2. Cookie token(s) (standard browser session OR gPodder/AntennaPod sessionid)
  const cookieHeader = request.headers.get('Cookie') || '';
  if (cookieHeader) {
    const cookiePairs = cookieHeader.split(';');
    for (const pair of cookiePairs) {
      const [k, ...v] = pair.trim().split('=');
      if (k === 'anypod_session' || k === 'podcast_session' || k === 'sessionid') {
        const val = v.join('=').trim();
        if (val && !candidateTokens.includes(val)) {
          candidateTokens.push(val);
        }
      }
    }
  }

  // 3. Authorization Bearer or Basic header fallback
  const authHeader = request.headers.get('Authorization') || '';
  if (authHeader.startsWith('Bearer ')) {
    const bToken = authHeader.slice(7).trim();
    if (bToken && !candidateTokens.includes(bToken)) {
      candidateTokens.push(bToken);
    }
  } else if (authHeader.startsWith('Basic ')) {
    try {
      const decoded = atob(authHeader.slice(6).trim());
      const colonIdx = decoded.indexOf(':');
      if (colonIdx !== -1) {
        const pass = decoded.slice(colonIdx + 1).trim();
        if (pass && !candidateTokens.includes(pass)) {
          candidateTokens.push(pass);
        }
      }
    } catch (_) {}
  }

  if (candidateTokens.length === 0) return null;

  const now = Math.floor(Date.now() / 1000);
  for (const token of candidateTokens) {
    try {
      const sessionHash = await hashToken(token);
      let row = null;
      try {
        row = await env.DB.prepare(
          'SELECT u.id, u.email, u.listener_plan, u.listener_plan_until, u.studio_plan, u.last_active_at, u.warned_30d_at, u.warned_50d_at, s.session_hash, s.expires_at FROM user_sessions s JOIN users u ON s.user_id = u.id WHERE s.session_hash = ? AND s.expires_at > ?'
        ).bind(sessionHash, now).first();
      } catch (_) {
        row = await env.DB.prepare(
          'SELECT u.id, u.email, s.session_hash, s.expires_at FROM user_sessions s JOIN users u ON s.user_id = u.id WHERE s.session_hash = ? AND s.expires_at > ?'
        ).bind(sessionHash, now).first();
      }

      // Constant-time comparison prevents timing side-channel attacks
      if (row && row.session_hash && timingSafeEqual(row.session_hash, sessionHash)) {
        if (row.expires_at && row.expires_at < now + 20 * 24 * 60 * 60) {
          const renewedExpiresAt = now + 30 * 24 * 60 * 60;
          const renewPromise = env.DB.prepare('UPDATE user_sessions SET expires_at = ? WHERE session_hash = ?')
            .bind(renewedExpiresAt, sessionHash)
            .run()
            .catch(() => {});
          if (typeof waitUntil === 'function') {
            waitUntil(renewPromise);
          }
        }
        return {
          id: row.id,
          email: row.email,
          listener_plan: row.listener_plan || 'free',
          listener_plan_until: row.listener_plan_until || null,
          studio_plan: row.studio_plan || 'free',
          last_active_at: row.last_active_at || null,
          warned_30d_at: row.warned_30d_at || null,
          warned_50d_at: row.warned_50d_at || null
        };
      }
    } catch (_) {
      // Continue trying next candidate token
    }
  }
  return null;
}

export function touchUserActivity(db, user, waitUntil = null) {
  if (!db || !user || !user.id) return;
  const now = Math.floor(Date.now() / 1000);
  const isStale = !user.last_active_at || (now - Number(user.last_active_at) > 3600);
  const hasWarning = Boolean(user.warned_30d_at || user.warned_50d_at);
  if (!isStale && !hasWarning) return;
  const p = db.prepare('UPDATE users SET last_active_at = unixepoch(), warned_30d_at = NULL, warned_50d_at = NULL WHERE id = ?')
    .bind(user.id)
    .run()
    .catch(() => {});
  if (typeof waitUntil === 'function') {
    waitUntil(p);
  }
}

export function isListenerPro(user) {
  if (!user) return false;
  if (user.listener_plan === 'pro') {
    if (!user.listener_plan_until) return true;
    return user.listener_plan_until > Math.floor(Date.now() / 1000);
  }
  return false;
}

export async function hashGuidSha256(guid) {
  const normalized = String(guid || '').trim();
  if (!normalized || typeof crypto === 'undefined' || !crypto.subtle) return '';
  const bytes = new TextEncoder().encode(normalized);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function isValidExternalUrl(urlString) {
  try {
    const parsed = new URL(urlString);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    if (parsed.username || parsed.password) {
      return false;
    }
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (
      !host ||
      host === 'localhost' ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host.endsWith('.lan') ||
      host === 'metadata.google.internal' ||
      host === 'metadata' ||
      host === 'instance-data' ||
      host === '169.254.169.254'
    ) {
      return false;
    }

    // Block integer and hex IP formats (e.g., http://2130706433 or http://0x7f000001)
    if (/^0x[0-9a-f]+$/i.test(host) || /^\d+$/.test(host)) {
      return false;
    }

    const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (ipv4Match) {
      // Block octal / leading zeros bypass (e.g., 0177.0.0.1)
      if ([ipv4Match[1], ipv4Match[2], ipv4Match[3], ipv4Match[4]].some(s => s.length > 1 && s.startsWith('0'))) {
        return false;
      }
      const octets = [Number(ipv4Match[1]), Number(ipv4Match[2]), Number(ipv4Match[3]), Number(ipv4Match[4])];
      if (octets.some(o => o < 0 || o > 255)) return false;
      if (octets[0] === 127 || octets[0] === 0 || octets[0] === 10) return false;
      if (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) return false;
      if (octets[0] === 192 && octets[1] === 168) return false;
      if (octets[0] === 169 && octets[1] === 254) return false;
      if (octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127) return false;
      if (octets[0] === 192 && octets[1] === 0 && (octets[2] === 0 || octets[2] === 2)) return false;
      if (octets[0] === 198 && (octets[1] === 18 || octets[1] === 19)) return false;
      if (octets[0] >= 224) return false; // Multicast & reserved
    }

    if (host.startsWith('[') && host.endsWith(']')) {
      const ipv6 = host.slice(1, -1).split('%')[0].toLowerCase();
      if (
        ipv6 === '::1' ||
        ipv6 === '::' ||
        ipv6.startsWith('fe8') ||
        ipv6.startsWith('fe9') ||
        ipv6.startsWith('fea') ||
        ipv6.startsWith('feb') ||
        ipv6.startsWith('fc') ||
        ipv6.startsWith('fd') ||
        ipv6.startsWith('ff') ||
        ipv6.startsWith('64:ff9b:') ||
        ipv6.startsWith('0064:ff9b:') ||
        ipv6.startsWith('100::') ||
        ipv6.startsWith('0100:0000:') ||
        ipv6.includes('::ffff:') ||
        /^0*:0*:0*:0*:0*:ffff:/i.test(ipv6) ||
        /^::[0-9a-f.:]+$/i.test(ipv6)
      ) {
        return false;
      }
    }

    // Whitelist standard web ports only
    const port = parsed.port ? parseInt(parsed.port, 10) : (parsed.protocol === 'https:' ? 443 : 80);
    const allowedPorts = new Set([80, 443, 8080, 8443]);
    if (!allowedPorts.has(port)) {
      return false;
    }

    return true;
  } catch (e) {
    return false;
  }
}

export class PayloadTooLargeError extends Error {
  constructor(message = 'Payload exceeds size limit') {
    super(message);
    this.name = 'PayloadTooLargeError';
    this.status = 413;
  }
}

export async function readBodyWithByteLimit(message, maxBytes) {
  const rawContentLength = message?.headers?.get ? message.headers.get('content-length') : null;
  if (rawContentLength !== null && rawContentLength !== '') {
    const contentLength = Number(rawContentLength);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      try { await message.body?.cancel(); } catch (_) {}
      throw new PayloadTooLargeError(`Payload exceeds ${maxBytes} byte limit`);
    }
  }
  if (!message?.body || typeof message.body.getReader !== 'function') {
    const ab = await message.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new PayloadTooLargeError(`Payload exceeds ${maxBytes} byte limit`);
    }
    return new Uint8Array(ab);
  }
  const reader = message.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        try { await reader.cancel(); } catch (_) {}
        throw new PayloadTooLargeError(`Payload exceeds ${maxBytes} byte limit`);
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch (_) {}
  }
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function readTextWithByteLimit(message, maxBytes) {
  const bytes = await readBodyWithByteLimit(message, maxBytes);
  return new TextDecoder().decode(bytes);
}

export async function readRssSliceWithOffset(message, maxBytes, offset = 0, limit = 80) {
  if (!message?.body || typeof message.body.getReader !== 'function') {
    const text = await readTextWithByteLimit(message, maxBytes);
    return { xml: text, hasMore: false };
  }
  const reader = message.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let header = null;
  let isAtom = false;
  let totalBytes = 0;
  let itemIndex = 0;
  const collected = [];
  let hasMore = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        buffer += decoder.decode();
        break;
      }
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        try { await reader.cancel(); } catch (_) {}
        throw new PayloadTooLargeError(`Payload exceeds ${maxBytes} byte limit`);
      }
      buffer += decoder.decode(value, { stream: true });

      if (header === null) {
        if (/<feed[\s>]/i.test(buffer) && !/<rss[\s>]/i.test(buffer)) {
          isAtom = true;
        }
        const openRe = isAtom ? /<entry[\s>]/i : /<item[\s>]/i;
        const firstIdx = buffer.search(openRe);
        if (firstIdx !== -1) {
          header = buffer.slice(0, firstIdx);
          buffer = buffer.slice(firstIdx);
        } else {
          continue;
        }
      }

      const closeRe = isAtom ? /<\/entry>/gi : /<\/item>/gi;
      let scanPos = 0;
      let match;
      while ((match = closeRe.exec(buffer)) !== null) {
        const endPos = match.index + match[0].length;
        if (itemIndex >= offset) {
          collected.push(buffer.slice(scanPos, endPos));
          if (collected.length >= limit) {
            hasMore = true;
            try { await reader.cancel(); } catch (_) {}
            const closing = isAtom ? '\n</feed>' : '\n  </channel>\n</rss>';
            return { xml: (header || '') + collected.join('\n') + closing, hasMore };
          }
        }
        scanPos = endPos;
        itemIndex += 1;
      }
      if (scanPos > 0) {
        buffer = buffer.slice(scanPos);
      }
    }
  } finally {
    try { reader.releaseLock(); } catch (_) {}
  }
  if (header === null) {
    return { xml: buffer, hasMore: false };
  }
  const closing = isAtom ? '\n</feed>' : '\n  </channel>\n</rss>';
  return { xml: header + collected.join('\n') + closing, hasMore };
}

export async function readRssPrefixWithItemCap(message, maxBytes, maxItems = 80) {
  if (!message?.body || typeof message.body.getReader !== 'function') {
    const text = await readTextWithByteLimit(message, maxBytes);
    return text;
  }
  const reader = message.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let text = '';
  let totalBytes = 0;
  let itemCount = 0;
  let isAtom = false;
  let scanFrom = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        text += decoder.decode();
        break;
      }
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        try { await reader.cancel(); } catch (_) {}
        throw new PayloadTooLargeError(`Payload exceeds ${maxBytes} byte limit`);
      }
      text += decoder.decode(value, { stream: true });
      if (!isAtom && text.length < 4096 && /<feed[\s>]/i.test(text) && !/<rss[\s>]/i.test(text)) {
        isAtom = true;
      }
      const closeTag = isAtom ? '</entry>' : '</item>';
      const closeRe = isAtom ? /<\/entry>/gi : /<\/item>/gi;
      closeRe.lastIndex = scanFrom;
      let match;
      let matched = false;
      while ((match = closeRe.exec(text)) !== null) {
        matched = true;
        itemCount += 1;
        scanFrom = match.index + match[0].length;
        if (itemCount >= maxItems) {
          try { await reader.cancel(); } catch (_) {}
          const closing = isAtom ? '\n</feed>' : '\n  </channel>\n</rss>';
          return text.slice(0, scanFrom) + closing;
        }
      }
      if (!matched) {
        scanFrom = Math.max(0, text.length - closeTag.length);
      }
    }
  } finally {
    try { reader.releaseLock(); } catch (_) {}
  }
  return text;
}

export function extractYtInitialData(html) {
  if (!html) return null;
  const marker = 'ytInitialData';
  const markerIdx = html.indexOf(marker);
  if (markerIdx === -1) return null;

  const equalIdx = html.indexOf('=', markerIdx + marker.length);
  if (equalIdx === -1 || equalIdx - markerIdx > 20) return null;

  const jsonStart = html.indexOf('{', equalIdx);
  if (jsonStart === -1 || jsonStart - equalIdx > 10) return null;

  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = jsonStart; i < html.length; i++) {
    const char = html[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (char === '\\') {
      escape = true;
      continue;
    }
    if (char === '"') {
      inString = !inString;
      continue;
    }
    if (!inString) {
      if (char === '{') depth++;
      else if (char === '}') {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(html.slice(jsonStart, i + 1));
          } catch (_) {
            return null;
          }
        }
      }
    }
  }
  return null;
}

export function withSafeProxyHeaders(headers, contentType) {
  const out = headers instanceof Headers ? headers : new Headers(headers || {});
  if (contentType) {
    out.set('Content-Type', contentType);
  }
  out.set('X-Content-Type-Options', 'nosniff');
  out.set('Content-Security-Policy', "default-src 'none'; sandbox");
  return out;
}

export async function safeExternalFetch(urlString, options = {}, maxRedirects = 5) {
  let currentUrl = urlString;
  const redirectStatuses = new Set([301, 302, 303, 307, 308]);
  let currentHeaders = options.headers ? new Headers(options.headers) : null;
  const initialOrigin = (() => {
    try { return new URL(urlString).origin; } catch (_) { return ''; }
  })();

  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (!isValidExternalUrl(currentUrl)) {
      throw new Error('Disallowed external URL');
    }

    const fetchOpts = { ...options, redirect: 'manual' };
    if (currentHeaders) {
      fetchOpts.headers = currentHeaders;
    }
    if (!fetchOpts.signal && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      fetchOpts.signal = AbortSignal.timeout(10000);
    }

    const res = await fetch(currentUrl, fetchOpts);
    if (!redirectStatuses.has(res.status)) {
      return res;
    }

    const location = res.headers.get('location');
    if (!location) {
      return res;
    }

    try { await res.body?.cancel(); } catch (_) {}

    const nextUrl = new URL(location, currentUrl).toString();
    try {
      if (currentHeaders && new URL(nextUrl).origin !== initialOrigin) {
        currentHeaders.delete('authorization');
        currentHeaders.delete('cookie');
        currentHeaders.delete('x-session-token');
      }
    } catch (_) {}
    currentUrl = nextUrl;
  }

  throw new Error('Too many upstream redirects');
}

export function getCookieDomainAttr(request) {
  try {
    const url = new URL(request.url);
    const hostname = url.hostname.toLowerCase();
    if (hostname === 'anypod.org' || hostname.endsWith('.anypod.org')) {
      return '; Domain=.anypod.org';
    }
  } catch (_) {}
  return '';
}

const ALLOWED_AUTH_HOSTS = new Set([
  'anypod.org',
  'www.anypod.org',
  'studio.anypod.org',
  'dj.anypod.org',
  'sets.anypod.org'
]);

export function isLocalDevRequest(request) {
  try {
    if (request.headers.get('cf-ray')) return false;
    const host = new URL(request.url).hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1';
  } catch (_) {
    return false;
  }
}

export function isAllowedAuthOrigin(originStr, allowLocalDev = false) {
  if (!originStr || typeof originStr !== 'string') return false;
  try {
    const u = new URL(originStr);
    const host = u.hostname.toLowerCase();
    if (ALLOWED_AUTH_HOSTS.has(host)) {
      return u.protocol === 'https:';
    }
    if (allowLocalDev && (host === 'localhost' || host === '127.0.0.1')) {
      return u.protocol === 'http:' || u.protocol === 'https:';
    }
    return false;
  } catch (_) {
    return false;
  }
}

export function isCrossSiteCookieRequest(request) {
  const secFetchSite = (request.headers.get('Sec-Fetch-Site') || '').toLowerCase().trim();
  if (secFetchSite === 'cross-site') {
    return true;
  }
  const originHeader = request.headers.get('Origin');
  if (originHeader && !isAllowedAuthOrigin(originHeader, isLocalDevRequest(request))) {
    return true;
  }
  return false;
}

export function withNoStoreHeaders(headers) {
  const out = headers instanceof Headers ? headers : new Headers(headers || {});
  out.set('Cache-Control', 'no-store');
  out.set('Pragma', 'no-cache');
  return out;
}

export function getCorsHeaders(request, allowedMethods = 'GET, POST, OPTIONS') {
  const origin = request.headers.get('Origin');
  const headers = {
    'Access-Control-Allow-Methods': allowedMethods,
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Session-Token',
    'Content-Type': 'application/json; charset=utf-8'
  };

  if (origin) {
    try {
      const u = new URL(origin);
      const host = u.hostname.toLowerCase();
      if (
        host === 'anypod.org' ||
        host.endsWith('.anypod.org') ||
        host === 'localhost' ||
        host === '127.0.0.1'
      ) {
        headers['Access-Control-Allow-Origin'] = origin;
        headers['Access-Control-Allow-Credentials'] = 'true';
        headers['Vary'] = 'Origin';
        return headers;
      }
    } catch (_) {}
  }

  headers['Access-Control-Allow-Origin'] = '*';
  return headers;
}

export function normalizeEmail(rawEmail) {
  if (!rawEmail || typeof rawEmail !== 'string') return '';
  const trimmed = rawEmail.trim().toLowerCase();
  const atIdx = trimmed.lastIndexOf('@');
  if (atIdx === -1) return trimmed;
  let local = trimmed.slice(0, atIdx);
  let domain = trimmed.slice(atIdx + 1);

  if (domain === 'googlemail.com') {
    domain = 'gmail.com';
  }
  if (domain === 'gmail.com') {
    // Gmail ignores dots and anything after '+'
    local = local.replace(/\./g, '').split('+')[0];
  }
  return `${local}@${domain}`;
}

export async function canUserManageShow(env, user, show) {
  if (!user || !show) return false;
  if (show.owner_id === user.id) return true;

  try {
    const showOwner = await env.DB.prepare('SELECT id, email FROM users WHERE id = ?').bind(show.owner_id).first();
    if (showOwner && normalizeEmail(showOwner.email) === normalizeEmail(user.email)) {
      // Re-assign show ownership to current active user session to heal ownership permanently
      await env.DB.prepare('UPDATE shows SET owner_id = ? WHERE id = ?').bind(user.id, show.id).run();
      return true;
    }
  } catch (_) {}
  return false;
}


