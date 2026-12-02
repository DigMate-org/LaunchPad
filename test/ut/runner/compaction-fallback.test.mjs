import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPACTION_SUMMARY_MAX_TOKENS,
  MAX_FALLBACK_SUMMARY_CHARS,
  buildDeterministicFallbackCompaction,
  classifyCompactionError,
  computeCompactionSettings,
  computeCompactionSummaryReserve,
  installCompactionSafeguard,
  isEmptyCompactionSummary,
  selectCompactionModelOptions,
} from '../../../runner/compaction-fallback.mjs';

test('computeCompactionSettings coordinates reserveTokens and keepRecentTokens with output reserve while respecting explicit overrides', () => {
  // Default 128k context + 32768 output reserve raises proactive compaction reserve to 32768.
  const std = computeCompactionSettings({ enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 }, {
    contextWindow: 128000,
    outputReserve: 32768,
  });
  assert.equal(std.reserveTokens, 32768);
  assert.equal(std.keepRecentTokens, 20000);

  // Huge 1M context + 393216 output reserve caps proactive reserve at 32768 (does not compact prematurely at 600k).
  const huge = computeCompactionSettings({ enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 }, {
    contextWindow: 1048576,
    outputReserve: 393216,
  });
  assert.equal(huge.reserveTokens, 32768);
  assert.equal(huge.keepRecentTokens, 20000);

  // Small 32k context caps reserveTokens to 30% (9600) and keepRecentTokens to 40% of remaining (8960).
  const small = computeCompactionSettings({ enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 }, {
    contextWindow: 32000,
    outputReserve: 16000,
  });
  assert.equal(small.reserveTokens, 9600);
  assert.equal(small.keepRecentTokens, 8960);

  // Explicit user settings are preserved verbatim.
  const explicit = computeCompactionSettings({ enabled: true, reserveTokens: 12000, keepRecentTokens: 9000 }, {
    contextWindow: 128000,
    outputReserve: 32768,
    hasExplicitReserve: true,
    hasExplicitKeepRecent: true,
  });
  assert.equal(explicit.reserveTokens, 12000);
  assert.equal(explicit.keepRecentTokens, 9000);

  // Summary reserve coordinates cleanly across window sizes.
  assert.equal(computeCompactionSummaryReserve({ contextWindow: 128000, outputReserve: 32768 }), 16384);
  assert.equal(computeCompactionSummaryReserve({ contextWindow: 32768, outputReserve: 16384 }), 4096);
});

test('selectCompactionModelOptions caps runaway catalog ceilings, lowers reasoning effort to low, and adds x-bot-compaction header', () => {
  const highCap = selectCompactionModelOptions(
    { id: 'deepseek-flash', api: 'openai-completions', maxTokens: 393216, reasoning: true },
    'medium',
    { 'x-custom': '1' },
  );
  assert.equal(highCap.model.maxTokens, COMPACTION_SUMMARY_MAX_TOKENS);
  assert.equal(highCap.thinkingLevel, 'low');
  assert.deepEqual(highCap.headers, { 'x-custom': '1', 'x-bot-compaction': '1' });

  // Smaller admin/catalog ceiling is preserved, not inflated.
  const smallCap = selectCompactionModelOptions(
    { id: 'small', api: 'openai-completions', maxTokens: 4096, reasoning: false },
    'medium',
    undefined,
  );
  assert.equal(smallCap.model.maxTokens, 4096);
  assert.equal(smallCap.thinkingLevel, 'medium');

  // Runtime-observed thinking also lowers thinkingLevel to low even when model.reasoning is false.
  const observed = selectCompactionModelOptions(
    { id: 'custom-v1', api: 'anthropic-messages', maxTokens: 32768, reasoning: false },
    'high',
    undefined,
    { observedReasoning: true },
  );
  assert.equal(observed.thinkingLevel, 'low');
});

test('isEmptyCompactionSummary and classifyCompactionError separate fallback-eligible failures from fatal and abort errors', () => {
  assert.equal(isEmptyCompactionSummary(''), true);
  assert.equal(isEmptyCompactionSummary('\n\n<read-files>\nsrc/a.ts\n</read-files>'), true);
  assert.equal(isEmptyCompactionSummary('---\n\n**Turn Context (split turn):**\n\n'), true);
  assert.equal(isEmptyCompactionSummary('## Goal\nFix issue #1517'), false);

  const aborted = new AbortController();
  aborted.abort();
  assert.equal(classifyCompactionError(new Error('anything'), aborted.signal), 'abort');
  assert.equal(classifyCompactionError(new Error('Compaction cancelled')), 'abort');

  // Fatal errors MUST NOT degrade.
  for (const msg of [
    '401 Unauthorized',
    '403 Forbidden: model_authentication_failed',
    'insufficient_quota: billing limit reached',
    'agent_turn_limit exceeded',
    'role_budget_exhausted',
    'maintenance_paused',
    'run_token_revoked',
    'model_configuration_changed',
  ]) {
    assert.equal(classifyCompactionError(new Error(msg)), 'fatal', msg);
  }

  assert.equal(classifyCompactionError(new Error('Summarization failed: generation hit the token cap and the summary is incomplete')), 'summary_length_or_empty');
  assert.equal(classifyCompactionError(new Error('Summarization returned empty summary text')), 'summary_length_or_empty');
  assert.equal(classifyCompactionError(new Error('Summarization failed: 529 overloaded')), 'transient_unretried');
  assert.equal(classifyCompactionError(new Error('Summarization failed: 408 request timeout')), 'transient_unretried');
  assert.equal(classifyCompactionError(new Error('Summarization failed: 503 service unavailable')), 'fallbackable');
  assert.equal(classifyCompactionError(new Error('Summarization failed: 413 context_length_exceeded')), 'fallbackable');
});

