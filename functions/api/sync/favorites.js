import { getUserFromRequest, getCorsHeaders, isValidExternalUrl, touchUserActivity } from '../utils.js';

export async function onRequest(context) {
  const { request, env } = context;
  const waitUntil = typeof context.waitUntil === 'function' ? context.waitUntil.bind(context) : null;
  const corsHeaders = {
    ...getCorsHeaders(request, 'GET, POST, DELETE, OPTIONS'),
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff'
  };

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
      const rows = await db.prepare(
        'SELECT episode_guid, feed_url, title, podcast_title, artwork, audio_url, duration, pub_date, created_at FROM favorites WHERE user_id = ? ORDER BY created_at DESC'
      ).bind(userId).all();

      const favorites = (rows.results || []).map(r => ({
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

      return new Response(JSON.stringify({ favorites }), { headers: corsHeaders, status: 200 });
    }

    if (request.method === 'POST') {
      const body = await request.json();
      const episodeGuid = typeof body?.episodeGuid === 'string' ? body.episodeGuid.trim() : '';

      if (!episodeGuid || episodeGuid.length > 512) {
        return new Response(JSON.stringify({ error: 'Valid episodeGuid required' }), { headers: corsHeaders, status: 400 });
      }

      if (body.isFavorite === false) {
        await db.prepare('DELETE FROM favorites WHERE user_id = ? AND episode_guid = ?').bind(userId, episodeGuid).run();
        return new Response(JSON.stringify({ success: true, removed: episodeGuid }), { headers: corsHeaders, status: 200 });
      }

      const feedUrl = typeof body.feedUrl === 'string' ? body.feedUrl.trim() : '';
      const audioUrl = typeof body.audioUrl === 'string' ? body.audioUrl.trim() : '';
      const artwork = typeof body.artwork === 'string' ? body.artwork.trim() : '';

      if (feedUrl && !isValidExternalUrl(feedUrl)) {
        return new Response(JSON.stringify({ error: 'Invalid feedUrl' }), { headers: corsHeaders, status: 400 });
      }
      if (audioUrl && !isValidExternalUrl(audioUrl)) {
        return new Response(JSON.stringify({ error: 'Invalid audioUrl' }), { headers: corsHeaders, status: 400 });
      }
      if (artwork && !isValidExternalUrl(artwork)) {
        return new Response(JSON.stringify({ error: 'Invalid artwork URL' }), { headers: corsHeaders, status: 400 });
      }

      const title = typeof body.title === 'string' ? body.title.slice(0, 500) : '';
      const podcastTitle = typeof body.podcastTitle === 'string' ? body.podcastTitle.slice(0, 300) : '';
      const duration = typeof body.duration === 'string' ? body.duration.slice(0, 64) : '';
      const pubDate = typeof body.pubDate === 'string' ? body.pubDate.slice(0, 128) : '';

      const id = 'fav_' + crypto.randomUUID();
      await db.prepare(
        `INSERT INTO favorites (id, user_id, episode_guid, feed_url, title, podcast_title, artwork, audio_url, duration, pub_date, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, unixepoch())
         ON CONFLICT(user_id, episode_guid) DO UPDATE SET
           feed_url = excluded.feed_url,
           title = excluded.title,
           podcast_title = excluded.podcast_title,
           artwork = excluded.artwork,
           audio_url = excluded.audio_url,
           duration = excluded.duration,
           pub_date = excluded.pub_date`
      ).bind(id, userId, episodeGuid, feedUrl, title, podcastTitle, artwork, audioUrl, duration, pubDate).run();

      return new Response(JSON.stringify({ success: true, episodeGuid }), { headers: corsHeaders, status: 200 });
    }

    if (request.method === 'DELETE') {
      const body = await request.json();
      const episodeGuid = typeof body?.episodeGuid === 'string' ? body.episodeGuid.trim() : '';

      if (!episodeGuid || episodeGuid.length > 512) {
        return new Response(JSON.stringify({ error: 'Valid episodeGuid required' }), { headers: corsHeaders, status: 400 });
      }

      await db.prepare('DELETE FROM favorites WHERE user_id = ? AND episode_guid = ?').bind(userId, episodeGuid).run();
      return new Response(JSON.stringify({ success: true, removed: episodeGuid }), { headers: corsHeaders, status: 200 });
    }

    return new Response(JSON.stringify({ error: 'Method not allowed' }), { headers: corsHeaders, status: 405 });
  } catch (err) {
    console.error('[sync/favorites] Internal error:', err);
    return new Response(JSON.stringify({ error: 'Internal server error' }), { headers: corsHeaders, status: 500 });
  }
}
