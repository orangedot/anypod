import { hashToken, getUserFromRequest } from '../../api/utils.js';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Range, Content-Type, Authorization',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, ETag',
  'Access-Control-Max-Age': '86400'
};

const SAFE_MIME_PREFIXES = ['audio/'];
const SAFE_EXACT_MIMES = new Set([
  'video/mp4',
  'video/webm',
  'text/vtt',
  'application/json',
  'application/json+chapters',
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'application/octet-stream'
]);

function isSafePathSegment(seg) {
  if (!seg || typeof seg !== 'string') return false;
  if (seg.includes('..') || seg.includes('/') || seg.includes('\\') || seg.includes('\0')) return false;
  if (/%2f|%5c|%00/i.test(seg)) return false;
  return seg.length <= 255;
}

function inferContentType(filename) {
  const lower = String(filename || '').toLowerCase();
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.m4a') || lower.endsWith('.aac')) return 'audio/mp4';
  if (lower.endsWith('.ogg') || lower.endsWith('.opus')) return 'audio/ogg';
  if (lower.endsWith('.wav')) return 'audio/wav';
  if (lower.endsWith('.flac')) return 'audio/flac';
  if (lower.endsWith('.webm')) return 'audio/webm';
  if (lower.endsWith('.vtt')) return 'text/vtt; charset=utf-8';
  if (lower.endsWith('.json')) return 'application/json; charset=utf-8';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  return 'application/octet-stream';
}

function sanitizeServedContentType(rawType, filename) {
  const candidate = String(rawType || '').trim();
  const baseMime = candidate.split(';')[0].trim().toLowerCase();
  const isAllowed =
    SAFE_MIME_PREFIXES.some((prefix) => baseMime.startsWith(prefix)) ||
    SAFE_EXACT_MIMES.has(baseMime);
  if (isAllowed) {
    return candidate;
  }
  return inferContentType(filename);
}

