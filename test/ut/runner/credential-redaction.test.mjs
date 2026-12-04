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
