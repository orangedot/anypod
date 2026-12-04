#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

const publicDir = path.resolve(import.meta.dirname, '../public');
const failures = [];

function check(condition, msg) {
  if (!condition) failures.push(msg);
}

// 1. Validate sitemap.xml entries and their corresponding HTML files
const sitemapPath = path.join(publicDir, 'sitemap.xml');
const sitemapXml = fs.readFileSync(sitemapPath, 'utf8');
const locs = [...sitemapXml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1].trim());

check(locs.length > 0, 'sitemap.xml must contain at least one <loc>');

const locToFile = {
  'https://anypod.org/': 'index.html',
  'https://anypod.org/studio': 'studio.html',
  'https://anypod.org/dj': 'dj.html',
  'https://anypod.org/sets': 'sets.html',
};

for (const loc of locs) {
  check(!loc.includes('#'), `sitemap.xml <loc> must not contain fragment: ${loc}`);
  check(!loc.endsWith('.html'), `sitemap.xml <loc> must not end with .html: ${loc}`);
  check(!loc.endsWith('.txt'), `sitemap.xml <loc> should not list non-HTML .txt files: ${loc}`);

  const relFile = locToFile[loc];
  check(Boolean(relFile), `Unexpected sitemap.xml <loc> without mapped HTML file: ${loc}`);
  if (!relFile) continue;

  const html = fs.readFileSync(path.join(publicDir, relFile), 'utf8');
  const titleMatch = html.match(/<title>([^<]+)<\/title>/i);
  const descMatch = html.match(/<meta\s+name="description"\s+content="([^"]+)"/i);
  const canonMatch = html.match(/<link\s+rel="canonical"\s+href="([^"]+)"/i);
  const noindexMatch = html.match(/<meta\s+name="robots"\s+content="[^"]*noindex/i);

  check(Boolean(titleMatch && titleMatch[1].trim().length > 5), `${relFile}: missing or too short <title>`);
  check(Boolean(descMatch && descMatch[1].trim().length > 30), `${relFile}: missing or too short <meta name="description">`);
  check(canonMatch && canonMatch[1] === loc, `${relFile}: <link rel="canonical"> (${canonMatch?.[1]}) must match ${loc}`);
  check(!noindexMatch, `${relFile}: must not have noindex`);
}

// 2. Scan public HTML files for internal .html links or #tab hash links
const htmlFiles = ['index.html', 'studio.html', 'dj.html', 'sets.html', 'dj/index.html', 'sets/index.html'];
const forbiddenHrefRe = /href=["'](\/(?:index|studio|dj|sets|audio)\.html|#[a-z-]+)["']/gi;

for (const rel of htmlFiles) {
  const html = fs.readFileSync(path.join(publicDir, rel), 'utf8');
  const matches = [...html.matchAll(forbiddenHrefRe)];
  check(matches.length === 0, `${rel}: found forbidden internal href(s): ${matches.map(m => m[1]).join(', ')}`);
}

// 3. Ensure SPA router & manifest do not emit #discover/#downloads/#favorites/#feeds/#timeline
const stateDomJs = fs.readFileSync(path.join(publicDir, 'app/01-state-and-dom.js'), 'utf8');
check(
  !stateDomJs.includes("replaceState({ tab: defaultTab, feedUrl: null }, '', '#' + defaultTab)"),
  '01-state-and-dom.js: initial replaceState must not append #defaultTab to URL'
);
check(
  !stateDomJs.includes("pushState({ tab, feedUrl }, '', '#' + hash)"),
  '01-state-and-dom.js: navigateTo must not push #tab hashes for non-feed tabs'
);

const manifest = fs.readFileSync(path.join(publicDir, 'manifest.webmanifest'), 'utf8');
check(!manifest.includes('#discover'), 'manifest.webmanifest must not contain #discover fragment');

// 4. Ensure llms.txt uses canonical paths, not redirecting subdomains
const llmsTxt = fs.readFileSync(path.join(publicDir, 'llms.txt'), 'utf8');
check(!llmsTxt.includes('https://dj.anypod.org'), 'llms.txt must link to https://anypod.org/dj instead of redirecting subdomain');
check(!llmsTxt.includes('https://sets.anypod.org'), 'llms.txt must link to https://anypod.org/sets instead of redirecting subdomain');

if (failures.length > 0) {
  console.error('SEO verification failed:\n' + failures.map(f => '  - ' + f).join('\n'));
  process.exit(1);
}

console.log(`SEO verification passed (${locs.length} sitemap URLs, ${htmlFiles.length} HTML files checked).`);
