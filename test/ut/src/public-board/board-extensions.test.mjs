import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../../../../dist/storage/database.js';
import {
  BOARD_EXTENSION_LIMITS,
  computeExtensionContentHash,
  createBoardExtension,
  listBoardExtensionVersions,
  parseBoardExtensionRuntimeInput,
  parseBoardExtensionTriggersInput,
  updateBoardExtension,
  validateBoardExtensionEntryCommand,
  validateBoardExtensionFiles,
  validateBoardExtensionSlug,
} from '../../../../dist/public-board/extensions.js';
import {
  scanPublicBoardBuffer,
  scanPublicBoardText,
  validateBoardRelativePath,
} from '../../../../dist/public-board/security-scan.js';
import {
  BOARD_TAB_SCHEMA,
  isSafePublicBoardUrl,
  validateBoardTabDocument,
} from '../../../../dist/public-board/tab-schema.js';
import {
  boardExtensionWebhook,
  claimDueExtensionTriggers,
  matchExtensionWebhookRule,
  matchesBranchPattern,
  matchesWorkflowPattern,
} from '../../../../dist/public-board/extension-triggers.js';
import { finalizeBoardStaging, BoardStagingSecurityError } from '../../../../dist/public-board/redaction-worker.js';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function memStore(t) {
  const store = new Store(':memory:', Buffer.alloc(32, 7));
  t.after(() => store.close());
  return store;
}

test('validateBoardExtensionSlug rejects built-in tab names and malformed slugs', () => {
  assert.equal(validateBoardExtensionSlug('e2e-nightly'), 'e2e-nightly');
  assert.equal(validateBoardExtensionSlug('  Coverage2  '), 'coverage2');
  for (const bad of ['overview', 'issues', 'prs', 'ci', '', '-leading', 'has_underscore', 'a/b', 'a'.repeat(33)]) {
    assert.throws(() => validateBoardExtensionSlug(bad), err => err?.code === 'invalid_board_extension_slug');
  }
});

test('validateBoardRelativePath and validateBoardExtensionFiles enforce strict path, size, and secret-in-source rules', () => {
  assert.deepEqual(validateBoardRelativePath('collect.py'), { ok: true, path: 'collect.py' });
  assert.deepEqual(validateBoardRelativePath('app/assets/chart.js', { forbidHidden: true }), { ok: true, path: 'app/assets/chart.js' });

  for (const badPath of [
    '/etc/passwd',
    '../escape.py',
    'sub/../escape.py',
    'a\\b.py',
    '.env',
    '.env.production',
    'config/keys.pem',
    'tls/server.key',
    'ssh/id_rsa',
    '.git/config',
  ]) {
    const res = validateBoardRelativePath(badPath);
    assert.equal(res.ok, false, `expected ${badPath} to be rejected`);
  }
  assert.equal(validateBoardRelativePath('.hidden.json', { forbidHidden: true }).ok, false);
  assert.equal(validateBoardRelativePath('.checkpoint.json', { forbidHidden: false }).ok, true);

  const secret = 'OBS_SUPER_SECRET_KEY_99887766';
  // UTF-8 secret plaintext rejected at write time.
  assert.throws(
    () => validateBoardExtensionFiles([{ path: 'collect.py', content: `AK = "${secret}"\n`, encoding: 'utf8' }], [secret]),
    err => err?.code === 'board_extension_secret_in_source',
  );
  // Base64-encoded secret plaintext also rejected at write time.
  assert.throws(
    () => validateBoardExtensionFiles([{ path: 'blob.bin', content: Buffer.from(`token=${secret}`).toString('base64'), encoding: 'base64' }], [secret]),
    err => err?.code === 'board_extension_secret_in_source',
  );
  // Entry command containing secret plaintext rejected.
  assert.throws(
    () => validateBoardExtensionEntryCommand(`python3 collect.py --key ${secret}`, [secret]),
    err => err?.code === 'board_extension_secret_in_source',
  );
  // Duplicate case-insensitive paths rejected.
  assert.throws(
    () => validateBoardExtensionFiles([
      { path: 'Collect.py', content: 'print(1)', encoding: 'utf8' },
      { path: 'collect.py', content: 'print(2)', encoding: 'utf8' },
    ]),
    err => err?.code === 'duplicate_board_extension_file',
  );
  // Single file > 1 MiB rejected.
  assert.throws(
    () => validateBoardExtensionFiles([{ path: 'big.txt', content: 'x'.repeat(BOARD_EXTENSION_LIMITS.max_file_bytes + 1), encoding: 'utf8' }]),
    err => err?.code === 'board_extension_file_too_large',
  );

  // Content hash is deterministic regardless of input ordering.
  const h1 = computeExtensionContentHash('python3 collect.py', [
    { path: 'b.py', content: '2', encoding: 'utf8' },
    { path: 'a.py', content: '1', encoding: 'utf8' },
  ]);
  const h2 = computeExtensionContentHash('python3 collect.py', [
    { path: 'a.py', content: '1', encoding: 'utf8' },
    { path: 'b.py', content: '2', encoding: 'utf8' },
  ]);
  assert.equal(h1, h2);
});

