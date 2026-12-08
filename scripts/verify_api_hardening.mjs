import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Miniflare } from 'miniflare';

const WEB_APP_DIR = path.resolve(import.meta.dirname, '..');

function buildRouterModule() {
  return `
    import { onRequest as middleware } from './functions/_middleware.js';
    import { onRequest as audioProxy } from './functions/api/audio-proxy.js';
    import { onRequest as feed } from './functions/api/feed.js';
    import { onRequest as feedsBatch } from './functions/api/feeds-batch.js';
    import { onRequest as chaptersProxy } from './functions/api/chapters-proxy.js';
    import { onRequest as trending } from './functions/api/trending.js';
    import { onRequestGet as searchDirGet, onRequestOptions as searchDirOptions } from './functions/api/search-directory.js';
    import { onRequestGet as searchYtGet, onRequestOptions as searchYtOptions } from './functions/api/search-youtube.js';
    import { onRequest as transcribe } from './functions/api/transcribe.js';
    import { isValidExternalUrl, safeExternalFetch } from './functions/api/utils.js';

    export default {
      async fetch(request, env, ctx) {
        const url = new URL(request.url);
        if (url.pathname === '/__test/ssrf') {
          const target = url.searchParams.get('target') || '';
          const mode = url.searchParams.get('mode') || 'validate';
          if (mode === 'validate') {
            return Response.json({ valid: isValidExternalUrl(target) });
          }
          try {
            const res = await safeExternalFetch(target, {
              headers: {
                'Authorization': 'Bearer secret-token',
                'Cookie': 'podcast_session=secret',
                'X-Session-Token': 'secret-session'
              }
            });
            const body = await res.json().catch(() => ({}));
            return Response.json({ ok: true, status: res.status, body });
          } catch (err) {
            return Response.json({ ok: false, error: err.message }, { status: 400 });
          }
        }
        if (url.pathname === '/__test/explain') {
          const plan = await env.DB.prepare('EXPLAIN QUERY PLAN DELETE FROM api_request_logs WHERE created_at < ?').bind(1000).all();
          return Response.json({ plan: plan.results });
        }
        const fakeAssets = {
          fetch: async () => new Response('asset-ok', { status: 200 })
        };
        const fakeAi = {
          run: async () => ({ text: 'hello', segments: [] })
        };
        const testEnv = { ...env, AI: env.AI || fakeAi, ASSETS: fakeAssets };
        const next = async () => {
          if (url.pathname === '/api/audio-proxy') return audioProxy({ request, env: testEnv, waitUntil: ctx.waitUntil.bind(ctx) });
          if (url.pathname === '/api/feed') return feed({ request, env: testEnv, waitUntil: ctx.waitUntil.bind(ctx) });
          if (url.pathname === '/api/feeds-batch') return feedsBatch({ request, env: testEnv, waitUntil: ctx.waitUntil.bind(ctx) });
          if (url.pathname === '/api/chapters-proxy') return chaptersProxy({ request, env: testEnv, waitUntil: ctx.waitUntil.bind(ctx) });
          if (url.pathname === '/api/trending') return trending({ request, env: testEnv, waitUntil: ctx.waitUntil.bind(ctx) });
          if (url.pathname === '/api/search-directory') {
            return request.method === 'OPTIONS'
              ? searchDirOptions({ request, env: testEnv })
              : searchDirGet({ request, env: testEnv, waitUntil: ctx.waitUntil.bind(ctx) });
          }
          if (url.pathname === '/api/search-youtube') {
            return request.method === 'OPTIONS'
              ? searchYtOptions({ request, env: testEnv })
              : searchYtGet({ request, env: testEnv, waitUntil: ctx.waitUntil.bind(ctx) });
          }
          if (url.pathname === '/api/transcribe') return transcribe({ request, env: testEnv, waitUntil: ctx.waitUntil.bind(ctx) });
          return new Response('Not found', { status: 404 });
        };
        return middleware({
          request,
          env: testEnv,
          waitUntil: ctx.waitUntil.bind(ctx),
          next
        });
      }
    };
  `;
}

function makeLargeStream(bytesTotal) {
  const chunk = new Uint8Array(65536).fill(65);
  let sent = 0;
  return new ReadableStream({
    pull(controller) {
      if (sent >= bytesTotal) {
        controller.close();
        return;
      }
      const remaining = bytesTotal - sent;
      controller.enqueue(remaining >= chunk.byteLength ? chunk : chunk.subarray(0, remaining));
      sent += chunk.byteLength;
    }
  });
}

