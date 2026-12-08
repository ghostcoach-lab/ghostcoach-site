const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const test = require('node:test');

const root = path.join(__dirname, '..', '..');
const js = fs.readFileSync(path.join(root, 'js', 'pages', 'account.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'account', 'index.html'), 'utf8');

test('account page has a place for the trial end note, hidden by default', () => {
  assert.match(html, /id="gc-trial-note"[^>]*display:none/);
});

test('trial end is read from users.trial_end in its own query, only while trialing and in the future', () => {
  assert.match(js, /from\('users'\)\.select\('trial_end'\)/);
  assert.match(js, /status === 'trialing' \|\| status === 'trial'/);
  assert.match(js, /end\.getTime\(\) <= Date\.now\(\)/);
  assert.match(js, /Cancel before this time and you pay nothing/);
});

test('the main account query is unchanged, so a trial_end problem cannot break the page', () => {
  assert.match(js, /from\('users'\)\.select\('plan, status, stripe_customer_id'\)/);
});
