import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../../../dist/storage/database.js';
import {
  BOARD_EXTENSION_LIMITS,
  createBoardExtension,
  parseBoardExtensionRuntimeInput,
  parseBoardExtensionTriggersInput,
  updateBoardExtension,
  validateBoardExtensionCommand,
  validateBoardExtensionOutputDir,
  validateBoardExtensionRoutingMode,
  validateBoardExtensionSlug,
} from '../../../../dist/public-board/extensions.js';
import {
  BOARD_SCRIPTS_LIMITS,
  boardScriptsRevision,
  boardScriptsRoot,
  deleteBoardScript,
  listBoardScripts,
  readBoardScript,
  removeProjectBoardScripts,
  saveBoardScript,
} from '../../../../dist/public-board/scripts.js';
import {
  ALLOWED_APP_OUTPUT_EXTENSIONS,
  buildPublicBoardRedactor,
  scanPublicBoardBuffer,
  scanPublicBoardText,
  validateBoardRelativePath,
} from '../../../../dist/public-board/security-scan.js';
import {
  boardExtensionWebhook,
  claimDueExtensionTriggers,
  matchExtensionWebhookRule,
  matchesBranchPattern,
  matchesPathPattern,
  matchesWorkflowPattern,
} from '../../../../dist/public-board/extension-triggers.js';
import {
  packBoardBundleParts,
  unpackBoardBundlePartToDir,
} from '../../../../dist/public-board/extension-runner.js';
import {
  BoardStagingSecurityError,
  finalizeBoardStaging,
  scanBoardDirectoryFailClosed,
} from '../../../../dist/public-board/redaction-worker.js';

function memStore(t) {
  const store = new Store(':memory:', Buffer.alloc(32, 7));
  t.after(() => store.close());
  return store;
}

test('validateBoardExtensionSlug, command, output_dir, and routing_mode enforce strict static-tab contracts', () => {
  assert.equal(validateBoardExtensionSlug('e2e-nightly'), 'e2e-nightly');
  assert.equal(validateBoardExtensionSlug('  Coverage2  '), 'coverage2');
  for (const bad of ['overview', 'issues', 'prs', 'ci', '', '-leading', 'has_underscore', 'a/b', 'a'.repeat(33)]) {
    assert.throws(() => validateBoardExtensionSlug(bad), err => err?.code === 'invalid_board_extension_slug');
  }

  const secret = 'OBS_SUPER_SECRET_KEY_99887766';
  assert.equal(validateBoardExtensionCommand('bash "$BOARD_SCRIPTS_DIR/build.sh"', [secret]), 'bash "$BOARD_SCRIPTS_DIR/build.sh"');
  assert.throws(
    () => validateBoardExtensionCommand(`python3 build.py --key ${secret}`, [secret]),
    err => err?.code === 'board_extension_secret_in_source',
  );
  assert.throws(
    () => validateBoardExtensionCommand('echo hi\necho bye'),
    err => err?.code === 'invalid_board_extension_command',
  );

  assert.equal(validateBoardExtensionOutputDir(null), null);
  assert.equal(validateBoardExtensionOutputDir(''), null);
  assert.equal(validateBoardExtensionOutputDir('dist'), 'dist');
  assert.equal(validateBoardExtensionOutputDir('./docs/.vitepress/dist/'), 'docs/.vitepress/dist');
  for (const badDir of ['/abs/dist', '../escape', 'a/../b', 'a\\b', '.git/dist']) {
    assert.throws(() => validateBoardExtensionOutputDir(badDir), err => err?.code === 'invalid_board_extension_output_dir' || err?.code === 'forbidden_extension_path');
  }

  assert.equal(validateBoardExtensionRoutingMode('static'), 'static');
  assert.equal(validateBoardExtensionRoutingMode('spa'), 'spa');
  assert.throws(() => validateBoardExtensionRoutingMode('history'), err => err?.code === 'invalid_board_extension_routing_mode');
  assert.throws(() => validateBoardExtensionRoutingMode(undefined), err => err?.code === 'invalid_board_extension_routing_mode');
});

