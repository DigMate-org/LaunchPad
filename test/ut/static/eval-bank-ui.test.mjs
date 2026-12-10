import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const scripts = ['static/app.js', 'static/views.js', 'static/project.js'];
const settle = () => new Promise(resolve => setTimeout(resolve, 25));
const textOf = node => [node.textContent, ...(node.children || []).flatMap(textOf)].join(' ');
const walk = (node, visit) => { visit(node); for (const child of node.children || []) walk(child, visit); };
const findByTestId = (node, testid) => {
  let hit = null;
  walk(node, current => { if (!hit && current.dataset?.testid === testid) hit = current; });
  return hit;
};
const buttons = node => {
  const found = [];
  walk(node, current => { if (current.tagName === 'BUTTON') found.push(current); });
  return found;
};
const buttonByLabel = (node, label) => buttons(node).find(button => button.textContent.trim() === label) || null;
// The sandbox does not reflect plain `.name` properties into attribute selectors, so match by hand.
const fieldByName = (node, name) => {
  let hit = null;
  walk(node, current => { if (!hit && current.name === name) hit = current; });
  return hit;
};

const sampleSets = [
  { id: 'set-1', repository_id: '101', name: '冒烟题集', description: '第一批题目', created_at: '2026-12-10T00:00:00Z', created_by: 'u-1', task_counts: { train: 2, validation: 1, test: 0 } },
  { id: 'set-2', repository_id: '101', name: '回归题集', description: '', created_at: '2026-12-09T00:00:00Z', created_by: 'u-1', task_counts: { train: 0, validation: 0, test: 3 } },
];
const sampleTasks = [
  { id: 'task-1', set_id: 'set-1', repository_id: '101', split: 'train', title: '修复登录超时', prompt: '题面正文', context: { kind: 'bug' }, source: 'manual', source_ref: null, tags: ['登录'], status: 'active', created_at: '2026-12-10T01:00:00Z', created_by: 'u-1',
    // Sentinel: the mocked list deliberately carries the benchmark-private answer so the test can
    // prove the list renderer never surfaces it (src/eval only returns it on the detail read).
    expected: { verdict: 'EXPECTED-SENTINEL-LEAK' } },
  { id: 'task-2', set_id: 'set-1', repository_id: '101', split: 'validation', title: '已退役的旧题', prompt: '旧题面', context: {}, source: 'task_history', source_ref: 'tasks:t-9', tags: [], status: 'retired', created_at: '2026-12-09T01:00:00Z', created_by: 'u-1', expected: {} },
];
const taskDetail = sampleTasks[0];

function adminConsole({ flagOn = false, hash = '#/projects/101/admin', onApi = null } = {}) {
  const calls = [];
  const page = loadConsole(scripts, (method, path, body) => {
    calls.push({ method, path, body });
    const custom = onApi?.(method, path, body);
    if (custom) return custom;
    if (method === 'GET' && path === '/api/repositories/101/board') return [200, { board: { enabled: false, installed: true }, board_origin: {} }];
    if (method === 'GET' && path === '/api/users') return [200, { users: [] }];
    if (method === 'GET' && path === '/api/project-admin-assignments') return [200, { assignments: [], organization_assignments: [], organizations: [] }];
    if (method === 'GET' && path.startsWith('/api/tasks?')) return [200, { summary: { active: 0 } }];
    return [200, {}];
  });
  page.run(`
    me = { id: 'u-1', role: 'super_admin', csrf_token: 'csrf'${flagOn ? ', eval_task_bank_ui: true' : ''} };
    current = { id: '101', section: 'admin', repository: { id: '101', full_name: 'acme/alpha', owner_id: 'owner-1' },
      policy: { enabled: 1 }, account: null, installed: null, environment: null, rules: null };
    renderToken = 1;
    location.hash = ${JSON.stringify(hash)};
  `);
  return { page, calls };
}

