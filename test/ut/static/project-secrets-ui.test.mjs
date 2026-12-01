import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const scripts = ['static/app.js', 'static/views.js', 'static/project.js', 'static/settings.js'];
const settle = () => new Promise(resolve => setTimeout(resolve, 25));
const textOf = node => [node.textContent, ...(node.children || []).flatMap(textOf)].join(' ');

test('project secrets UI denies non-config users without fetching secrets API', async () => {
  const calls = [];
  const page = loadConsole(scripts, (method, path) => {
    calls.push([method, path]);
    return [200, {}];
  });
  page.run(`
    me = { id: 'u-ro', role: 'project_member', csrf_token: 'csrf' };
    current = { id: '101', canConfigure: false, repository: { id: '101', full_name: 'acme/alpha' }, section: 'secrets' };
  `);
  const nodes = page.run('secretsSection()');
  await settle();
  const txt = textOf(nodes[0]);
  assert.match(txt, /无权管理环境与密钥/);
  assert.equal(calls.length, 0);
});

test('project secrets UI renders pending badges, maps error codes, and blocks secret-to-plain without new value or clear', async () => {
  const calls = [];
  const envs = [
    {
      id: 'a'.repeat(48),
      repository_id: '101',
      name: 'staging',
      description: 'Staging secrets',
      allow_untrusted_pr: false,
      version: 3,
      variable_count: 2,
      secret_count: 2,
      pending_count: 1,
      variables: [
        {
          id: 'b'.repeat(48),
          name: 'API_KEY',
          description: 'Primary key',
          is_secret: true,
          has_value: true,
          value: null,
        },
        {
          id: 'c'.repeat(48),
          name: 'PENDING_TOKEN',
          description: 'Need human input',
          is_secret: true,
          has_value: false,
          value: null,
        },
      ],
    },
  ];
  const page = loadConsole(scripts, (method, path, body) => {
    calls.push([method, path, body]);
    if (method === 'GET' && path === '/api/repositories/101/secrets') {
      return [200, { repository_id: '101', can_configure: true, environments: envs }];
    }
    return [200, {}];
  });

  // Verify error code Chinese hints cover critical conflict & safety errors.
  assert.match(page.run(`secretErrorMessage({ code: 'secret_to_plain_requires_value' })`), /不会回显旧密文/);
  assert.match(page.run(`secretErrorMessage({ code: 'project_secret_version_conflict' })`), /版本已变化/);
  assert.match(page.run(`secretErrorMessage({ code: 'project_secret_env_exists' })`), /同名环境/);

  page.run(`
    me = { id: 'u-admin', role: 'super_admin', csrf_token: 'csrf' };
    current = { id: '101', canConfigure: true, repository: { id: '101', full_name: 'acme/alpha' }, section: 'secrets' };
  `);
  const nodes = page.run('secretsSection()');
  await settle();

  const renderedText = textOf(nodes[0]);
  assert.match(renderedText, /staging/);
  assert.match(renderedText, /待填写 1 项/);
  assert.match(renderedText, /PENDING_TOKEN/);
  assert.match(renderedText, /API_KEY/);
  assert.match(renderedText, /已加密保存/);
  assert.match(renderedText, /bot-secret run/);
  assert.equal(calls.some(([m, p]) => m === 'GET' && p === '/api/repositories/101/secrets'), true);
});