test('scanPublicBoardText / scanPublicBoardBuffer fail-closed on PEM keys, presigned URLs, and credentials', () => {
  const pem = '-----BEGIN OPENSSH PRIVATE KEY-----\nabcdef\n-----END OPENSSH PRIVATE KEY-----';
  assert.equal(scanPublicBoardText(pem, 'tab.json')?.code, 'board_output_private_key_blocked');

  const presignedSamples = [
    'https://bucket.s3.amazonaws.com/report.html?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=deadbeef1234',
    'https://obs.cn-east-3.myhuaweicloud.com/dm/report.html?AccessKeyId=HPUA123456&Expires=1800000000&Signature=abcd1234',
    'https://oss.example.com/a.json?OSSAccessKeyId=LTAI12345&Expires=1800000000&Signature=xyz',
    'https://storage.googleapis.com/b/f?X-Goog-Signature=abc123',
    'https://acct.blob.core.windows.net/c/f?sv=2024-01-01&se=2026-01-01&sp=r&sig=abcdef123',
  ];
  for (const url of presignedSamples) {
    const v = scanPublicBoardText(JSON.stringify({ url }), 'tab.json');
    assert.equal(v?.code, 'board_output_presigned_url_blocked', `expected block for ${url}`);
    assert.ok(!v.reason.includes('deadbeef1234') && !v.reason.includes('HPUA123456'), 'reason must not echo secret value');
  }

  const secret = 'my_registered_obs_secret_value_123';
  const vSecret = scanPublicBoardBuffer(Buffer.from([0, 1, 2, ...Buffer.from(secret)]), 'img.bin', [secret]);
  assert.equal(vSecret?.code, 'board_output_secret_blocked');

  // NUL-prefixed binary buffers MUST still run presigned URL and high-confidence token pattern rules (no NUL-byte bypass).
  const nulPresigned = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00]), Buffer.from('https://obs.example.com/a.png?X-Amz-Signature=deadbeef1234')]);
  assert.equal(scanPublicBoardBuffer(nulPresigned, 'chart.png')?.code, 'board_output_presigned_url_blocked');
  const nulToken = Buffer.concat([Buffer.from([0x00, 0x01, 0x02]), Buffer.from('ghp_abcdefghijklmnopqrstuvwxyz123456')]);
  assert.equal(scanPublicBoardBuffer(nulToken, 'chart.png')?.code, 'board_output_secret_blocked');

  // Encoded forms (base64, unpadded base64url, uppercase/lowercase/mixed-case/over-encoded URL percent-encoding)
  // of registered secrets MUST be blocked fail-closed in non-JSON files too.
  const b64Secret = Buffer.from(secret, 'utf8').toString('base64');
  const b64UrlUnpadded = b64Secret.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const specialSecret = 'secret/with+chars=';
  const urlEncodedUpper = encodeURIComponent(specialSecret);
  const urlEncodedLower = 'secret%2fwith%2bchars%3d';
  const urlEncodedMixed = 'secret%2Fwith%2bchars%3D';
  const urlEncodedOver = '%73ecret%2fwith%2bchars%3d';
  assert.equal(scanPublicBoardBuffer(Buffer.from(`const x = "${b64Secret}";`), 'pages/leak.js', [secret])?.code, 'board_output_secret_blocked');
  assert.equal(scanPublicBoardBuffer(Buffer.from(`token=${b64UrlUnpadded}`), 'leak.txt', [secret])?.code, 'board_output_secret_blocked');
  for (const variant of [urlEncodedUpper, urlEncodedLower, urlEncodedMixed, urlEncodedOver]) {
    assert.equal(scanPublicBoardBuffer(Buffer.from(`q=${variant}`), 'leak.txt', [specialSecret])?.code, 'board_output_secret_blocked', variant);
    assert.equal(scanPublicBoardBuffer(Buffer.from(`window.q="${variant}";`), 'pages/leak.js', [specialSecret])?.code, 'board_output_secret_blocked', variant);
  }
  // A registered value that already contains %XX escapes must also be blocked when emitted with lowercase hex or decoded.
  const preEncodedSecret = 'abcd%2FefghTAIL';
  for (const variant of ['abcd%2FefghTAIL', 'abcd%2fefghTAIL', 'abcd/efghTAIL', '%61bcd%2fefghTAIL']) {
    assert.equal(scanPublicBoardBuffer(Buffer.from(`k=${variant}`), 'pages/leak.js', [preEncodedSecret])?.code, 'board_output_secret_blocked', variant);
  }

  // Clean public JSON passes cleanly.
  assert.equal(scanPublicBoardText(JSON.stringify({ url: 'https://github.com/octo/hello/actions/runs/123', ok: true }), 'tab.json', [secret]), null);
});

