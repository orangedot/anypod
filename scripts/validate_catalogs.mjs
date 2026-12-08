#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const catalogsDir = path.resolve(__dirname, '../public/catalogs');
const langDir = path.join(catalogsDir, 'lang');
const stateDomPath = path.resolve(__dirname, '../public/app/01-state-and-dom.js');

const TIMEOUT_MS = 10000;
const CONCURRENCY = 8;
const MAX_READ_BYTES = 262144;

function normalizeArtworkUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  return rawUrl
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim()
    .replace(/^http:\/\//i, 'https://');
}

function extractArtworkFromXml(xml) {
  const itunesAttr = xml.match(/<itunes:image\b[^>]*\bhref=["']([^"']+)["']/i);
  if (itunesAttr && itunesAttr[1]) return normalizeArtworkUrl(itunesAttr[1]);
  const itunesTag = xml.match(/<itunes:image\b[^>]*>([^<]+)<\/itunes:image>/i);
  if (itunesTag && itunesTag[1]) return normalizeArtworkUrl(itunesTag[1]);
  const imageUrl = xml.match(/<image>[\s\S]*?<url>([^<]+)<\/url>[\s\S]*?<\/image>/i);
  if (imageUrl && imageUrl[1]) return normalizeArtworkUrl(imageUrl[1]);
  const mediaThumb = xml.match(/<media:thumbnail\b[^>]*\burl=["']([^"']+)["']/i);
  if (mediaThumb && mediaThumb[1]) return normalizeArtworkUrl(mediaThumb[1]);
  return '';
}

const itunesArtCache = new Map();
async function lookupItunesArtwork100(title, feedUrl) {
  if (!title) return '';
  const key = `${title.trim().toLowerCase()}|${(feedUrl || '').trim().toLowerCase()}`;
  if (itunesArtCache.has(key)) return itunesArtCache.get(key);
  let found = '';
  try {
    const res = await fetch(`https://itunes.apple.com/search?media=podcast&entity=podcast&term=${encodeURIComponent(title)}&limit=5`, {
      signal: AbortSignal.timeout(4000)
    });
    if (res.ok) {
      const data = await res.json();
      const results = Array.isArray(data?.results) ? data.results : [];
      const normFeed = (feedUrl || '').trim().toLowerCase();
      const normTitle = title.trim().toLowerCase();
      const exactFeed = results.find(r => r.feedUrl && r.feedUrl.trim().toLowerCase() === normFeed && r.artworkUrl100);
      if (exactFeed) found = normalizeArtworkUrl(exactFeed.artworkUrl100);
      else {
        const exactTitle = results.find(r => r.collectionName && r.collectionName.trim().toLowerCase() === normTitle && r.artworkUrl100);
        if (exactTitle) found = normalizeArtworkUrl(exactTitle.artworkUrl100);
      }
    }
  } catch (_) {}
  itunesArtCache.set(key, found);
  return found;
}

async function validateFeedUrl(feedUrl) {
  try {
    const res = await fetch(feedUrl, {
      method: 'GET',
      redirect: 'follow',
      headers: {
        'User-Agent': 'Anypod-Catalog-Validator/1.0 (+https://anypod.org)',
        'Accept': 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*'
      },
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });

    if (!res.ok) {
      return { ok: false, reason: `HTTP ${res.status}` };
    }

    const reader = res.body?.getReader ? res.body.getReader() : null;
    let text = '';
    if (reader) {
      const decoder = new TextDecoder();
      let totalBytes = 0;
      while (totalBytes < MAX_READ_BYTES) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        text += decoder.decode(value, { stream: true });
        if (/<(?:rss|feed)\b/i.test(text) && (/<enclosure\b/i.test(text) || /<item\b/i.test(text) || /<entry\b/i.test(text))) {
          if (extractArtworkFromXml(text)) break;
        }
      }
      try { await reader.cancel(); } catch (_) {}
    } else {
      text = await res.text();
    }
    const hasFeedRoot = /<(?:rss|feed)\b/i.test(text);
    if (!hasFeedRoot) {
      return { ok: false, reason: 'Not RSS/Atom XML' };
    }

    const hasAudioOrItems = /<enclosure\b/i.test(text) || /<item\b/i.test(text) || /<entry\b/i.test(text);
    if (!hasAudioOrItems) {
      return { ok: false, reason: 'No items/enclosures found' };
    }

    const artwork = extractArtworkFromXml(text);
    return { ok: true, artwork };
  } catch (err) {
    return { ok: false, reason: err?.name === 'TimeoutError' ? 'Timeout (8s)' : (err?.message || 'Fetch error') };
  }
}

async function runPool(items, concurrency, worker) {
  const queue = [...items];
  const workers = Array(Math.min(concurrency, queue.length)).fill(0).map(async () => {
    while (queue.length > 0) {
      const item = queue.shift();
      if (item !== undefined) await worker(item);
    }
  });
  await Promise.all(workers);
}

const indexPath = path.join(catalogsDir, 'index.json');
const indexJson = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
const validTopicsByCat = new Map();
for (const cat of indexJson) {
  const topics = new Set((cat.subtopics || []).map(s => s.id).filter(id => id !== 'all'));
  validTopicsByCat.set(cat.id, topics);
}

const categoryFiles = fs.readdirSync(catalogsDir)
  .filter(f => f.endsWith('.json') && f !== 'index.json')
  .map(f => ({ filePath: path.join(catalogsDir, f), id: f.replace(/\.json$/, ''), kind: 'category' }));

