const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const test = require('node:test');

const root = path.join(__dirname, '..', '..');
const terms = fs.readFileSync(path.join(root, 'terms', 'index.html'), 'utf8');
const payment = fs.readFileSync(path.join(root, 'payment', 'index.html'), 'utf8');

const MONTHS = { January: '01', February: '02', March: '03', April: '04', May: '05', June: '06', July: '07', August: '08', September: '09', October: '10', November: '11', December: '12' };

test('TERMS_VERSION on /payment/ equals the "Last updated" date on /terms/', () => {
  const m = terms.match(/<strong>Last updated:<\/strong>\s*(\d{1,2}) (\w+) (\d{4})/);
  assert.ok(m, 'Last updated date not found in terms');
  const iso = `${m[3]}-${MONTHS[m[2]]}-${m[1].padStart(2, '0')}`;
  const v = payment.match(/var TERMS_VERSION = '([^']+)'/);
  assert.ok(v, 'TERMS_VERSION not found in payment page');
  assert.equal(v[1], iso, 'Update TERMS_VERSION in payment/index.html when the Terms change');
});

test('Terms sections 9.2 and 9.5 cited on the payment page still exist and say what the copy says', () => {
  assert.match(terms, /9\.2 <strong>Express waiver of withdrawal right/);
  assert.match(terms, /9\.5 <strong>Lifetime plans/);
  assert.match(terms, /30-day money-back on Lifetime/);
  assert.match(payment, /\(Terms 9\.2\)/);
  assert.match(payment, /\(Terms 9\.2, 9\.5\)/);
});

test('payment page hard-codes no price or trial date in the copy', () => {
  const copy = payment.slice(payment.indexOf('function buildDisclosure'), payment.indexOf('function renderDisclosure'));
  assert.doesNotMatch(copy, /US\$\d|\$\d|16 December|\b79\b|\b99\b|\b499\b/);
});

test('payment section: friendly trial copy keeps price, first-charge date, cancel path and the withdrawal waiver', () => {
  assert.match(payment, /You pay nothing today\./);
  assert.match(payment, /Your free trial runs until/);
  assert.match(payment, /Cancel before then under Account → Plan & billing and you won\\'t be charged\./);
  assert.match(payment, /I agree to the Terms\. From ' \+ t\.date \+ ', I\\'ll be charged ' \+ monthlyCharge \+ ' automatically until I cancel\./);
  assert.match(payment, /Give me access right away\. I understand that I lose my 14-day right to withdraw once the service has been fully provided/);
  assert.match(payment, /\(Terms 9\.2\)/);
  assert.match(payment, /Your payment is securely handled by Stripe\. We never see your card number\./);
});

test('Terms and Privacy Policy links on the payment page open in a new tab', () => {
  assert.match(payment, /<a href="\/terms\/" target="_blank" rel="noopener">Terms<\/a>/);
  assert.match(payment, /a\.href = '\/terms\/'; a\.target = '_blank'; a\.rel = 'noopener'/);
  assert.match(payment, /<a href="\/privacy\/" target="_blank" rel="noopener"/);
});