test('validateBoardTabDocument validates all 5 launchpad.board-tab/v1 component types and rejects unsafe URLs / mismatches', () => {
  const validDoc = {
    schema: BOARD_TAB_SCHEMA,
    generated_at: '2026-12-03T04:00:00Z',
    summary: '14-day E2E nightly summary',
    filters: [{ id: 'branch', label: 'Branch', options: ['main', 'release/1.2'], default: 'main' }],
    sections: [
      {
        id: 'overview-kpi',
        type: 'kpi_strip',
        title: 'Latest Run',
        items: [
          { label: 'Pass rate', value: 91.4, unit: '%', delta: '+2.8%', tone: 'good', url: 'https://github.com/octo/hello/actions/runs/1' },
          { label: 'Regressions', value: 0, tone: 'neutral' },
        ],
      },
      {
        id: 'trend',
        type: 'timeseries',
        title: 'Daily Trend',
        x_labels: ['12/01', '12/02'],
        series: [{ name: 'Pass Rate', values: [88.6, 91.4], unit: '%', tone: 'good' }],
        runs: [
          { conclusion: 'success', sha: 'a1b2c3d', url: './pages/run-1.html' },
          { conclusion: 'success', sha: 'e4f5a6b', url: 'https://github.com/octo/hello/actions/runs/2' },
        ],
      },
      {
        id: 'matrix',
        type: 'matrix',
        title: 'Scenario Matrix',
        columns: ['12/01', '12/02'],
        rows: [{
          group: 'Core',
          name: 'Memory retrieval',
          cells: [{ status: 'pass', text: '4.6' }, { status: 'fail', text: '2.1', detail: 'Timeout' }],
        }],
      },
      {
        id: 'issues',
        type: 'grouped_table',
        title: 'Regressions',
        groups: [{
          name: 'Product Failures',
          tone: 'bad',
          columns: ['Scenario', 'Link'],
          rows: [['Export PDF', { text: 'Inspect', url: 'https://github.com/octo/hello/actions/runs/2', tone: 'bad' }]],
        }],
      },
      {
        id: 'coverage',
        type: 'breakdown_tree',
        title: 'Coverage Tree',
        metrics: ['lines', { id: 'branches', label: 'Branches', unit: '%' }],
        entries: [{
          path: 'src/',
          values: { lines: 84.2, branches: 71.0 },
          children: [{ path: 'src/core.ts', values: { lines: 92.1, branches: 80.5 } }],
        }],
      },
    ],
  };

  const okRes = validateBoardTabDocument(validDoc);
  assert.equal(okRes.ok, true);
  if (okRes.ok) {
    assert.equal(okRes.summary.section_count, 5);
    assert.equal(okRes.summary.filter_count, 1);
  }

  // Unsafe URLs rejected.
  assert.equal(isSafePublicBoardUrl('javascript:alert(1)').ok, false);
  assert.equal(isSafePublicBoardUrl('data:text/html,<script>1</script>').ok, false);
  assert.equal(isSafePublicBoardUrl('https://user:pass@example.com/').ok, false);
  assert.equal(isSafePublicBoardUrl('https://obs.example.com/f?X-Amz-Signature=abc').ok, false);
  assert.equal(isSafePublicBoardUrl('../escape.html').ok, false);

  // Length mismatch in timeseries & matrix rejected.
  const badSeries = structuredClone(validDoc);
  badSeries.sections[1].series[0].values = [90];
  const badRes = validateBoardTabDocument(badSeries);
  assert.equal(badRes.ok, false);
  if (!badRes.ok) assert.ok(badRes.errors.some(e => e.code === 'length_mismatch'));

  // Unknown metric in breakdown_tree rejected.
  const badMetric = structuredClone(validDoc);
  badMetric.sections[4].entries[0].values.unknown_metric = 50;
  const badMetricRes = validateBoardTabDocument(badMetric);
  assert.equal(badMetricRes.ok, false);
  if (!badMetricRes.ok) assert.ok(badMetricRes.errors.some(e => e.code === 'unknown_metric'));
});