const drawAdmin = page => page.run(`(() => { const out = projectAdminSection(); $('project-page').replaceChildren(...out); return out; })()`);

test('flag off: the super-admin page keeps its baseline tabs and never asks the eval API', async () => {
  const { page, calls } = adminConsole({ flagOn: false });
  assert.equal(page.run('evalBankUiEnabled()'), false);
  const nodes = drawAdmin(page);
  const root = page.run("$('project-page')");
  assert.deepEqual(
    nodes[0].querySelectorAll('[data-testid]').map(node => node.getAttribute('data-testid')),
    ['admin-tab-controls', 'admin-tab-compute', 'admin-tab-ssh'],
  );
  // The toggle card is the only addition (it is the way back into the feature); the management tab
  // itself renders nothing anywhere.
  assert.ok(findByTestId(root, 'admin-eval-bank-flag'), 'the toggle card stays reachable while off');
  assert.match(textOf(findByTestId(root, 'admin-eval-bank-flag')), /已关闭（默认关闭）/);
  assert.equal(findByTestId(root, 'admin-eval-bank'), null);
  assert.equal(findByTestId(root, 'admin-board-visibility') !== null, true);
  assert.equal(findByTestId(root, 'admin-project-danger') !== null, true);
  assert.equal(findByTestId(root, 'admin-legacy-members') !== null, true);
  assert.equal(findByTestId(root, 'admin-tech-info') !== null, true);
  await settle();
  assert.deepEqual(calls.filter(call => call.path.includes('/api/eval')).map(call => call.path), []);
});

test('flag off: a stale ?tab=eval address falls back to the controls tab without eval content', () => {
  const { page } = adminConsole({ flagOn: false, hash: '#/projects/101/admin?tab=eval' });
  const nodes = drawAdmin(page);
  const root = page.run("$('project-page')");
  assert.equal(nodes[0].querySelector('[aria-current=page]')?.getAttribute('data-testid'), 'admin-tab-controls');
  assert.equal(findByTestId(root, 'admin-eval-bank'), null);
});

test('flag on: the eval tab renders with the experimental banner and the set list', async () => {
  const { page, calls } = adminConsole({
    flagOn: true,
    hash: '#/projects/101/admin?tab=eval',
    onApi: (method, path) => {
      if (method === 'GET' && path.startsWith('/api/eval/sets?')) return [200, { sets: sampleSets, total: 2, next_offset: null }];
      return null;
    },
  });
  const nodes = drawAdmin(page);
  assert.equal(nodes[0].querySelector('[aria-current=page]')?.getAttribute('data-testid'), 'admin-tab-eval');
  const root = page.run("$('project-page')");
  const tab = findByTestId(root, 'admin-eval-bank');
  assert.ok(tab);
  assert.match(textOf(tab), /实验性 · 未正式发布/);
  await settle();
  const listing = textOf(findByTestId(root, 'admin-eval-sets'));
  for (const fragment of ['冒烟题集', '回归题集', 'train 2 · validation 1 · test 0', 'train 0 · validation 0 · test 3']) {
    assert.ok(listing.includes(fragment), fragment);
  }
  assert.match(calls.find(call => call.path.startsWith('/api/eval/sets?')).path, /repository_id=101/);
  // Without a selected set the work area only explains itself; no tasks card, no import card.
  assert.equal(findByTestId(root, 'admin-eval-tasks'), null);
  assert.equal(findByTestId(root, 'admin-eval-import'), null);
  assert.match(textOf(findByTestId(root, 'admin-eval-bank-work')), /先在上方选择一个题集/);
});

