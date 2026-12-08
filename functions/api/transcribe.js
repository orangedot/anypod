import { enforceStudioRateLimit } from '../../workers/studio-core/index.js';
import { getUserFromRequest, isListenerPro, getCorsHeaders, readBodyWithByteLimit } from './utils.js';

const MAX_TRANSCRIBE_BYTES = 2 * 1024 * 1024;

function buildTranscribeHeaders(request) {
  const cors = getCorsHeaders(request, 'POST, OPTIONS');
  cors['Access-Control-Allow-Headers'] = 'Content-Type, Authorization, X-Session-Token, X-Episode-Lang';
  cors['X-Content-Type-Options'] = 'nosniff';
  cors['Cache-Control'] = 'no-store';
  return cors;
}

function json(request, data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: buildTranscribeHeaders(request)
  });
}

export async function onRequest(context) {
  const { request, env } = context;
  const waitUntil = typeof context.waitUntil === 'function' ? context.waitUntil.bind(context) : null;

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: buildTranscribeHeaders(request) });
  }

  if (request.method !== 'POST') {
    return json(request, { error: 'POST only' }, 405);
  }

  const user = await getUserFromRequest(request, env, waitUntil);
  if (!user) {
    return json(request, { error: 'Authentication required' }, 401);
  }
  if (!isListenerPro(user)) {
    return json(request, { error: 'pro_required', message: 'Live Whisper transcription requires a Listener Pro account.' }, 403);
  }

  const clientIp = request.headers.get('CF-Connecting-IP') || 'anon';
  const rateCheck = enforceStudioRateLimit(`transcribe:${user.id}:${clientIp}`, 30);
  if (!rateCheck.allowed) {
    return json(request, { error: 'Transcription rate limit exceeded' }, 429);
  }

  if (!env.AI) {
    return json(request, { error: 'AI binding not configured. Add "ai": {"binding":"AI"} to wrangler.json' }, 503);
  }

  let audioBytes;
  try {
    audioBytes = await readBodyWithByteLimit(request, MAX_TRANSCRIBE_BYTES);
  } catch (e) {
    if (e?.status === 413) {
      return json(request, { error: 'Audio chunk exceeds 2 MB limit' }, 413);
    }
    return json(request, { error: 'Failed to read audio body: ' + e.message }, 400);
  }

  if (!audioBytes || audioBytes.byteLength < 1000) {
    return json(request, { error: 'Audio too short or empty', byteLength: audioBytes?.byteLength }, 400);
  }

  const rawLang = (request.headers.get('X-Episode-Lang') || '').trim().toLowerCase();
  const lang = /^[a-z]{2,3}$/.test(rawLang) ? rawLang : undefined;

  try {
    const aiInput = { audio: audioBytes };
    if (lang) aiInput.language = lang;
    const result = await env.AI.run('@cf/openai/whisper', aiInput);

    return json(request, {
      text: result.text || '',
      segments: result.segments || [],
      byteLength: audioBytes.byteLength
    });
  } catch (e) {
    return json(request, { error: e.message || 'Whisper failed' }, 500);
  }
}
