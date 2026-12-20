const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const localeDirectory = path.join(__dirname, '..', 'locales');

function readLocale(language) {
  const source = fs.readFileSync(path.join(localeDirectory, `${language}.json`), 'utf8');
  const keys = [...source.matchAll(/^\s*"([^"]+)"\s*:/gm)].map((match) => match[1]);
  assert.equal(new Set(keys).size, keys.length, `${language}.json contains duplicate keys`);
  return JSON.parse(source);
}

test('English and Indonesian locale files have unique, matching keys', () => {
  const english = readLocale('en');
  const indonesian = readLocale('id');

  assert.deepEqual(Object.keys(english).sort(), Object.keys(indonesian).sort());

  const translationKeys = new Set();
  for (const file of ['src/index.html', 'src/renderer.js', 'src/terminalPage.js']) {
    const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    for (const match of source.matchAll(/\bdata-i18n(?:-placeholder|-aria|-title)?="([^"]+)"/g)) {
      translationKeys.add(match[1]);
    }
    for (const match of source.matchAll(/\bt\(['"]([^'"]+)['"]\)/g)) {
      translationKeys.add(match[1]);
    }
  }

  for (const key of translationKeys) {
    assert.ok(Object.hasOwn(english, key), `en.json is missing ${key}`);
    assert.ok(Object.hasOwn(indonesian, key), `id.json is missing ${key}`);
  }
});
