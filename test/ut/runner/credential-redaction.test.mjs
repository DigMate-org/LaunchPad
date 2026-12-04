import test from 'node:test';
import assert from 'node:assert/strict';
import { publicContent, publicText, Redactor } from '../../../runner/credential-redaction.mjs';
import { exampleJwt, installationToken, maskedInstallation, pgpBlock } from '../../fixtures/public-credentials.mjs';

test('only exact registered values and complete allowlisted formats are masked in public text', () => {
  const redactor = new Redactor(), value = 'deployed/+credential&';
  redactor.add(value);
  const forms = [
    value,
    encodeURIComponent(value),
    encodeURIComponent(value).toLowerCase(),
    'deployed%2F%2bcredential%26',
    '%64eployed%2f%2bcredential%26',
    Buffer.from(value).toString('base64'),
    Buffer.from(value).toString('base64url'),
  ];
  const tokenShapes = [...'pousr'].map(c => 'gh'+c+'_'+'X'.repeat(30)).concat([
    'github_pat_'+'0'.repeat(22), 'sk-'+'a'.repeat(20), 'AKIA'+'X'.repeat(16), 'ASIA'+'0'.repeat(16), 'AIza'+'_'.repeat(35),
    ...[...'baprs'].map(c => 'xox'+c+'-'+'A'.repeat(10)), 'glpat-'+'Z'.repeat(20), 'rrt_'+'_'.repeat(16),
    'rrt_'+'I'.repeat(12)+'.'+'S'.repeat(43), installationToken, maskedInstallation]);
  const shapes = [...tokenShapes, pgpBlock, '-----BEGIN RSA PRIVATE KEY-----\nfirst\nsecond\n-----END RSA PRIVATE KEY-----'];
  for (const token of tokenShapes) assert.equal(publicText('identifier_'+token, redactor), 'identifier_'+token);
  for (const item of [...forms, ...shapes]) assert.equal(publicText('before '+item+' after', redactor), 'before [REDACTED] after');
  for (const item of [...shapes,...forms.slice(1)]) assert.equal(redactor.text(item), item);
  assert.equal(redactor.text(value), '[REDACTED]');
  assert.equal(publicText('example '+exampleJwt+'.', redactor), 'example '+exampleJwt+'.');
  redactor.add(exampleJwt);
  assert.equal(publicText('registered '+exampleJwt+'.', redactor), 'registered [REDACTED].');
  for (const prefix of ['Token: ', '\\n', '\x1b[1m']) {
    assert.equal(publicText(prefix+maskedInstallation+'.', redactor), prefix+'[REDACTED].');
  }
  assert.deepEqual(publicContent({body: forms, max_tokens: 12}, redactor), {body: forms.map(() => '[REDACTED]'), max_tokens: 12});
});

test('identifiers, public certificates, incomplete PEM and arbitrary Base64 keep their surrounding bytes', () => {
  const redactor = new Redactor(), secret = 'the registered token'; redactor.add(secret);
  const pem = '-----BEGIN RSA PRIVATE KEY-----';
  const folded = Buffer.from('prefix '+secret+' suffix').toString('base64').match(/.{1,8}/g).join('\r\n> ');
  for (const text of [folded, 'token = "my_custom_identifier_12345"', 'password=hunter2', 'Authorization: Bearer fixture',
    'bot/task-'+'a'.repeat(40), 'cookie: documentation', 'ghp_'+'x'.repeat(29), 'sk-'+'a'.repeat(19), pem+'\nunclosed\n-----END PRIVATE KEY-----',
    '-----BEGIN CERTIFICATE-----\r\npublic\r\n-----END CERTIFICATE-----']) assert.equal(publicText(text, redactor), text);
  const block = pem+'\nvalid\n-----END RSA PRIVATE KEY-----';
  assert.equal(publicText(pem+'\nkeep\n'+block+'\nend', redactor), pem+'\nkeep\n[REDACTED]\nend');
  redactor.add('sk-abcdefghijk');
  assert.equal(publicText('x sk-abcdefghijklmnopqrstuvwxyz y', redactor), 'x [REDACTED] y');
});