test('independent board scripts store enforces path safety, case-conflict, symlinks, size, fail-closed secrets, and revision tracking', async t => {
  const store = memStore(t);
  store.run(`INSERT INTO accounts(id,name,type,credentials,created_at) VALUES('acc1','App','github_app','{}','2026-01-01T00:00:00Z')`);
  store.run(`INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('101','octo/hello','10','acc1')`);
  const boardDir = mkdtempSync(join(tmpdir(), 'board-scripts-ut-'));
  t.after(() => rmSync(boardDir, { recursive: true, force: true }));

  assert.equal(boardScriptsRevision(store, '101'), 0);
  const emptyList = await listBoardScripts(boardDir, '101');
  assert.deepEqual(emptyList.files, []);
  assert.equal(emptyList.total_bytes, 0);

  // Save executable UTF-8 script in nested dir.
  const saved1 = await saveBoardScript(store, boardDir, '101', {
    path: 'scripts/build.sh',
    content: '#!/usr/bin/env bash\necho ok\n',
    executable: true,
  }, 'u1');
  assert.equal(saved1.script.path, 'scripts/build.sh');
  assert.equal(saved1.script.executable, true);
  assert.equal(boardScriptsRevision(store, '101'), 1);

  const listed1 = await listBoardScripts(boardDir, '101');
  assert.equal(listed1.files.length, 1);
  assert.equal(listed1.files[0].path, 'scripts/build.sh');
  assert.equal(listed1.files[0].executable, true);

  const read1 = await readBoardScript(boardDir, '101', 'scripts/build.sh');
  assert.equal(read1.content, '#!/usr/bin/env bash\necho ok\n');
  assert.equal(read1.encoding, 'utf8');
  assert.equal(read1.executable, true);

  // Case-insensitive conflict rejected.
  await assert.rejects(
    () => saveBoardScript(store, boardDir, '101', { path: 'scripts/BUILD.SH', content: 'echo dup\n' }, 'u1'),
    err => err?.code === 'board_script_path_conflict',
  );

  // Path traversal & forbidden sensitive filenames rejected.
  for (const badPath of ['/etc/passwd', '../escape.sh', 'a\\b.sh', '.env', '.env.local', 'keys.pem', 'tls/server.key', '.git/config', 'ssh/id_rsa']) {
    await assert.rejects(
      () => saveBoardScript(store, boardDir, '101', { path: badPath, content: 'x' }, 'u1'),
      err => ['invalid_extension_path', 'forbidden_extension_path'].includes(err?.code),
      `expected ${badPath} to be rejected`,
    );
  }

  // Secret & presigned URL in UTF-8 or base64 content rejected fail-closed.
  await assert.rejects(
    () => saveBoardScript(store, boardDir, '101', {
      path: 'leak.py',
      content: 'TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz123456"\n',
    }, 'u1'),
    err => err?.code === 'board_script_secret_blocked',
  );
  await assert.rejects(
    () => saveBoardScript(store, boardDir, '101', {
      path: 'leak.bin',
      encoding: 'base64',
      content: Buffer.from('https://s3.example.com/a?X-Amz-Signature=deadbeef1234').toString('base64'),
    }, 'u1'),
    err => err?.code === 'board_script_secret_blocked',
  );

  // Oversized single file rejected.
  await assert.rejects(
    () => saveBoardScript(store, boardDir, '101', {
      path: 'huge.txt',
      content: 'a'.repeat(BOARD_SCRIPTS_LIMITS.max_file_bytes + 1),
    }, 'u1'),
    err => err?.code === 'board_script_file_too_large',
  );

  // Symlink planted inside scripts dir is refused on read/save.
  const root101 = boardScriptsRoot(boardDir, '101');
  symlinkSync('/etc/hosts', join(root101, 'evil-link.txt'));
  await assert.rejects(
    () => readBoardScript(boardDir, '101', 'evil-link.txt'),
    err => err?.code === 'forbidden_extension_path',
  );
  rmSync(join(root101, 'evil-link.txt'));

  // Delete cleans up file and empty parent directory, and bumps revision.
  const del = await deleteBoardScript(store, boardDir, '101', 'scripts/build.sh', 'u1');
  assert.equal(del.deleted, true);
  assert.equal(boardScriptsRevision(store, '101'), 2);
  assert.equal(existsSync(join(root101, 'scripts')), false);

  await saveBoardScript(store, boardDir, '101', { path: 'a.sh', content: 'echo 1\n' }, 'u1');
  assert.equal(existsSync(root101), true);
  await removeProjectBoardScripts(boardDir, '101');
  assert.equal(existsSync(root101), false);
});

