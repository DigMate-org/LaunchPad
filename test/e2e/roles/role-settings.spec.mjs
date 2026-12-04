import { test, expect } from '@playwright/test';
import { promptEditor } from '../helpers/prompt-editor.mjs';
import { harness, setup, account, repository, testPassword } from '../../fixtures/helpers.mjs';
import { TaskEngine } from '../../../dist/agent/engine.js';
import { openRoleAdvanced, goRolePage, openRoleFormAdvanced } from '../helpers/open-role-advanced.mjs';
import { consoleSave, compareWithServer, confirmDiscard } from '../helpers/console-save.mjs';

test('角色概览和详情通过表单保存模型、提示词、预算、技能和阶段，保留草稿并拒绝过期保存', async ({ page }) => {
  test.setTimeout(90000);
  const h = await harness(undefined, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }) })), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    const { admin, password } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
    const model = (await admin('/api/models', 'POST', { repository_id: '101', model_name: 'Coding model', api_url: 'http://127.0.0.1:9/v1/responses', api_key: testPassword() })).value.model;
    await page.goto(h.admin + '/#/projects/101/roles');
    await page.getByLabel('用户名', { exact: true }).fill('administrator'); await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    // #707: the project row is the settings categories; the role list keeps its own crumb below it.
    const categories = page.getByRole('navigation', { name: '项目设置类别' });
    await expect(categories.locator('[aria-current=page]')).toHaveText('角色');
    await expect(categories.getByRole('link', { name: '项目知识', exact: true })).toHaveCount(0);
    await expect(page.locator('[data-role-version]').first()).toHaveText('正在使用默认配置，内置默认更新时自动跟随。');
    await openRoleAdvanced(page);
    await expect(page.getByRole('heading', { name: '角色概览', exact: true })).toBeVisible();
    await expect(page.locator('textarea[name=role_configuration]')).toHaveCount(0);
    await expect(page.getByText('工作类型：开关、写入与设置', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('navigation', { name: '角色列表' }).getByRole('link', { name: '技能库', exact: true })).toBeVisible();
    await expect(page.getByRole('navigation', { name: '角色列表' }).getByRole('link', { name: '技能包目录', exact: true })).toHaveCount(0);
    await goRolePage(page, { role: 'dev' });
    await expect(page).toHaveURL(/\/roles\/dev$/);
    await page.getByLabel('dev Agent 后端', { exact: true }).selectOption('codex');
    await page.getByLabel('dev 模型', { exact: true }).selectOption(model.id);
    await (await promptEditor(page, '角色提示词')).fill('先读复现，再修改代码并验证。');
    await expect(page.getByLabel('系统提示词', { exact: true })).toHaveAttribute('readonly', '');
    await expect(page.getByText('查看固定职责与任务记录规则', { exact: true })).toHaveCount(0);
    await expect(page.getByText('能力策略', { exact: true })).toHaveCount(0);
    await openRoleFormAdvanced(page);
    await expect(page.getByLabel('dev 使用虚拟电脑权限', { exact: true })).toHaveCount(0);
    await expect(page.getByLabel('dev 使用任务浏览器权限', { exact: true })).toHaveCount(0);
    await expect(page.getByLabel('运行环境', { exact: true })).toHaveCount(0);
    await expect(page.getByLabel('输出结果', { exact: true })).toHaveCount(0);
    await expect(page.getByLabel('模型 API', { exact: true })).toHaveCount(0);
    await expect(page.getByLabel('模型支持工具调用', { exact: true })).toHaveCount(0);
    await page.getByLabel('dev 项目任务与协作权限', { exact: true }).selectOption('write');
    await page.getByLabel('dev 指派其他角色权限', { exact: true }).selectOption('deny');
    await page.getByLabel('预算方式', { exact: true }).selectOption('custom');
    await expect(page.getByText('留空项沿用任务与模型默认上限', { exact: false })).toBeVisible();
    await page.getByLabel('单次运行最多模型轮数', { exact: true }).fill('200');
    await page.getByLabel('单次输出最多 token', { exact: true }).fill('32768');
    await goRolePage(page, { role: 'test' });
    await goRolePage(page, { role: 'dev' });
    await expect(page.getByLabel('角色提示词', { exact: true })).toHaveValue('先读复现，再修改代码并验证。');
    await expect(page.getByLabel('dev 模型', { exact: true })).toHaveValue(model.id);
    await consoleSave(page).click();
    // The first save leaves the defaults (#1068).
    await expect(page.locator('.flash')).toHaveText('角色配置已保存为自定义配置，不再跟随内置默认。新任务使用新配置；收回权限会阻止后续调用');
    let saved = (await admin('/api/repositories/101/roles')).value.configuration, dev = saved.roles.find(role => role.role_id === 'dev');
    expect(dev.persona_prompt).toBe('先读复现，再修改代码并验证。'); expect(dev.model_profile_ref.model_id).toBe(model.id);
    expect(dev.permissions).toMatchObject({ project_tasks: 'write', delegation: 'deny' });
    expect(dev.permissions.computer).toBeUndefined();
    expect(dev.permissions.browser).toBeUndefined();
    expect(dev.capability_policy_ref).toBeUndefined();
    expect(dev.budget_policy_ref).toMatchObject({ id: 'bounded', max_turns: 200, max_output_tokens: 32768 });
    await openRoleFormAdvanced(page);
    await expect(page.getByLabel('预算方式', { exact: true })).toHaveValue('custom');
    await expect(page.locator('input[name=max_cost]')).toHaveCount(0);
    await expect(page.getByText('任务累计金额上限（留空不设置）', { exact: true })).toHaveCount(0);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 1000 });
      await page.getByLabel('预算方式', { exact: true }).scrollIntoViewIfNeeded();
      await expect(page.getByLabel('单次运行最多模型轮数', { exact: true })).toHaveValue('200');
      await expect(page.getByLabel('单次输出最多 token', { exact: true })).toHaveValue('32768');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.getByLabel('任务累计秒数', { exact: true }).scrollIntoViewIfNeeded();
      await expect(page.getByLabel('任务累计秒数', { exact: true })).toBeVisible();
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    await goRolePage(page, { view: 'library' });
    await page.getByTestId('create-console-skill-btn').click();
    const lib = page.getByTestId('skill-library-workspace');
    await lib.getByLabel('Skill slug', { exact: true }).fill('test-evidence');
    await lib.getByLabel('文件内容 1', { exact: true }).fill('---\nname: test-evidence\ndescription: Record test evidence.\n---\n记录测试证据。');
    await page.getByTestId('submit-create-skill').click();
    await expect(lib).toContainText('已创建控制台 Skill「test-evidence」（v1）');
    await goRolePage(page, { role: 'dev' });
    await openRoleFormAdvanced(page);
    await page.getByTestId('role-skills').locator('input[data-skill-id="console:101:test-evidence"]').check();
    await goRolePage(page);
    await expect(page.getByRole('button', { name: '添加阶段', exact: true })).toHaveCount(0);
    await consoleSave(page).click();
    await expect.poll(async () => (await admin('/api/repositories/101/roles')).value.configuration.revision).toBe(2);
    saved = (await admin('/api/repositories/101/roles')).value.configuration;
    expect(saved.roles.find(role => role.role_id === 'dev').skill_refs.map(ref => ref.skill_id)).toContain('console:101:test-evidence');
    await page.reload(); await expect(page.locator('.role-stage')).toHaveCount(0);
    await goRolePage(page, { role: 'dev' });
    await page.getByLabel('职责', { exact: true }).fill('保留这份未保存的职责。');
    await admin('/api/repositories/101/roles', 'PUT', { expected_revision: 2, enabled: false, roles: [] });
    await consoleSave(page).click();
    await expect(page.getByRole('alert').filter({ hasText: '角色配置已被别人修改' })).toBeVisible();
    await expect(page.getByLabel('职责', { exact: true })).toHaveValue('保留这份未保存的职责。');
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByLabel('dev 项目任务与协作权限', { exact: true })).toHaveValue('write');
    await expect(page.getByLabel('dev 指派其他角色权限', { exact: true })).toHaveValue('deny');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await goRolePage(page);
    await expect(page.getByRole('table', { name: '角色解析结果' })).toBeVisible();
    await expect(page.locator('[data-role-version]')).toHaveText(`有未保存的更改`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
  } finally { await h.stop(); }
});