function parseTokenFromRequest(request) {
  const url = new URL(request.url);
  const queryToken = url.searchParams.get('token');
  if (queryToken) return queryToken.trim();
  const auth = request.headers.get('Authorization') || '';
  if (auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  return null;
}

function etagMatches(ifNoneMatch, etag) {
  if (!ifNoneMatch || !etag) return false;
  const trimmed = ifNoneMatch.trim();
  if (trimmed === '*') return true;
  const normalize = (v) => v.trim().replace(/^W\//i, '').replace(/^"(.*)"$/, '$1');
  const target = normalize(etag);
  return trimmed.split(',').some((part) => normalize(part) === target);
}

function errorResponse(message, status, extraHeaders = {}) {
  return new Response(message, {
    status,
    headers: {
      ...CORS_HEADERS,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders
    }
  });
}

export function parseByteRangeHeader(rangeHeader, totalSize) {
  if (!rangeHeader || !rangeHeader.startsWith('bytes=')) {
    return null;
  }
  const spec = rangeHeader.slice(6).split(',')[0].trim();
  const dashIdx = spec.indexOf('-');
  if (dashIdx === -1) return { invalid: true };

  const startStr = spec.slice(0, dashIdx).trim();
  const endStr = spec.slice(dashIdx + 1).trim();

  if (startStr === '' && endStr === '') {
    return { invalid: true };
  }

  let start;
  let end;

  if (startStr === '') {
    const suffixLength = Number(endStr);
    if (!Number.isInteger(suffixLength) || suffixLength <= 0) {
      return { invalid: true };
    }
    start = Math.max(0, totalSize - suffixLength);
    end = totalSize - 1;
  } else {
    start = Number(startStr);
    if (!Number.isInteger(start) || start < 0) {
      return { invalid: true };
    }
    if (endStr === '') {
      end = totalSize - 1;
    } else {
      end = Number(endStr);
      if (!Number.isInteger(end) || end < start) {
        return { invalid: true };
      }
      end = Math.min(end, totalSize - 1);
    }
  }

  if (start >= totalSize || start > end) {
    return { unsatisfied: true };
  }

  return { offset: start, length: end - start + 1, start, end };
}

async function resolveR2Head(bucket, keys) {
  for (const key of keys) {
    const head = await bucket.head(key);
    if (head) return { key, object: head };
  }
  return null;
}

async function resolveR2Get(bucket, keys, options) {
  for (const key of keys) {
    const obj = await bucket.get(key, options);
    if (obj) return { key, object: obj };
  }
  return null;
}

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function onRequest(context) {
  const { request, env, params } = context;

  if (request.method === 'OPTIONS') {
    return onRequestOptions();
  }

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return errorResponse('Method Not Allowed', 405, { Allow: 'GET, HEAD, OPTIONS' });
  }

  if (!env || !env.DB || !env.AUDIO_BUCKET) {
    return errorResponse('Service Unavailable', 503);
  }

  const showSlug = String(params && params.showSlug ? params.showSlug : '').trim();
  const filename = String(params && params.filename ? params.filename : '').trim();

  if (!isSafePathSegment(showSlug) || !isSafePathSegment(filename)) {
    return errorResponse('Bad Request', 400);
  }

  const normalizedSlug = showSlug.toLowerCase();
  const show = await env.DB.prepare(
    'SELECT id, owner_id, slug, is_private, auth_type, cover_image_url FROM shows WHERE slug = ? LIMIT 1'
  ).bind(normalizedSlug).first();

  if (!show) {
    return errorResponse('Show Not Found', 404);
  }

  const now = Math.floor(Date.now() / 1000);
  let ownerUser = null;
  let hasOwnerChecked = false;
  const getOwner = async () => {
    if (!hasOwnerChecked) {
      hasOwnerChecked = true;
      ownerUser = await getUserFromRequest(request, env);
    }
    return ownerUser && String(ownerUser.id) === String(show.owner_id);
  };

  let isPrivateOrPreview = Boolean(show.is_private);

  if (show.is_private) {
    const token = parseTokenFromRequest(request);
    let tokenValid = false;
    if (token) {
      const tokenHash = await hashToken(token);
      const tokenRow = await env.DB.prepare(
        `SELECT id FROM show_feed_tokens
         WHERE show_id = ? AND token_hash = ? AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > ?)
         LIMIT 1`
      ).bind(show.id, tokenHash, now).first();
      tokenValid = Boolean(tokenRow);
    }
    if (!tokenValid) {
      const isOwner = await getOwner();
      if (!isOwner) {
        return errorResponse(token ? 'Forbidden' : 'Unauthorized', token ? 403 : 401, {
          ...(token ? {} : { 'WWW-Authenticate': 'Bearer' })
        });
      }
    }
  }

  const primaryKey = `shows/${show.slug}/${filename}`;
  const legacyKey = `${show.slug}/${filename}`;
  const candidateKeys = [primaryKey, legacyKey];

  const coverUrl = String(show.cover_image_url || '');
  const isCoverAsset =
    coverUrl === primaryKey ||
    coverUrl === legacyKey ||
    coverUrl.endsWith(`/${show.slug}/${filename}`);

  let episode = null;
  if (!isCoverAsset) {
    episode = await env.DB.prepare(
      `SELECT id, status, published_at, audio_content_type
       FROM episodes
       WHERE show_id = ?
         AND (
           audio_key IN (?, ?)
           OR transcript_key IN (?, ?)
           OR chapters_key IN (?, ?)
         )
       LIMIT 1`
    ).bind(
      show.id,
      primaryKey,
      legacyKey,
      primaryKey,
      legacyKey,
      primaryKey,
      legacyKey
    ).first();

    const isPublished =
      episode &&
      (episode.status === 'published' || episode.status === null) &&
      episode.published_at !== null &&
      Number(episode.published_at) <= now;

    if (!isPublished) {
      const isOwner = await getOwner();
      if (!isOwner) {
        return errorResponse(episode ? 'Forbidden' : 'Not Found', episode ? 403 : 404);
      }
      isPrivateOrPreview = true;
    }
  }

  const isHead = request.method === 'HEAD';
  const rangeHeader = request.headers.get('range');
  const ifNoneMatch = request.headers.get('if-none-match');
  const cacheControl = isPrivateOrPreview ? 'private, no-store' : 'public, max-age=86400';

  if (isHead || rangeHeader) {
    const found = await resolveR2Head(env.AUDIO_BUCKET, candidateKeys);
    if (!found) {
      return errorResponse('Audio Object Not Found', 404);
    }
    const { key, object: headObj } = found;
    const totalSize = headObj.size;
    const contentType = sanitizeServedContentType(
      (headObj.httpMetadata && headObj.httpMetadata.contentType) || (episode && episode.audio_content_type),
      filename
    );

    const commonHeaders = {
      ...CORS_HEADERS,
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      ...(headObj.httpEtag ? { ETag: headObj.httpEtag } : {}),
      ...(isPrivateOrPreview ? { Vary: 'Authorization, Cookie' } : {})
    };

    if (ifNoneMatch && headObj.httpEtag && etagMatches(ifNoneMatch, headObj.httpEtag)) {
      return new Response(null, { status: 304, headers: commonHeaders });
    }

    if (isHead && !rangeHeader) {
      return new Response(null, {
        status: 200,
        headers: {
          ...commonHeaders,
          'Content-Length': String(totalSize)
        }
      });
    }

    const parsedRange = parseByteRangeHeader(rangeHeader, totalSize);
    if (!parsedRange || parsedRange.invalid || parsedRange.unsatisfied) {
      return new Response('Range Not Satisfiable', {
        status: 416,
        headers: {
          ...CORS_HEADERS,
          'Content-Range': `bytes */${totalSize}`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff'
        }
      });
    }

    if (isHead) {
      return new Response(null, {
        status: 206,
        headers: {
          ...commonHeaders,
          'Content-Range': `bytes ${parsedRange.start}-${parsedRange.end}/${totalSize}`,
          'Content-Length': String(parsedRange.length)
        }
      });
    }

    const rangedObject = await env.AUDIO_BUCKET.get(key, {
      range: { offset: parsedRange.offset, length: parsedRange.length }
    });
    if (!rangedObject) {
      return errorResponse('Audio Object Not Found', 404);
    }

    return new Response(rangedObject.body, {
      status: 206,
      headers: {
        ...commonHeaders,
        'Content-Range': `bytes ${parsedRange.start}-${parsedRange.end}/${totalSize}`,
        'Content-Length': String(parsedRange.length)
      }
    });
  }

  const found = await resolveR2Get(env.AUDIO_BUCKET, candidateKeys);
  if (!found) {
    return errorResponse('Audio Object Not Found', 404);
  }

  const fullObject = found.object;
  const contentType = sanitizeServedContentType(
    (fullObject.httpMetadata && fullObject.httpMetadata.contentType) || (episode && episode.audio_content_type),
    filename
  );

  const responseHeaders = {
    ...CORS_HEADERS,
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Cache-Control': cacheControl,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Content-Length': String(fullObject.size),
    ...(fullObject.httpEtag ? { ETag: fullObject.httpEtag } : {}),
    ...(isPrivateOrPreview ? { Vary: 'Authorization, Cookie' } : {})
  };

  if (ifNoneMatch && fullObject.httpEtag && etagMatches(ifNoneMatch, fullObject.httpEtag)) {
    if (fullObject.body && typeof fullObject.body.cancel === 'function') {
      await fullObject.body.cancel().catch(() => {});
    }
    return new Response(null, { status: 304, headers: responseHeaders });
  }

  return new Response(fullObject.body, {
    status: 200,
    headers: responseHeaders
  });
}