test('scanPublicBoardText / scanPublicBoardBuffer / ALLOWED_APP_OUTPUT_EXTENSIONS enforce modern allowlist and fail-closed redaction', () => {
  for (const ext of ['.html', '.htm', '.css', '.js', '.mjs', '.json', '.wasm', '.avif', '.webmanifest', '.xml', '.otf', '.svg', '.woff2']) {
    assert.equal(ALLOWED_APP_OUTPUT_EXTENSIONS.has(ext), true, `expected ${ext} allowed`);
  }
  for (const blocked of ['.map', '.zip', '.tar', '.gz', '.exe', '.sh', '.py']) {
    assert.equal(ALLOWED_APP_OUTPUT_EXTENSIONS.has(blocked), false, `expected ${blocked} blocked`);
  }

  assert.deepEqual(validateBoardRelativePath('assets/app.js', { forbidHidden: true }), { ok: true, path: 'assets/app.js' });
  assert.equal(validateBoardRelativePath('.hidden.json', { forbidHidden: true }).ok, false);
  assert.equal(validateBoardRelativePath('.checkpoint.json', { forbidHidden: false }).ok, true);

  const pem = '-----BEGIN OPENSSH PRIVATE KEY-----\nabcdef\n-----END OPENSSH PRIVATE KEY-----';
  assert.equal(scanPublicBoardText(pem, 'index.html')?.code, 'board_output_private_key_blocked');

  const presignedSamples = [
    'https://bucket.s3.amazonaws.com/report.html?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=deadbeef1234',
    'https://obs.cn-east-3.myhuaweicloud.com/dm/report.html?AccessKeyId=HPUA123456&Expires=1800000000&Signature=abcd1234',
    'https://oss.example.com/a.json?OSSAccessKeyId=LTAI12345&Expires=1800000000&Signature=xyz',
    'https://storage.googleapis.com/b/f?X-Goog-Signature=abc123',
    'https://acct.blob.core.windows.net/c/f?sv=2024-01-01&se=2026-01-01&sp=r&sig=abcdef123',
  ];
  for (const url of presignedSamples) {
    const v = scanPublicBoardText(JSON.stringify({ url }), 'data.json');
    assert.equal(v?.code, 'board_output_presigned_url_blocked', `expected block for ${url}`);
    assert.ok(!v.reason.includes('deadbeef1234') && !v.reason.includes('HPUA123456'), 'reason must not echo secret value');
  }

  const secret = 'my_registered_obs_secret_value_123';
  const prebuilt = buildPublicBoardRedactor([secret]);
  assert.equal(scanPublicBoardBuffer(Buffer.from([0, 1, 2, ...Buffer.from(secret)]), 'img.bin', [secret], { redactor: prebuilt })?.code, 'board_output_secret_blocked');

  // NUL-prefixed binary buffers MUST still run presigned URL and high-confidence token rules.
  const nulPresigned = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00]), Buffer.from('https://obs.example.com/a.png?X-Amz-Signature=deadbeef1234')]);
  assert.equal(scanPublicBoardBuffer(nulPresigned, 'chart.png')?.code, 'board_output_presigned_url_blocked');
  const nulToken = Buffer.concat([Buffer.from([0x00, 0x01, 0x02]), Buffer.from('ghp_abcdefghijklmnopqrstuvwxyz123456')]);
  assert.equal(scanPublicBoardBuffer(nulToken, 'chart.png')?.code, 'board_output_secret_blocked');

  // Encoded forms (base64, base64url, percent-encoding) blocked fail-closed.
  const b64Secret = Buffer.from(secret, 'utf8').toString('base64');
  const b64UrlUnpadded = b64Secret.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const specialSecret = 'secret/with+chars=';
  assert.equal(scanPublicBoardBuffer(Buffer.from(`const x = "${b64Secret}";`), 'assets/app.js', [secret])?.code, 'board_output_secret_blocked');
  assert.equal(scanPublicBoardBuffer(Buffer.from(`token=${b64UrlUnpadded}`), 'leak.txt', [secret])?.code, 'board_output_secret_blocked');
  for (const variant of [encodeURIComponent(specialSecret), 'secret%2fwith%2bchars%3d', 'secret%2Fwith%2bchars%3D', '%73ecret%2fwith%2bchars%3d']) {
    assert.equal(scanPublicBoardBuffer(Buffer.from(`window.q="${variant}";`), 'assets/app.js', [specialSecret])?.code, 'board_output_secret_blocked', variant);
  }
  const preEncodedSecret = 'abcd%2FefghTAIL';
  for (const variant of ['abcd%2FefghTAIL', 'abcd%2fefghTAIL', 'abcd/efghTAIL', '%61bcd%2fefghTAIL']) {
    assert.equal(scanPublicBoardBuffer(Buffer.from(`k=${variant}`), 'assets/app.js', [preEncodedSecret])?.code, 'board_output_secret_blocked', variant);
  }

  assert.equal(scanPublicBoardText(JSON.stringify({ url: 'https://github.com/octo/hello/actions/runs/123', ok: true }), 'data.json', [secret]), null);
});