test('新增角色、删除内置角色并重载，只有 Manager 和 QA 两个必需角色不可删除', async ({ page }) => {
  const h = await harness(undefined, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }) }));
  try {
    const { admin, password } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
    await page.goto(h.admin + '/#/projects/101/roles');
    await page.getByLabel('用户名', { exact: true }).fill('administrator'); await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await openRoleAdvanced(page);
    await page.getByLabel('新角色标识', { exact: true }).fill('security');
    await page.getByRole('button', { name: '添加角色', exact: true }).click();
    await goRolePage(page, { role: 'security' });
    await (await promptEditor(page, '角色提示词')).fill('检查输入边界并记录证据。');
    await openRoleFormAdvanced(page);
    await page.getByLabel('security Agent 后端', { exact: true }).selectOption('icode');
    await page.getByLabel('security 项目任务与协作权限', { exact: true }).selectOption('read');
    await consoleSave(page).click();
    // The first save leaves the defaults (#1068).
    await expect(page.locator('.flash')).toHaveText('角色配置已保存为自定义配置，不再跟随内置默认。新任务使用新配置；收回权限会阻止后续调用');
    for (const name of ['Manager', 'Independent QA']) {
      await goRolePage(page, { role: name });
      await openRoleFormAdvanced(page);
      await expect(page.getByRole('button', { name: '删除这个角色', exact: true })).toHaveCount(0);
    }
    await expect(page.getByTestId('role-list-coordinator')).toHaveCount(0);
    await goRolePage(page, { role: 'Reviewer' });
    await openRoleFormAdvanced(page);
    await page.getByRole('button', { name: '删除这个角色', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '删除角色', exact: true }).click();
    await expect(page.getByTestId('role-list-reviewer')).toHaveCount(0);
    await consoleSave(page).click();
    await expect.poll(async () => (await admin('/api/repositories/101/roles')).value.configuration.revision).toBe(2);
    await page.reload();
    await goRolePage(page);
    await expect(page.getByTestId('role-list-reviewer')).toHaveCount(0);
    await page.getByTestId('role-list-security').click();
    await expect(page.getByLabel('角色提示词', { exact: true })).toHaveValue('检查输入边界并记录证据。');
    await openRoleFormAdvanced(page);
    await expect(page.getByLabel('security 项目任务与协作权限', { exact: true })).toHaveValue('read');
    await page.getByRole('button', { name: '删除这个角色', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '删除角色', exact: true }).click();
    await consoleSave(page).click();
    await expect.poll(async () => (await admin('/api/repositories/101/roles')).value.configuration.revision).toBe(3);
    const roles = (await admin('/api/repositories/101/roles')).value.configuration.roles.map(role => role.role_id);
    expect(roles).not.toContain('reviewer'); expect(roles).not.toContain('security');
  } finally { await h.stop(); }
});


