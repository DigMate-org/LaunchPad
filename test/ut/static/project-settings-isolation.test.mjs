import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const scripts = ['static/i18n.js', 'static/app.js', 'static/views.js', 'static/project.js', 'static/manager.js'];

test('project settings catalog exposes 6 ordinary sections and isolates admin strictly to super_admin', () => {
  const page = loadConsole(scripts, () => [200, {}]);

  page.run("me = { id: 'u-member', role: 'project_admin' }");
  assert.deepEqual(
    Array.from(page.run('visibleProjectSettingsSections().map(([k]) => k)')),
    ['basic', 'roles', 'model', 'machine', 'schedules', 'members'],
  );
  assert.equal(page.run("isProjectSettingsSection('admin')"), false);
  assert.equal(page.run("projectSectionCaption('admin')"), null);
  assert.deepEqual(
    Array.from(page.run('projectNavigationGroups().map(([title]) => title)')),
    ['项目工作', '设置'],
  );

  page.run("me = { id: 'u-super', role: 'super_admin' }");
  assert.deepEqual(
    Array.from(page.run('visibleProjectSettingsSections().map(([k]) => k)')),
    ['basic', 'roles', 'model', 'machine', 'schedules', 'members', 'admin'],
  );
  assert.equal(page.run("isProjectSettingsSection('admin')"), true);
  assert.equal(page.run("projectSectionCaption('admin')"), '超管设置');
  assert.deepEqual(
    Array.from(page.run('projectNavigationGroups().map(([title]) => title)')),
    ['项目工作', '设置', '超管管控'],
  );
});

test('normalizeProjectHash redirects all retired project settings routes cleanly', () => {
  const page = loadConsole(scripts, () => [200, {}]);
  const norm = hash => {
    const val = page.run(`normalizeProjectHash(${JSON.stringify(hash)})`);
    return val == null ? val : JSON.parse(JSON.stringify(val));
  };

  assert.deepEqual(norm('#/projects/101/notes'), { hash: '#/projects/101/knowledge' });
  assert.deepEqual(norm('#/projects/101/triggers'), { hash: '#/projects/101/basic', focus: 'project-events' });
  assert.deepEqual(norm('#/projects/101/secrets'), { hash: '#/projects/101/machine?tab=secrets' });
  assert.deepEqual(norm('#/projects/101/board'), { hash: '#/projects/101/members?tab=board' });
  assert.deepEqual(norm('#/projects/101/external'), { hash: '#/projects/101/members?tab=external' });
  assert.deepEqual(norm('#/projects/101/external/client-9'), { hash: '#/projects/101/members?tab=external&client=client-9' });
  assert.deepEqual(norm('#/projects/101/workflows/review.pr'), { hash: '#/projects/101/roles?tab=manager', focus: 'manager-prompt' });
  assert.deepEqual(norm('#/projects/101/rules'), { hash: '#/projects/101/roles?tab=manager', focus: 'rule-sources' });
  assert.deepEqual(norm('#/projects/101/tasks'), { hash: '#/projects/101/roles' });
  assert.deepEqual(norm('#/projects/101/roles?view=skills'), { hash: '#/projects/101/roles?tab=library' });
  assert.deepEqual(norm('#/projects/101/roles?view=library'), { hash: '#/projects/101/roles?tab=library' });
  assert.deepEqual(
    norm('#/projects/101/roles/manager?dispatch=evt-1&dispatch_decision=create'),
    { hash: '#/projects/101/activity?dispatch=evt-1&dispatch_decision=create' },
  );
  assert.equal(norm('#/projects/101/basic'), null);
  assert.equal(norm('#/projects/101/admin'), null);
});