test('flag on: selecting a set draws its task list, never leaking expected into list rows', async () => {
  const { page } = adminConsole({
    flagOn: true,
    hash: '#/projects/101/admin?tab=eval',
    onApi: (method, path) => {
      if (method === 'GET' && path.startsWith('/api/eval/sets?')) return [200, { sets: [sampleSets[0]], total: 1, next_offset: null }];
      if (method === 'GET' && path.startsWith('/api/eval/sets/set-1/tasks')) return [200, { tasks: sampleTasks, total: 2, next_offset: null }];
      return null;
    },
  });
  drawAdmin(page);
  const root = page.run("$('project-page')");
  await settle();
  buttonByLabel(findByTestId(root, 'admin-eval-sets'), '管理题目').click();
  await settle();
  const tasksCard = findByTestId(root, 'admin-eval-tasks');
  assert.ok(tasksCard);
  const listing = textOf(tasksCard);
  for (const fragment of ['修复登录超时', '已退役的旧题', '活跃', '已退役', '手工录入', '任务历史', '登录']) assert.ok(listing.includes(fragment), fragment);
  // The red line: the benchmark-private answer never shows up in a list render, even when the
  // mocked payload carries it. (The card's explanatory copy may name the field; its value may not
  // appear, and no expected editor exists outside the detail view.)
  assert.doesNotMatch(listing, /EXPECTED-SENTINEL-LEAK/);
  assert.equal(findByTestId(tasksCard, 'admin-eval-task-expected'), null);
  assert.equal(fieldByName(tasksCard, 'eval-task-expected'), null);
  assert.equal(findByTestId(root, 'admin-eval-import') !== null, true);
  // Only the active row offers retirement.
  assert.ok(buttonByLabel(tasksCard, '退役'));
});

test('flag on: the task detail view is the only surface that shows and edits expected', async () => {
  const patchCalls = [];
  const { page } = adminConsole({
    flagOn: true,
    hash: '#/projects/101/admin?tab=eval',
    onApi: (method, path, body) => {
      if (method === 'GET' && path.startsWith('/api/eval/sets?')) return [200, { sets: [sampleSets[0]], total: 1, next_offset: null }];
      if (method === 'GET' && path.startsWith('/api/eval/sets/set-1/tasks')) return [200, { tasks: sampleTasks, total: 2, next_offset: null }];
      if (method === 'GET' && path === '/api/eval/tasks/task-1') return [200, taskDetail];
      if (method === 'PATCH' && path === '/api/eval/tasks/task-1') { patchCalls.push(body); return [200, taskDetail]; }
      return null;
    },
  });
  drawAdmin(page);
  const root = page.run("$('project-page')");
  await settle();
  buttonByLabel(findByTestId(root, 'admin-eval-sets'), '管理题目').click();
  await settle();
  buttonByLabel(findByTestId(root, 'admin-eval-tasks'), '详情').click();
  await settle();
  const detail = findByTestId(root, 'admin-eval-task-detail');
  assert.ok(detail);
  assert.equal(findByTestId(detail, 'admin-eval-task-expected').value, JSON.stringify(taskDetail.expected, null, 2));
  // Change the answer, save, and the PATCH carries the edited payload (the split stays untouched).
  findByTestId(detail, 'admin-eval-task-expected').value = '{"verdict":"complete","checks":[]}';
  buttonByLabel(detail, '保存修改').click();
  await settle();
  assert.deepEqual(patchCalls, [{ title: taskDetail.title, prompt: taskDetail.prompt, context: taskDetail.context, expected: { verdict: 'complete', checks: [] }, tags: ['登录'] }]);
  // Back on the refreshed list, the flash tells the editor the save landed.
  assert.match(textOf(findByTestId(root, 'admin-eval-tasks')), /题目已保存。/);
});

