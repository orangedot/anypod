import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const EXPECTED_LANGS = ['en', 'de', 'fr', 'es', 'it', 'nl', 'sv', 'no', 'da', 'fi', 'pl', 'pt', 'uk', 'ca'];
const i18nPath = path.resolve('public/shared/i18n.js');
const localesDir = path.resolve('public/shared/locales');
const code = fs.readFileSync(i18nPath, 'utf8');

const sandbox = { window: { navigator: { language: 'en' } } };
vm.runInNewContext(code, sandbox);

const api = sandbox.window.AnypodI18n;
if (!api || !api.DICTIONARIES || !api.DICTIONARIES.en || !Array.isArray(api.SUPPORTED_LANGS)) {
  console.error('verify-i18n: AnypodI18n.DICTIONARIES.en or SUPPORTED_LANGS missing.');
  process.exit(1);
}

for (const lang of EXPECTED_LANGS) {
  if (!api.SUPPORTED_LANGS.includes(lang)) {
    console.error(`verify-i18n: Missing language in SUPPORTED_LANGS: ${lang}`);
    process.exit(1);
  }
}

const extractPlaceholders = (str) => {
  const matches = String(str).match(/\{[a-zA-Z0-9_]+\}/g) || [];
  return [...new Set(matches)].sort().join(',');
};

const enDict = api.DICTIONARIES.en;
const enKeys = Object.keys(enDict);
let errors = 0;

for (const lang of EXPECTED_LANGS) {
  if (lang === 'en') continue;
  const localeFile = path.join(localesDir, `${lang}.json`);
  if (!fs.existsSync(localeFile)) {
    console.error(`verify-i18n: Missing locale file ${localeFile}`);
    errors++;
    continue;
  }
  let dict;
  try {
    dict = JSON.parse(fs.readFileSync(localeFile, 'utf8'));
  } catch (err) {
    console.error(`verify-i18n: Invalid JSON in ${localeFile}: ${err.message}`);
    errors++;
    continue;
  }
  for (const key of enKeys) {
    const val = dict[key];
    if (typeof val !== 'string' || !val.trim()) {
      console.error(`verify-i18n: [${lang}] missing or empty key "${key}"`);
      errors++;
      continue;
    }
    const enPh = extractPlaceholders(enDict[key]);
    const langPh = extractPlaceholders(val);
    if (enPh !== langPh) {
      console.error(`verify-i18n: [${lang}] placeholder mismatch for "${key}": expected [${enPh}], got [${langPh}]`);
      errors++;
    }
  }
}

if (errors > 0) {
  console.error(`verify-i18n: Failed with ${errors} error(s).`);
  process.exit(1);
}

console.log(`verify-i18n: OK (${EXPECTED_LANGS.length} languages x ${enKeys.length} keys verified across i18n.js + locales/*.json).`);