test('buildDeterministicFallbackCompaction preserves original request, prior summary, tool result handles, file lists, redaction and size cap', () => {
  const secret = 'super-secret-token-value';
  const preparation = {
    firstKeptEntryId: 'entry-keep-1',
    tokensBefore: 142000,
    previousSummary: '## Goal\nEarlier checkpoint summary\n\n<read-files>\nold.ts\n</read-files>',
    fileOps: { read: new Set(['src/a.ts']), written: new Set(['src/b.ts']), edited: new Set() },
    messagesToSummarize: [
      { role: 'user', content: [{ type: 'text', text: `Fix issue #1517 without leaking ${secret}` }] },
      {
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'c1', name: 'read_file', arguments: { path: 'src/c.ts' } },
          { type: 'toolCall', id: 'c2', name: 'write_file', arguments: { path: 'src/d.ts', content: '...' } },
        ],
      },
      {
        role: 'toolResult',
        toolCallId: 'c1',
        toolName: 'run_command',
        content: [{ type: 'text', text: JSON.stringify({ file: 'results/cmd-1.utf8', exit_code: 0, bytes: 90000, truncated: true, note: 'See ../notes/env.md and /results/deadbeef.utf8' }) }],
      },
    ],
    turnPrefixMessages: [
      { role: 'assistant', content: [{ type: 'text', text: 'Investigated compaction timeout in runner/pi-entry.mjs.' }] },
    ],
  };

  const { result, stats } = buildDeterministicFallbackCompaction(
    preparation,
    `Summarization failed: generation hit the token cap (${secret})`,
    text => String(text).replaceAll(secret, '[REDACTED]'),
  );

  assert.equal(result.firstKeptEntryId, 'entry-keep-1');
  assert.equal(result.tokensBefore, 142000);
  assert.equal(result.details.fallback, true);
  assert.ok(!result.summary.includes(secret), 'fallback summary redacts secrets');
  assert.match(result.summary, /Context Compaction Fallback Notice/);
  assert.match(result.summary, /Fix issue #1517/);
  assert.match(result.summary, /Earlier checkpoint summary/);
  assert.match(result.summary, /results\/cmd-1\.utf8/);
  assert.match(result.summary, /\.\.\/notes\/env\.md/);
  assert.match(result.summary, /\/results\/deadbeef\.utf8/);
  assert.deepEqual(result.details.readFiles, ['src/a.ts', 'src/c.ts']);
  assert.deepEqual(result.details.modifiedFiles, ['src/b.ts', 'src/d.ts']);
  assert.ok(result.summary.length <= MAX_FALLBACK_SUMMARY_CHARS);
  assert.equal(stats.dropped_messages, 4);
  assert.ok(stats.preserved_handles >= 3);
});

