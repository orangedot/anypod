import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Miniflare } from 'miniflare';

const WEB_APP_DIR = path.resolve(import.meta.dirname, '..');

function buildTestEntry() {
  return `
    import { onRequest as sendLink } from './functions/api/auth/send-link.js';
    import { onRequest as sendMagicLink } from './functions/api/auth/send-magic-link.js';
    import { onRequest as verify } from './functions/api/auth/verify.js';
    import { onRequest as logout } from './functions/api/auth/logout.js';
    import { onRequest as deleteAccount } from './functions/api/auth/delete-account.js';
    import { onRequest as healthcheck } from './functions/api/cron/healthcheck.js';

    export default {
      async fetch(request, env, ctx) {
        const url = new URL(request.url);
        let testEnv = env;
        if (url.searchParams.get('no_db') === '1') {
          testEnv = { ...env, DB: undefined };
        } else if (url.searchParams.get('use_migrated_db') === '1') {
          testEnv = { ...env, DB: env.MIGRATED_DB };
        }
        const context = { request, env: testEnv, waitUntil: ctx.waitUntil.bind(ctx) };
        if (url.pathname === '/api/auth/send-link') return sendLink(context);
        if (url.pathname === '/api/auth/send-magic-link') return sendMagicLink(context);
        if (url.pathname === '/api/auth/verify') return verify(context);
        if (url.pathname === '/api/auth/logout') return logout(context);
        if (url.pathname === '/api/auth/delete-account') return deleteAccount(context);
        if (url.pathname === '/api/cron/healthcheck') return healthcheck(context);
        return new Response('Not found', { status: 404 });
      }
    };
  `;
}

