import { getUserFromRequest, getCorsHeaders, touchUserActivity } from '../utils.js';

function isValidPosition(val) {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0;
}

export async function onRequest(context) {
  const { request, env } = context;
  const waitUntil = typeof context.waitUntil === 'function' ? context.waitUntil.bind(context) : null;
  const corsHeaders = {
    ...getCorsHeaders(request, 'GET, POST, OPTIONS'),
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
      const url = new URL(request.url);
      const sinceParam = url.searchParams.get('since');
      const since = sinceParam ? parseInt(sinceParam, 10) : 0;

      let stmt;
      if (Number.isFinite(since) && since > 0) {
        stmt = db.prepare(
          'SELECT episode_guid, position_seconds, completed, last_listened_at FROM playback_state WHERE user_id = ? AND last_listened_at >= ?'
        ).bind(userId, since);
      } else {
        stmt = db.prepare(
          'SELECT episode_guid, position_seconds, completed, last_listened_at FROM playback_state WHERE user_id = ?'
        ).bind(userId);
      }

      const rows = await stmt.all();

      const positions = {};
      (rows.results || []).forEach(r => {
        positions[r.episode_guid] = {
          position: r.position_seconds,
          completed: r.completed === 1,
          lastListenedAt: r.last_listened_at
        };
      });

      const serverTime = Math.floor(Date.now() / 1000);
      return new Response(JSON.stringify({ positions, serverTime }), { headers: corsHeaders, status: 200 });
    }

    if (request.method === 'POST') {
      const body = await request.json();

      if (Array.isArray(body.updates) && body.updates.length > 0) {
        const stmts = [];
        for (const item of body.updates.slice(0, 100)) {
          if (!item || typeof item.episodeGuid !== 'string') continue;
          const guid = item.episodeGuid.trim();
          if (!guid || guid.length > 512) continue;
          const posSec = item.positionSeconds === undefined ? 0 : item.positionSeconds;
          if (!isValidPosition(posSec)) {
            return new Response(JSON.stringify({ error: 'Invalid positionSeconds value' }), { headers: corsHeaders, status: 400 });
          }
          const id = 'pos_' + crypto.randomUUID();
          const isCompleted = item.completed ? 1 : 0;
          stmts.push(
            db.prepare(
              `INSERT INTO playback_state (id, user_id, episode_guid, position_seconds, completed, last_listened_at)
               VALUES (?, ?, ?, ?, ?, unixepoch())
               ON CONFLICT(user_id, episode_guid) DO UPDATE SET
                 position_seconds = excluded.position_seconds,
                 completed = excluded.completed,
                 last_listened_at = unixepoch()`
            ).bind(id, userId, guid, posSec, isCompleted)
          );
        }
        if (stmts.length > 0) {
          await db.batch(stmts);
        }
        return new Response(JSON.stringify({ success: true, batched: stmts.length }), { headers: corsHeaders, status: 200 });
      }

      const episodeGuid = typeof body?.episodeGuid === 'string' ? body.episodeGuid.trim() : '';
      const completed = body?.completed;
      const positionSeconds = body?.positionSeconds === undefined ? 0 : body.positionSeconds;

      if (!episodeGuid || episodeGuid.length > 512) {
        return new Response(JSON.stringify({ error: 'Valid episodeGuid required' }), { headers: corsHeaders, status: 400 });
      }
      if (!isValidPosition(positionSeconds)) {
        return new Response(JSON.stringify({ error: 'Invalid positionSeconds value' }), { headers: corsHeaders, status: 400 });
      }

      const id = 'pos_' + crypto.randomUUID();
      const isCompleted = completed ? 1 : 0;

      await db.prepare(
        `INSERT INTO playback_state (id, user_id, episode_guid, position_seconds, completed, last_listened_at)
         VALUES (?, ?, ?, ?, ?, unixepoch())
         ON CONFLICT(user_id, episode_guid) DO UPDATE SET
           position_seconds = excluded.position_seconds,
           completed = excluded.completed,
           last_listened_at = unixepoch()`
      ).bind(id, userId, episodeGuid, positionSeconds, isCompleted).run();

      return new Response(JSON.stringify({ success: true, episodeGuid, positionSeconds }), { headers: corsHeaders, status: 200 });
    }

    return new Response(JSON.stringify({ error: 'Method not allowed' }), { headers: corsHeaders, status: 405 });
  } catch (err) {
    console.error('[sync/position] Internal error:', err);
    return new Response(JSON.stringify({ error: 'Internal server error' }), { headers: corsHeaders, status: 500 });
  }
}
