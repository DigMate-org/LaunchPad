import { test, expect } from '@playwright/test';
import { harness, setup, account, repository, testPassword } from '../../fixtures/helpers.mjs';
import { TaskEngine } from '../../../dist/agent/engine.js';

const ordinarySettings = [['自动化与权限','basic'],['角色与工作流','roles'],['模型','model'],['运行环境','machine'],['定时与通知','schedules'],['成员与集成','members']];
const superSettings = [...ordinarySettings, ['超管设置','admin']];
const manager = { call: async (_method, path) => ({ repository_id: path.split('/')[3], generation: 1, state: 'ready', desired: 'ready', revision: 1, computer: {} }) };

test('project settings expose 6 ordinary categories + isolated super-admin category and share the phone picker', async ({ page, browser }) => {
  test.setTimeout(120000);
  const h = await harness(undefined, manager, store => ({ engine: new TaskEngine(store, { call: async () => null }) })), errors=[];
  page.on('pageerror', e=>errors.push(e.message));
  try {
    const { admin, password }=await setup(h), a=await account(admin); await repository(admin,a.id,'101');
    const memberPassword = testPassword();
    await admin('/api/users', 'POST', { username: 'nav-member', password: memberPassword, role: 'project_admin', repository_ids: ['101'] });

    await page.goto(h.admin+'/#/projects/101/basic');
    await page.getByLabel('用户名',{exact:true}).fill('administrator'); await page.getByLabel('密码',{exact:true}).fill(password);
    await page.getByRole('button',{name:'登录',exact:true}).click();
    const categories=page.getByRole('navigation',{name:'项目设置类别',includeHidden:true}), picker=page.getByLabel('当前页面',{exact:true});
    for(const width of [1440,768,390]) {
      await page.setViewportSize({width,height:1000});
      for(const [caption,key] of superSettings) {
        if(width>=768) await categories.getByRole('link',{name:caption,exact:true}).click();
        else await picker.selectOption('#/projects/101/'+key);
        await expect(page).toHaveURL(new RegExp('#/projects/101/'+key+'$'));
        await expect(page.locator('#console-project-header .project-head h1')).toHaveText(caption);
        await expect(page.locator('#project-page .project-content > .console-state-loading')).toHaveCount(0);
        await expect(categories.getByRole('link',{includeHidden:true})).toHaveText(superSettings.map(([name])=>name));
        await expect(categories.locator('[aria-current=page]')).toHaveText(caption);
        await expect(picker).toHaveValue('#/projects/101/'+key);
        expect(await picker.locator('optgroup[label="设置"] option').evaluateAll(nodes=>nodes.map(n=>n.value))).toEqual(ordinarySettings.map(([,id])=>'#/projects/101/'+id));
        expect(await picker.locator('optgroup[label="超管管控"] option').evaluateAll(nodes=>nodes.map(n=>n.value))).toEqual(['#/projects/101/admin']);
        if(width>=768) {
          await expect(page.locator('#tabs [aria-current=page]')).toHaveText('项目设置');
          for(const item of await categories.getByRole('link',{includeHidden:true}).all()) await expect(item).toBeInViewport({ratio:1});
        } else await expect(categories).toBeHidden();
        expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
      }
    }
    await page.reload(); await expect(categories.locator('[aria-current=page]')).toHaveText('超管设置');

    // Non-super-admin project_admin sees ONLY the 6 ordinary settings categories and zero super-admin group.
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } }), member = await ctx.newPage();
    try {
      await member.goto(h.admin + '/#/projects/101/basic');
      await member.getByLabel('用户名', { exact: true }).fill('nav-member');
      await member.getByLabel('密码', { exact: true }).fill(memberPassword);
      await member.getByRole('button', { name: '登录', exact: true }).click();
      const memberNav = member.getByRole('navigation', { name: '项目设置类别', includeHidden: true });
      const memberPicker = member.getByLabel('当前页面', { exact: true });
      await expect(memberNav.getByRole('link', { includeHidden: true })).toHaveText(ordinarySettings.map(([name]) => name));
      await expect(memberPicker.locator('optgroup[label="超管管控"]')).toHaveCount(0);
      await member.goto(h.admin + '/#/projects/101/admin');
      await expect(member.locator('[data-page-not-found="project"]')).toBeVisible();
    } finally { await ctx.close(); }
    expect(errors).toEqual([]);
  } finally {await h.stop();}
});
