import { hashToken, isValidExternalUrl } from '../api/utils.js';

const PODCAST_NAMESPACE_UUID_BYTES = new Uint8Array([
  0xea, 0xd4, 0xc2, 0x36, 0xbf, 0x58, 0x58, 0xc6,
  0xa2, 0xc6, 0xa6, 0xb2, 0x8d, 0x12, 0x8c, 0xb6
]);

const DEFAULT_RSS_LIMIT = 500;
const MAX_RSS_LIMIT = 500;

const BASE_CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS'
};

function stripXmlControlChars(val) {
  return String(val).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
}

function escapeXml(val) {
  if (val === null || val === undefined) return '';
  return stripXmlControlChars(val)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapeCdata(val) {
  if (val === null || val === undefined) return '';
  return stripXmlControlChars(val).replace(/]]>/g, ']]]]><![CDATA[>');
}

function formatRfc2822Date(unixSeconds) {
  const ms = unixSeconds ? Number(unixSeconds) * 1000 : Date.now();
  const d = new Date(ms);
  return isNaN(d.getTime()) ? new Date().toUTCString() : d.toUTCString();
}

function formatItunesDuration(seconds) {
  const num = Number(seconds);
  const total = Number.isFinite(num) ? Math.max(0, Math.round(num)) : 0;
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export async function generatePodcastGuid(feedUrlString) {
  const normalized = String(feedUrlString || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
  const encoder = new TextEncoder();
  const nameBytes = encoder.encode(normalized);
  const combined = new Uint8Array(PODCAST_NAMESPACE_UUID_BYTES.length + nameBytes.length);
  combined.set(PODCAST_NAMESPACE_UUID_BYTES, 0);
  combined.set(nameBytes, PODCAST_NAMESPACE_UUID_BYTES.length);

  const hashBuffer = await crypto.subtle.digest('SHA-1', combined);
  const bytes = new Uint8Array(hashBuffer.slice(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;

  const hex = Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function parseTokenFromRequest(request) {
  const url = new URL(request.url);
  const queryToken = url.searchParams.get('token');
  if (queryToken && queryToken.trim()) return queryToken.trim();

  const authHeader = request.headers.get('Authorization') || '';
  if (authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  if (authHeader.startsWith('Basic ')) {
    try {
      const b64 = authHeader.slice(6).trim();
      const decoded = atob(b64);
      const colonIdx = decoded.indexOf(':');
      if (colonIdx !== -1) {
        const user = decoded.slice(0, colonIdx).trim();
        const pass = decoded.slice(colonIdx + 1).trim();
        return pass || user;
      }
      return decoded.trim();
    } catch (_) {}
  }
  return null;
}

function buildAssetUrl(baseUrl, showSlug, objectKey, feedToken = null) {
  if (!objectKey) return '';
  const raw = String(objectKey).trim();
  if (/^https?:\/\//i.test(raw)) {
    return isValidExternalUrl(raw) ? raw : '';
  }
  const showsPrefix = `shows/${showSlug}/`;
  let cleanKey = raw;
  if (cleanKey.startsWith(showsPrefix)) {
    cleanKey = cleanKey.slice(showsPrefix.length);
  } else if (cleanKey.startsWith(`${showSlug}/`)) {
    cleanKey = cleanKey.slice(showSlug.length + 1);
  } else {
    cleanKey = cleanKey.replace(/^\/+/, '');
  }
  const url = `${baseUrl}/audio/${encodeURIComponent(showSlug)}/${encodeURIComponent(cleanKey)}`;
  return feedToken ? `${url}?token=${encodeURIComponent(feedToken)}` : url;
}

function etagMatches(ifNoneMatch, etag) {
  if (!ifNoneMatch || !etag) return false;
  const trimmed = ifNoneMatch.trim();
  if (trimmed === '*') return true;
  const normalize = (v) => v.trim().replace(/^W\//i, '').replace(/^"(.*)"$/, '$1');
  const target = normalize(etag);
  return trimmed.split(',').some((part) => normalize(part) === target);
}

async function computeWeakOrStrongEtag(text) {
  const data = new TextEncoder().encode(text);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hex = Array.from(new Uint8Array(hashBuffer)).slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join('');
  return `"${hex}"`;
}

export async function buildRssXml(show, episodes, baseUrl, feedToken = null) {
  const cleanBase = String(baseUrl || 'https://anypod.org').replace(/\/+$/, '');
  const canonicalFeedUrl = `${cleanBase}/feeds/${encodeURIComponent(show.slug)}.xml`;
  const feedUrl = feedToken
    ? `${canonicalFeedUrl}?token=${encodeURIComponent(feedToken)}`
    : canonicalFeedUrl;
  const rawWebsite = show.website_url && isValidExternalUrl(show.website_url) ? show.website_url : '';
  const showLink = rawWebsite || `${cleanBase}/embed/${encodeURIComponent(show.slug)}`;
  const podcastGuid = await generatePodcastGuid(canonicalFeedUrl);
  const explicitStr = show.explicit ? 'true' : 'false';
  const language = show.language || 'en';
  const category = show.category || 'Technology';
  const author = show.author || show.title;
  const email = show.email || 'podcasts@anypod.org';
  const coverImage = show.cover_image_url
    ? (buildAssetUrl(cleanBase, show.slug, show.cover_image_url, feedToken) || `${cleanBase}/icon-512.png`)
    : `${cleanBase}/icon-512.png`;
  const isPrivate = Boolean(show.is_private);
  const blockTag = isPrivate ? '\n    <itunes:block>yes</itunes:block>' : '';

  const itemsXml = (episodes || []).map((ep) => {
    const audioUrl = buildAssetUrl(cleanBase, show.slug, ep.audio_key, feedToken);
    const parsedBytes = Number(ep.audio_byte_size);
    const byteSize = Number.isFinite(parsedBytes) ? Math.max(0, Math.floor(parsedBytes)) : 0;
    const audioType = ep.audio_content_type || 'audio/mpeg';
    const pubDate = formatRfc2822Date(ep.published_at || ep.created_at);
    const durationStr = formatItunesDuration(ep.duration_seconds);
    const epExplicit = ep.explicit ? 'true' : 'false';
    const epType = ep.episode_type || 'full';
    const epLink = `${cleanBase}/embed/${encodeURIComponent(show.slug)}/${encodeURIComponent(ep.id)}`;
    const transcriptUrl = ep.transcript_key ? buildAssetUrl(cleanBase, show.slug, ep.transcript_key, feedToken) : '';
    const chaptersUrl = ep.chapters_key ? buildAssetUrl(cleanBase, show.slug, ep.chapters_key, feedToken) : '';

    let optionalTags = '';
    const epNum = parseInt(ep.episode_number, 10);
    if (ep.episode_number !== null && ep.episode_number !== undefined && Number.isInteger(epNum) && epNum > 0) {
      optionalTags += `\n      <itunes:episode>${epNum}</itunes:episode>`;
    }
    const seasonNum = parseInt(ep.season_number, 10);
    if (ep.season_number !== null && ep.season_number !== undefined && Number.isInteger(seasonNum) && seasonNum > 0) {
      optionalTags += `\n      <itunes:season>${seasonNum}</itunes:season>`;
    }
    if (transcriptUrl) {
      optionalTags += `\n      <podcast:transcript url="${escapeXml(transcriptUrl)}" type="text/vtt" />`;
    }
    if (chaptersUrl) {
      optionalTags += `\n      <podcast:chapters url="${escapeXml(chaptersUrl)}" type="application/json+chapters" />`;
    }

    return `    <item>
      <title>${escapeXml(ep.title)}</title>
      <description>${escapeXml(ep.description || '')}</description>
      <content:encoded><![CDATA[${escapeCdata(ep.description || '')}]]></content:encoded>
      <link>${escapeXml(epLink)}</link>
      <guid isPermaLink="false">${escapeXml(ep.id)}</guid>
      <pubDate>${escapeXml(pubDate)}</pubDate>
      <enclosure url="${escapeXml(audioUrl)}" length="${byteSize}" type="${escapeXml(audioType)}" />
      <itunes:duration>${escapeXml(durationStr)}</itunes:duration>
      <itunes:explicit>${epExplicit}</itunes:explicit>
      <itunes:episodeType>${escapeXml(epType)}</itunes:episodeType>${optionalTags}
    </item>`;
  }).join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"
  xmlns:itunes="http://www.itunes.apple.com/dtds/podcast-1.0.dtd"
  xmlns:podcast="https://podcastindex.org/namespace/1.0"
  xmlns:content="http://purl.org/rss/1.0/modules/content/"
  xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>${escapeXml(show.title)}</title>
    <description>${escapeXml(show.description || '')}</description>
    <link>${escapeXml(showLink)}</link>
    <language>${escapeXml(language)}</language>
    <generator>Anypod Studio (Cloudflare Edge)</generator>
    <atom:link href="${escapeXml(feedUrl)}" rel="self" type="application/rss+xml" />
    <podcast:guid>${escapeXml(podcastGuid)}</podcast:guid>
    <podcast:medium>podcast</podcast:medium>
    <podcast:locked owner="${escapeXml(email)}">${isPrivate ? 'yes' : 'no'}</podcast:locked>${blockTag}
    <itunes:author>${escapeXml(author)}</itunes:author>
    <itunes:explicit>${explicitStr}</itunes:explicit>
    <itunes:type>episodic</itunes:type>
    <itunes:owner>
      <itunes:name>${escapeXml(author)}</itunes:name>
      <itunes:email>${escapeXml(email)}</itunes:email>
    </itunes:owner>
    <itunes:image href="${escapeXml(coverImage)}" />
    <itunes:category text="${escapeXml(category)}" />
${itemsXml}
  </channel>
</rss>`;
}

export async function onRequest(context) {
  const { request, env, params } = context;
  const method = request.method.toUpperCase();

  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: BASE_CORS_HEADERS });
  }

  if (method !== 'GET' && method !== 'HEAD') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: {
        ...BASE_CORS_HEADERS,
        Allow: 'GET, HEAD, OPTIONS',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      }
    });
  }

  const isHead = method === 'HEAD';
  const rawParam = String(params?.slug || '').trim();
  const showSlug = rawParam.replace(/\.(xml|rss)$/i, '').trim().toLowerCase();

  if (!showSlug) {
    return new Response('Not Found', {
      status: 404,
      headers: {
        ...BASE_CORS_HEADERS,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      }
    });
  }

  if (!env || !env.DB) {
    return new Response('Database unavailable', {
      status: 503,
      headers: {
        ...BASE_CORS_HEADERS,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      }
    });
  }

  const show = await env.DB.prepare(
    'SELECT id, owner_id, slug, title, description, author, email, cover_image_url, language, category, explicit, website_url, is_private, auth_type, custom_domain, created_at FROM shows WHERE slug = ?'
  ).bind(showSlug).first();

  if (!show) {
    return new Response('Feed Not Found', {
      status: 404,
      headers: {
        ...BASE_CORS_HEADERS,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      }
    });
  }

  const now = Math.floor(Date.now() / 1000);
  let feedToken = null;

  if (show.is_private) {
    feedToken = parseTokenFromRequest(request);
    if (!feedToken) {
      return new Response('Unauthorized: This podcast feed is private. A valid subscriber token is required.', {
        status: 401,
        headers: {
          ...BASE_CORS_HEADERS,
          'Content-Type': 'text/plain; charset=utf-8',
          'WWW-Authenticate': 'Basic realm="Private Podcast Feed"',
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff'
        }
      });
    }

    const tokenHash = await hashToken(feedToken);
    const validToken = await env.DB.prepare(
      'SELECT id, subscriber_label FROM show_feed_tokens WHERE show_id = ? AND token_hash = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)'
    ).bind(show.id, tokenHash, now).first();

    if (!validToken) {
      return new Response('Forbidden: Invalid or revoked subscriber token', {
        status: 403,
        headers: {
          ...BASE_CORS_HEADERS,
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff'
        }
      });
    }
  }

  const reqUrl = new URL(request.url);
  const rawLimit = parseInt(reqUrl.searchParams.get('limit') || '', 10);
  const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, MAX_RSS_LIMIT) : DEFAULT_RSS_LIMIT;
  const rawPage = parseInt(reqUrl.searchParams.get('page') || '', 10);
  const page = Number.isInteger(rawPage) && rawPage > 0 ? rawPage : 1;
  const offset = (page - 1) * limit;

  const episodesResult = await env.DB.prepare(
    `SELECT id, show_id, title, description, audio_key, audio_content_type, audio_byte_size,
            duration_seconds, episode_number, season_number, episode_type, explicit,
            transcript_key, chapters_key, waveform_peaks_json, status, scheduled_for, published_at, created_at
     FROM episodes
     WHERE show_id = ?
       AND (status = 'published' OR status IS NULL)
       AND published_at IS NOT NULL
       AND published_at <= ?
     ORDER BY published_at DESC, created_at DESC
     LIMIT ? OFFSET ?`
  ).bind(show.id, now, limit, offset).all();

  const episodes = episodesResult?.results || [];
  const baseUrl = (env && env.APP_URL) || reqUrl.origin;
  const xml = await buildRssXml(show, episodes, baseUrl, feedToken);
  const etag = await computeWeakOrStrongEtag(xml);

  const responseHeaders = {
    ...BASE_CORS_HEADERS,
    'Content-Type': 'application/rss+xml; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    ETag: etag,
    ...(show.is_private
      ? {
          'Cache-Control': 'private, no-cache, no-store, must-revalidate',
          Pragma: 'no-cache',
          Expires: '0',
          Vary: 'Authorization'
        }
      : {
          'Cache-Control': 'public, max-age=300, s-maxage=600'
        })
  };

  const ifNoneMatch = request.headers.get('if-none-match');
  if (ifNoneMatch && etagMatches(ifNoneMatch, etag)) {
    return new Response(null, { status: 304, headers: responseHeaders });
  }

  if (isHead) {
    return new Response(null, { status: 200, headers: responseHeaders });
  }

  return new Response(xml, { status: 200, headers: responseHeaders });
}