test('LPBB1 bundle pack/unpack round-trips multi-part static sites, encodes executable flags, and rejects traversal/disallowed extensions', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lpbb1-ut-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const files = [
    { path: 'index.html', bytes: Buffer.from('<!doctype html><h1>Hello</h1>', 'utf8'), executable: false },
    { path: 'assets/app.js', bytes: Buffer.from('console.log("ok");\n', 'utf8'), executable: false },
    { path: 'bin/run.sh', bytes: Buffer.from('#!/bin/sh\necho hi\n', 'utf8'), executable: true },
  ];
  // Force multiple parts via small partRawTarget.
  const parts = packBoardBundleParts(files, 40);
  assert.ok(parts.length >= 2, `expected multiple parts, got ${parts.length}`);

  // Verify the LPBB1 header encodes executable flag=1 for bin/run.sh (used by container script unpacker).
  const lastPart = parts[parts.length - 1];
  const lastPayload = lastPart[6] === 1 ? gunzipSync(lastPart.subarray(7)) : lastPart.subarray(7);
  assert.equal(lastPayload[0], 1, 'expected executable flag 1 in LPBB1 header for bin/run.sh');

  const dest = join(dir, 'unpacked');
  const seenLower = new Set();
  const fileMetas = [];
  let remainingFiles = 100;
  let remainingBytes = 1024 * 1024;
  for (const part of parts) {
    const r = await unpackBoardBundlePartToDir(part, dest, {
      forbidHidden: true,
      maxDecompressedBytes: 1024 * 1024,
      maxRemainingFiles: remainingFiles,
      maxRemainingBytes: remainingBytes,
      maxSingleFileBytes: 1024 * 1024,
      seenLower,
      fileMetas,
    });
    remainingFiles -= r.addedFiles;
    remainingBytes -= r.addedBytes;
  }
  assert.equal(fileMetas.length, 3);
  assert.equal(readFileSync(join(dest, 'index.html'), 'utf8'), '<!doctype html><h1>Hello</h1>');
  // Unpacked outputs on control plane are intentionally written non-executable (0o600).
  assert.equal((statSync(join(dest, 'bin/run.sh')).mode & 0o111), 0);

  // Disallowed extension (.map) rejected when allowedExtensions is enforced.
  const badParts = packBoardBundleParts([
    { path: 'app.js.map', bytes: Buffer.from('{}', 'utf8'), executable: false },
  ]);
  await assert.rejects(
    () => unpackBoardBundlePartToDir(badParts[0], join(dir, 'bad-ext'), {
      forbidHidden: true,
      allowedExtensions: ALLOWED_APP_OUTPUT_EXTENSIONS,
      maxDecompressedBytes: 1024,
      maxRemainingFiles: 10,
      maxRemainingBytes: 1024,
      maxSingleFileBytes: 1024,
      seenLower: new Set(),
      fileMetas: [],
    }),
    err => (err?.runnerCode || err?.code) === 'board_output_unsupported_file_type',
  );

  // Path traversal entry inside bundle rejected.
  const traversalParts = packBoardBundleParts([
    { path: '../escape.html', bytes: Buffer.from('x', 'utf8'), executable: false },
  ]);
  await assert.rejects(
    () => unpackBoardBundlePartToDir(traversalParts[0], join(dir, 'bad-path'), {
      forbidHidden: true,
      allowedExtensions: ALLOWED_APP_OUTPUT_EXTENSIONS,
      maxDecompressedBytes: 1024,
      maxRemainingFiles: 10,
      maxRemainingBytes: 1024,
      maxSingleFileBytes: 1024,
      seenLower: new Set(),
      fileMetas: [],
    }),
    err => (err?.runnerCode || err?.code) === 'invalid_extension_path',
  );
});

