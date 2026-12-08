const CATALOG_KEYS = [
  'catalogs/index.json',
  'catalogs/audiobooks.json',
  'catalogs/science.json',
  'catalogs/democracy.json',
  'catalogs/history.json',
  'catalogs/entertainment.json',
  'catalogs/sports.json',
  'catalogs/technology.json',
  'catalogs/social.json',
  'catalogs/lang/ca.json',
  'catalogs/lang/da.json',
  'catalogs/lang/de.json',
  'catalogs/lang/es.json',
  'catalogs/lang/fi.json',
  'catalogs/lang/fr.json',
  'catalogs/lang/it.json',
  'catalogs/lang/nl.json',
  'catalogs/lang/no.json',
  'catalogs/lang/pl.json',
  'catalogs/lang/pt.json',
  'catalogs/lang/sv.json',
  'catalogs/lang/uk.json'
];

const PUBLISH_CACHE_CONTROL = 'public, max-age=600, stale-while-revalidate=3600';

function isValidExternalHttpsUrl(urlString) {
  try {
    const parsed = new URL(urlString);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.lan')) {
      return false;
    }
    if (/^0x[0-9a-f]+$/i.test(host) || /^\d+$/.test(host)) return false;
    return true;
  } catch (_) {
    return false;
  }
}

async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function putIfChanged(bucket, key, payloadText) {
  const sha256 = await sha256Hex(payloadText);
  const existing = await bucket.head(key);
  if (existing && existing.customMetadata && existing.customMetadata.sha256 === sha256) {
    return { key, status: 'unchanged', sha256 };
  }
  await bucket.put(key, payloadText, {
    httpMetadata: {
      contentType: 'application/json; charset=utf-8',
      cacheControl: PUBLISH_CACHE_CONTROL
    },
    customMetadata: {
      sha256
    }
  });
  return { key, status: 'updated', sha256 };
}

async function buildTrendingPayload(db) {
  if (!db) return JSON.stringify({ shows: [] });
  const { results } = await db.prepare(`
    SELECT
      feed_url AS feedUrl,
      MAX(title) AS title,
      MAX(artwork) AS artworkUrl
    FROM subscriptions
    WHERE feed_url LIKE 'https://%'
      AND LOWER(feed_url) NOT LIKE 'https://localhost%'
      AND LOWER(feed_url) NOT LIKE 'https://127.0.0.1%'
      AND LOWER(feed_url) NOT LIKE 'https://0.0.0.0%'
      AND LOWER(feed_url) NOT LIKE '%.local%'
      AND LOWER(feed_url) NOT LIKE '%.test%'
      AND LOWER(feed_url) NOT LIKE '%example.com%'
    GROUP BY feed_url
    ORDER BY COUNT(DISTINCT user_id) DESC, MAX(created_at) DESC
    LIMIT 20
  `).all();

  const shows = (results || [])
    .filter((row) => row && row.feedUrl && isValidExternalHttpsUrl(row.feedUrl))
    .map((row) => ({
      feedUrl: row.feedUrl,
      title: row.title || '',
      artworkUrl: row.artworkUrl || ''
    }));

  return JSON.stringify({ shows });
}

async function publishSnapshots(env) {
  if (!env || !env.PUBLIC_CDN) return { error: 'PUBLIC_CDN binding missing' };
  const summary = [];

  try {
    const trendingJson = await buildTrendingPayload(env.DB);
    summary.push(await putIfChanged(env.PUBLIC_CDN, 'trending.json', trendingJson));
  } catch (err) {
    summary.push({ key: 'trending.json', status: 'error', error: err?.message || 'failed' });
  }

  const origin = String(env.CATALOG_ORIGIN || 'https://anypod.org').replace(/\/+$/, '');
  for (const key of CATALOG_KEYS) {
    try {
      const res = await fetch(`${origin}/${key}`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(8000)
      });
      if (!res.ok) {
        summary.push({ key, status: 'skipped', httpStatus: res.status });
        continue;
      }
      const text = await res.text();
      JSON.parse(text);
      summary.push(await putIfChanged(env.PUBLIC_CDN, key, text));
    } catch (err) {
      summary.push({ key, status: 'error', error: err?.message || 'failed' });
    }
  }

  return summary;
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(publishSnapshots(env));
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/health') {
      return new Response(JSON.stringify({ ok: true }), {
        headers: { 'Content-Type': 'application/json; charset=utf-8' }
      });
    }
    return new Response('Not Found', { status: 404 });
  }
};
