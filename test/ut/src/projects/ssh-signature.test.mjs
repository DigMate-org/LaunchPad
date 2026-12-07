import test from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import ssh2 from 'ssh2';
import { parseSshPrivateKeyInput, sshPublicKey, sshSignature } from '../../../../dist/projects/ssh-access.js';

// ssh2's generator drops a leading zero byte of some ed25519 keys (about 1 in 250) and then cannot parse them itself;
// ssh-keygen keys are not affected. Draw again until both halves parse.
function generated(type, options) {
  for (;;) {
    const pair = ssh2.utils.generateKeyPairSync(type, options);
    if (!(ssh2.utils.parseKey(pair.private, options?.passphrase) instanceof Error) && !(ssh2.utils.parseKey(pair.public) instanceof Error)) return pair;
  }
}

// What an OpenSSH agent returns for SIGN_REQUEST: string(algorithm) string(signature), with ECDSA as mpint r, mpint s.
function decode(blob) {
  const read = offset => { const length = blob.readUInt32BE(offset); return [blob.subarray(offset + 4, offset + 4 + length), offset + 4 + length]; };
  const [algorithm, next] = read(0), [signature, end] = read(next);
  assert.equal(end, blob.length);
  return { algorithm: algorithm.toString(), signature };
}
const mpints = (data, size) => {
  const out = []; let offset = 0;
  while (offset < data.length) { const length = data.readUInt32BE(offset); out.push(data.subarray(offset + 4, offset + 4 + length)); offset += 4 + length; }
  return Buffer.concat(out.map(value => { const trimmed = value[0] === 0 ? value.subarray(1) : value; return Buffer.concat([Buffer.alloc(size - trimmed.length), trimmed]); }));
};

test('targets sign with their own ed25519, RSA and ECDSA keys in the agent format OpenSSH verifies', () => {
  const data = Buffer.from('session-id and userauth request');
  const cases = [
    ['ed25519', {}, 0, 'ssh-ed25519', null],
    ['rsa', { bits: 2048 }, 0, 'ssh-rsa', 'sha1'],
    ['rsa', { bits: 2048 }, 2, 'rsa-sha2-256', 'sha256'],
    ['rsa', { bits: 2048 }, 4, 'rsa-sha2-512', 'sha512'],
    ['ecdsa', { bits: 256 }, 0, 'ecdsa-sha2-nistp256', 'sha256'],
    ['ecdsa', { bits: 384 }, 0, 'ecdsa-sha2-nistp384', 'sha384'],
    ['ecdsa', { bits: 521 }, 0, 'ecdsa-sha2-nistp521', 'sha512'],
  ];
  for (const [type, options, flags, algorithm, hash] of cases) {
    const pair = generated(type, options), parsed = ssh2.utils.parseKey(pair.public);
    assert.equal(sshPublicKey(pair.private), parsed.getPublicSSH().toString('base64'));
    const decoded = decode(sshSignature(pair.private, data, flags)), key = createPublicKey(parsed.getPublicPEM());
    assert.equal(decoded.algorithm, algorithm);
    const ok = type === 'ecdsa'
      ? verify(hash, data, { key, dsaEncoding: 'ieee-p1363' }, mpints(decoded.signature, Math.ceil(options.bits / 8)))
      : verify(hash, data, key, decoded.signature);
    assert.equal(ok, true, algorithm);
  }
  // Encrypted keys and unsupported formats are refused when registered, never prompted for.
  const encrypted = ssh2.utils.generateKeyPairSync('ed25519', { passphrase: 'secret', cipher: 'aes256-ctr' }).private;
  assert.equal(sshPublicKey(encrypted), null);
  assert.equal(sshPublicKey('-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n'), null);
  assert.throws(() => sshSignature(encrypted, data, 0), /ssh_credential_invalid/);
});