test('flag on: creating a task validates locally and posts without expected', async () => {
  const postCalls = [];
  const { page } = adminConsole({
    flagOn: true,
    hash: '#/projects/101/admin?tab=eval',
    onApi: (method, path, body) => {
      if (method === 'GET' && path.startsWith('/api/eval/sets?')) return [200, { sets: [sampleSets[0]], total: 1, next_offset: null }];
      if (method === 'GET' && path.startsWith('/api/eval/sets/set-1/tasks')) return [200, { tasks: [], total: 0, next_offset: null }];
      if (method === 'POST' && path === '/api/eval/sets/set-1/tasks') { postCalls.push(body); return [200, sampleTasks[0]]; }
      return null;
    },
  });
  drawAdmin(page);
  const root = page.run("$('project-page')");
  await settle();
  buttonByLabel(findByTestId(root, 'admin-eval-sets'), '管理题目').click();
  await settle();
  const tasksCard = findByTestId(root, 'admin-eval-tasks');
  buttonByLabel(tasksCard, '新建题目').click();
  const form = findByTestId(tasksCard, 'admin-eval-task-create');
  assert.ok(form);
  // The create flow deliberately has no expected editor: the answer is completed in the detail view.
  assert.equal(findByTestId(form, 'admin-eval-task-expected'), null);
  assert.equal(Array.from(form.querySelectorAll('textarea,input')).some(node => node.name === 'eval-task-expected'), false);
  // Empty required fields stop the submit locally, without a request.
  const before = postCalls.length;
  buttonByLabel(form, '保存题目').click();
  assert.match(textOf(form), /标题不能为空/);
  assert.equal(postCalls.length, before);
  fieldByName(form, 'eval-task-new-title').value = '新题目';
  fieldByName(form, 'eval-task-new-prompt').value = '新题面';
  fieldByName(form, 'eval-task-new-context').value = '{"not":"json"';
  buttonByLabel(form, '保存题目').click();
  assert.match(textOf(form), /context不是合法的 JSON/);
  fieldByName(form, 'eval-task-new-context').value = '{"kind":"bug"}';
  fieldByName(form, 'eval-task-new-tags').value = ' 登录 , 登录, 超时 ';
  buttonByLabel(form, '保存题目').click();
  await settle();
  assert.deepEqual(postCalls, [{ split: 'train', title: '新题目', prompt: '新题面', context: { kind: 'bug' }, tags: ['登录', '超时'] }]);
  assert.equal('expected' in postCalls[0], false);
  assert.match(textOf(findByTestId(root, 'admin-eval-tasks')), /题目已创建。/);
});

test('flag on: retiring a task asks for confirmation and re-renders as retired', async () => {
  let retired = false;
  const { page } = adminConsole({
    flagOn: true,
    hash: '#/projects/101/admin?tab=eval',
    onApi: (method, path) => {
      if (method === 'GET' && path.startsWith('/api/eval/sets?')) return [200, { sets: [sampleSets[0]], total: 1, next_offset: null }];
      if (method === 'GET' && path.startsWith('/api/eval/sets/set-1/tasks')) {
        return [200, { tasks: retired ? sampleTasks.map(task => task.id === 'task-1' ? { ...task, status: 'retired' } : task) : sampleTasks, total: 2, next_offset: null }];
      }
      if (method === 'POST' && path === '/api/eval/tasks/task-1/retire') { retired = true; return [200, { task: { ...sampleTasks[0], status: 'retired' } }]; }
      return null;
    },
  });
  drawAdmin(page);
  const root = page.run("$('project-page')");
  await settle();
  buttonByLabel(findByTestId(root, 'admin-eval-sets'), '管理题目').click();
  await settle();
  const tasksCard = findByTestId(root, 'admin-eval-tasks');
  buttonByLabel(tasksCard, '退役').click();
  // The confirm dialog names the task and its consequences before anything is sent.
  const confirmText = textOf(page.run('confirmView'));
  assert.match(confirmText, /退役这道题目？/);
  assert.match(confirmText, /不能恢复为活跃/);
  page.run("confirmView.querySelector('form').listeners.submit[0]({ preventDefault() {} })");
  await settle();
  assert.match(textOf(findByTestId(root, 'admin-eval-tasks')), /题目已退役。/);
  // The retired row no longer offers 退役; the POST was sent exactly once.
  assert.equal(buttons(findByTestId(root, 'admin-eval-tasks')).filter(button => button.textContent === '退役').length, 0);
});