async function main() {
  const moduleFiles = [
    'functions/api/utils.js',
    'functions/api/auth/send-link.js',
    'functions/api/auth/send-magic-link.js',
    'functions/api/auth/verify.js',
    'functions/api/auth/logout.js',
    'functions/api/auth/delete-account.js',
    'functions/api/cron/healthcheck.js'
  ];
  const modulesMap = {
    'entry.mjs': { type: 'esm', contents: buildTestEntry() }
  };
  for (const rel of moduleFiles) {
    modulesMap[rel] = {
      type: 'esm',
      contents: fs.readFileSync(path.join(WEB_APP_DIR, rel), 'utf8')
    };
  }

  let capturedResendPayloads = [];
  let forceResendError = false;

  const mf = new Miniflare({
    enableDevRegistry: false,
    workers: [
      {
        config: {
          name: 'auth-security-test',
          compatibilityDate: '2026-09-01',
          compatibilityFlags: ['nodejs_compat'],
          manifest: {
            mainModule: 'entry.mjs',
            modulesRoot: WEB_APP_DIR,
            modules: modulesMap
          },
          env: {
            DB: { type: 'd1', id: 'test-auth-db' },
            MIGRATED_DB: { type: 'd1', id: 'test-migrated-db' },
            APP_URL: { type: 'text', value: 'https://anypod.org' },
            FROM_EMAIL: { type: 'text', value: 'Anypod <login@anypod.org>' },
            RESEND_API_KEY: { type: 'text', value: 're_test_secret_key' },
            RATE_LIMIT_SALT: { type: 'text', value: 'test-salt-123' },
            CRON_SECRET: { type: 'text', value: 'cron_test_secret_abc' },
            ALERT_EMAIL: { type: 'text', value: 'ops@anypod.org' }
          }
        },
        dev: {
          rootPath: WEB_APP_DIR,
          outboundService: {
            type: 'fetcher',
            async handler(request) {
              const u = new URL(request.url);
              if (u.hostname === 'api.resend.com') {
                const body = await request.json().catch(() => ({}));
                capturedResendPayloads.push(body);
                if (forceResendError) {
                  return new Response('{"message":"Secret Resend stack trace: invalid key re_test_secret_key"}', { status: 500 });
                }
                return Response.json({ id: 'email_123' }, { status: 200 });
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
    const mig0008 = fs.readFileSync(path.join(WEB_APP_DIR, 'migrations/0008_auth_indexes_and_rate_limits.sql'), 'utf8');
    for (const stmt of `${schemaSql}\n${mig0005}\n${mig0008}`.split(';')) {
      const s = stmt.trim();
      if (!s) continue;
      try { await db.prepare(s).run(); } catch (_) {}
    }

    // 1. Single-use concurrency on POST /api/auth/verify
    capturedResendPayloads = [];
    const sendRes = await mf.dispatchFetch('https://anypod.org/api/auth/send-magic-link', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Origin': 'https://anypod.org',
        'CF-Connecting-IP': '198.51.100.10',
        'CF-Ray': 'abc123'
      },
      body: JSON.stringify({ email: 'concurrent.user@gmail.com' })
    });
    assert.equal(sendRes.status, 200);
    assert.equal(sendRes.headers.get('cache-control'), 'no-store');
    assert.equal(capturedResendPayloads.length, 1);
    const tokenMatch = capturedResendPayloads[0].text.match(/token=([a-f0-9]+)/);
    assert.ok(tokenMatch, 'Magic link must contain hex token');
    const rawToken = tokenMatch[1];

    const verifyResponses = await Promise.all(
      Array.from({ length: 10 }, () =>
        mf.dispatchFetch('https://anypod.org/api/auth/verify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Origin': 'https://anypod.org' },
          body: JSON.stringify({ token: rawToken })
        })
      )
    );
    const statuses = verifyResponses.map(r => r.status);
    assert.equal(statuses.filter(s => s === 200).length, 1, `Expected 1x 200, got ${statuses.join(',')}`);
    assert.equal(statuses.filter(s => s === 401).length, 9, `Expected 9x 401, got ${statuses.join(',')}`);
    for (const r of verifyResponses) {
      assert.equal(r.headers.get('cache-control'), 'no-store');
    }

    const okVerifyRes = verifyResponses.find(r => r.status === 200);
    const okVerifyJson = await okVerifyRes.json();
    const sessionToken = okVerifyJson.sessionToken;
    assert.ok(sessionToken);

    const userRow = await db.prepare('SELECT id, email, last_active_at FROM users WHERE email = ?').bind('concurrentuser@gmail.com').first();
    assert.ok(userRow, 'User must be created');
    assert.ok(userRow.last_active_at && userRow.last_active_at > 0, 'last_active_at must be updated');
    const sessionCount = await db.prepare('SELECT COUNT(*) as c FROM user_sessions WHERE user_id = ?').bind(userRow.id).first('c');
    assert.equal(Number(sessionCount), 1, 'Exactly 1 user_sessions row must exist');
    console.log('PASS [1]: Single-use concurrency (1x 200, 9x 401, 1 session, last_active_at updated)');

    // 2. Zero-orphan deletion across all user-referencing tables
    await db.prepare('INSERT INTO subscriptions (id, user_id, feed_url, title) VALUES (?, ?, ?, ?)').bind('sub1', userRow.id, 'https://example.org/rss.xml', 'Show').run();
    await db.prepare('INSERT INTO playback_state (id, user_id, episode_guid, position_seconds) VALUES (?, ?, ?, ?)').bind('pb1', userRow.id, 'ep-1', 42).run();
    await db.prepare('INSERT INTO favorites (id, user_id, episode_guid, title) VALUES (?, ?, ?, ?)').bind('fav1', userRow.id, 'ep-1', 'Fav Ep').run();
    await db.prepare('INSERT INTO auth_tokens (token_hash, user_id, expires_at, used) VALUES (?, ?, ?, 0)').bind('tok_orphan_1', userRow.id, Math.floor(Date.now() / 1000) + 900).run();
    await db.prepare('INSERT INTO shows (id, owner_id, slug, title) VALUES (?, ?, ?, ?)').bind('show1', userRow.id, 'my-show', 'My Show').run();
    await db.prepare('INSERT INTO episodes (id, show_id, title, audio_key) VALUES (?, ?, ?, ?)').bind('ep1', 'show1', 'Ep 1', 'k1.mp3').run();
    await db.prepare('INSERT INTO show_feed_tokens (id, show_id, subscriber_label, token_hash, token_preview) VALUES (?, ?, ?, ?, ?)').bind('ft1', 'show1', 'sub', 'fthash1', 'ftprev').run();
    await db.prepare('INSERT INTO pending_auth_tokens (token_hash, email, expires_at, used) VALUES (?, ?, ?, 0)').bind('pend_orphan_1', 'concurrentuser@gmail.com', Math.floor(Date.now() / 1000) + 900).run();

    const delRes = await mf.dispatchFetch('https://anypod.org/api/auth/delete-account', {
      method: 'POST',
      headers: {
        'Origin': 'https://anypod.org',
        'X-Session-Token': sessionToken
      }
    });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.headers.get('cache-control'), 'no-store');

    const tablesRes = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
    for (const tbl of tablesRes.results) {
      const colsRes = await db.prepare(`PRAGMA table_info(${tbl.name})`).all();
      const colNames = colsRes.results.map(c => c.name);
      if (colNames.includes('user_id')) {
        const cnt = await db.prepare(`SELECT COUNT(*) as c FROM ${tbl.name} WHERE user_id = ?`).bind(userRow.id).first('c');
        assert.equal(Number(cnt), 0, `Orphan rows left in ${tbl.name}`);
      }
      if (colNames.includes('owner_id')) {
        const cnt = await db.prepare(`SELECT COUNT(*) as c FROM ${tbl.name} WHERE owner_id = ?`).bind(userRow.id).first('c');
        assert.equal(Number(cnt), 0, `Orphan rows left in ${tbl.name}`);
      }
      if (colNames.includes('email')) {
        const cnt = await db.prepare(`SELECT COUNT(*) as c FROM ${tbl.name} WHERE email IN (?, ?)`).bind('concurrentuser@gmail.com', 'concurrent.user@gmail.com').first('c');
        assert.equal(Number(cnt), 0, `Orphan rows left in ${tbl.name}`);
      }
    }
    const epCnt = await db.prepare('SELECT COUNT(*) as c FROM episodes WHERE id = ?').bind('ep1').first('c');
    assert.equal(Number(epCnt), 0, 'Orphan episode left behind');
    const ftCnt = await db.prepare('SELECT COUNT(*) as c FROM show_feed_tokens WHERE id = ?').bind('ft1').first('c');
    assert.equal(Number(ftCnt), 0, 'Orphan show_feed_token left behind');
    console.log('PASS [2]: Zero-orphan deletion verified dynamically across all schema tables');

    // 3. Origin, CSRF & header invariants
    capturedResendPayloads = [];
    const evilSend = await mf.dispatchFetch('https://anypod.org/api/auth/send-link', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Origin': 'https://evil.example',
        'CF-Connecting-IP': '198.51.100.11',
        'CF-Ray': 'abc124'
      },
      body: JSON.stringify({ email: 'origincheck@example.org', origin: 'http://anypod.org' })
    });
    assert.equal(evilSend.status, 200);
    assert.equal(evilSend.headers.get('access-control-allow-credentials'), null);
    assert.equal(evilSend.headers.get('access-control-allow-origin'), '*');
    assert.equal(evilSend.headers.get('cache-control'), 'no-store');
    assert.ok(capturedResendPayloads[0].text.includes('https://anypod.org/auth/verify/?token='), 'Must force https://anypod.org');

    const csrfDel = await mf.dispatchFetch('https://anypod.org/api/auth/delete-account', {
      method: 'POST',
      headers: {
        'Origin': 'https://evil.example',
        'Sec-Fetch-Site': 'cross-site',
        'Cookie': 'podcast_session=anything'
      }
    });
    assert.equal(csrfDel.status, 403);
    assert.equal(csrfDel.headers.get('cache-control'), 'no-store');

    const csrfLogout = await mf.dispatchFetch('https://anypod.org/api/auth/logout', {
      method: 'POST',
      headers: {
        'Origin': 'https://evil.example',
        'Sec-Fetch-Site': 'cross-site',
        'Cookie': 'podcast_session=anything'
      }
    });
    assert.equal(csrfLogout.status, 403);
    assert.equal(csrfLogout.headers.get('cache-control'), 'no-store');

    const okLogout = await mf.dispatchFetch('https://anypod.org/api/auth/logout', {
      method: 'POST',
      headers: { 'Origin': 'https://anypod.org' }
    });
    assert.equal(okLogout.status, 200);
    assert.equal(okLogout.headers.get('cache-control'), 'no-store');
    console.log('PASS [3]: Origin, CSRF, CORS, and Cache-Control: no-store invariants');

    // 4. Abuse isolation: 35 spam requests from attacker IP hit 429; separate IP succeeds
    let hit429 = false;
    for (let i = 0; i < 35; i++) {
      const r = await mf.dispatchFetch('https://anypod.org/api/auth/send-link', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Origin': 'https://anypod.org',
          'CF-Connecting-IP': '203.0.113.99',
          'CF-Ray': `spam-${i}`
        },
        body: JSON.stringify({ email: `spam-${i}@fake.example` })
      });
      if (r.status === 429) {
        hit429 = true;
        assert.equal(r.headers.get('cache-control'), 'no-store');
      }
    }
    assert.ok(hit429, 'Attacker IP must hit 429');

    const legitRes = await mf.dispatchFetch('https://anypod.org/api/auth/send-link', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Origin': 'https://anypod.org',
        'CF-Connecting-IP': '198.51.100.55',
        'CF-Ray': 'legit-1'
      },
      body: JSON.stringify({ email: 'legit-user@example.org' })
    });
    assert.equal(legitRes.status, 200, 'Separate legitimate IP must not be blocked');
    console.log('PASS [4]: Per-IP abuse isolation');

    // 5. Error hygiene & EXPLAIN QUERY PLAN audit
    forceResendError = true;
    const resendErrRes = await mf.dispatchFetch('https://anypod.org/api/auth/send-link', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Origin': 'https://anypod.org',
        'CF-Connecting-IP': '198.51.100.56',
        'CF-Ray': 'err-1'
      },
      body: JSON.stringify({ email: 'err-user@example.org' })
    });
    assert.equal(resendErrRes.status, 502);
    const resendErrText = await resendErrRes.text();
    assert.ok(!resendErrText.includes('re_test_secret_key') && !resendErrText.includes('stack trace'), 'Must not leak Resend payload');
    forceResendError = false;

    const noDbRes = await mf.dispatchFetch('https://anypod.org/api/auth/verify?no_db=1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'abc' })
    });
    assert.equal(noDbRes.status, 500);
    assert.equal(noDbRes.headers.get('cache-control'), 'no-store');

    const queriesToAudit = [
      ['SELECT COUNT(*) FROM auth_rate_limits WHERE ip_hash = ? AND created_at > (unixepoch() - 600)', ['h']],
      ['SELECT COUNT(*) FROM pending_auth_tokens WHERE email = ? AND created_at > (unixepoch() - 600)', ['e']],
      ['SELECT COUNT(*) FROM auth_tokens WHERE user_id = ? AND created_at > (unixepoch() - 600)', ['u']],
      ['UPDATE pending_auth_tokens SET used = 1 WHERE token_hash = ? AND used = 0 AND expires_at > unixepoch()', ['t']],
      ['UPDATE auth_tokens SET used = 1 WHERE token_hash = ? AND used = 0 AND expires_at > unixepoch()', ['t']],
      ['DELETE FROM user_sessions WHERE session_hash = ?', ['s']],
      ['DELETE FROM user_sessions WHERE user_id = ?', ['u']],
      ['DELETE FROM favorites WHERE user_id = ?', ['u']],
      ['DELETE FROM shows WHERE owner_id = ?', ['u']],
      ['DELETE FROM pending_auth_tokens WHERE email = ? OR email = ?', ['e1', 'e2']]
    ];
    for (const [sql, params] of queriesToAudit) {
      const plan = await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...params).all();
      const details = plan.results.map(r => r.detail).join(' | ');
      assert.ok(!/\bSCAN\b/i.test(details), `Full table SCAN detected for "${sql}": ${details}`);
    }
    console.log('PASS [5]: Error hygiene & EXPLAIN QUERY PLAN (0 full-table SCANs across 10 auth queries)');

    const migratedDb = await mf.getD1Database('MIGRATED_DB');
    const baseProdPre0007 = `
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        studio_plan TEXT DEFAULT 'free',
        studio_plan_until INTEGER,
        listener_plan TEXT DEFAULT 'free',
        listener_plan_until INTEGER
      );
      CREATE TABLE auth_tokens (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        used INTEGER DEFAULT 0,
        created_at INTEGER DEFAULT (unixepoch())
      );
      CREATE TABLE pending_auth_tokens (
        token_hash TEXT PRIMARY KEY,
        email TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        used INTEGER DEFAULT 0,
        created_at INTEGER DEFAULT (unixepoch())
      );
      CREATE TABLE user_sessions (
        session_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER DEFAULT (unixepoch())
      );
      CREATE TABLE subscriptions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        feed_url TEXT NOT NULL,
        title TEXT,
        artwork TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE playback_state (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        episode_guid TEXT NOT NULL,
        position_seconds REAL DEFAULT 0,
        completed INTEGER DEFAULT 0,
        last_listened_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE favorites (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        episode_guid TEXT NOT NULL,
        feed_url TEXT,
        title TEXT,
        podcast_title TEXT,
        artwork TEXT,
        audio_url TEXT,
        duration TEXT,
        pub_date TEXT,
        created_at INTEGER DEFAULT (unixepoch()),
        UNIQUE(user_id, episode_guid)
      );
      CREATE TABLE shows (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        slug TEXT UNIQUE NOT NULL,
        title TEXT NOT NULL
      );
      CREATE TABLE api_request_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at INTEGER NOT NULL,
        endpoint TEXT NOT NULL,
        target_param TEXT,
        status_code INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        cache_status TEXT
      );
    `;
    for (const stmt of baseProdPre0007.split(';')) {
      const s = stmt.trim();
      if (s) await migratedDb.prepare(s).run();
    }

    const migrationFiles = [
      'migrations/0007_api_request_logs.sql',
      'migrations/0008_auth_indexes_and_rate_limits.sql',
      'migrations/0009_sync_indexes_and_cleanup_columns.sql',
      'migrations/0010_reconcile_schema_drift.sql'
    ];
    for (const relPath of migrationFiles) {
      const sql = fs.readFileSync(path.join(WEB_APP_DIR, relPath), 'utf8');
      for (const stmt of sql.split(';')) {
        const s = stmt.trim();
        if (s) await migratedDb.prepare(s).run();
      }
    }

    capturedResendPayloads = [];
    const migSendRes = await mf.dispatchFetch('https://anypod.org/api/auth/send-link?use_migrated_db=1', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Origin': 'https://anypod.org',
        'CF-Connecting-IP': '198.51.100.88',
        'CF-Ray': 'mig-1'
      },
      body: JSON.stringify({ email: 'migrated.user@gmail.com' })
    });
    assert.equal(migSendRes.status, 200, 'Migrated DB send-link must succeed with 200');
    const migTokenMatch = capturedResendPayloads[0].text.match(/token=([a-f0-9]+)/);
    assert.ok(migTokenMatch);
    const migVerifyRes = await mf.dispatchFetch('https://anypod.org/api/auth/verify?use_migrated_db=1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Origin': 'https://anypod.org' },
      body: JSON.stringify({ token: migTokenMatch[1] })
    });
    assert.equal(migVerifyRes.status, 200, 'Migrated DB verify must succeed with 200');
    const migUser = await migratedDb.prepare('SELECT id, last_active_at FROM users WHERE email = ?').bind('migrateduser@gmail.com').first();
    assert.ok(migUser && migUser.last_active_at > 0, 'Migrated DB verify must populate last_active_at');
    console.log('PASS [6]: Sequential migrations 0007..0010 replay verified end-to-end');

    const unauthHealth = await mf.dispatchFetch('https://anypod.org/api/cron/healthcheck?use_migrated_db=1', {
      headers: { 'X-Cron-Secret': 'wrong' }
    });
    assert.equal(unauthHealth.status, 401);
    assert.equal(unauthHealth.headers.get('cache-control'), 'private, no-store');

    const okHealth = await mf.dispatchFetch('https://anypod.org/api/cron/healthcheck?use_migrated_db=1', {
      headers: { 'X-Cron-Secret': 'cron_test_secret_abc' }
    });
    assert.equal(okHealth.status, 200);
    const okHealthJson = await okHealth.json();
    assert.equal(okHealthJson.status, 'ok');
    assert.equal(okHealthJson.checks.schema.ok, true);
    assert.equal(okHealthJson.checks.authCanary.ok, true);
    assert.equal(okHealthJson.checks.recentErrors.ok, true);
    const lingeringCanary = await migratedDb.prepare("SELECT COUNT(*) as c FROM pending_auth_tokens WHERE email LIKE 'healthcheck-%'").first('c');
    assert.equal(Number(lingeringCanary), 0, 'Healthcheck canary rows must be cleaned up');

    capturedResendPayloads = [];
    const nowUnix = Math.floor(Date.now() / 1000);
    await migratedDb.prepare(
      'INSERT INTO api_request_logs (created_at, endpoint, target_param, status_code, duration_ms, cache_status) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(nowUnix, '/api/auth/send-link', null, 500, 12, 'NONE').run();

    const failHealth1 = await mf.dispatchFetch('https://anypod.org/api/cron/healthcheck?use_migrated_db=1', {
      headers: { 'X-Cron-Secret': 'cron_test_secret_abc' }
    });
    assert.equal(failHealth1.status, 503);
    const failJson1 = await failHealth1.json();
    assert.equal(failJson1.status, 'fail');
    assert.equal(failJson1.alertAction, 'sent_outage');
    assert.equal(capturedResendPayloads.length, 1);
    assert.equal(capturedResendPayloads[0].to[0], 'ops@anypod.org');
    assert.ok(capturedResendPayloads[0].subject.includes('Alert'));

    const failHealth2 = await mf.dispatchFetch('https://anypod.org/api/cron/healthcheck?use_migrated_db=1', {
      headers: { 'X-Cron-Secret': 'cron_test_secret_abc' }
    });
    assert.equal(failHealth2.status, 503);
    const failJson2 = await failHealth2.json();
    assert.equal(failJson2.alertAction, 'suppressed_cooldown');
    assert.equal(capturedResendPayloads.length, 1, 'Repeated check during cooldown must suppress duplicate email');

    await migratedDb.prepare('DELETE FROM api_request_logs').run();
    const recHealth = await mf.dispatchFetch('https://anypod.org/api/cron/healthcheck?use_migrated_db=1', {
      headers: { 'X-Cron-Secret': 'cron_test_secret_abc' }
    });
    assert.equal(recHealth.status, 200);
    const recJson = await recHealth.json();
    assert.equal(recJson.alertAction, 'sent_recovery');
    assert.equal(capturedResendPayloads.length, 2);
    assert.ok(capturedResendPayloads[1].subject.includes('Resolved'));
    console.log('PASS [7]: /api/cron/healthcheck canary, outage alert, cooldown suppression & recovery notification');
  } finally {
    await mf.dispose();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