test('finalizeBoardStaging and scanBoardDirectoryFailClosed enforce fail-closed scanning, retire legacy data/ext, and isolate tainted slugs', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'board-worker-sec-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const prevDir = join(dir, 'prev');
  const stagingDir = join(dir, 'staging');
  mkdirSync(join(prevDir, 'board/data/ext/old-legacy'), { recursive: true });
  writeFileSync(join(prevDir, 'board/data/snapshot.json'), JSON.stringify({ repository: { name: 'octo/hello' } }));
  writeFileSync(join(prevDir, 'board/data/ext/old-legacy/tab.json'), JSON.stringify({ legacy: true }));

  mkdirSync(join(stagingDir, 'board/apps/docs'), { recursive: true });
  writeFileSync(
    join(stagingDir, 'board/apps/docs/index.html'),
    '<a href="https://obs.example.com/r.html?AccessKeyId=AK123&Signature=SIG456">report</a>',
  );

  // Direct directory scan catches presigned URLs cleanly fail-closed.
  await assert.rejects(
    () => scanBoardDirectoryFailClosed({
      mode: 'scan_directory',
      directory: join(stagingDir, 'board/apps/docs'),
      redactorValues: [],
    }),
    err => err instanceof BoardStagingSecurityError && err.code === 'board_output_presigned_url_blocked',
  );

  await assert.rejects(
    () => finalizeBoardStaging({
      stagingDir,
      prevDir,
      redactorValues: [],
      fullRedaction: false,
      failClosedPrefixes: ['board/apps/docs/'],
    }),
    err => err instanceof BoardStagingSecurityError && err.code === 'board_output_presigned_url_blocked',
  );

  // Isolate tainted slug in board/apps/ while retiring legacy board/data/ext/ from prevDir!
  const prevMixed = join(dir, 'prev-mixed');
  mkdirSync(join(prevMixed, 'board/data/ext/legacy-should-retire'), { recursive: true });
  mkdirSync(join(prevMixed, 'board/apps/bad-app'), { recursive: true });
  mkdirSync(join(prevMixed, 'board/apps/good-app'), { recursive: true });
  writeFileSync(join(prevMixed, 'board/data/snapshot.json'), JSON.stringify({ repository: { name: 'octo/hello' } }));
  writeFileSync(join(prevMixed, 'board/data/ext/legacy-should-retire/tab.json'), '{}');
  writeFileSync(
    join(prevMixed, 'board/apps/bad-app/chart.png'),
    Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00]), Buffer.from('k=abcd%2fefghTAIL')]),
  );
  writeFileSync(join(prevMixed, 'board/apps/bad-app/index.html'), '<h1>bad</h1>');
  writeFileSync(join(prevMixed, 'board/apps/good-app/index.html'), '<h1>good</h1>');
  const stateRoot = join(dir, 'state');
  mkdirSync(join(stateRoot, 'published-apps/bad-app'), { recursive: true });
  writeFileSync(join(stateRoot, 'published-apps/bad-app/index.html'), '<h1>bad</h1>');
  const stagingIsolated = join(dir, 'staging-isolated');
  mkdirSync(join(stagingIsolated, 'board/data'), { recursive: true });
  writeFileSync(join(stagingIsolated, 'board/data/snapshot.json'), JSON.stringify({ repository: { name: 'octo/hello' } }));
  writeFileSync(
    join(stagingIsolated, 'board/data/manifest.json'),
    JSON.stringify({
      schema: 'launchpad.board-manifest/v1',
      extensions: [
        { slug: 'bad-app', published: true },
        { slug: 'good-app', published: true },
      ],
    }),
  );
  const isolatedRes = await finalizeBoardStaging({
    stagingDir: stagingIsolated,
    prevDir: prevMixed,
    redactorValues: ['abcd%2FefghTAIL'],
    fullRedaction: true,
    failClosedPrefixes: ['board/apps/'],
    isolateFailClosedSlugs: true,
    stateRoot,
  });
  assert.deepEqual(isolatedRes.droppedExtensionSlugs, ['bad-app']);
  assert.equal(existsSync(join(stagingIsolated, 'board/data/ext')), false, 'legacy board/data/ext must be retired');
  assert.equal(existsSync(join(stagingIsolated, 'board/apps/bad-app')), false);
  assert.equal(existsSync(join(stateRoot, 'published-apps/bad-app')), false);
  assert.equal(existsSync(join(stagingIsolated, 'board/apps/good-app/index.html')), true);
  const updatedManifest = JSON.parse(readFileSync(join(stagingIsolated, 'board/data/manifest.json'), 'utf8'));
  assert.equal(updatedManifest.extensions.find(e => e.slug === 'bad-app').published, false);
  assert.equal(updatedManifest.extensions.find(e => e.slug === 'good-app').published, true);

  // Long non-ASCII credential over-percent-encoded across the 64 KiB chunk boundary must be rejected.
  const longUnicodeSecret = 'é'.repeat(2000) + 'a';
  const straddlingPayload = 'x'.repeat(65436) + '%C3%A9'.repeat(2000) + '%61 tail';
  assert.equal(scanPublicBoardBuffer(Buffer.from(straddlingPayload, 'utf8'), 'notes.txt', [longUnicodeSecret])?.code, 'board_output_secret_blocked');

  // Legal long secrets up to 64 KiB must never crash V8 regex compilation.
  const hugeAscii = 'a'.repeat(25000) + 'Z';
  const hugeLatin = 'é'.repeat(10000) + 'a';
  assert.equal(scanPublicBoardBuffer(Buffer.from('hello world', 'utf8'), 'clean.txt', [hugeAscii, hugeLatin]), null);
  assert.equal(
    scanPublicBoardBuffer(Buffer.from(`x ${'%c3%a9'.repeat(10000)}%61 y`, 'utf8'), 'leak.txt', [hugeAscii, hugeLatin])?.code,
    'board_output_secret_blocked',
  );
});

