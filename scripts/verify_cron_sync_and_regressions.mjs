import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Miniflare } from 'miniflare';

const WEB_APP_DIR = path.resolve(import.meta.dirname, '..');

function buildEntry() {
  return `
    import { onRequest as cleanup } from './functions/api/cron/cleanup.js';
    import { onRequest as syncFeeds } from './functions/api/sync/feeds.js';
    import { onRequest as syncPosition } from './functions/api/sync/position.js';
    import { onRequest as syncFavorites } from './functions/api/sync/favorites.js';

    export default {
      async fetch(request, env, ctx) {
        const url = new URL(request.url);
        const testEnv = url.searchParams.get('no_cron_secret') === '1'
          ? { ...env, CRON_SECRET: undefined }
          : env;
        const context = { request, env: testEnv, waitUntil: ctx.waitUntil.bind(ctx) };
        if (url.pathname === '/api/cron/cleanup') return cleanup(context);
        if (url.pathname === '/api/sync/feeds') return syncFeeds(context);
        if (url.pathname === '/api/sync/position') return syncPosition(context);
        if (url.pathname === '/api/sync/favorites') return syncFavorites(context);
        return new Response('Not found', { status: 404 });
      }
    };
  `;
}

async function main() {
  const moduleFiles = [
    'functions/api/utils.js',
    'functions/api/cron/cleanup.js',
    'functions/api/sync/feeds.js',
    'functions/api/sync/position.js',
    'functions/api/sync/favorites.js'
  ];
  const modulesMap = {
    'entry.mjs': { type: 'esm', contents: buildEntry() }
  };
  for (const rel of moduleFiles) {
    modulesMap[rel] = {
      type: 'esm',
      contents: fs.readFileSync(path.join(WEB_APP_DIR, rel), 'utf8')
    };
  }

  let resendMode = 'ok';
  const mf = new Miniflare({
    enableDevRegistry: false,
    workers: [
      {
        config: {
          name: 'cron-sync-test',
          compatibilityDate: '2026-09-01',
          compatibilityFlags: ['nodejs_compat'],
          manifest: {
            mainModule: 'entry.mjs',
            modulesRoot: WEB_APP_DIR,
            modules: modulesMap
          },
          env: {
            DB: { type: 'd1', id: 'test-cron-sync-db' },
            APP_URL: { type: 'text', value: 'https://anypod.org' },
            FROM_EMAIL: { type: 'text', value: 'Anypod <login@anypod.org>' },
            RESEND_API_KEY: { type: 'text', value: 're_test_cron' },
            CRON_SECRET: { type: 'text', value: 'super-cron-secret-xyz' }
          }
        },
        dev: {
          rootPath: WEB_APP_DIR,
          outboundService: {
            type: 'fetcher',
            async handler(request) {
              const u = new URL(request.url);
              if (u.hostname === 'api.resend.com') {
                if (resendMode === '429') return new Response('rate limit', { status: 429 });
                if (resendMode === '500') return new Response('server err', { status: 500 });
                return Response.json({ id: 'email_ok' }, { status: 200 });
              }
              return new Response('Not found', { status: 404 });
            }
          }
        }
      }
    ]
  });

  try {
    const db = await mf.getD1Database('DB');
    const schemaSql = fs.readFileSync(path.join(WEB_APP_DIR, 'schema.sql'), 'utf8');
    const mig0005 = fs.readFileSync(path.join(WEB_APP_DIR, 'migrations/0005_listener_plans.sql'), 'utf8');
    const mig0007 = fs.readFileSync(path.join(WEB_APP_DIR, 'migrations/0007_api_request_logs.sql'), 'utf8');
    const mig0008 = fs.readFileSync(path.join(WEB_APP_DIR, 'migrations/0008_auth_indexes_and_rate_limits.sql'), 'utf8');
    const mig0009 = fs.readFileSync(path.join(WEB_APP_DIR, 'migrations/0009_sync_indexes_and_cleanup_columns.sql'), 'utf8');
    for (const stmt of `${schemaSql}\n${mig0005}\n${mig0007}\n${mig0008}\n${mig0009}`.split(';')) {
      const s = stmt.trim();
      if (!s) continue;
      try { await db.prepare(s).run(); } catch (_) {}
    }

    // 1. cleanup.js auth & method guards
    const noSecret = await mf.dispatchFetch('https://anypod.org/api/cron/cleanup?no_cron_secret=1');
    assert.equal(noSecret.status, 503);
    assert.equal(noSecret.headers.get('cache-control'), 'private, no-store');

    const badSecret = await mf.dispatchFetch('https://anypod.org/api/cron/cleanup', {
      headers: { 'X-Cron-Secret': 'wrong' }
    });
    assert.equal(badSecret.status, 401);

    const getMutate = await mf.dispatchFetch('https://anypod.org/api/cron/cleanup?run=true', {
      method: 'GET',
      headers: { 'X-Cron-Secret': 'super-cron-secret-xyz' }
    });
    assert.equal(getMutate.status, 405);

    // 2. cleanup.js state machine: unwarned 90d, warned 90d, active Pro exempt, Resend 429/500, idempotency
    const now = Math.floor(Date.now() / 1000);
    const oldTs = now - 95 * 86400;
    await db.prepare("INSERT INTO users (id, email, created_at, last_active_at) VALUES ('u_unwarned', 'unwarned@example.org', ?, ?)").bind(oldTs, oldTs).run();
    await db.prepare("INSERT INTO users (id, email, created_at, last_active_at, warned_30d_at, warned_50d_at) VALUES ('u_warned', 'warned@example.org', ?, ?, ?, ?)").bind(oldTs, oldTs, now - 30 * 86400, now - 10 * 86400).run();
    await db.prepare("INSERT INTO favorites (id, user_id, episode_guid, title, created_at) VALUES ('f_warned', 'u_warned', 'g1', 'T1', ?)").bind(oldTs).run();
    await db.prepare("INSERT INTO users (id, email, created_at, last_active_at, listener_plan) VALUES ('u_pro_old', 'proold@example.org', ?, ?, 'pro')").bind(oldTs, oldTs).run();

    // Resend 429 must NOT advance warned_30d_at
    resendMode = '429';
    const run429 = await mf.dispatchFetch('https://anypod.org/api/cron/cleanup?run=true', {
      method: 'POST',
      headers: { 'X-Cron-Secret': 'super-cron-secret-xyz' }
    });
    assert.equal(run429.status, 200);
    const j429 = await run429.json();
    assert.equal(j429.results.deletedCount, 1);
    assert.equal(j429.results.warned60dCount, 0);
    assert.equal(j429.results.exemptPaidCount, 1);
    assert.equal(await db.prepare("SELECT warned_30d_at FROM users WHERE id = 'u_unwarned'").first('warned_30d_at'), null);
    assert.equal(await db.prepare("SELECT COUNT(*) as c FROM favorites WHERE user_id = 'u_warned'").first('c'), 0);
    assert.equal(await db.prepare("SELECT COUNT(*) as c FROM users WHERE id = 'u_pro_old'").first('c'), 1);

    // Resend OK warns u_unwarned without leaking verifyUrl, and second run is idempotent
    resendMode = 'ok';
    const runOk1 = await mf.dispatchFetch('https://anypod.org/api/cron/cleanup?run=true', {
      method: 'POST',
      headers: { 'X-Cron-Secret': 'super-cron-secret-xyz' }
    });
    const textOk1 = await runOk1.text();
    assert.ok(!textOk1.includes('verifyUrl') && !textOk1.includes('/auth/verify/?token='), 'Must never leak verifyUrl');
    const jOk1 = JSON.parse(textOk1);
    assert.equal(jOk1.results.warned60dCount, 1);

    const runOk2 = await mf.dispatchFetch('https://anypod.org/api/cron/cleanup?run=true', {
      method: 'POST',
      headers: { 'X-Cron-Secret': 'super-cron-secret-xyz' }
    });
    const jOk2 = await runOk2.json();
    assert.equal(jOk2.results.deletedCount, 0);
    assert.equal(jOk2.results.warned60dCount, 0);
    assert.equal(jOk2.results.warned80dCount, 0);
    console.log('PASS [Cron]: cleanup.js auth, 4B/5A retention, Resend 429 guard, no token leak, idempotency');

    // 3. Sync endpoints: 6B cookie + no sessionToken reflection, validation, >= since, no-store
    const rawSess = 'sync-test-sess-token';
    const hashBuf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(rawSess));
    const sessHash = Array.from(new Uint8Array(hashBuf)).map(b => b.toString(16).padStart(2, '0')).join('');
    await db.prepare('INSERT INTO user_sessions (session_hash, user_id, expires_at) VALUES (?, ?, ?)').bind(sessHash, 'u_pro_old', now + 3600).run();

    const feedsGet = await mf.dispatchFetch('https://anypod.org/api/sync/feeds?bundle=1', {
      headers: { Cookie: `anypod_session=${rawSess}` }
    });
    assert.equal(feedsGet.status, 200);
    assert.equal(feedsGet.headers.get('cache-control'), 'private, no-store');
    const feedsJson = await feedsGet.json();
    assert.equal(feedsJson.authenticated, true);
    assert.equal(feedsJson.sessionToken, undefined, 'Must not reflect sessionToken in JSON');

    const badPos = await mf.dispatchFetch('https://anypod.org/api/sync/position', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `podcast_session=${rawSess}` },
      body: JSON.stringify({ episodeGuid: 'g1', positionSeconds: -1 })
    });
    assert.equal(badPos.status, 400);
    assert.equal(badPos.headers.get('cache-control'), 'private, no-store');

    const okPos = await mf.dispatchFetch('https://anypod.org/api/sync/position', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `anypod_session=${rawSess}` },
      body: JSON.stringify({ episodeGuid: 'g1', positionSeconds: 42 })
    });
    assert.equal(okPos.status, 200);
    const savedAt = await db.prepare("SELECT last_listened_at FROM playback_state WHERE user_id = 'u_pro_old' AND episode_guid = 'g1'").first('last_listened_at');
    const sinceRes = await mf.dispatchFetch(`https://anypod.org/api/sync/position?since=${savedAt}`, {
      headers: { Cookie: `anypod_session=${rawSess}` }
    });
    const sinceJson = await sinceRes.json();
    assert.ok(sinceJson.positions.g1, 'Same-second ?since= update must be returned (>=)');

    const badFav = await mf.dispatchFetch('https://anypod.org/api/sync/favorites', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `anypod_session=${rawSess}` },
      body: JSON.stringify({ episodeGuid: 'g1', audioUrl: 'javascript:alert(1)' })
    });
    assert.equal(badFav.status, 400);
    assert.equal(badFav.headers.get('cache-control'), 'private, no-store');
    console.log('PASS [Sync]: anypod_session + podcast_session, zero token reflection, position/favorites validation');

    // 4. EXPLAIN QUERY PLAN checks
    const plans = [
      ['DELETE FROM api_request_logs WHERE created_at < ?', [now]],
      ['SELECT episode_guid, position_seconds, completed, last_listened_at FROM playback_state WHERE user_id = ? AND last_listened_at >= ?', ['u_pro_old', now]],
      ['SELECT episode_guid, feed_url, title, podcast_title, artwork, audio_url, duration, pub_date, created_at FROM favorites WHERE user_id = ? ORDER BY created_at DESC', ['u_pro_old']]
    ];
    for (const [sql, params] of plans) {
      const p = await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...params).all();
      const details = p.results.map(r => r.detail).join(' | ');
      assert.ok(!/\bSCAN\b/i.test(details), `Full table SCAN detected for "${sql}": ${details}`);
    }
    console.log('PASS [D1 Plans]: Zero full-table SCANs on api_request_logs, playback_state, and favorites');

    // 5. Frontend source & regression checks
    const allSrc = [
      'functions/api/utils.js',
      'functions/api/cron/cleanup.js',
      'public/app/02-auth-and-sync.js',
      'public/app/06-audio-player.js',
      'public/app/08-waveform-and-ai.js',
      'public/app/04-feeds-and-discover.js'
    ].map(rel => fs.readFileSync(path.join(WEB_APP_DIR, rel), 'utf8')).join('\n');
    assert.ok(!/steffenklaue|steffen\.klaue|ue-germany\.de/i.test(allSrc), 'No personal emails or ue-germany.de in source');

    const playerSrc = fs.readFileSync(path.join(WEB_APP_DIR, 'public/app/06-audio-player.js'), 'utf8');
    assert.ok(playerSrc.includes("newAudio.id = 'audio-engine'"), 'resetAudioElement must use audio-engine');

    const aiSrc = fs.readFileSync(path.join(WEB_APP_DIR, 'public/app/08-waveform-and-ai.js'), 'utf8');
    assert.ok(aiSrc.includes('const capturedGuid = guidForSession'), 'liveTranscription must capture capturedGuid');

    const authJsSrc = fs.readFileSync(path.join(WEB_APP_DIR, 'public/app/02-auth-and-sync.js'), 'utf8');
    assert.ok(authJsSrc.includes("urlParams.delete('session')"), 'checkUrlSessionParam must delete only session param');

    const discJsSrc = fs.readFileSync(path.join(WEB_APP_DIR, 'public/app/04-feeds-and-discover.js'), 'utf8');
    assert.ok(discJsSrc.includes('new Set(Object.values(DISCOVER_AI_TOPICS))'), 'analyzeTasteProfile must deduplicate DISCOVER_AI_TOPICS');
    console.log('PASS [Frontend]: Zero personal emails, resetAudioElement, liveTranscription, checkUrlSessionParam, analyzeTasteProfile');
  } finally {
    await mf.dispose();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