async function main() {
  const moduleFiles = [
    'functions/_middleware.js',
    'functions/api/utils.js',
    'functions/api/audio-proxy.js',
    'functions/api/feed.js',
    'functions/api/feeds-batch.js',
    'functions/api/chapters-proxy.js',
    'functions/api/trending.js',
    'functions/api/search-directory.js',
    'functions/api/search-youtube.js',
    'functions/api/transcribe.js'
  ];
  const studioCoreDir = path.join(WEB_APP_DIR, 'workers/studio-core');
  for (const f of fs.readdirSync(studioCoreDir)) {
    if (f.endsWith('.js')) moduleFiles.push(`workers/studio-core/${f}`);
  }
  const modulesMap = {
    'entry.mjs': { type: 'esm', contents: buildRouterModule() }
  };
  for (const rel of moduleFiles) {
    modulesMap[rel] = {
      type: 'esm',
      contents: fs.readFileSync(path.join(WEB_APP_DIR, rel), 'utf8')
    };
  }

  const mf = new Miniflare({
    enableDevRegistry: false,
    workers: [
      {
        config: {
          name: 'api-hardening-test',
          compatibilityDate: '2026-09-01',
          compatibilityFlags: ['nodejs_compat'],
          manifest: {
            mainModule: 'entry.mjs',
            modulesRoot: WEB_APP_DIR,
            modules: modulesMap
          },
          env: {
            DB: { type: 'd1', id: 'test-db' }
          }
        },
        dev: {
          rootPath: WEB_APP_DIR,
          outboundService: {
            type: 'fetcher',
            handler(request) {
      const u = new URL(request.url);
      if (u.hostname === 'mock-html.example') {
        return new Response('<html><script>alert(1)</script></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' }
        });
      }
      if (u.hostname === 'mock-svg.example') {
        return new Response('<svg onload="alert(1)"></svg>', {
          status: 200,
          headers: { 'Content-Type': 'image/svg+xml' }
        });
      }
      if (u.hostname === 'mock-redirect-loopback.example') {
        return new Response(null, {
          status: 302,
          headers: { Location: 'http://127.0.0.1/secret' }
        });
      }
      if (u.hostname === 'mock-redirect-origin-a.example') {
        return new Response(null, {
          status: 302,
          headers: { Location: 'https://mock-redirect-origin-b.example/check-headers' }
        });
      }
      if (u.hostname === 'mock-redirect-origin-b.example') {
        return Response.json({
          auth: request.headers.get('authorization'),
          cookie: request.headers.get('cookie'),
          session: request.headers.get('x-session-token')
        });
      }
      if (u.hostname === 'mock-5mb.example') {
        return new Response(makeLargeStream(5 * 1024 * 1024), {
          status: 200,
          headers: { 'Content-Type': 'application/xml' }
        });
      }
      if (u.hostname === 'mock-2mb.example') {
        return new Response(makeLargeStream(2 * 1024 * 1024), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      if (u.hostname === 'mock-blocked-feed.example') {
        return new Response(
          '<?xml version="1.0"?><rss><channel><title>Private</title><itunes:block>yes</itunes:block><item><title>Ep1</title></item></channel></rss>',
          { status: 200, headers: { 'Content-Type': 'application/xml' } }
        );
      }
      if (u.hostname === 'mock-error.example') {
        return new Response('Upstream error', { status: 502 });
      }
      return new Response('ok', { status: 200 });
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
    for (const stmt of `${schemaSql}\n${mig0005}\n${mig0007}`.split(';')) {
      const s = stmt.trim();
      if (!s) continue;
      try { await db.prepare(s).run(); } catch (_) {}
    }

    // 1. Upstream text/html and image/svg+xml via /api/audio-proxy and /api/feed?raw=1
    for (const host of ['mock-html.example', 'mock-svg.example']) {
      const audioRes = await mf.dispatchFetch(`https://anypod.org/api/audio-proxy?url=${encodeURIComponent(`https://${host}/file`)}`);
      assert.equal(audioRes.status, 415, `audio-proxy must reject ${host} with 415`);
      assert.equal(audioRes.headers.get('cache-control'), 'no-store');
      assert.equal(audioRes.headers.get('x-content-type-options'), 'nosniff');

      const feedRawRes = await mf.dispatchFetch(`https://anypod.org/api/feed?raw=1&url=${encodeURIComponent(`https://${host}/feed.xml`)}`);
      assert.equal(feedRawRes.status, 200);
      assert.equal(feedRawRes.headers.get('content-type'), 'application/xml; charset=utf-8');
      assert.equal(feedRawRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(feedRawRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    }
    console.log('PASS [1]: XSS MIME blocking on audio-proxy and feed?raw=1');

    // 2. Open redirects on dj/sets/studio subdomains
    for (const reqUrl of [
      'https://dj.anypod.org//evil.com',
      'https://sets.anypod.org/\\evil.com',
      'https://studio.anypod.org///evil.com'
    ]) {
      const r = await mf.dispatchFetch(reqUrl, { redirect: 'manual' });
      assert.equal(r.status, 301);
      const loc = r.headers.get('location') || '';
      assert.ok(loc.startsWith('https://anypod.org/'), `Expected https://anypod.org/ redirect, got ${loc}`);
      assert.equal(new URL(loc).origin, 'https://anypod.org');
    }
    console.log('PASS [2]: Subdomain open-redirect protection');

    // 3. SSRF blocking and cross-origin redirect header stripping
    for (const badUrl of [
      'http://localhost./',
      'http://metadata.google.internal./',
      'http://[64:ff9b::127.0.0.1]/',
      'http://[::ffff:7f00:1]/'
    ]) {
      const r = await mf.dispatchFetch(`https://anypod.org/__test/ssrf?mode=validate&target=${encodeURIComponent(badUrl)}`);
      const j = await r.json();
      assert.equal(j.valid, false, `isValidExternalUrl must reject ${badUrl}`);
    }
    const redirLoop = await mf.dispatchFetch(`https://anypod.org/__test/ssrf?mode=fetch&target=${encodeURIComponent('https://mock-redirect-loopback.example/a')}`);
    assert.equal(redirLoop.status, 400);

    const redirCross = await mf.dispatchFetch(`https://anypod.org/__test/ssrf?mode=fetch&target=${encodeURIComponent('https://mock-redirect-origin-a.example/a')}`);
    const redirCrossJson = await redirCross.json();
    assert.equal(redirCrossJson.ok, true);
    assert.equal(redirCrossJson.body.auth, null);
    assert.equal(redirCrossJson.body.cookie, null);
    assert.equal(redirCrossJson.body.session, null);
    console.log('PASS [3]: SSRF IPv6/trailing-dot blocking & cross-origin header stripping');

    // 4. Streaming byte limits (413/400)
    const feedOver = await mf.dispatchFetch(`https://anypod.org/api/feed?raw=1&url=${encodeURIComponent('https://mock-5mb.example/rss.xml')}`);
    assert.equal(feedOver.status, 413);
    assert.equal(feedOver.headers.get('cache-control'), 'no-store');

    const batchOver = await mf.dispatchFetch('https://anypod.org/api/feeds-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls: ['https://mock-5mb.example/rss.xml'] })
    });
    assert.equal(batchOver.status, 200);
    const batchJson = await batchOver.json();
    assert.equal(batchJson.results[0].status, 413);

    const chapOver = await mf.dispatchFetch(`https://anypod.org/api/chapters-proxy?url=${encodeURIComponent('https://mock-2mb.example/chap.json')}`);
    assert.equal(chapOver.status, 413);
    assert.equal(chapOver.headers.get('cache-control'), 'no-store');

    const rangeOver = await mf.dispatchFetch(`https://anypod.org/api/audio-proxy?url=${encodeURIComponent('https://mock-5mb.example/a.mp3')}&ranges=0-5000000`);
    assert.equal(rangeOver.status, 400);
    assert.equal(rangeOver.headers.get('cache-control'), 'no-store');

    const transcribeOver = await mf.dispatchFetch('https://anypod.org/api/transcribe', {
      method: 'POST',
      body: new Uint8Array(2 * 1024 * 1024 + 10)
    });
    assert.equal(transcribeOver.status, 401);
    assert.equal(transcribeOver.headers.get('cache-control'), 'no-store');

    // Also verify 413 with a Pro session on transcribe
    await db.prepare("INSERT INTO users (id, email, listener_plan) VALUES ('u_pro', 'pro@example.org', 'pro')").run();
    const rawToken = 'test-pro-token';
    const hashBuf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(rawToken));
    const tokenHash = Array.from(new Uint8Array(hashBuf)).map(b => b.toString(16).padStart(2, '0')).join('');
    await db.prepare('INSERT INTO user_sessions (session_hash, user_id, expires_at) VALUES (?, ?, ?)').bind(tokenHash, 'u_pro', Math.floor(Date.now() / 1000) + 3600).run();

    const transcribeProOver = await mf.dispatchFetch('https://anypod.org/api/transcribe', {
      method: 'POST',
      headers: { 'X-Session-Token': rawToken },
      body: new Uint8Array(2 * 1024 * 1024 + 10)
    });
    assert.equal(transcribeProOver.status, 413);
    assert.equal(transcribeProOver.headers.get('cache-control'), 'no-store');
    console.log('PASS [4]: Streaming byte limits & auth gating');

    // 5. POST /api/feed YouTube paywall, OPTIONS 204, zero personal emails
    const ytPost = await mf.dispatchFetch('https://anypod.org/api/feed', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls: ['https://www.youtube.com/playlist?list=PL1234567890'] })
    });
    assert.equal(ytPost.status, 403);
    assert.equal(ytPost.headers.get('cache-control'), 'no-store');

    const optYt = await mf.dispatchFetch('https://anypod.org/api/search-youtube', { method: 'OPTIONS' });
    assert.equal(optYt.status, 204);
    const optDir = await mf.dispatchFetch('https://anypod.org/api/search-directory', { method: 'OPTIONS' });
    assert.equal(optDir.status, 204);

    const utilsSrc = fs.readFileSync(path.join(WEB_APP_DIR, 'functions/api/utils.js'), 'utf8');
    const authSrc = fs.readFileSync(path.join(WEB_APP_DIR, 'public/app/02-auth-and-sync.js'), 'utf8');
    assert.ok(!/steffen|ue-germany/i.test(utilsSrc), 'No personal email strings in utils.js');
    assert.ok(!/ue-germany/i.test(authSrc), 'No ue-germany in 02-auth-and-sync.js');
    console.log('PASS [5]: POST /api/feed Pro gate, OPTIONS 204, zero personal emails');

    // 6. Error Cache-Control: no-store, /api/trending per-origin CORS & privacy, <itunes:block>yes</itunes:block>
    const errChap = await mf.dispatchFetch(`https://anypod.org/api/chapters-proxy?url=${encodeURIComponent('https://mock-error.example/c.json')}`);
    assert.equal(errChap.status, 502);
    assert.equal(errChap.headers.get('cache-control'), 'no-store');

    await db.prepare("INSERT INTO users (id, email) VALUES ('u1', 'u1@example.org'), ('u2', 'u2@example.org')").run();
    await db.prepare("INSERT INTO subscriptions (user_id, feed_url, title) VALUES ('u1', 'https://public.example.org/rss.xml', 'Public Show'), ('u2', 'https://public.example.org/rss.xml', 'Public Show')").run();
    await db.prepare("INSERT INTO subscriptions (user_id, feed_url, title) VALUES ('u1', 'https://private.example.org/rss.xml', 'Single User Private')").run();
    await db.prepare("INSERT INTO subscriptions (user_id, feed_url, title) VALUES ('u1', 'https://patreon.example.org/rss?token=secret1234567890', 'Token Feed'), ('u2', 'https://patreon.example.org/rss?token=secret1234567890', 'Token Feed')").run();

    const trA = await mf.dispatchFetch('https://anypod.org/api/trending', { headers: { Origin: 'https://anypod.org' } });
    assert.equal(trA.headers.get('access-control-allow-origin'), 'https://anypod.org');
    const trAJson = await trA.json();
    assert.deepEqual(trAJson.shows.map(s => s.feedUrl), ['https://public.example.org/rss.xml']);

    const trB = await mf.dispatchFetch('https://anypod.org/api/trending', { headers: { Origin: 'https://dj.anypod.org' } });
    assert.equal(trB.headers.get('access-control-allow-origin'), 'https://dj.anypod.org');

    const blockedRes = await mf.dispatchFetch(`https://anypod.org/api/feed?raw=1&url=${encodeURIComponent('https://mock-blocked-feed.example/rss.xml')}`);
    assert.equal(blockedRes.status, 200);
    assert.equal(blockedRes.headers.get('cache-control'), 'private, no-store');
    console.log('PASS [6]: Error no-store, trending per-origin CORS & privacy threshold, itunes:block no-store');

    // 7. EXPLAIN QUERY PLAN on api_request_logs
    const explainRes = await mf.dispatchFetch('https://anypod.org/__test/explain');
    const explainJson = await explainRes.json();
    const detailStr = JSON.stringify(explainJson.plan);
    assert.ok(/SEARCH api_request_logs USING INDEX/i.test(detailStr), `Expected index search, got ${detailStr}`);
    console.log('PASS [7]: EXPLAIN QUERY PLAN ->', detailStr);
  } finally {
    await mf.dispose();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