test('webhook matching (including push paths glob), cooldown coalescing, and cron skip-misfire scheduling work deterministically', t => {
  assert.equal(matchesBranchPattern('release/1.2', 'release/*'), true);
  assert.equal(matchesBranchPattern('release/v1.0', 'release/v1.*'), true);
  assert.equal(matchesBranchPattern('release/v1x0', 'release/v1.*'), false);
  assert.equal(matchesBranchPattern('main', 'release/*'), false);
  const t0 = performance.now();
  assert.equal(matchesBranchPattern('a'.repeat(100), '*a'.repeat(20) + 'b'), false);
  assert.ok(performance.now() - t0 < 50, 'matchesBranchPattern took too long on adversarial wildcard input');
  assert.equal(matchesWorkflowPattern('Nightly E2E', '.github/workflows/ui-e2e-full-nightly.yml', 'ui-e2e-full-nightly.yml'), true);

  // Path glob matching (`*` single-segment vs `**` multi-segment, linear time).
  assert.equal(matchesPathPattern('docs/guide/intro.md', 'docs/**'), true);
  assert.equal(matchesPathPattern('docs/intro.md', 'docs/**'), true);
  assert.equal(matchesPathPattern('docs/guide/intro.md', 'docs/*.md'), false);
  assert.equal(matchesPathPattern('docs/intro.md', 'docs/*.md'), true);
  assert.equal(matchesPathPattern('src/app/page.tsx', '**/page.tsx'), true);
  assert.equal(matchesPathPattern('page.tsx', '**/page.tsx'), true);
  assert.equal(matchesPathPattern('README.md', 'docs/**'), false);
  const tp0 = performance.now();
  assert.equal(matchesPathPattern('a/'.repeat(40) + 'x', '**/a/**/a/**/a/**/b'), false);
  assert.ok(performance.now() - tp0 < 50, 'matchesPathPattern took too long on adversarial glob input');

  // Push webhook with paths filter matches only when at least one changed file matches.
  const pushHit = matchExtensionWebhookRule(
    { event: 'push', branch: 'main', paths: ['docs/**', 'web/*.html'] },
    'push',
    {
      ref: 'refs/heads/main',
      after: 'd'.repeat(40),
      commits: [{ added: ['docs/guide/start.md'], modified: ['README.md'], removed: [] }],
    },
  );
  assert.ok(pushHit?.matched);
  assert.deepEqual(pushHit.trigger.changed_files, ['docs/guide/start.md', 'README.md']);

  const pushMiss = matchExtensionWebhookRule(
    { event: 'push', branch: 'main', paths: ['docs/**'] },
    'push',
    {
      ref: 'refs/heads/main',
      after: 'd'.repeat(40),
      commits: [{ added: [], modified: ['src/index.ts'], removed: [] }],
    },
  );
  assert.equal(pushMiss, null);

  // Full store test for cooldown coalescing + Cron skip misfire.
  const store = memStore(t);
  store.run(`INSERT INTO accounts(id,name,type,credentials,created_at) VALUES('acc1','App','github_app','{}','2026-01-01T00:00:00Z')`);
  store.run(`INSERT INTO installed_repositories(account_id,repository_id,installation_id,full_name,owner_id,owner_login,private,installed,synced_at)
    VALUES('acc1','101','1','octo/hello','10','octo',0,1,'2026-01-01T00:00:00Z')`);

  // Without an independent public board origin, enabling a static tab fails with 409 board_origin_required,
  // while saving a disabled draft succeeds and webhook/schedule triggers stay inert.
  assert.throws(
    () => createBoardExtension(store, '101', {
      slug: 'e2e',
      title: 'E2E',
      enabled: true,
      command: 'node build.mjs',
    }, 'u1'),
    err => err?.status === 409 && err?.code === 'board_origin_required',
  );
  const draftWithoutOrigin = createBoardExtension(store, '101', {
    slug: 'draft-only',
    title: 'Draft Only',
    enabled: false,
    command: 'node build.mjs',
  }, 'u1');
  assert.equal(draftWithoutOrigin.enabled, false);
  assert.equal(boardExtensionWebhook(store, 'acc1', 'push', {
    ref: 'refs/heads/main',
    after: 'b'.repeat(40),
    repository: { id: 101 },
    commits: [{ added: ['docs/index.md'], modified: [], removed: [] }],
  }, { now: 100_000 }).length, 0);
  assert.equal(claimDueExtensionTriggers(store, 200_000).length, 0);

  // Configure independent board origin to unlock enabled static tabs and triggers.
  store.run(
    "INSERT INTO settings(key, value) VALUES('public_board.origin', ?)",
    JSON.stringify({ origin: 'https://boards.example.com', checked_at: '2026-01-01T00:00:00Z' }),
  );

  const created = createBoardExtension(store, '101', {
    slug: 'docs',
    title: 'Docs',
    command: 'npm run build',
    output_dir: 'dist',
    routing_mode: 'static',
    triggers: {
      webhooks: [{ event: 'push', branch: 'main', paths: ['docs/**'] }],
      schedule: { cron: '0 * * * *', timezone: 'UTC' },
      cooldown_ms: 60_000,
    },
  }, 'u1');

  store.run('UPDATE public_board_extensions SET last_collected_at=100000, next_scheduled_at=9999999999999 WHERE id=?', created.id);
  const matched = boardExtensionWebhook(store, 'acc1', 'push', {
    ref: 'refs/heads/main',
    after: 'b'.repeat(40),
    repository: { id: 101 },
    commits: [{ added: ['docs/index.md'], modified: [], removed: [] }],
  }, { now: 110_000 });
  assert.deepEqual(matched, [created.id]);

  assert.equal(claimDueExtensionTriggers(store, 120_000).length, 0);
  const claimed1 = claimDueExtensionTriggers(store, 160_000);
  assert.equal(claimed1.length, 1);
  assert.equal(claimed1[0].triggerKind, 'webhook');
  assert.equal(claimed1[0].triggerRef, 'push:' + 'b'.repeat(12));

  // Cron misfire 'skip' fires once and skips to next future slot.
  const oneAm = Date.UTC(2026, 11, 3, 1, 0, 0);
  const nineThirty = Date.UTC(2026, 11, 3, 9, 30, 0);
  const tenAm = Date.UTC(2026, 11, 3, 10, 0, 0);
  store.run('UPDATE public_board_extensions SET next_scheduled_at=?, last_collected_at=NULL WHERE id=?', oneAm, created.id);
  const claimedCron = claimDueExtensionTriggers(store, nineThirty);
  assert.equal(claimedCron.length, 1);
  assert.equal(claimedCron[0].triggerKind, 'schedule');
  assert.equal(Number(store.get('SELECT next_scheduled_at FROM public_board_extensions WHERE id=?', created.id).next_scheduled_at), tenAm);
  assert.equal(claimDueExtensionTriggers(store, nineThirty + 1000).length, 0);
});