const langFiles = fs.existsSync(langDir)
  ? fs.readdirSync(langDir)
      .filter(f => f.endsWith('.json'))
      .map(f => ({ filePath: path.join(langDir, f), id: f.replace(/\.json$/, ''), kind: 'lang' }))
  : [];

const allFiles = [...categoryFiles, ...langFiles];
const uniqueUrls = new Set();

for (const file of allFiles) {
  const data = JSON.parse(fs.readFileSync(file.filePath, 'utf8'));
  for (const show of (data.shows || [])) {
    if (show.feed) uniqueUrls.add(show.feed);
  }
}
for (const cat of indexJson) {
  for (const feat of (cat.featured || [])) {
    if (feat.feed) uniqueUrls.add(feat.feed);
  }
}

console.log(`Validating ${uniqueUrls.size} unique RSS feeds across ${allFiles.length} catalog files...`);
const validationCache = new Map();
let checked = 0;

await runPool([...uniqueUrls], CONCURRENCY, async (url) => {
  const result = await validateFeedUrl(url);
  validationCache.set(url, result);
  checked++;
  if (checked % 50 === 0 || checked === uniqueUrls.size) {
    console.log(`  Checked ${checked}/${uniqueUrls.size} feeds...`);
  }
});

const droppedReport = [];
const topicWarnings = [];

for (const file of allFiles) {
  const data = JSON.parse(fs.readFileSync(file.filePath, 'utf8'));
  const seen = new Set();
  const kept = [];

  for (const show of (data.shows || [])) {
    if (!show.feed || seen.has(show.feed)) {
      droppedReport.push({ file: path.basename(file.filePath), title: show.title, feed: show.feed, reason: 'Duplicate or missing feed' });
      continue;
    }
    seen.add(show.feed);

    const check = validationCache.get(show.feed);
    if (!check || !check.ok) {
      droppedReport.push({ file: path.basename(file.filePath), title: show.title, feed: show.feed, reason: check?.reason || 'Unknown error' });
      continue;
    }

    if (file.kind === 'category') {
      const validTopics = validTopicsByCat.get(file.id);
      if (validTopics && show.topic && !validTopics.has(show.topic)) {
        topicWarnings.push({ file: path.basename(file.filePath), title: show.title, topic: show.topic });
      }
    }

    let currentArt = normalizeArtworkUrl(show.artwork || '');
    const isSmallItunesArt = currentArt.includes('mzstatic.com') && currentArt.includes('100x100bb');
    if (!isSmallItunesArt) {
      const itunesArt = await lookupItunesArtwork100(show.title, show.feed);
      if (itunesArt) {
        currentArt = itunesArt;
      } else if (!currentArt && check.artwork) {
        currentArt = normalizeArtworkUrl(check.artwork);
      }
    }
    if (currentArt) {
      show.artwork = currentArt;
    }
    kept.push(show);
  }

  data.shows = kept;
  data.totalShows = kept.length;
  fs.writeFileSync(file.filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

for (const cat of indexJson) {
  const catFile = categoryFiles.find(f => f.id === cat.id);
  if (catFile) {
    const catData = JSON.parse(fs.readFileSync(catFile.filePath, 'utf8'));
    cat.totalShows = catData.totalShows;
  }
  if (Array.isArray(cat.featured)) {
    const updatedFeatured = [];
    for (const f of cat.featured) {
      const check = validationCache.get(f.feed);
      if (!check || !check.ok) continue;
      let art = normalizeArtworkUrl(f.artwork || '');
      const isSmallItunesArt = art.includes('mzstatic.com') && art.includes('100x100bb');
      if (!isSmallItunesArt) {
        const itunesArt = await lookupItunesArtwork100(f.title, f.feed);
        if (itunesArt) {
          art = itunesArt;
        } else if (!art && check?.artwork) {
          art = normalizeArtworkUrl(check.artwork);
        }
      }
      updatedFeatured.push(art ? { ...f, artwork: art } : f);
    }
    cat.featured = updatedFeatured;
  }
}

fs.writeFileSync(indexPath, JSON.stringify(indexJson, null, 2) + '\n', 'utf8');

let stateDomSrc = fs.readFileSync(stateDomPath, 'utf8');
const startMarker = 'const CURATED_CATEGORIES = [';
const endMarker = '\n];\n';
const startIdx = stateDomSrc.indexOf(startMarker);
const endIdx = stateDomSrc.indexOf(endMarker, startIdx);
if (startIdx !== -1 && endIdx !== -1) {
  const newBlock = 'const CURATED_CATEGORIES = ' + JSON.stringify(indexJson, null, 2) + ';';
  stateDomSrc = stateDomSrc.slice(0, startIdx) + newBlock + stateDomSrc.slice(endIdx + endMarker.length - 1);
  fs.writeFileSync(stateDomPath, stateDomSrc, 'utf8');
}

console.log(`\nValidation complete:`);
console.log(`  Valid unique feeds: ${[...validationCache.values()].filter(v => v.ok).length}/${uniqueUrls.size}`);
console.log(`  Dropped entries: ${droppedReport.length}`);
if (droppedReport.length > 0) {
  for (const d of droppedReport) {
    console.log(`    - [${d.file}] ${d.title} (${d.feed}) -> ${d.reason}`);
  }
}
if (topicWarnings.length > 0) {
  console.log(`  Topic warnings: ${topicWarnings.length}`);
  for (const w of topicWarnings) {
    console.log(`    - [${w.file}] ${w.title}: invalid topic "${w.topic}"`);
  }
}