test('cleanStandingRule normalizes structured rule payloads and strips create-only fields on continue/ignore actions', () => {
  const page = loadConsole(scripts, () => [200, {}]);
  const createRule = page.run(`cleanStandingRule({
    id: ' issue-opened ',
    event: 'issue.opened',
    action: 'create',
    writes: ['review', 'review'],
    role: 'reviewer',
    reason: ' Auto review ',
    enabled: true,
    when: { labels_any: [' bug ', ''], labels_none: [' hold '] },
  })`);
  assert.deepEqual(JSON.parse(JSON.stringify(createRule)), {
    id: 'issue-opened',
    event: 'issue.opened',
    action: 'create',
    role: 'reviewer',
    writes: ['review'],
    reason: 'Auto review',
    enabled: true,
    when: { labels_any: ['bug'], labels_none: ['hold'] },
  });

  const ignoreRule = page.run(`cleanStandingRule({
    id: 'skip-bot',
    event: 'issue.updated',
    action: 'ignore',
    writes: ['review'],
    role: 'reviewer',
    reason: 'Ignore noisy edits',
    enabled: false,
  })`);
  assert.deepEqual(JSON.parse(JSON.stringify(ignoreRule)), {
    id: 'skip-bot',
    event: 'issue.updated',
    action: 'ignore',
    reason: 'Ignore noisy edits',
    enabled: false,
  });

  // Legacy work-based rules normalize identically to src/dispatch/rules.ts.
  const legacyCases = [
    ['review.issue', 'reviewer', ['review']],
    ['reply', 'reviewer', ['github']],
    ['actions.failures', 'dev', ['actions_rerun', 'github']],
    ['release.notes', 'reviewer', []],
    ['custom.legacy', 'reviewer', []],
  ];
  for (const [work, role, writes] of legacyCases) {
    const mapped = page.run(`cleanStandingRule({ id: 'legacy', event: 'issue.opened', action: 'create', work: ${JSON.stringify(work)}, reason: 'Legacy' })`);
    assert.deepEqual(JSON.parse(JSON.stringify(mapped)), { id: 'legacy', event: 'issue.opened', action: 'create', role, writes, reason: 'Legacy' });
  }
  assert.throws(() => page.run('cleanStandingRule(null)'), /必须是对象/);
  assert.throws(() => page.run('cleanStandingRule([])'), /必须是对象/);
});

test('standingRulesCard rejects non-object JSON entries without corrupting rulesDraft and toggles rules in place', async () => {
  const saves = [];
  const page = loadConsole(scripts, (method, path, body) => {
    if (method === 'PUT' && path === '/api/repositories/101/manager') {
      saves.push(body);
      return [200, { saved: true }];
    }
    return [200, {}];
  });
  page.run(`
    globalThis.structuredClone = v => JSON.parse(JSON.stringify(v));
    globalThis.__standingRefreshed = 0;
    current = { id: '101', section: 'roles' };
    roleConfigName = r => r.name || r.role_id;
  `);
  const manager = {
    prompt: { revision: 3 },
    standing_rules: {
      source: 'saved',
      revision: 3,
      rules: [{ id: 'rule-1', event: 'issue.opened', action: 'create', writes: ['review'], reason: 'Auto review', enabled: true }],
    },
  };
  const card = page.run(`standingRulesCard(${JSON.stringify(manager)}, { configuration: { roles: [{ role_id: 'reviewer', name: '检视' }] } }, () => { globalThis.__standingRefreshed++; })`);
  const editor = card.querySelector('textarea');
  const form = card.querySelector('form');
  const message = card.querySelector('.view-error');
  const applyBtn = card.querySelectorAll('button').find(b => b.textContent === '应用 JSON 到列表');
  const initialToggle = card.querySelector('.standing-rule-toggle input');
  assert.ok(editor && form && message && applyBtn && initialToggle);

  // Toggling enabled updates row class & summary in place without recreating the checkbox (preserves focus).
  initialToggle.checked = false;
  for (const fn of initialToggle.listeners.change || []) fn({ target: initialToggle });
  assert.equal(card.querySelector('.standing-rule-toggle input'), initialToggle);
  assert.equal(card.querySelector('.standing-rule-item').classList.contains('is-disabled'), true);
  assert.equal(card.querySelector('.standing-rule-summary').textContent.startsWith('（停用）'), true);

  // Applying [null] via JSON mode reports a validation alert and leaves rulesDraft intact.
  editor.value = '[null]';
  for (const fn of editor.listeners.input || []) fn({ target: editor });
  applyBtn.click();
  assert.equal(message.textContent, '常设规则数组中的每一项都必须是对象。');
  assert.equal(card.querySelectorAll('.standing-rule-item').length, 1);

  // Submitting directly while JSON is still "[null]" also fails cleanly with no API call and no throw.
  await Promise.all((form.listeners.submit || []).map(fn => fn({ preventDefault() {} })));
  assert.equal(message.textContent, '常设规则数组中的每一项都必须是对象。');
  assert.equal(saves.length, 0);

  // A subsequent list action resyncs JSON with an explicit notice, and saving succeeds cleanly with the preserved draft.
  initialToggle.checked = true;
  for (const fn of initialToggle.listeners.change || []) fn({ target: initialToggle });
  assert.match(message.textContent, /此前未应用的手动 JSON 草稿已替换/);
  await Promise.all((form.listeners.submit || []).map(fn => fn({ preventDefault() {} })));
  assert.equal(saves.length, 1);
  assert.equal(saves[0].standing_rules.length, 1);
  assert.equal(saves[0].standing_rules[0].id, 'rule-1');
  assert.equal(saves[0].standing_rules[0].enabled, true);
  assert.equal(page.run('globalThis.__standingRefreshed'), 1);
});