test('installCompactionSafeguard retries thinking-off on Anthropic length/empty, retries once on 529, falls back deterministically, and never masks fatal errors', async () => {
  const basePrep = {
    firstKeptEntryId: 'keep-42',
    tokensBefore: 110000,
    previousSummary: undefined,
    fileOps: { read: new Set(['src/x.ts']), written: new Set(), edited: new Set() },
    messagesToSummarize: [
      { role: 'user', content: [{ type: 'text', text: 'Do long refactor' }] },
      { role: 'toolResult', toolName: 'read_file', content: [{ type: 'text', text: JSON.stringify({ file: 'results/big.utf8', truncated: true }) }] },
    ],
    turnPrefixMessages: [],
  };

  const makeSession = (api, reasoning = true) => {
    const events = [];
    const settingsManager = {
      getSettings: () => ({ compaction: {} }),
      getCompactionSettings: () => ({ enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 }),
      getRetrySettings: () => ({ enabled: true, maxRetries: 3, baseDelayMs: 10 }),
    };
    const session = {
      settingsManager,
      agent: { streamFunction: undefined },
      async _getSummarizationRequestAuth(model) {
        return { model, apiKey: 'k', headers: {}, env: {}, thinkingLevel: 'medium' };
      },
      _summarizationRetryCallbacks: () => ({}),
      async _runDefaultCompaction() { throw new Error('must be wrapped'); },
    };
    return { session, settingsManager, events, model: { provider: 'department-proxy', id: 'm', api, contextWindow: 128000, maxTokens: 65536, reasoning } };
  };

  // 1. Anthropic reasoning model hits empty summary -> retries once with thinkingLevel='off' and succeeds!
  {
    const { session, settingsManager, events, model } = makeSession('anthropic-messages', true);
    const seenCalls = [];
    installCompactionSafeguard({
      session,
      settingsManager,
      modelCapabilities: { context_window: 128000, max_output_tokens: 65536, reasoning: true },
      outputReserve: 32768,
      writeEvent: e => { events.push(e); },
      compactFn: async (_prep, m, _k, headers, _ci, _sig, thinkingLevel) => {
        seenCalls.push({ maxTokens: m.maxTokens, thinkingLevel, header: headers['x-bot-compaction'] });
        if (seenCalls.length === 1) return { summary: '<read-files>\nsrc/x.ts\n</read-files>', firstKeptEntryId: 'keep-42', tokensBefore: 110000, details: {} };
        return { summary: '## Goal\nClean summary without thinking', firstKeptEntryId: 'keep-42', tokensBefore: 110000, details: {} };
      },
      sleepFn: async () => {},
    });
    assert.equal(settingsManager.getCompactionSettings(model).reserveTokens, 32768);
    const res = await session._runDefaultCompaction(basePrep, model, undefined, new AbortController().signal, 'overflow');
    assert.match(res.summary, /Clean summary without thinking/);
    assert.deepEqual(seenCalls, [
      { maxTokens: 32768, thinkingLevel: 'low', header: '1' },
      { maxTokens: 32768, thinkingLevel: 'off', header: '1' },
    ]);
    assert.deepEqual(events.map(e => e.type), ['compaction_retry']);
  }

  // 2. OpenAI-completions reasoning model hits token cap -> skips duplicate thinking-off call and degrades immediately to deterministic fallback.
  {
    const { session, settingsManager, events, model } = makeSession('openai-completions', true);
    let calls = 0;
    installCompactionSafeguard({
      session,
      settingsManager,
      modelCapabilities: { context_window: 128000, max_output_tokens: 32768, reasoning: true },
      outputReserve: 32768,
      writeEvent: e => { events.push(e); },
      compactFn: async () => {
        calls++;
        throw new Error('Summarization failed: generation hit the token cap and the summary is incomplete');
      },
      sleepFn: async () => {},
    });
    const res = await session._runDefaultCompaction(basePrep, model, undefined, new AbortController().signal, 'overflow');
    assert.equal(calls, 1, 'no wasted duplicate call on openai-completions');
    assert.equal(res.firstKeptEntryId, 'keep-42');
    assert.equal(res.details.fallback, true);
    assert.match(res.summary, /Context Compaction Fallback Notice/);
    assert.match(res.summary, /results\/big\.utf8/);
    assert.deepEqual(events.map(e => e.type), ['compaction_fallback']);
  }

  // 3. Transient unretried 529 error retries once with delay and succeeds.
  {
    const { session, settingsManager, events, model } = makeSession('openai-completions', false);
    let calls = 0, slept = 0;
    installCompactionSafeguard({
      session,
      settingsManager,
      modelCapabilities: { context_window: 128000, max_output_tokens: 32768, reasoning: false },
      outputReserve: 32768,
      writeEvent: e => { events.push(e); },
      compactFn: async () => {
        calls++;
        if (calls === 1) throw new Error('Summarization failed: 529 overloaded');
        return { summary: '## Goal\nRecovered after transient 529', firstKeptEntryId: 'keep-42', tokensBefore: 110000, details: {} };
      },
      sleepFn: async ms => { slept += ms; },
      transientRetryDelayMs: 50,
    });
    const res = await session._runDefaultCompaction(basePrep, model, undefined, new AbortController().signal, 'threshold');
    assert.equal(calls, 2);
    assert.equal(slept, 50);
    assert.match(res.summary, /Recovered after transient 529/);
    assert.deepEqual(events.map(e => e.type), ['compaction_retry']);
  }

  // 4. Fatal auth error (401) MUST NOT fall back.
  {
    const { session, settingsManager, events, model } = makeSession('openai-completions', true);
    installCompactionSafeguard({
      session,
      settingsManager,
      modelCapabilities: { context_window: 128000, max_output_tokens: 32768, reasoning: true },
      outputReserve: 32768,
      writeEvent: e => { events.push(e); },
      compactFn: async () => { throw new Error('Summarization failed: 401 model_authentication_failed'); },
      sleepFn: async () => {},
    });
    await assert.rejects(
      session._runDefaultCompaction(basePrep, model, undefined, new AbortController().signal, 'overflow'),
      /401 model_authentication_failed/,
    );
    assert.deepEqual(events, []);
  }
});