test('finalizeBoardStaging enforces failClosedPrefixes on extension outputs without leaking secrets', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'board-worker-sec-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const prevDir = join(dir, 'prev');
  const stagingDir = join(dir, 'staging');
  mkdirSync(join(prevDir, 'board/data'), { recursive: true });
  writeFileSync(join(prevDir, 'board/data/snapshot.json'), JSON.stringify({ repository: { name: 'octo/hello' } }));

  mkdirSync(join(stagingDir, 'board/data/ext/e2e'), { recursive: true });
  writeFileSync(
    join(stagingDir, 'board/data/ext/e2e/tab.json'),
    JSON.stringify({ url: 'https://obs.example.com/r.html?AccessKeyId=AK123&Signature=SIG456' }),
  );

  await assert.rejects(
    () => finalizeBoardStaging({
      stagingDir,
      prevDir,
      redactorValues: [],
      fullRedaction: false,
      failClosedPrefixes: ['board/data/ext/e2e/'],
    }),
    err => err instanceof BoardStagingSecurityError && err.code === 'board_output_presigned_url_blocked',
  );

  // Non-JSON app/page files containing base64 or lowercase percent-encoded credentials are rejected fail-closed by finalizeBoardStaging.
  const stagingAppDir = join(dir, 'staging-app');
  mkdirSync(join(stagingAppDir, 'board/apps/e2e/pages'), { recursive: true });
  const ephemeralTok = 'ghs_ephemeral_token_998877665544332211';
  writeFileSync(
    join(stagingAppDir, 'board/apps/e2e/pages/leak.js'),
    `window.__t = "${Buffer.from(ephemeralTok, 'utf8').toString('base64')}";\n`,
  );
  await assert.rejects(
    () => finalizeBoardStaging({
      stagingDir: stagingAppDir,
      prevDir,
      redactorValues: [ephemeralTok],
      fullRedaction: false,
      failClosedPrefixes: ['board/apps/e2e/'],
    }),
    err => err instanceof BoardStagingSecurityError && err.code === 'board_output_secret_blocked',
  );

  const stagingPctDir = join(dir, 'staging-pct');
  mkdirSync(join(stagingPctDir, 'board/data/ext/e2e'), { recursive: true });
  writeFileSync(
    join(stagingPctDir, 'board/data/ext/e2e/leak.txt'),
    'url=https://example.test/?k=secret%2fwith%2bchars%3d\n',
  );
  await assert.rejects(
    () => finalizeBoardStaging({
      stagingDir: stagingPctDir,
      prevDir,
      redactorValues: ['secret/with+chars='],
      fullRedaction: false,
      failClosedPrefixes: ['board/data/ext/e2e/'],
    }),
    err => err instanceof BoardStagingSecurityError && err.code === 'board_output_secret_blocked',
  );

  // Full-redaction rebuild MUST re-scan reused historical binary and JSON outputs under failClosedPrefixes (not silently hard-link them).
  const prevWithBinary = join(dir, 'prev-with-binary');
  mkdirSync(join(prevWithBinary, 'board/data/ext/e2e'), { recursive: true });
  writeFileSync(join(prevWithBinary, 'board/data/snapshot.json'), JSON.stringify({ repository: { name: 'octo/hello' } }));
  writeFileSync(
    join(prevWithBinary, 'board/data/ext/e2e/chart.png'),
    Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00]), Buffer.from('k=abcd%2fefghTAIL')]),
  );
  const stagingRebuild = join(dir, 'staging-rebuild');
  mkdirSync(join(stagingRebuild, 'board/data'), { recursive: true });
  writeFileSync(join(stagingRebuild, 'board/data/snapshot.json'), JSON.stringify({ repository: { name: 'octo/hello' } }));
  await assert.rejects(
    () => finalizeBoardStaging({
      stagingDir: stagingRebuild,
      prevDir: prevWithBinary,
      redactorValues: ['abcd%2FefghTAIL'],
      fullRedaction: true,
      failClosedPrefixes: ['board/data/ext/', 'board/apps/'],
    }),
    err => err instanceof BoardStagingSecurityError && err.code === 'board_output_secret_blocked',
  );

  // With isolateFailClosedSlugs: true, fullRedaction drops ONLY the tainted slug (plus its cache & manifest published flag)
  // while keeping built-in snapshot.json and healthy sibling extensions intact.
  const prevMixed = join(dir, 'prev-mixed');
  mkdirSync(join(prevMixed, 'board/data/ext/bad-ext'), { recursive: true });
  mkdirSync(join(prevMixed, 'board/data/ext/good-ext'), { recursive: true });
  writeFileSync(join(prevMixed, 'board/data/snapshot.json'), JSON.stringify({ repository: { name: 'octo/hello' } }));
  writeFileSync(
    join(prevMixed, 'board/data/ext/bad-ext/chart.png'),
    Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00]), Buffer.from('k=abcd%2fefghTAIL')]),
  );
  writeFileSync(join(prevMixed, 'board/data/ext/bad-ext/tab.json'), JSON.stringify({ ok: true }));
  writeFileSync(join(prevMixed, 'board/data/ext/good-ext/tab.json'), JSON.stringify({ ok: true, clean: 1 }));
  const stateRoot = join(dir, 'state');
  mkdirSync(join(stateRoot, 'published-ext/bad-ext'), { recursive: true });
  writeFileSync(join(stateRoot, 'published-ext/bad-ext/tab.json'), JSON.stringify({ ok: true }));
  const stagingIsolated = join(dir, 'staging-isolated');
  mkdirSync(join(stagingIsolated, 'board/data'), { recursive: true });
  writeFileSync(join(stagingIsolated, 'board/data/snapshot.json'), JSON.stringify({ repository: { name: 'octo/hello' } }));
  writeFileSync(
    join(stagingIsolated, 'board/data/manifest.json'),
    JSON.stringify({
      schema: 'launchpad.board-manifest/v1',
      extensions: [
        { slug: 'bad-ext', published: true },
        { slug: 'good-ext', published: true },
      ],
    }),
  );
  const isolatedRes = await finalizeBoardStaging({
    stagingDir: stagingIsolated,
    prevDir: prevMixed,
    redactorValues: ['abcd%2FefghTAIL'],
    fullRedaction: true,
    failClosedPrefixes: ['board/data/ext/', 'board/apps/'],
    isolateFailClosedSlugs: true,
    stateRoot,
  });
  assert.deepEqual(isolatedRes.droppedExtensionSlugs, ['bad-ext']);
  assert.equal(existsSync(join(stagingIsolated, 'board/data/ext/bad-ext')), false);
  assert.equal(existsSync(join(stateRoot, 'published-ext/bad-ext')), false);
  assert.equal(existsSync(join(stagingIsolated, 'board/data/ext/good-ext/tab.json')), true);
  const updatedManifest = JSON.parse(readFileSync(join(stagingIsolated, 'board/data/manifest.json'), 'utf8'));
  assert.equal(updatedManifest.extensions.find(e => e.slug === 'bad-ext').published, false);
  assert.equal(updatedManifest.extensions.find(e => e.slug === 'good-ext').published, true);

  // Long non-ASCII credential over-percent-encoded across the 64 KiB chunk boundary must be rejected by both
  // scanPublicBoardBuffer and finalizeBoardStaging (UTF-8 byte-based overlap, never UTF-16 code-unit length * 3).
  const longUnicodeSecret = 'é'.repeat(2000) + 'a';
  const straddlingPayload = 'x'.repeat(65436) + '%C3%A9'.repeat(2000) + '%61 tail';
  const unicodeScan = scanPublicBoardBuffer(Buffer.from(straddlingPayload, 'utf8'), 'notes.txt', [longUnicodeSecret]);
  assert.equal(unicodeScan?.code, 'board_output_secret_blocked');
  const stagingUnicode = join(dir, 'staging-unicode');
  mkdirSync(join(stagingUnicode, 'board/data/ext/e2e'), { recursive: true });
  writeFileSync(join(stagingUnicode, 'board/data/snapshot.json'), JSON.stringify({ repository: { name: 'octo/hello' } }));
  writeFileSync(join(stagingUnicode, 'board/data/ext/e2e/notes.txt'), straddlingPayload);
  await assert.rejects(
    () => finalizeBoardStaging({
      stagingDir: stagingUnicode,
      redactorValues: [longUnicodeSecret],
      fullRedaction: false,
      failClosedPrefixes: ['board/data/ext/e2e/'],
    }),
    err => err instanceof BoardStagingSecurityError && err.code === 'board_output_secret_blocked',
  );

  // Legal long secrets up to 64 KiB (ASCII and non-ASCII) must never crash scanPublicBoardBuffer or finalizeBoardStaging
  // with V8 "Regular expression too large", and must still fail closed when leaked.
  const hugeAscii = 'a'.repeat(25000) + 'Z';
  const hugeLatin = 'é'.repeat(10000) + 'a';
  assert.equal(scanPublicBoardBuffer(Buffer.from('hello world', 'utf8'), 'clean.txt', [hugeAscii, hugeLatin]), null);
  assert.equal(
    scanPublicBoardBuffer(Buffer.from(`x ${'%c3%a9'.repeat(10000)}%61 y`, 'utf8'), 'leak.txt', [hugeAscii, hugeLatin])?.code,
    'board_output_secret_blocked',
  );
  const stagingHugeClean = join(dir, 'staging-huge-clean');
  mkdirSync(join(stagingHugeClean, 'board/data/ext/e2e'), { recursive: true });
  writeFileSync(join(stagingHugeClean, 'board/data/snapshot.json'), JSON.stringify({ repository: { name: 'octo/hello' } }));
  writeFileSync(join(stagingHugeClean, 'board/data/ext/e2e/notes.txt'), 'hello clean output');
  const hugeOk = await finalizeBoardStaging({
    stagingDir: stagingHugeClean,
    redactorValues: [hugeAscii, hugeLatin],
    fullRedaction: false,
    failClosedPrefixes: ['board/data/ext/e2e/'],
  });
  assert.equal(hugeOk.snapshotRepoName, 'octo/hello');
});

