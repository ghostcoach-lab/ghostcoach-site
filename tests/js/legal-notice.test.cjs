const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const test = require('node:test');

const root = path.join(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const notice = read('legal-notice/index.html');

test('legal notice shows the same business details as Terms and Privacy', () => {
  for (const detail of ['Zandweg 27, 3962 EA Wijk bij Duurstede', '42092743', 'NL005494142B97', 'Amsterdam']) {
    assert.ok(notice.includes(detail), detail + ' missing from the legal notice');
    assert.ok(read('terms/index.html').includes(detail), detail + ' missing from Terms');
    assert.ok(read('privacy/index.html').includes(detail), detail + ' missing from Privacy');
  }
});

test('legal notice is indexable, has its own canonical URL, and is in the sitemap', () => {
  assert.match(notice, /<link rel="canonical" href="https:\/\/getghostcoach\.com\/legal-notice\/">/);
  assert.match(notice, /<meta name="robots" content="index,follow">/);
  assert.match(read('sitemap.xml'), /<loc>https:\/\/getghostcoach\.com\/legal-notice\/<\/loc>/);
});

test('legal pages link to the legal notice from their footer', () => {
  for (const p of ['terms', 'privacy', 'cookies', 'contact', 'legal-notice']) {
    assert.ok(read(p + '/index.html').includes('href="https://getghostcoach.com/legal-notice/"'), p + ' has no footer link');
  }
});

test('legal notice says the UK is not served and prices exclude tax', () => {
  assert.match(notice, /United Kingdom/);
  assert.match(notice, /without tax/);
});
