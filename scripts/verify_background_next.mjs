#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

const playerJs = fs.readFileSync(
  path.resolve(import.meta.dirname, '../public/app/06-audio-player.js'),
  'utf8'
);

assert(
  playerJs.includes("setHandler('nexttrack'") && playerJs.includes('skipToNextEpisode(false)'),
  'MediaSession nexttrack must call skipToNextEpisode(false) so _episodeEndedTriggered resets and resume position is preserved'
);
assert(
  playerJs.includes("logPlayerDiagnostic('mediaSession.nexttrack'"),
  'MediaSession nexttrack must log mediaSession.nexttrack diagnostics'
);
assert(
  playerJs.includes('state._pendingBgPlayResume = true') && playerJs.includes("document.addEventListener('visibilitychange'"),
  'Background play rejections must set _pendingBgPlayResume and recover on canplay / visibilitychange'
);
assert(
  playerJs.includes("logPlayerDiagnostic('audio.advance_empty'"),
  'playNextEpisode must log audio.advance_empty when no next candidate is found'
);

console.log('Background nexttrack & autoplay checks passed.');