test('webhook matching, cooldown coalescing, and cron skip-misfire scheduling work deterministically', t => {
  assert.equal(matchesBranchPattern('release/1.2', 'release/*'), true);
  assert.equal(matchesBranchPattern('release/v1.0', 'release/v1.*'), true);
  assert.equal(matchesBranchPattern('release/v1x0', 'release/v1.*'), false);
  assert.equal(matchesBranchPattern('a/b/c', 'a/*/c'), true);
  assert.equal(matchesBranchPattern('main', 'release/*'), false);
  // Pathological multi-wildcard input must terminate in linear time (zero regex backtracking / ReDoS).
  const t0 = performance.now();
  assert.equal(matchesBranchPattern('a'.repeat(100), '*a'.repeat(20) + 'b'), false);
  assert.ok(performance.now() - t0 < 50, 'matchesBranchPattern took too long on adversarial wildcard input');
  assert.equal(matchesWorkflowPattern('Nightly E2E', '.github/workflows/ui-e2e-full-nightly.yml', 'ui-e2e-full-nightly.yml'), true);
  assert.equal(matchesWorkflowPattern('Nightly E2E', '.github/workflows/ui-e2e-full-nightly.yml', 'nightly e2e'), true);

  const hit = matchExtensionWebhookRule(
    { event: 'workflow_run', action: 'completed', workflow: 'ui-e2e-full-nightly.yml', branch: 'main', conclusions: ['success', 'failure'] },
    'workflow_run',
    {
      action: 'completed',
      workflow: { name: 'UI E2E Full Nightly', path: '.github/workflows/ui-e2e-full-nightly.yml' },
      workflow_run: { id: 555, head_branch: 'main', conclusion: 'failure', head_sha: 'a'.repeat(40) },
    },
  );
  assert.ok(hit?.matched);
  assert.equal(hit.ref, 'workflow_run:555');

  // Non-matching conclusion returns null.
  assert.equal(
    matchExtensionWebhookRule(
      { event: 'workflow_run', action: 'completed', workflow: 'ui-e2e-full-nightly.yml', conclusions: ['success'] },
      'workflow_run',
      {
        action: 'completed',
        workflow: { path: '.github/workflows/ui-e2e-full-nightly.yml' },
        workflow_run: { id: 556, head_branch: 'main', conclusion: 'cancelled' },
      },
    ),
    null,
  );

  // Full store test for cooldown coalescing + Cron skip misfire.
  const store = memStore(t);
  store.run(`INSERT INTO accounts(id,name,type,credentials,created_at) VALUES('acc1','App','github_app','{}','2026-01-01T00:00:00Z')`);
  store.run(`INSERT INTO installed_repositories(account_id,repository_id,installation_id,full_name,owner_id,owner_login,private,installed,synced_at)
    VALUES('acc1','101','1','octo/hello','10','octo',0,1,'2026-01-01T00:00:00Z')`);

  // Without an independent public board origin, enabling ANY extension (even declarative) fails with 409 board_origin_required,
  // while saving a disabled draft succeeds and webhook/schedule triggers stay inert.
  assert.throws(
    () => createBoardExtension(store, '101', {
      slug: 'e2e',
      title: 'E2E',
      enabled: true,
      entry_command: 'node collect.mjs',
      files: [{ path: 'collect.mjs', content: 'console.log("ok")', encoding: 'utf8' }],
    }, 'u1'),
    err => err?.status === 409 && err?.code === 'board_origin_required',
  );
  const draftWithoutOrigin = createBoardExtension(store, '101', {
    slug: 'draft-only',
    title: 'Draft Only',
    enabled: false,
    entry_command: 'node collect.mjs',
    files: [{ path: 'collect.mjs', content: 'console.log("ok")', encoding: 'utf8' }],
  }, 'u1');
  assert.equal(draftWithoutOrigin.enabled, false);
  assert.equal(boardExtensionWebhook(store, 'acc1', 'workflow_run', {
    action: 'completed',
    repository: { id: 101 },
    workflow: { path: '.github/workflows/nightly.yml' },
    workflow_run: { id: 699, head_branch: 'main', conclusion: 'success', head_sha: 'b'.repeat(40) },
  }, { now: 100_000 }).length, 0);
  assert.equal(claimDueExtensionTriggers(store, 200_000).length, 0);

  // Configure independent board origin to unlock enabled extensions and triggers.
  store.run(
    "INSERT INTO settings(key, value) VALUES('public_board.origin', ?)",
    JSON.stringify({ origin: 'https://boards.example.com', checked_at: '2026-01-01T00:00:00Z' }),
  );

  const created = createBoardExtension(store, '101', {
    slug: 'e2e',
    title: 'E2E',
    entry_command: 'node collect.mjs',
    files: [{ path: 'collect.mjs', content: 'console.log("ok")', encoding: 'utf8' }],
    triggers: {
      webhooks: [{ event: 'workflow_run', action: 'completed', workflow: 'nightly.yml', branch: 'main' }],
      schedule: { cron: '0 * * * *', timezone: 'UTC' },
      cooldown_ms: 60_000,
    },
  }, 'u1');

  // Simulate last_collected_at at t=100_000; webhook arrives at t=110_000 -> deferred to 160_000 (cooldown).
  store.run('UPDATE public_board_extensions SET last_collected_at=100000, next_scheduled_at=9999999999999 WHERE id=?', created.id);
  const matched = boardExtensionWebhook(store, 'acc1', 'workflow_run', {
    action: 'completed',
    repository: { id: 101 },
    workflow: { path: '.github/workflows/nightly.yml' },
    workflow_run: { id: 700, head_branch: 'main', conclusion: 'success', head_sha: 'b'.repeat(40) },
  }, { now: 110_000 });
  assert.deepEqual(matched, [created.id]);

  // At t=120_000 (still in cooldown), nothing claimed.
  assert.equal(claimDueExtensionTriggers(store, 120_000).length, 0);
  // At t=160_000, webhook trigger claimed once and cleared.
  const claimed1 = claimDueExtensionTriggers(store, 160_000);
  assert.equal(claimed1.length, 1);
  assert.equal(claimed1[0].triggerKind, 'webhook');
  assert.equal(claimed1[0].triggerRef, 'workflow_run:700');

  // Simulate 8 hours of downtime (next_scheduled_at was 01:00 UTC, now is 09:30 UTC) -> misfire policy 'skip' fires ONCE and jumps next_scheduled_at to 10:00 UTC!
  const oneAm = Date.UTC(2026, 11, 3, 1, 0, 0);
  const nineThirty = Date.UTC(2026, 11, 3, 9, 30, 0);
  const tenAm = Date.UTC(2026, 11, 3, 10, 0, 0);
  store.run('UPDATE public_board_extensions SET next_scheduled_at=?, last_collected_at=NULL WHERE id=?', oneAm, created.id);
  const claimedCron = claimDueExtensionTriggers(store, nineThirty);
  assert.equal(claimedCron.length, 1);
  assert.equal(claimedCron[0].triggerKind, 'schedule');
  const rowAfter = store.get('SELECT next_scheduled_at FROM public_board_extensions WHERE id=?', created.id);
  assert.equal(Number(rowAfter.next_scheduled_at), tenAm);
  // Immediate second tick claims ZERO backlogged runs!
  assert.equal(claimDueExtensionTriggers(store, nineThirty + 1000).length, 0);
});

