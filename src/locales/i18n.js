import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const localeDirectory = path.join(path.dirname(fileURLToPath(import.meta.url)));
const catalogs = Object.fromEntries(['id', 'en'].map((language) => [
  language,
  JSON.parse(fs.readFileSync(path.join(localeDirectory, `${language}.json`), 'utf8')),
]));

export function getLanguage() {
  return String(process.env.BOT_LANG || 'id').trim().toLowerCase() === 'en' ? 'en' : 'id';
}

export function t(key, values = {}) {
  const template = catalogs[getLanguage()][key] || catalogs.id[key] || key;
  return template.replace(/\{(\w+)\}/g, (_match, name) => String(values[name] ?? ''));
}