test('longest-first publicationPattern prevents shorter percent forms from shadowing longer registered literals', () => {
  const redactor = new Redactor();
  redactor.add('abcd/efgh');
  redactor.add('abcd%2FefghTAIL');
  assert.equal(publicText('abcd%2FefghTAIL', redactor), '[REDACTED]');
  assert.equal(publicText('prefix abcd%2FefghTAIL suffix', redactor), 'prefix [REDACTED] suffix');
  assert.equal(publicText('abcd%2fefgh', redactor), '[REDACTED]');

  const overlapping = new Redactor();
  overlapping.add('secret/part');
  overlapping.add('secret/part+longer=tail');
  assert.equal(publicText('secret%2fpart%2blonger%3dtail', overlapping), '[REDACTED]');
  assert.equal(publicText('secret%2Fpart%2Blonger%3Dtail', overlapping), '[REDACTED]');

  // A registered value that already contains %XX must match case-insensitively and in its decoded form.
  const preEncoded = new Redactor();
  preEncoded.add('abcd%2FefghTAIL');
  assert.equal(publicText('abcd%2FefghTAIL', preEncoded), '[REDACTED]');
  assert.equal(publicText('abcd%2fefghTAIL', preEncoded), '[REDACTED]');
  assert.equal(publicText('abcd/efghTAIL', preEncoded), '[REDACTED]');
  assert.equal(publicText('%61bcd%2fefghTAIL', preEncoded), '[REDACTED]');
});

test('publicText handles multi-megabyte text containing %XX without whole-file mapping overhead and redacts across chunk boundaries', () => {
  const redactor = new Redactor();
  redactor.add('secret/cross+chunk=9988');
  const row = '2026-12-04,suite,case%20name,pass,12.3,https://example.com/run/1\n';
  const largeClean = row.repeat(Math.ceil((2 * 1024 * 1024) / row.length));
  const t0 = performance.now();
  assert.equal(publicText(largeClean, redactor), largeClean);
  const elapsedClean = performance.now() - t0;
  assert.ok(elapsedClean < 2000, `clean 2 MiB %XX scan unexpectedly slow: ${elapsedClean.toFixed(1)} ms`);

  // Secret placed right across the 64 KiB chunk boundary in lowercase/over-encoded percent form must still be redacted.
  const prefix = row.repeat(Math.floor(65530 / row.length));
  const tainted = prefix + 'k=%73ecret%2fcross%2bchunk%3d9988\n' + row.repeat(200);
  const redacted = publicText(tainted, redactor);
  assert.ok(!redacted.includes('%73ecret'), 'percent-encoded secret across chunk boundary must be redacted');
  assert.ok(redacted.includes('k=[REDACTED]\n'));

  // Multi-chunk PEM block (> 70 KiB between percent-encoded BEGIN and literal END) must still be redacted end-to-end.
  const bigPem = 'before -----%42EGIN RSA PRIVATE KEY-----\n' + 'A'.repeat(75000) + '\n-----END RSA PRIVATE KEY----- after';
  assert.equal(publicText(bigPem, redactor), 'before [REDACTED] after');

  // Long non-ASCII credentials whose percent-encoded UTF-8 or percent-encoded base64 exceeds UTF-16 length * 3
  // must still be redacted when straddling the 64 KiB chunk boundary.
  const latinSecret = 'é'.repeat(2000) + 'a';
  const cjkSecret = '中'.repeat(2000) + 'z';
  const unicodeRedactor = new Redactor();
  unicodeRedactor.add(latinSecret);
  unicodeRedactor.add(cjkSecret);
  const overEncodedLatin = '%C3%A9'.repeat(2000) + '%61';
  const overEncodedCjk = '%E4%B8%AD'.repeat(2000) + '%7a';
  const overEncodedB64 = Buffer.from(latinSecret, 'utf8')
    .toString('base64')
    .split('')
    .map(ch => `%${ch.charCodeAt(0).toString(16).padStart(2, '0')}`)
    .join('');
  const doubleEncodedLatin = encodeURIComponent(latinSecret)
    .split('')
    .map(ch => `%${ch.charCodeAt(0).toString(16).padStart(2, '0')}`)
    .join('');
  for (const payload of [overEncodedLatin, overEncodedCjk, overEncodedB64, doubleEncodedLatin]) {
    const straddling = 'x'.repeat(65436) + payload + ' tail';
    assert.equal(publicText(straddling, unicodeRedactor), 'x'.repeat(65436) + '[REDACTED] tail');
  }
});