test('旧权限明确显示原动作，保存其他字段保留授权，选择新等级才迁移',async({page})=>{
  test.setTimeout(90000);
  const h=await harness(undefined,undefined,store=>({engine:new TaskEngine(store,{call:async()=>null})}));
  try{
    const {admin,password}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');
    await admin('/api/repositories/101/roles','PUT',{expected_revision:0,enabled:true,roles:[]});
    const config=JSON.parse(h.store.get("SELECT value FROM settings WHERE key='roles:101'").value);
    config.roles.find(r=>r.role_id==='dev').permissions={repository:'read',commands:'deny',github:'none',issues:'allow',pull_request:'deny',submission:'deny'};
    const raw=JSON.stringify(config);h.store.run("UPDATE settings SET value=? WHERE key='roles:101'",raw);
    await page.goto(h.admin+'/#/projects/101/roles/dev');
    await page.getByLabel('用户名',{exact:true}).fill('administrator');await page.getByLabel('密码',{exact:true}).fill(password);
    await page.getByRole('button',{name:'登录',exact:true}).click();
    await expect(page.getByTestId('role-form')).toBeVisible();
    await openRoleFormAdvanced(page);
    await expect(page.getByLabel('dev 使用虚拟电脑权限',{exact:true})).toHaveCount(0);
    const issues=page.getByLabel('dev Issue权限',{exact:true});
    await expect(issues).toHaveValue('custom');
    await expect(page.locator('.role-permissions')).toContainText('旧配置保留的能力：创建');
    expect(h.store.get("SELECT value FROM settings WHERE key='roles:101'").value).toBe(raw);
    await page.getByLabel('职责',{exact:true}).fill('保留旧授权');
    await consoleSave(page).click();
    await expect.poll(async()=>(await admin('/api/repositories/101/roles')).value.configuration.revision).toBe(2);
    let saved=(await admin('/api/repositories/101/roles')).value.configuration.roles.find(r=>r.role_id==='dev').permissions;
    expect(saved.computer).toBeUndefined();expect(saved.legacy_issues_create).toBe('allow');expect(saved.legacy_issues_read).toBe('deny');expect(saved.legacy_issues_reply).toBe('deny');
    await openRoleFormAdvanced(page);
    await issues.selectOption('read');
    await consoleSave(page).click();
    await expect.poll(async()=>(await admin('/api/repositories/101/roles')).value.configuration.revision).toBe(3);
    saved=(await admin('/api/repositories/101/roles')).value.configuration.roles.find(r=>r.role_id==='dev').permissions;
    expect(saved.github_issues).toBe('read');expect(saved.legacy_repository).toBeUndefined();expect(saved.legacy_issues_create).toBeUndefined();
  }finally{await h.stop();}
});

