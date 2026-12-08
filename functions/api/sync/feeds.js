import {
  getUserFromRequest,
  isValidExternalUrl,
  getCorsHeaders,
  isListenerPro,
  touchUserActivity
} from '../utils.js';

const MAX_FEEDS_BATCH = 200;

function syncHeaders(request, methods) {
  return {
    ...getCorsHeaders(request, methods),
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff'
  };
}

export async function onRequest(context) {
  const { request, env } = context;
  const waitUntil = typeof context.waitUntil === 'function' ? context.waitUntil.bind(context) : null;
  const corsHeaders = syncHeaders(request, 'GET, POST, DELETE, OPTIONS');

  if (request.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders, status: 204 });
  }

  const db = env.DB;
  if (!db) {
    return new Response(JSON.stringify({ error: 'Service temporarily unavailable' }), { headers: corsHeaders, status: 500 });
  }

  const user = await getUserFromRequest(request, env, waitUntil);
  if (!user) {
    return new Response(JSON.stringify({ error: 'Unauthorized: Session required' }), { headers: corsHeaders, status: 401 });
  }

  const userId = user.id;
  touchUserActivity(db, user, waitUntil);

  try {
    if (request.method === 'GET') {
      const urlParams = new URL(request.url).searchParams;
      const isBundle = urlParams.get('bundle') === '1';

      if (isBundle) {
        const feedsStmt = db.prepare('SELECT feed_url, title, artwork FROM subscriptions WHERE user_id = ? ORDER BY created_at ASC').bind(userId);
        const posStmt = db.prepare('SELECT episode_guid, position_seconds, completed, last_listened_at FROM playback_state WHERE user_id = ?').bind(userId);
        const favStmt = db.prepare('SELECT episode_guid, feed_url, title, podcast_title, artwork, audio_url, duration, pub_date, created_at FROM favorites WHERE user_id = ? ORDER BY created_at DESC').bind(userId);

        let feedsRes = { results: [] };
        let posRes = { results: [] };
        let favRes = { results: [] };
        try {
          [feedsRes, posRes, favRes] = await db.batch([feedsStmt, posStmt, favStmt]);
        } catch (_) {
          feedsRes = await feedsStmt.all().catch(() => ({ results: [] }));
          posRes = await posStmt.all().catch(() => ({ results: [] }));
          favRes = await favStmt.all().catch(() => ({ results: [] }));
        }

        const positions = {};
        (posRes.results || []).forEach(r => {
          positions[r.episode_guid] = {
            position: r.position_seconds,
            completed: r.completed === 1,
            lastListenedAt: r.last_listened_at
          };
        });

        const favorites = (favRes.results || []).map(r => ({
          guid: r.episode_guid,
          feedUrl: r.feed_url,
          title: r.title,
          podcastTitle: r.podcast_title,
          artwork: r.artwork,
          audioUrl: r.audio_url,
          duration: r.duration,
          pubDate: r.pub_date,
          addedAt: r.created_at * 1000
        }));

        return new Response(
          JSON.stringify({
            authenticated: true,
            feeds: feedsRes.results || [],
            positions,
            favorites,
            userEmail: user.email,
            listener_plan: user.listener_plan || 'free',
            isListenerPro: isListenerPro(user),
            serverTime: Math.floor(Date.now() / 1000)
          }),
          { headers: corsHeaders, status: 200 }
        );
      }

      const rows = await db.prepare('SELECT feed_url, title, artwork FROM subscriptions WHERE user_id = ? ORDER BY created_at ASC').bind(userId).all();
      return new Response(JSON.stringify({
        authenticated: true,
        feeds: rows.results || [],
        userEmail: user.email,
        listener_plan: user.listener_plan || 'free',
        isListenerPro: isListenerPro(user)
      }), { headers: corsHeaders, status: 200 });
    }

    if (request.method === 'POST') {
      const body = await request.json();
      const rawItems = Array.isArray(body) ? body : (Array.isArray(body?.feeds) ? body.feeds : null);

      if (rawItems) {
        const validItems = [];
        for (const item of rawItems.slice(0, MAX_FEEDS_BATCH)) {
          const itemUrl = typeof item === 'string' ? item.trim() : (typeof item?.feedUrl === 'string' ? item.feedUrl.trim() : '');
          if (!itemUrl || !isValidExternalUrl(itemUrl)) continue;
          const rawTitle = typeof item === 'object' && item && typeof item.title === 'string' ? item.title.slice(0, 300) : '';
          const rawArt = typeof item === 'object' && item && typeof item.artwork === 'string' ? item.artwork.trim().slice(0, 1000) : '';
          const safeArt = rawArt && isValidExternalUrl(rawArt) ? rawArt : '';
          validItems.push({
            feedUrl: itemUrl,
            title: rawTitle,
            artwork: safeArt
          });
        }
        if (validItems.length === 0) {
          return new Response(JSON.stringify({ error: 'At least one valid external feedUrl required' }), { headers: corsHeaders, status: 400 });
        }
        const stmts = validItems.map((item) =>
          db.prepare(
            'INSERT INTO subscriptions (id, user_id, feed_url, title, artwork) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id, feed_url) DO UPDATE SET title=excluded.title, artwork=excluded.artwork'
          ).bind('sub_' + crypto.randomUUID(), userId, item.feedUrl, item.title, item.artwork)
        );
        await db.batch(stmts);
        return new Response(JSON.stringify({ success: true, count: validItems.length, feeds: validItems.map((i) => i.feedUrl) }), { headers: corsHeaders, status: 200 });
      }

      const feedUrl = typeof body?.feedUrl === 'string' ? body.feedUrl.trim() : '';
      const rawTitle = typeof body?.title === 'string' ? body.title.slice(0, 300) : '';
      const rawArt = typeof body?.artwork === 'string' ? body.artwork.trim().slice(0, 1000) : '';
      if (!feedUrl || !isValidExternalUrl(feedUrl)) {
        return new Response(JSON.stringify({ error: 'Valid external feedUrl required' }), { headers: corsHeaders, status: 400 });
      }
      if (rawArt && !isValidExternalUrl(rawArt)) {
        return new Response(JSON.stringify({ error: 'Valid external artwork URL required' }), { headers: corsHeaders, status: 400 });
      }

      const id = 'sub_' + crypto.randomUUID();
      await db.prepare(
        'INSERT INTO subscriptions (id, user_id, feed_url, title, artwork) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id, feed_url) DO UPDATE SET title=excluded.title, artwork=excluded.artwork'
      ).bind(id, userId, feedUrl, rawTitle, rawArt).run();

      return new Response(JSON.stringify({ success: true, feedUrl }), { headers: corsHeaders, status: 200 });
    }

    if (request.method === 'DELETE') {
      const body = await request.json();
      const feedUrl = typeof body?.feedUrl === 'string' ? body.feedUrl.trim() : '';

      if (!feedUrl) {
        return new Response(JSON.stringify({ error: 'feedUrl required' }), { headers: corsHeaders, status: 400 });
      }

      await db.prepare('DELETE FROM subscriptions WHERE user_id = ? AND feed_url = ?').bind(userId, feedUrl).run();
      return new Response(JSON.stringify({ success: true, removed: feedUrl }), { headers: corsHeaders, status: 200 });
    }

    return new Response(JSON.stringify({ error: 'Method not allowed' }), { headers: corsHeaders, status: 405 });
  } catch (err) {
    console.error('[sync/feeds] Internal error:', err);
    return new Response(JSON.stringify({ error: 'Internal server error' }), { headers: corsHeaders, status: 500 });
  }
}