test('projectSshAliasesSummaryCard only displays verified aliases and hides itself for unverified or legacy-password-only projects', async () => {
  const textOf = node => [node.textContent, ...(node.children || []).flatMap(textOf)].join(' ');
  const unverifiedPage = loadConsole(scripts, (_m, path) => {
    if (path === '/api/repositories/101/ssh-targets') {
      return [200, { targets: [
        { id: 't1', alias: 'pending-box', verified: false, legacy_password: false, owner_project: '101' },
        { id: 't2', alias: 'legacy-box', verified: false, legacy_password: true, owner_project: '101' },
      ] }];
    }
    return [200, {}];
  });
  unverifiedPage.run("current = { id: '101', section: 'machine' }; renderToken = 1;");
  const hiddenCard = unverifiedPage.run("projectSshAliasesSummaryCard('101')");
  await new Promise(r => setTimeout(r, 25));
  assert.equal(hiddenCard.hidden, true);
  assert.equal(textOf(hiddenCard).includes('测试连接'), false);
  assert.equal(textOf(hiddenCard).includes('pending-box'), false);

  const mixedPage = loadConsole(scripts, (_m, path) => {
    if (path === '/api/repositories/101/ssh-targets') {
      return [200, { targets: [
        { id: 't1', alias: 'pending-box', verified: false, legacy_password: false, owner_project: '101' },
        { id: 't2', alias: 'legacy-box', verified: false, legacy_password: true, owner_project: '101' },
        { id: 't3', alias: 'ready-box', verified: true, legacy_password: false, owner_project: null, host_key_sha256: 'SHA256:abc12345678901234567890' },
      ] }];
    }
    return [200, {}];
  });
  mixedPage.run("current = { id: '101', section: 'machine' }; renderToken = 1;");
  const visibleCard = mixedPage.run("projectSshAliasesSummaryCard('101')");
  await new Promise(r => setTimeout(r, 25));
  const rendered = textOf(visibleCard);
  assert.equal(visibleCard.hidden, false);
  assert.equal(rendered.includes('ready-box'), true);
  assert.equal(rendered.includes('pending-box'), false);
  assert.equal(rendered.includes('legacy-box'), false);
  assert.equal(rendered.includes('测试连接'), false);
});
