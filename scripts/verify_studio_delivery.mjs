import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Miniflare } from 'miniflare';

const WEB_APP_DIR = path.resolve(import.meta.dirname, '..');

function buildRouterModule() {
  return `
    import { onRequest as audioHandler } from './functions/audio/[showSlug]/[filename].js';
    import { onRequest as feedHandler } from './functions/feeds/[slug].js';
    import { onRequest as embedShowHandler } from './functions/embed/[showSlug]/index.js';
    import { onRequest as embedEpHandler } from './functions/embed/[showSlug]/[episodeId].js';

    export default {
      async fetch(request, env, ctx) {
        const url = new URL(request.url);
        const parts = url.pathname.split('/').filter(Boolean);

        if (parts[0] === 'audio' && parts.length === 3) {
          return audioHandler({
            request,
            env,
            params: {
              showSlug: decodeURIComponent(parts[1]),
              filename: decodeURIComponent(parts[2])
            }
          });
        }

        if (parts[0] === 'feeds' && parts.length === 2) {
          return feedHandler({
            request,
            env,
            params: { slug: decodeURIComponent(parts[1]) }
          });
        }

        if (parts[0] === 'embed' && parts.length === 2) {
          return embedShowHandler({
            request,
            env,
            params: { showSlug: decodeURIComponent(parts[1]) }
          });
        }

        if (parts[0] === 'embed' && parts.length === 3) {
          return embedEpHandler({
            request,
            env,
            params: {
              showSlug: decodeURIComponent(parts[1]),
              episodeId: decodeURIComponent(parts[2])
            }
          });
        }

        return new Response('Not Found', { status: 404 });
      }
    };
  `;
}

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function main() {
  const moduleFiles = [
    'functions/audio/[showSlug]/[filename].js',
    'functions/feeds/[slug].js',
    'functions/embed/[showSlug]/index.js',
    'functions/embed/[showSlug]/[episodeId].js',
    'functions/api/utils.js'
  ];
  const modulesMap = {
    'entry.mjs': {
      type: 'esm',
      contents: buildRouterModule()
    }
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
          name: 'studio-delivery-test',
          compatibilityDate: '2026-09-01',
          compatibilityFlags: ['nodejs_compat'],
          manifest: {
            mainModule: 'entry.mjs',
            modulesRoot: WEB_APP_DIR,
            modules: modulesMap
          },
          env: {
            DB: { type: 'd1', id: 'test-db' },
            AUDIO_BUCKET: { type: 'r2', name: 'test-r2' },
            APP_URL: { type: 'text', value: 'https://anypod.org' }
          }
        },
        dev: {
          rootPath: WEB_APP_DIR
        }
      }
    ]
  });

  try {
    const db = await mf.getD1Database('DB');
    const bucket = await mf.getR2Bucket('AUDIO_BUCKET');
    const schemaSql = fs.readFileSync(path.join(WEB_APP_DIR, 'schema.sql'), 'utf8');
    const extraTables = `
      CREATE TABLE IF NOT EXISTS user_sessions (
        session_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER DEFAULT (unixepoch())
      );
    `;
    const statements = `${extraTables}\n${schemaSql}`
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const stmt of statements) {
      try {
        await db.prepare(stmt).run();
      } catch (_) {}
    }

    const now = Math.floor(Date.now() / 1000);
    const ownerId = 'owner-1';
    const ownerSessionToken = 'owner-session-secret';
    const ownerSessionHash = await sha256Hex(ownerSessionToken);
    const subToken = 'sub-token-secret';
    const subTokenHash = await sha256Hex(subToken);

    await db.prepare('INSERT INTO users (id, email) VALUES (?, ?)').bind(ownerId, 'creator@example.com').run();
    await db.prepare('INSERT INTO user_sessions (session_hash, user_id, expires_at) VALUES (?, ?, ?)').bind(ownerSessionHash, ownerId, now + 3600).run();

    await db.prepare(
      `INSERT INTO shows (id, owner_id, slug, title, description, author, email, is_private, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind('show-pub', ownerId, 'public-show', 'Public Show', 'Desc', 'Host', 'private-owner@example.com', 0, now - 1000).run();

    await db.prepare(
      `INSERT INTO shows (id, owner_id, slug, title, description, author, email, is_private, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind('show-priv', ownerId, 'private-show', 'Private Show', 'Secret', 'Host', 'private@example.com', 1, now - 1000).run();

    await db.prepare(
      `INSERT INTO show_feed_tokens (id, show_id, subscriber_label, token_hash, token_preview, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).bind('tok-1', 'show-priv', 'Alice', subTokenHash, 'sub-...', now - 500).run();

    const sampleBytes = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    await bucket.put('shows/public-show/ep1.mp3', sampleBytes, {
      httpMetadata: { contentType: 'audio/mpeg' }
    });
    await bucket.put('shows/public-show/ep2.mp3', sampleBytes, {
      httpMetadata: { contentType: 'audio/mpeg' }
    });
    await bucket.put('shows/public-show/draft.mp3', sampleBytes, {
      httpMetadata: { contentType: 'audio/mpeg' }
    });
    await bucket.put('shows/public-show/evil.mp3', '<html><script>alert(1)</script></html>', {
      httpMetadata: { contentType: 'text/html' }
    });
    await bucket.put('shows/private-show/secret.mp3', sampleBytes, {
      httpMetadata: { contentType: 'audio/mpeg' }
    });

    await db.prepare(
      `INSERT INTO episodes (id, show_id, title, description, audio_key, audio_content_type, audio_byte_size, duration_seconds, episode_number, season_number, status, published_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind('ep-1', 'show-pub', 'Ep 1 </script><script>alert(1)</script>', 'Desc\x00 with ]]> end', 'shows/public-show/ep1.mp3', 'audio/mpeg', 26, 120, 1, 1, 'published', now - 200, now - 200).run();

    await db.prepare(
      `INSERT INTO episodes (id, show_id, title, description, audio_key, audio_content_type, audio_byte_size, duration_seconds, status, published_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind('ep-2', 'show-pub', 'Ep 2 Newer', 'Second', 'shows/public-show/ep2.mp3', 'audio/mpeg', 26, 90, 'published', now - 100, now - 100).run();

    await db.prepare(
      `INSERT INTO episodes (id, show_id, title, description, audio_key, audio_content_type, audio_byte_size, duration_seconds, status, published_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind('ep-draft', 'show-pub', 'Draft Ep', 'Hidden', 'shows/public-show/draft.mp3', 'audio/mpeg', 26, 60, 'draft', null, now - 50).run();

    await db.prepare(
      `INSERT INTO episodes (id, show_id, title, description, audio_key, audio_content_type, audio_byte_size, duration_seconds, status, published_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind('ep-evil', 'show-pub', 'Evil Mime', 'Test', 'shows/public-show/evil.mp3', 'text/html', 37, 60, 'published', now - 300, now - 300).run();

    await db.prepare(
      `INSERT INTO episodes (id, show_id, title, description, audio_key, audio_content_type, audio_byte_size, duration_seconds, status, published_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind('ep-priv-1', 'show-priv', 'Secret Ep', 'Private', 'shows/private-show/secret.mp3', 'audio/mpeg', 26, 60, 'published', now - 100, now - 100).run();

    await db.prepare(
      `INSERT INTO episodes (id, show_id, title, description, audio_key, audio_content_type, audio_byte_size, duration_seconds, status, published_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind('ep-priv-ext', 'show-priv', 'External Ep', 'External', 'https://cdn.example.com/public.mp3', 'audio/mpeg', 26, 60, 'published', now - 150, now - 150).run();

    const traversalRes = await mf.dispatchFetch('https://anypod.org/audio/public-show/..%2Fsecret.mp3');
    assert.equal(traversalRes.status, 400);

    const pubAudioRes = await mf.dispatchFetch('https://anypod.org/audio/public-show/ep1.mp3');
    assert.equal(pubAudioRes.status, 200);
    assert.equal(pubAudioRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(pubAudioRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    assert.equal(pubAudioRes.headers.get('cache-control'), 'public, max-age=86400');
    const audioEtag = pubAudioRes.headers.get('etag');
    assert.ok(audioEtag);
    assert.equal(await pubAudioRes.text(), sampleBytes);

    const notModAudio = await mf.dispatchFetch('https://anypod.org/audio/public-show/ep1.mp3', {
      headers: { 'If-None-Match': audioEtag }
    });
    assert.equal(notModAudio.status, 304);

    const rangeRes = await mf.dispatchFetch('https://anypod.org/audio/public-show/ep1.mp3', {
      headers: { Range: 'bytes=0-4' }
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('content-range'), 'bytes 0-4/26');
    assert.equal(await rangeRes.text(), 'ABCDE');

    const badRangeRes = await mf.dispatchFetch('https://anypod.org/audio/public-show/ep1.mp3', {
      headers: { Range: 'bytes=999-1000' }
    });
    assert.equal(badRangeRes.status, 416);
    assert.equal(badRangeRes.headers.get('cache-control'), 'no-store');

    const draftAnonRes = await mf.dispatchFetch('https://anypod.org/audio/public-show/draft.mp3');
    assert.equal(draftAnonRes.status, 403);
    assert.equal(draftAnonRes.headers.get('cache-control'), 'no-store');

    const draftOwnerRes = await mf.dispatchFetch('https://anypod.org/audio/public-show/draft.mp3', {
      headers: { 'X-Session-Token': ownerSessionToken }
    });
    assert.equal(draftOwnerRes.status, 200);
    assert.equal(draftOwnerRes.headers.get('cache-control'), 'private, no-store');

    const evilMimeRes = await mf.dispatchFetch('https://anypod.org/audio/public-show/evil.mp3');
    assert.equal(evilMimeRes.status, 200);
    assert.equal(evilMimeRes.headers.get('content-type'), 'audio/mpeg');
    assert.equal(evilMimeRes.headers.get('x-content-type-options'), 'nosniff');

    const privAudioAnon = await mf.dispatchFetch('https://anypod.org/audio/private-show/secret.mp3');
    assert.equal(privAudioAnon.status, 401);
    const privAudioAuth = await mf.dispatchFetch(`https://anypod.org/audio/private-show/secret.mp3?token=${subToken}`);
    assert.equal(privAudioAuth.status, 200);
    assert.equal(privAudioAuth.headers.get('cache-control'), 'private, no-store');

    const feedRes = await mf.dispatchFetch('https://anypod.org/feeds/public-show.xml?limit=1&page=1');
    assert.equal(feedRes.status, 200);
    const feedEtag = feedRes.headers.get('etag');
    assert.ok(feedEtag);
    const feedXml = await feedRes.text();
    assert.ok(feedXml.includes('Ep 2 Newer'));
    assert.ok(!feedXml.includes('Ep 1 '));
    assert.ok(!feedXml.includes('Draft Ep'));

    const feed304 = await mf.dispatchFetch('https://anypod.org/feeds/public-show.xml?limit=1&page=1', {
      headers: { 'If-None-Match': feedEtag }
    });
    assert.equal(feed304.status, 304);

    const feedPage2 = await mf.dispatchFetch('https://anypod.org/feeds/public-show.xml?limit=1&page=2');
    const feedPage2Xml = await feedPage2.text();
    assert.ok(feedPage2Xml.includes('Ep 1 '));
    assert.ok(!feedPage2Xml.includes('\x00'));
    assert.ok(feedPage2Xml.includes(']]]]><![CDATA[>'));

    const privFeedAnon = await mf.dispatchFetch('https://anypod.org/feeds/private-show.xml');
    assert.equal(privFeedAnon.status, 401);
    assert.equal(privFeedAnon.headers.get('cache-control'), 'private, no-store');

    const privFeedAuth = await mf.dispatchFetch(`https://anypod.org/feeds/private-show.xml?token=${subToken}`);
    assert.equal(privFeedAuth.status, 200);
    const privXml = await privFeedAuth.text();
    assert.ok(privXml.includes('<itunes:block>yes</itunes:block>'));
    assert.ok(privXml.includes(`https://anypod.org/audio/private-show/secret.mp3?token=${subToken}`));
    assert.ok(privXml.includes('url="https://cdn.example.com/public.mp3"'));
    assert.ok(!privXml.includes(`https://cdn.example.com/public.mp3?token=`));

    const embedRes = await mf.dispatchFetch('https://anypod.org/embed/public-show');
    assert.equal(embedRes.status, 200);
    const csp = embedRes.headers.get('content-security-policy') || '';
    assert.ok(csp.includes("default-src 'none'"));
    assert.ok(csp.includes("script-src 'sha256-"));
    assert.ok(csp.includes("base-uri 'none'"));
    assert.ok(csp.includes('frame-ancestors *'));
    assert.equal(embedRes.headers.get('x-content-type-options'), 'nosniff');
    const embedEtag = embedRes.headers.get('etag');
    const embedHtml = await embedRes.text();
    assert.ok(!embedHtml.includes('private-owner@example.com'));
    assert.ok(embedHtml.includes('https://anypod.org/audio/public-show/ep2.mp3'));

    const embed304 = await mf.dispatchFetch('https://anypod.org/embed/public-show', {
      headers: { 'If-None-Match': embedEtag }
    });
    assert.equal(embed304.status, 304);

    const embedEp1 = await mf.dispatchFetch('https://anypod.org/embed/public-show/ep-1');
    assert.equal(embedEp1.status, 200);
    const embedEp1Html = await embedEp1.text();
    assert.ok(embedEp1Html.includes('\\u003c/script\\u003e'));
    assert.ok(!embedEp1Html.includes('</script><script>alert(1)</script>'));

    const embedDraft = await mf.dispatchFetch('https://anypod.org/embed/public-show/ep-draft');
    assert.equal(embedDraft.status, 404);
    assert.equal(embedDraft.headers.get('cache-control'), 'no-store');

    const embedPriv = await mf.dispatchFetch('https://anypod.org/embed/private-show');
    assert.equal(embedPriv.status, 403);
    assert.equal(embedPriv.headers.get('cache-control'), 'private, no-store');

    console.log('ALL STUDIO DELIVERY HARDENING TESTS PASSED');
  } finally {
    await mf.dispose();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