test('GitHub 写入是一个档位：Manager 默认可合并，其他内置角色只读；选择档位后各资源只保留读取（#1540）', async ({ page }) => {
  const h = await harness(undefined, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }) }));
  try {
    const { admin, password } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
    await page.goto(h.admin + '/#/projects/101/roles/manager');
    await page.getByLabel('用户名', { exact: true }).fill('administrator'); await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await openRoleFormAdvanced(page);
    const box = page.locator('.role-permissions'), tier = page.getByLabel('manager GitHub 写入', { exact: true });
    // The built-in Manager wrote every resource: it reads as merge, and its saved writes are shown as counting through the tier.
    await expect(tier).toHaveValue('merge');
    await expect(tier.locator('option')).toHaveText(['只读', '可评论', '可提 Issue', '可开 PR', '可合并']);
    for (const label of ['Issue', 'Pull Request', 'Contents', 'Actions'])
      await expect(page.getByLabel('manager ' + label + '权限', { exact: true })).toHaveValue('write');
    await expect(box).toContainText('这个角色的档位是按旧的逐项读写推算的');
    await expect(box).toContainText('查看工作流运行、job、日志并下载构建产物到任务工作区。');
    await expect(box).toContainText('默认仅 Manager 可写');
    await expect(box).toContainText('不需要这里的写入档位');
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
      await tier.evaluate(node => { node.scrollIntoView({ block: 'center' }); });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    }
    await page.setViewportSize({ width: 1280, height: 720 });
    // Choosing a tier describes it right away, and saving keeps only each resource's read.
    await expect(box).toContainText('另外可以按项目的自动合并策略合并 PR');
    await tier.selectOption('develop');
    await expect(box).toContainText('另外可以改代码（经控制面推 bot 分支）、开 PR'); await expect(box).not.toContainText('另外可以按项目的自动合并策略合并 PR');
    await consoleSave(page).click();
    await expect.poll(async () => (await admin('/api/repositories/101/roles')).value.configuration.roles.find(r => r.role_id === 'manager').permissions.github_write).toBe('develop');
    const saved = (await admin('/api/repositories/101/roles')).value.configuration.roles.find(r => r.role_id === 'manager').permissions;
    expect([saved.github_issues, saved.github_pull_requests, saved.github_contents, saved.github_actions]).toEqual(['read', 'read', 'read', 'read']);
    await goRolePage(page, { role: 'Dev' });
    await openRoleFormAdvanced(page);
    await expect(page.getByLabel('dev GitHub 写入', { exact: true })).toHaveValue('read');
    for (const label of ['Issue', 'Pull Request', 'Contents', 'Actions', 'Checks', 'Commit Status'])
      await expect(page.getByLabel('dev ' + label + '权限', { exact: true })).toHaveValue('read');
  } finally { await h.stop(); }
});