test('runtime input enforces 50 MiB project-admin / 200 MiB super-admin ceilings and independent origin gate on enable', t => {
  assert.equal(parseBoardExtensionRuntimeInput({ max_output_bytes: 50 * 1024 * 1024 }, undefined, { isSuperAdmin: false }).max_output_bytes, 50 * 1024 * 1024);
  assert.throws(
    () => parseBoardExtensionRuntimeInput({ max_output_bytes: 80 * 1024 * 1024 }, undefined, { isSuperAdmin: false }),
    err => err?.code === 'board_extension_output_limit_super_admin_only',
  );
  assert.equal(parseBoardExtensionRuntimeInput({ max_output_bytes: 200 * 1024 * 1024 }, undefined, { isSuperAdmin: true }).max_output_bytes, 200 * 1024 * 1024);

  assert.throws(
    () => parseBoardExtensionTriggersInput({ schedule: { cron: 'bad cron', timezone: 'UTC' } }),
    err => err?.code === 'invalid_schedule_cron',
  );
  assert.throws(
    () => parseBoardExtensionTriggersInput({ schedule: { cron: '0 4 * * *', timezone: 'Mars/Phobos' } }),
    err => err?.code === 'invalid_schedule_timezone',
  );

  // Creating enabled tab without independent origin fails with 409 board_origin_required; disabled draft succeeds.
  const store = memStore(t);
  store.run(`INSERT INTO accounts(id,name,type,credentials,created_at) VALUES('acc1','App','github_app','{}','2026-01-01T00:00:00Z')`);
  store.run(`INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('101','octo/hello','10','acc1')`);

  assert.throws(
    () => createBoardExtension(store, '101', { slug: 'docs', title: 'Docs', command: 'npm run build', enabled: true }, 'u1'),
    err => err?.status === 409 && err?.code === 'board_origin_required',
  );
  const draft = createBoardExtension(store, '101', { slug: 'docs', title: 'Docs', command: 'npm run build', enabled: false }, 'u1');
  assert.equal(draft.enabled, false);
  assert.equal(draft.command, 'npm run build');

  assert.throws(
    () => updateBoardExtension(store, '101', 'docs', { expected_revision: 1, enabled: true }, 'u1'),
    err => err?.status === 409 && err?.code === 'board_origin_required',
  );
});