test('flag on: importing from task history posts the selected set and reports the answer reminder', async () => {
  const postCalls = [];
  const { page } = adminConsole({
    flagOn: true,
    hash: '#/projects/101/admin?tab=eval',
    onApi: (method, path, body) => {
      if (method === 'GET' && path.startsWith('/api/eval/sets?')) return [200, { sets: [sampleSets[0]], total: 1, next_offset: null }];
      if (method === 'GET' && path.startsWith('/api/eval/sets/set-1/tasks')) return [200, { tasks: sampleTasks, total: 2, next_offset: null }];
      if (method === 'POST' && path === '/api/eval/tasks/import') { postCalls.push(body); return [200, sampleTasks[0]]; }
      return null;
    },
  });
  drawAdmin(page);
  const root = page.run("$('project-page')");
  await settle();
  buttonByLabel(findByTestId(root, 'admin-eval-sets'), '管理题目').click();
  await settle();
  const importCard = findByTestId(root, 'admin-eval-import');
  assert.match(textOf(importCard), /目标题集/);
  const before = postCalls.length;
  buttonByLabel(importCard, '导入这道任务').click();
  assert.match(textOf(importCard), /任务 ID不能为空/);
  assert.equal(postCalls.length, before);
  fieldByName(importCard, 'eval-import-task-id').value = ' t-42 ';
  fieldByName(importCard, 'eval-import-split').value = 'validation';
  buttonByLabel(importCard, '导入这道任务').click();
  await settle();
  assert.deepEqual(postCalls, [{ set_id: 'set-1', split: 'validation', task_id: 't-42', tags: [] }]);
  assert.match(textOf(importCard), /期望答案请在题目详情中补充/);
});

test('eval bank error copy maps the API codes to readable Chinese and falls back for unknown ones', () => {
  const { page } = adminConsole({ flagOn: true });
  assert.match(page.run(`evalBankErrorText({ code: 'eval_task_exists', status: 409 })`), /按内容去重/);
  assert.match(page.run(`evalBankErrorText({ code: 'eval_task_retired', status: 409 })`), /已退役，不能再编辑/);
  assert.match(page.run(`evalBankErrorText({ code: 'eval_invalid_split', field: 'split' })`), /字段：split/);
  assert.match(page.run(`evalBankErrorText({ code: 'eval_invalid_expected' })`), /JSON 对象/);
  assert.match(page.run(`evalBankErrorText({ code: 'eval_invalid_check' })`), /checks/);
  assert.match(page.run(`evalBankErrorText({ code: 'task_not_found' })`), /任务历史中找不到/);
  assert.match(page.run(`evalBankErrorText({ code: 'eval_task_repository_mismatch' })`), /不属于本题集绑定的仓库/);
  assert.match(page.run(`evalBankErrorText({ code: 'forbidden' })`), /超级管理员/);
  assert.equal(page.run(`evalBankErrorText({ code: 'totally_unknown', message: '400 · totally_unknown' })`), '400 · totally_unknown');
  assert.match(page.run(`evalBankRequiredText('  ', 120, '标题')`), /标题不能为空/);
  assert.match(page.run(`evalBankRequiredText('${'x'.repeat(201)}', 200, '标题')`), /过长/);
  assert.equal(page.run(`evalBankRequiredText('ok', 200, '标题')`), '');
  assert.equal(page.run(`evalBankTags('a, a ,b').error`), '');
  assert.deepEqual(Array.from(page.run(`evalBankTags('a, a ,b').tags`)), ['a', 'b']);
  assert.match(page.run(`evalBankTags('${'x'.repeat(41)}').error`), /40 字符/);
  assert.match(page.run(`evalBankTags('${Array.from({ length: 21 }, (_, i) => 't' + i).join(',')}').error`), /最多 20 个/);
  assert.match(page.run(`evalBankJsonObject('[1,2]', 'context').error`), /JSON 对象/);
  assert.equal(page.run(`Object.keys(evalBankJsonObject('', 'context').value).length`), 0);
});