test('runtime input enforces super-admin ceiling above 20 MiB and validates cron/timezone', () => {
  assert.throws(
    () => parseBoardExtensionRuntimeInput({ max_output_bytes: 50 * 1024 * 1024 }, undefined, { isSuperAdmin: false }),
    err => err?.code === 'board_extension_output_limit_super_admin_only',
  );
  const sa = parseBoardExtensionRuntimeInput({ max_output_bytes: 50 * 1024 * 1024 }, undefined, { isSuperAdmin: true });
  assert.equal(sa.max_output_bytes, 50 * 1024 * 1024);

  assert.throws(
    () => parseBoardExtensionTriggersInput({ schedule: { cron: 'bad cron', timezone: 'UTC' } }),
    err => err?.code === 'invalid_schedule_cron',
  );
  assert.throws(
    () => parseBoardExtensionTriggersInput({ schedule: { cron: '0 4 * * *', timezone: 'Mars/Phobos' } }),
    err => err?.code === 'invalid_schedule_timezone',
  );
});

test('updateBoardExtension updates active version summary on summary-only and same-hash PUTs', t => {
  const store = memStore(t);
  store.run(`INSERT INTO accounts(id,name,type,credentials,created_at) VALUES('acc1','App','github_app','{}','2026-01-01T00:00:00Z')`);
  store.run(`INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('101','octo/hello','10','acc1')`);
  store.run(
    "INSERT INTO settings(key, value) VALUES('public_board.origin', ?)",
    JSON.stringify({ origin: 'https://boards.example.com', checked_at: '2026-01-01T00:00:00Z' }),
  );

  const created = createBoardExtension(store, '101', {
    slug: 'perf',
    title: 'Performance',
    entry_command: 'node collect.mjs',
    files: [{ path: 'collect.mjs', content: 'console.log(1)', encoding: 'utf8' }],
    summary: 'Initial summary',
  }, 'u1');
  assert.equal(created.current_version.summary, 'Initial summary');

  // Summary-only PUT updates active version summary without bumping version.
  const upd1 = updateBoardExtension(store, '101', 'perf', {
    expected_revision: 1,
    summary: 'Updated summary only',
  }, 'u1');
  assert.equal(upd1.versionCreated, false);
  assert.equal(upd1.detail.active_version, 1);
  assert.equal(upd1.detail.current_version.summary, 'Updated summary only');

  // Same-hash PUT with new summary also updates active version summary without bumping version.
  const upd2 = updateBoardExtension(store, '101', 'perf', {
    expected_revision: 2,
    entry_command: 'node collect.mjs',
    files: [{ path: 'collect.mjs', content: 'console.log(1)', encoding: 'utf8' }],
    summary: 'Same-hash summary update',
  }, 'u1');
  assert.equal(upd2.versionCreated, false);
  assert.equal(upd2.detail.active_version, 1);
  assert.equal(upd2.detail.current_version.summary, 'Same-hash summary update');

  // Invalid summary (> 500 chars) is rejected even on summary-only PUT.
  assert.throws(
    () => updateBoardExtension(store, '101', 'perf', { expected_revision: 3, summary: 'x'.repeat(501) }, 'u1'),
    err => err?.code === 'invalid_board_extension_summary',
  );

  // Content-only PUTs omitting `summary` MUST create new versions with summary='' (never violating NOT NULL).
  const updFilesOnly = updateBoardExtension(store, '101', 'perf', {
    expected_revision: 3,
    files: [
      { path: 'collect.mjs', content: 'console.log(2)', encoding: 'utf8' },
      { path: 'helper.mjs', content: 'export const x = 1;', encoding: 'utf8' },
    ],
  }, 'u1');
  assert.equal(updFilesOnly.versionCreated, true);
  assert.equal(updFilesOnly.detail.active_version, 2);
  assert.equal(updFilesOnly.detail.current_version.summary, '');
  assert.equal(updFilesOnly.detail.current_version.file_count, 2);
  assert.equal(
    updFilesOnly.detail.current_version.total_bytes,
    Buffer.byteLength('console.log(2)') + Buffer.byteLength('export const x = 1;'),
  );

  const updCmdOnly = updateBoardExtension(store, '101', 'perf', {
    expected_revision: 4,
    entry_command: 'node collect.mjs --fast',
  }, 'u1');
  assert.equal(updCmdOnly.versionCreated, true);
  assert.equal(updCmdOnly.detail.active_version, 3);
  assert.equal(updCmdOnly.detail.current_version.summary, '');
  assert.equal(updCmdOnly.detail.current_version.file_count, 2);
  assert.equal(updCmdOnly.detail.current_version.total_bytes, updFilesOnly.detail.current_version.total_bytes);

  // listBoardExtensionVersions uses persisted file_count/total_bytes columns without parsing files_json.
  const listed = listBoardExtensionVersions(store, created.id, 10);
  assert.equal(listed.length, 3);
  assert.equal(listed[0].version, 3);
  assert.equal(listed[0].file_count, 2);
  assert.equal(listed[0].total_bytes, updFilesOnly.detail.current_version.total_bytes);
  assert.equal(listed[0].files, undefined);
  assert.equal(listed[2].version, 1);
  assert.equal(listed[2].file_count, 1);
  assert.equal(listed[2].total_bytes, Buffer.byteLength('console.log(1)'));
});