test('SQLite startup migration smoothly converts legacy declarative/versioned tables to single static-site mode idempotently', t => {
  const dir = mkdtempSync(join(tmpdir(), 'board-migrate-ut-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'legacy.sqlite');

  // Seed a legacy SQLite DB with old render_mode / active_version / public_board_extension_versions / runs.version schema.
  const raw = new DatabaseSync(dbPath);
  raw.exec(`
    CREATE TABLE public_board_extensions(
      id TEXT PRIMARY KEY,
      repository_id TEXT NOT NULL,
      slug TEXT NOT NULL,
      title TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 100,
      enabled INTEGER NOT NULL DEFAULT 1,
      render_mode TEXT NOT NULL DEFAULT 'declarative',
      active_version INTEGER NOT NULL DEFAULT 1,
      latest_version INTEGER NOT NULL DEFAULT 1,
      revision INTEGER NOT NULL DEFAULT 1,
      triggers_json TEXT NOT NULL DEFAULT '{}',
      runtime_json TEXT NOT NULL DEFAULT '{}',
      next_scheduled_at INTEGER,
      pending_trigger_json TEXT,
      pending_trigger_at INTEGER,
      last_collected_at INTEGER,
      last_status TEXT,
      last_error TEXT,
      created_by TEXT NOT NULL,
      updated_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(repository_id, slug)
    );
    CREATE TABLE public_board_extension_versions(
      extension_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      content_hash TEXT NOT NULL,
      entry_command TEXT NOT NULL,
      files_json TEXT NOT NULL,
      file_count INTEGER NOT NULL DEFAULT 0,
      total_bytes INTEGER NOT NULL DEFAULT 0,
      summary TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY(extension_id, version)
    );
    CREATE TABLE public_board_extension_runs(
      id TEXT PRIMARY KEY,
      extension_id TEXT NOT NULL,
      repository_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      mode TEXT NOT NULL,
      trigger_kind TEXT NOT NULL,
      trigger_ref TEXT,
      status TEXT NOT NULL,
      started_at INTEGER,
      finished_at INTEGER,
      duration_ms INTEGER,
      output_bytes INTEGER NOT NULL DEFAULT 0,
      output_files INTEGER NOT NULL DEFAULT 0,
      log_excerpt TEXT,
      preview_json TEXT,
      error_code TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL
    );
  `);
  raw.prepare(`INSERT INTO public_board_extensions(id,repository_id,slug,title,sort_order,enabled,render_mode,active_version,latest_version,revision,triggers_json,runtime_json,created_by,updated_by,created_at,updated_at)
    VALUES('ext-legacy','101','e2e','Legacy E2E',10,1,'custom_app',2,2,3,'{}','{"timeout_seconds":120,"checkout_default_branch":true}','u1','u1','2026-01-01T00:00:00Z','2026-01-02T00:00:00Z')`).run();
  raw.prepare(`INSERT INTO public_board_extension_versions(extension_id,version,content_hash,entry_command,files_json,file_count,total_bytes,summary,created_by,created_at)
    VALUES('ext-legacy',1,'h1','python3 v1.py','[]',1,10,'v1','u1','2026-01-01T00:00:00Z')`).run();
  raw.prepare(`INSERT INTO public_board_extension_versions(extension_id,version,content_hash,entry_command,files_json,file_count,total_bytes,summary,created_by,created_at)
    VALUES('ext-legacy',2,'h2','bash "$BOARD_SCRIPTS_DIR/v2.sh"','[]',1,12,'v2','u1','2026-01-02T00:00:00Z')`).run();
  raw.prepare(`INSERT INTO public_board_extension_runs(id,extension_id,repository_id,version,mode,trigger_kind,status,output_bytes,output_files,created_at)
    VALUES('run-1','ext-legacy','101',2,'publish','manual','succeeded',2048,4,'2026-01-02T01:00:00Z')`).run();
  raw.close();

  // First open migrates smoothly.
  const store1 = new Store(dbPath, Buffer.alloc(32, 8));
  assert.equal(store1.hasTable('public_board_extension_versions'), false);
  const extRow = store1.get('SELECT * FROM public_board_extensions WHERE id=?', 'ext-legacy');
  assert.equal(extRow.command, 'bash "$BOARD_SCRIPTS_DIR/v2.sh"');
  assert.equal(extRow.routing_mode, 'static');
  assert.equal(extRow.output_dir, null);
  assert.equal('render_mode' in extRow, false);
  assert.equal('active_version' in extRow, false);
  const runRow = store1.get('SELECT * FROM public_board_extension_runs WHERE id=?', 'run-1');
  assert.equal(runRow.status, 'succeeded');
  assert.equal(runRow.output_bytes, 2048);
  assert.equal('version' in runRow, false);
  store1.close();

  // Second open is completely idempotent.
  const store2 = new Store(dbPath, Buffer.alloc(32, 8));
  t.after(() => store2.close());
  assert.equal(store2.hasTable('public_board_extension_versions'), false);
  assert.equal(store2.get('SELECT command FROM public_board_extensions WHERE id=?', 'ext-legacy').command, 'bash "$BOARD_SCRIPTS_DIR/v2.sh"');
});