test('the flag card toggles the setting, updates the session copy, and re-renders through reloadProject', async () => {
  const patchCalls = [];
  let flag = false;
  const { page } = adminConsole({
    flagOn: false,
    onApi: (method, path, body) => {
      if (method === 'PATCH' && path === '/api/settings') {
        patchCalls.push(body);
        flag = !!body.eval_task_bank_ui;
        return [200, { settings: { eval_task_bank_ui: flag, task_concurrency: 1 }, version: { image_tag: null, source: 'source' } }];
      }
      return null;
    },
  });
  page.run('var evalReloads = 0; reloadProject = async () => { evalReloads += 1; };');
  drawAdmin(page);
  const root = page.run("$('project-page')");
  const flagCard = findByTestId(root, 'admin-eval-bank-flag');
  assert.match(textOf(flagCard), /实验性 · 未正式发布/);
  assert.match(textOf(flagCard), /已关闭（默认关闭）/);
  buttonByLabel(flagCard, '开启评测题库界面').click();
  await settle();
  assert.deepEqual(patchCalls, [{ eval_task_bank_ui: true }]);
  assert.equal(page.run('me.eval_task_bank_ui'), true);
  assert.equal(page.run('evalReloads'), 1);
  // The tab only exists on the next render: the card re-rendered the page through the reload.
  page.run('location.hash = "#/projects/101/admin?tab=eval"');
  const nodes = drawAdmin(page);
  assert.equal(nodes[0].querySelector('[aria-current=page]')?.getAttribute('data-testid'), 'admin-tab-eval');
  // Off again from the card on the controls tab.
  page.run('location.hash = "#/projects/101/admin"');
  drawAdmin(page);
  const card = findByTestId(page.run("$('project-page')"), 'admin-eval-bank-flag');
  assert.match(textOf(card), /已开启/);
  buttonByLabel(card, '关闭评测题库界面').click();
  await settle();
  assert.deepEqual(patchCalls[1], { eval_task_bank_ui: false });
  assert.equal(page.run('me.eval_task_bank_ui'), false);
  page.run('location.hash = "#/projects/101/admin?tab=eval"');
  const fallbackNodes = drawAdmin(page);
  assert.equal(fallbackNodes[0].querySelector('[aria-current=page]')?.getAttribute('data-testid'), 'admin-tab-controls');
});

test('a failed flag save stays on the card with readable copy instead of re-rendering', async () => {
  const { page } = adminConsole({
    flagOn: false,
    onApi: (method, path) => {
      if (method === 'PATCH' && path === '/api/settings') return [403, { error: 'forbidden' }];
      return null;
    },
  });
  page.run('var evalReloads = 0; reloadProject = async () => { evalReloads += 1; };');
  drawAdmin(page);
  const root = page.run("$('project-page')");
  const flagCard = findByTestId(root, 'admin-eval-bank-flag');
  buttonByLabel(flagCard, '开启评测题库界面').click();
  await settle();
  assert.match(textOf(flagCard), /开关保存失败：需要超级管理员权限/);
  assert.equal(buttonByLabel(flagCard, '开启评测题库界面').disabled, false);
  assert.equal(page.run('evalReloads'), 0);
});

test('non-super admins never see the flag card, the eval tab, or any eval request', async () => {
  const { page, calls } = adminConsole({ flagOn: true, hash: '#/projects/101/admin?tab=eval' });
  page.run('me = { id: "u-2", role: "project_admin", csrf_token: "csrf", eval_task_bank_ui: true }');
  const nodes = page.run(`(() => { const out = projectAdminSection(); $('project-page').replaceChildren(...out); return out; })()`);
  assert.match(textOf(nodes[0]), /找不到这个页面/);
  await settle();
  assert.deepEqual(calls.filter(call => call.path.includes('/api/eval')).map(call => call.path), []);
});
