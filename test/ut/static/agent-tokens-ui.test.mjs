import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const scripts = [
  'static/app.js',
  'static/views.js',
  'static/channel-console.js',
  'static/agent-tokens.js',
  'static/identity.js',
];

const textOf = node => [node.textContent, ...node.children.flatMap(textOf)].join(' ');

test('#/identity/agent-tokens renders create form, reveals one-time token on creation, lists/revokes tokens, and shows Skill/MCP/Web API guides', async () => {
  const tokens = [
    {
      id: 'tok1',
      name: 'Existing CI Script',
      token_prefix: 'bpat_111122223333',
      scopes: ['read', 'board'],
      project_ids: ['101'],
      expires_at: '2027-01-01T00:00:00.000Z',
      last_used_at: null,
      revoked_at: null,
      created_at: '2026-12-05T00:00:00.000Z',
      status: 'active',
    },
  ];
  const page = loadConsole(scripts, (method, path, body) => {
    if (method === 'GET' && path === '/api/identity/tokens') {
      return [200, {
        tokens,
        scopes: [
          { id: 'read', summary: 'Read access' },
          { id: 'tasks', summary: 'Tasks access' },
          { id: 'knowledge', summary: 'Knowledge access' },
          { id: 'board', summary: 'Board access' },
          { id: 'config', summary: 'Config access' },
        ],
        projects: [{ id: '101', full_name: 'owner/alpha' }],
        endpoints: {
          base_url: 'https://bot.example.test/api/agent/v1',
          mcp_url: 'https://bot.example.test/api/agent/v1/mcp',
          docs_url: 'https://bot.example.test/docs/agent-api.md',
          skill_url: 'https://bot.example.test/docs/agent-skill/SKILL.md',
          skill_manifest_url: 'https://bot.example.test/docs/agent-skill/manifest.json',
        },
      }];
    }
    if (method === 'POST' && path === '/api/identity/tokens') {
      const rec = {
        id: 'tok2',
        name: body.name,
        token_prefix: 'bpat_aaaabbbbcccc',
        scopes: body.scopes,
        project_ids: body.project_ids,
        expires_at: '2027-01-05T00:00:00.000Z',
        last_used_at: null,
        revoked_at: null,
        created_at: '2026-12-05T01:00:00.000Z',
        status: 'active',
      };
      tokens.unshift(rec);
      return [201, { token: 'bpat_aaaabbbbcccc.0123456789abcdef0123456789abcdef0123456789abcdef', record: rec }];
    }
    if (method === 'DELETE' && path === '/api/identity/tokens/tok1') {
      const target = tokens.find(t => t.id === 'tok1');
      target.status = 'revoked';
      target.revoked_at = '2026-12-05T02:00:00.000Z';
      return [200, { ok: true, record: target }];
    }
    throw new Error(`Unexpected request: ${method} ${path}`);
  });

  page.run(`
    me = { id: 'u1', role: 'project_admin', username: 'alice', csrf_token: 'csrf' };
    tab = 'identity';
    location.hash = '#/identity/agent-tokens';
    confirm = () => true;
  `);

  await page.run('renderIdentity()');
  const panelText = textOf(page.$('identity-panel'));
  assert.match(panelText, /Agent API 与 Skill/);
  assert.match(panelText, /Existing CI Script/);
  assert.match(panelText, /bpat_111122223333/);
  assert.match(panelText, /https:\/\/bot\.example\.test\/api\/agent\/v1\/mcp/);
  assert.match(panelText, /docs\/agent-skill\/SKILL\.md/);
  assert.match(panelText, /看板 OIDC 上传发现 JSON/);

  // Create a new token through the form
  await page.run(`(async () => {
    const form = $('identity-panel').querySelector('.agent-token-form');
    form.querySelector('input').value = 'My Local Agent';
    await form.listeners.submit[0]({ preventDefault() {} });
  })()`);
  // Wait for async submit handler microtasks
  await new Promise(resolve => setTimeout(resolve, 20));
  const afterCreateText = textOf(page.$('identity-panel'));
  assert.match(afterCreateText, /bpat_aaaabbbbcccc\.0123456789abcdef0123456789abcdef0123456789abcdef/);
  assert.match(afterCreateText, /My Local Agent/);
  assert.ok(page.$('identity-panel').querySelector('.agent-token-reveal'));

  // Revoke tok1
  await page.run(`
    const rows = $('identity-panel').querySelectorAll('.agent-token-row');
    const row = rows.find(r => r.dataset.tokenId === 'tok1');
    row.querySelector('.btn-danger').click();
  `);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(page.requests.includes('DELETE /api/identity/tokens/tok1'));
  assert.match(textOf(page.$('identity-panel')), /已撤销/);
});