test('parseSshPrivateKeyInput normalizes OpenSSH, PKCS#8, PKCS#1, SEC1 and passphrase-encrypted keys while rejecting unsupported inputs', () => {
  const data = Buffer.from('custom-key-auth-payload');
  const edObj = generateKeyPairSync('ed25519');
  const rsaObj = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const ec256Obj = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const ec384Obj = generateKeyPairSync('ec', { namedCurve: 'secp384r1' });
  const ec521Obj = generateKeyPairSync('ec', { namedCurve: 'secp521r1' });

  const openSshEdEnc = generated('ed25519', { passphrase: 'ed-pass', cipher: 'aes256-ctr' });
  const openSshRsaEnc = generated('rsa', { bits: 2048, passphrase: 'rsa-pass', cipher: 'aes256-ctr' });
  const openSshEcEnc = generated('ecdsa', { bits: 256, passphrase: 'ec-pass', cipher: 'aes256-ctr' });

  const validCases = [
    ['openssh-ed25519-bom-crlf', '\uFEFF' + generated('ed25519').private.replace(/\n/g, '\r\n') + '\r\n', undefined, 'ssh-ed25519'],
    ['openssh-ed25519-encrypted', openSshEdEnc.private, 'ed-pass', 'ssh-ed25519'],
    ['openssh-rsa-encrypted', openSshRsaEnc.private, 'rsa-pass', 'ssh-rsa'],
    ['openssh-ecdsa-encrypted', openSshEcEnc.private, 'ec-pass', 'ecdsa-sha2-nistp256'],
    ['pkcs8-ed25519', edObj.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(), undefined, 'ssh-ed25519'],
    ['pkcs8-ed25519-encrypted', edObj.privateKey.export({ format: 'pem', type: 'pkcs8', cipher: 'aes-256-cbc', passphrase: 'p8-ed' }).toString(), 'p8-ed', 'ssh-ed25519'],
    ['pkcs8-rsa', rsaObj.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(), undefined, 'ssh-rsa'],
    ['pkcs8-rsa-encrypted', rsaObj.privateKey.export({ format: 'pem', type: 'pkcs8', cipher: 'aes-256-cbc', passphrase: 'p8-rsa' }).toString(), 'p8-rsa', 'ssh-rsa'],
    ['pkcs1-rsa-encrypted', rsaObj.privateKey.export({ format: 'pem', type: 'pkcs1', cipher: 'aes-256-cbc', passphrase: 'p1-rsa' }).toString(), 'p1-rsa', 'ssh-rsa'],
    ['pkcs8-ec256', ec256Obj.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(), undefined, 'ecdsa-sha2-nistp256'],
    ['sec1-ec256-encrypted', ec256Obj.privateKey.export({ format: 'pem', type: 'sec1', cipher: 'aes-256-cbc', passphrase: 's1-ec' }).toString(), 's1-ec', 'ecdsa-sha2-nistp256'],
    ['pkcs8-ec384', ec384Obj.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(), undefined, 'ecdsa-sha2-nistp384'],
    ['pkcs8-ec521', ec521Obj.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(), undefined, 'ecdsa-sha2-nistp521'],
  ];

  for (const [label, raw, passphrase, expectedType] of validCases) {
    if (passphrase) {
      assert.deepEqual(parseSshPrivateKeyInput(raw), { ok: false, error: 'ssh_private_key_passphrase_required' }, `${label} without passphrase`);
      assert.deepEqual(parseSshPrivateKeyInput(raw, 'wrong-passphrase'), { ok: false, error: 'ssh_private_key_passphrase_invalid' }, `${label} wrong passphrase`);
    }
    const res = parseSshPrivateKeyInput(raw, passphrase);
    assert.equal(res.ok, true, `${label}: ${JSON.stringify(res)}`);
    assert.equal(res.keyType, expectedType, label);
    assert.equal(sshPublicKey(res.privateKey), res.publicKey, `${label} normalized key parses cleanly without passphrase`);
    // Normalized private key signs cleanly in OpenSSH agent format.
    const sig = decode(sshSignature(res.privateKey, data, expectedType === 'ssh-rsa' ? 2 : 0));
    assert.equal(sig.algorithm, expectedType === 'ssh-rsa' ? 'rsa-sha2-256' : expectedType, label);
  }

  // Unsupported / invalid formats always fail closed with invalid_ssh_credential.
  const secp256k1 = generateKeyPairSync('ec', { namedCurve: 'secp256k1' }).privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  const ed448 = generateKeyPairSync('ed448').privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  for (const [label, bad, pw] of [
    ['empty', '', undefined],
    ['public-openssh', openSshEdEnc.public, undefined],
    ['public-pem', edObj.publicKey.export({ format: 'pem', type: 'spki' }).toString(), undefined],
    ['putty-ppk', 'PuTTY-User-Key-File-2: ssh-rsa\nEncryption: none\n', undefined],
    ['corrupt-encrypted-pkcs8', '-----BEGIN ENCRYPTED PRIVATE KEY-----\nAAAA\n-----END ENCRYPTED PRIVATE KEY-----', 'pw'],
    ['secp256k1', secp256k1, undefined],
    ['ed448', ed448, undefined],
    ['nul-byte', generated('ed25519').private + '\0', undefined],
  ]) {
    assert.deepEqual(parseSshPrivateKeyInput(bad, pw), { ok: false, error: 'invalid_ssh_credential' }, `should reject ${label}`);
  }
});
