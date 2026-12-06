// Personal Agent API Tokens & Skill setup page (#/identity/agent-tokens).
const AGENT_SCOPE_COPY = {
  read: ['只读查询（read）', '查看项目、配置、任务与日志、知识库、Skill、概览目标、定时、用量和审计记录'],
  tasks: ['任务与目标（tasks）', '创建与控制任务（暂停/取消/重试/优先级/指令），管理仓库概览目标与看护评估'],
  knowledge: ['项目知识（knowledge）', '按版本创建、更新、删除或恢复项目知识文档（自动脱敏已登记凭据）'],
  board: ['公开看板（board）', '配置公开看板、读写看板脚本（$BOARD_SCRIPTS_DIR）与数据目录（$BOARD_DATA_DIR）、管理 GitHub Actions OIDC 上传规则，以及试跑/发布自定义静态站标签页'],
  config: ['项目配置与凭据占位（config）', '更新项目策略、Manager、Skill、项目电脑与定时，查看或仅新增项目凭据占位（永不读出或覆盖已有密钥）'],
};

const AGENT_TOKEN_STATUS_COPY = {
  active: ['有效', 'status-success'],
  expired: ['已过期', 'status-warning'],
  revoked: ['已撤销', 'status-neutral'],
};

function agentTokenCopyText(text, trigger) {
  const original = trigger.textContent;
  const finish = label => {
    trigger.textContent = label;
    setTimeout(() => { trigger.textContent = original; }, 1600);
  };
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    navigator.clipboard.writeText(text).then(() => finish('已复制'), () => finish('复制失败'));
    return;
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.append(area);
  area.select();
  try { finish(document.execCommand('copy') ? '已复制' : '复制失败'); }
  catch { finish('复制失败'); }
  finally { area.remove(); }
}

function agentTokenCodeBox(title, code, copyLabel = '复制') {
  const box = element('div', '', 'agent-token-snippet');
  const head = element('div', '', 'agent-token-snippet-head');
  const copyBtn = element('button', copyLabel, 'btn-secondary');
  copyBtn.type = 'button';
  copyBtn.addEventListener('click', () => agentTokenCopyText(code, copyBtn));
  head.append(element('strong', title), copyBtn);
  const pre = element('pre', code, 'agent-token-code');
  box.append(head, pre);
  return box;
}

function agentTokenTime(value) {
  if (!value) return '尚未使用';
  if (typeof identityTime === 'function') return identityTime(value);
  return timestamp(value) || String(value);
}

function agentApiOrigin(endpoints) {
  const raw = endpoints?.base_url || endpoints?.bootstrap_url || endpoints?.docs_url || '';
  const match = /^(https?:\/\/[^/]+)/i.exec(String(raw));
  if (match) return match[1].replace(/\/+$/, '');
  return (location.origin || '').replace(/\/+$/, '');
}

function agentAbsoluteUrl(raw, fallbackPath, origin) {
  const value = typeof raw === 'string' && raw.trim() ? raw.trim() : fallbackPath;
  if (/^https?:\/\//i.test(value)) return value;
  const path = value.startsWith('/') ? value : '/' + value;
  return origin ? `${origin}${path}` : path;
}

function buildAgentPastePrompt(endpoints, options = {}) {
  const lang = options.lang === 'en' ? 'en' : 'zh';
  const origin = agentApiOrigin(endpoints);
  const bootstrapUrl = agentAbsoluteUrl(endpoints?.bootstrap_url, '/docs/agent-bootstrap.md', origin);
  const docsUrl = agentAbsoluteUrl(endpoints?.docs_url, '/docs/agent-api.md', origin);
  const toolsRefUrl = agentAbsoluteUrl(endpoints?.tools_reference_url, '/docs/agent-skill/references/tools.md', origin);
  const workflowsRefUrl = agentAbsoluteUrl(endpoints?.workflows_reference_url, '/docs/agent-skill/references/workflows.md', origin);
  const manifestUrl = agentAbsoluteUrl(endpoints?.skill_manifest_url, '/docs/agent-skill/manifest.json', origin);
  const discoveryUrl = agentAbsoluteUrl(endpoints?.base_url, '/api/agent/v1', origin);
  const mcpUrl = agentAbsoluteUrl(endpoints?.mcp_url, '/api/agent/v1/mcp', origin);

  const created = options.createdToken && options.createdToken.token ? options.createdToken : null;
  const projectNames = options.projectNames instanceof Map ? options.projectNames : new Map();
  const scopesText = created && Array.isArray(created.record?.scopes) && created.record.scopes.length
    ? created.record.scopes.join(', ')
    : null;
  const projectIds = created && Array.isArray(created.record?.project_ids) && created.record.project_ids.length
    ? created.record.project_ids
    : null;

  if (lang === 'en') {
    const projectsText = projectIds
      ? projectIds.map(id => projectNames.get(String(id)) || `#${id}`).join(', ')
      : 'all authorized projects';
    const tokenClause = created
      ? `Use my Personal Agent API Token: ${created.token} (scopes: ${scopesText || 'read'}; projects: ${projectsText}). `
      : 'Use my Personal Agent API Token: <YOUR_LAUNCHPAD_TOKEN> (or read it from $LAUNCHPAD_TOKEN). ';
    return `Please connect to and operate my Launchpad instance at ${origin || '<LAUNCHPAD_URL>'}. `
      + `Start by fetching the bootstrap guide at ${bootstrapUrl} `
      + `(additional docs on demand: full manual ${docsUrl} , tool catalog ${toolsRefUrl} , workflow recipes ${workflowsRefUrl} , discovery JSON ${discoveryUrl} ). `
      + tokenClause
      + 'Send `Authorization: Bearer <token>` on every request, and never print, log, commit, or expose this token in output, repository files, knowledge notes, or board scripts. '
      + `You can work immediately with zero installation via the standard Web API: call \`GET ${discoveryUrl}/whoami\` to verify identity, scopes, and accessible projects; `
      + `\`GET ${discoveryUrl}/tools\` to inspect permitted tools and exact JSON Schemas; `
      + `and \`POST ${discoveryUrl}/tools/<tool_name>\` with the tool's JSON arguments as the request body `
      + `(MCP Streamable HTTP is also available at ${mcpUrl} , and an installable Skill manifest is at ${manifestUrl} ). `
      + 'Please verify connectivity first, summarize my accessible projects and scopes, and let me know once you are ready for my next instruction.';
  }

  const projectsText = projectIds
    ? projectIds.map(id => projectNames.get(String(id)) || `#${id}`).join('、')
    : '全部已授权项目';
  const tokenClause = created
    ? `我的个人 Agent API 令牌为：${created.token}（授权范围：${scopesText || 'read'}；项目范围：${projectsText}），`
    : '我的个人 Agent API 令牌为：<请替换为你的 bpat_... 个人令牌>（或直接读取环境变量 $LAUNCHPAD_TOKEN），';
  return `请帮我连接并操作 Launchpad 平台（实例地址：${origin || '<LAUNCHPAD_URL>'}）。`
    + `请先直接通过 URL 读取接入指南 ${bootstrapUrl} `
    + `（按需查阅完整文档 ${docsUrl} 、工具目录 ${toolsRefUrl} 、工作流示例 ${workflowsRefUrl} 与发现接口 ${discoveryUrl} ）。`
    + tokenClause
    + '请求时统一携带请求头 Authorization: Bearer <令牌>，严禁在日志、代码、知识库、看板脚本或回复中打印、提交或泄露该令牌。'
    + `你可以零安装直接通过标准 Web API 开始工作：先调用 GET ${discoveryUrl}/whoami 确认身份、权限范围与可访问项目，`
    + `再用 GET ${discoveryUrl}/tools 查看允许调用的工具及完整 JSON Schema，`
    + `然后向 POST ${discoveryUrl}/tools/<工具名> 直接传入参数 JSON 执行`
    + `（同样支持 MCP Streamable HTTP：${mcpUrl} ，或按 ${manifestUrl} 安装本地 Skill）。`
    + '请先验证连接并汇报我当前可操作的项目和权限范围，确认就绪后等待我的指令。';
}

function buildAgentSkillInstallCommand(endpoints) {
  const base = agentApiOrigin(endpoints) || location.origin;
  return [
    'mkdir -p ~/.agents/skills/launchpad/references ~/.agents/skills/launchpad/scripts',
    `curl -fsSL "${base}/docs/agent-skill/SKILL.md" -o ~/.agents/skills/launchpad/SKILL.md`,
    `curl -fsSL "${base}/docs/agent-skill/references/tools.md" -o ~/.agents/skills/launchpad/references/tools.md`,
    `curl -fsSL "${base}/docs/agent-skill/references/workflows.md" -o ~/.agents/skills/launchpad/references/workflows.md`,
    `curl -fsSL "${base}/docs/agent-skill/scripts/launchpad.py" -o ~/.agents/skills/launchpad/scripts/launchpad.py`,
    'chmod +x ~/.agents/skills/launchpad/scripts/launchpad.py',
  ].join(' && \\\n  ');
}

function buildAgentMcpSnippet(endpoints) {
  const mcpUrl = endpoints?.mcp_url || `${location.origin}/api/agent/v1/mcp`;
  return JSON.stringify({
    mcpServers: {
      launchpad: {
        type: 'http',
        url: mcpUrl,
        headers: {
          Authorization: 'Bearer ${LAUNCHPAD_TOKEN}',
        },
      },
    },
  }, null, 2);
}

function buildAgentCurlSnippet(endpoints) {
  const baseUrl = endpoints?.base_url || `${location.origin}/api/agent/v1`;
  return `export LAUNCHPAD_URL="${baseUrl.replace(/\/api\/agent\/v1$/, '')}"\n`
    + 'export LAUNCHPAD_TOKEN="<替换为你刚生成的 bpat_... 令牌>"\n\n'
    + `curl -fsS "${baseUrl}/whoami" \\\n  -H "Authorization: Bearer $LAUNCHPAD_TOKEN"`;
}

async function renderAgentTokensPage(panel, current) {
  let stateData;
  let lastCreatedToken = null;
  let promptLang = typeof currentLocale === 'function' && currentLocale() === 'en' ? 'en' : 'zh';
  let includeCreatedToken = true;
  panel.replaceChildren(consoleState('正在载入 Agent API 与 Skill 配置…', '读取个人令牌与接入地址。', { tone: 'loading' }));

  const loadData = async () => {
    stateData = await api('/api/identity/tokens');
  };

  try {
    await loadData();
  } catch (err) {
    if (current()) {
      panel.replaceChildren(consoleState('无法载入 Agent API 令牌', readErrorText(err), {
        tone: 'error',
        retry: () => renderAgentTokensPage(panel, current),
      }));
    }
    return;
  }
  if (!current()) return;

  const paint = () => {
    if (!current()) return;
    const data = stateData;
    const tokens = Array.isArray(data.tokens) ? data.tokens : [];
    const projects = Array.isArray(data.projects) ? data.projects : [];
    const endpoints = data.endpoints || {};
    const projectNames = new Map(projects.map(p => [String(p.id), p.full_name]));

    const layout = element('div', '', 'agent-tokens-layout');

    // Header + Intro
    const intro = element('section', '', 'card agent-tokens-intro');
    intro.append(
      element('h2', 'Agent API 与 Skill 使用说明'),
      element('p', '生成你自己的个人 Agent API 令牌，让 Claude Code、Codex、Cursor、Antigravity 或自研脚本通过受控工具集操作 Launchpad。支持 MCP Streamable HTTP 与标准 Web API 双协议，权限实时受控于你的有效授权，且随时可撤销。', 'muted'),
    );
    const docActions = element('div', '', 'actions');
    const bootstrapDocLink = element('a', 'Agent 快速接入文档（URL）', 'button-link btn-secondary');
    bootstrapDocLink.href = endpoints.bootstrap_url || '/docs/agent-bootstrap.md';
    bootstrapDocLink.target = '_blank';
    bootstrapDocLink.rel = 'noopener';
    const apiDocLink = element('a', '阅读完整 Agent API 文档', 'button-link btn-secondary');
    apiDocLink.href = endpoints.docs_url || '/docs/agent-api.md';
    apiDocLink.target = '_blank';
    apiDocLink.rel = 'noopener';
    const skillLink = element('a', '查看 SKILL.md', 'button-link btn-secondary');
    skillLink.href = endpoints.skill_url || '/docs/agent-skill/SKILL.md';
    skillLink.target = '_blank';
    skillLink.rel = 'noopener';
    const manifestLink = element('a', 'Skill 清单 JSON', 'button-link btn-text');
    manifestLink.href = endpoints.skill_manifest_url || '/docs/agent-skill/manifest.json';
    manifestLink.target = '_blank';
    manifestLink.rel = 'noopener';
    const boardIngestLink = element('a', '看板 OIDC 上传发现 JSON', 'button-link btn-text');
    boardIngestLink.href = endpoints.board_ingest_url || '/api/board-ingest/v1';
    boardIngestLink.target = '_blank';
    boardIngestLink.rel = 'noopener';
    docActions.append(bootstrapDocLink, apiDocLink, skillLink, manifestLink, boardIngestLink);
    intro.append(docActions);

    const getPastePromptText = (forceIncludeCreated = false) => buildAgentPastePrompt(endpoints, {
      lang: promptLang,
      createdToken: (forceIncludeCreated || includeCreatedToken) ? lastCreatedToken : null,
      projectNames,
    });

    // One-time revealed token callout right after creation
    if (lastCreatedToken) {
      const reveal = element('section', '', 'card agent-token-reveal');
      reveal.setAttribute('role', 'status');
      reveal.dataset.testid = 'agent-token-created-banner';
      const head = element('div', '', 'agent-token-reveal-head');
      const dismiss = element('button', '我已保存', 'btn-secondary');
      dismiss.type = 'button';
      dismiss.addEventListener('click', () => { lastCreatedToken = null; paint(); });
      head.append(element('h2', `令牌「${lastCreatedToken.record.name}」已创建`), dismiss);
      const tokenRow = element('div', '', 'agent-token-secret-row');
      const codeEl = element('code', lastCreatedToken.token, 'agent-token-secret');
      const copyPromptNowBtn = element('button', '一键复制给 Agent（含此令牌）', 'btn-primary');
      copyPromptNowBtn.type = 'button';
      copyPromptNowBtn.dataset.testid = 'agent-copy-created-prompt';
      copyPromptNowBtn.addEventListener('click', () => agentTokenCopyText(getPastePromptText(true), copyPromptNowBtn));
      const copyBtn = element('button', '仅复制令牌', 'btn-secondary');
      copyBtn.type = 'button';
      copyBtn.addEventListener('click', () => agentTokenCopyText(lastCreatedToken.token, copyBtn));
      tokenRow.append(codeEl, copyPromptNowBtn, copyBtn);
      reveal.append(
        head,
        element('p', '请立即保存此令牌。出于安全原因，服务端仅保存摘要，关闭或刷新页面后无法再次查看完整明文。含明文令牌的提示词请仅粘贴给可信的个人 Agent。', 'agent-token-warning'),
        tokenRow,
      );
      layout.append(reveal);
    }

    // Hero Card: Single-paragraph copy-paste prompt for any AI Agent
    const promptCard = card('一段话接入任意 Agent（复制粘贴即可工作）');
    promptCard.classList.add('agent-prompt-card');
    promptCard.dataset.testid = 'agent-paste-prompt-card';
    promptCard.append(
      element('p', '直接复制下面这段话粘贴给 Claude Code、Codex、Cursor、Antigravity 或任意支持网页/HTTP 请求的 Agent，它会自动通过 URL 获取最新文档、校验身份权限并开始帮你操作 Launchpad。', 'muted agent-prompt-lead'),
    );

    const promptPreview = element('pre', getPastePromptText(), 'agent-token-code agent-prompt-preview');
    promptPreview.dataset.testid = 'agent-paste-prompt-text';

    const promptBar = element('div', '', 'agent-prompt-bar');
    const langGroup = element('div', '', 'agent-prompt-lang');
    langGroup.setAttribute('role', 'group');
    langGroup.setAttribute('aria-label', '提示词语言');
    const zhBtn = element('button', '中文提示词', 'quiet');
    zhBtn.type = 'button';
    zhBtn.dataset.promptLang = 'zh';
    zhBtn.setAttribute('aria-pressed', promptLang === 'zh' ? 'true' : 'false');
    const enBtn = element('button', 'English Prompt', 'quiet');
    enBtn.type = 'button';
    enBtn.dataset.promptLang = 'en';
    enBtn.setAttribute('aria-pressed', promptLang === 'en' ? 'true' : 'false');
    const syncPromptPreview = () => {
      zhBtn.setAttribute('aria-pressed', promptLang === 'zh' ? 'true' : 'false');
      enBtn.setAttribute('aria-pressed', promptLang === 'en' ? 'true' : 'false');
      promptPreview.textContent = getPastePromptText();
    };
    zhBtn.addEventListener('click', () => { promptLang = 'zh'; syncPromptPreview(); });
    enBtn.addEventListener('click', () => { promptLang = 'en'; syncPromptPreview(); });
    langGroup.append(zhBtn, enBtn);

    const copyPromptBtn = element('button', '一键复制给 Agent', 'btn-primary');
    copyPromptBtn.type = 'button';
    copyPromptBtn.dataset.testid = 'agent-copy-prompt';
    copyPromptBtn.addEventListener('click', () => agentTokenCopyText(getPastePromptText(), copyPromptBtn));
    promptBar.append(langGroup, copyPromptBtn);

    const promptStatus = element('div', '', 'agent-prompt-status');
    let jumpToCreateBtn = null;
    if (lastCreatedToken) {
      const toggleLabel = element('label', '', 'agent-prompt-toggle');
      const toggleCb = document.createElement('input');
      toggleCb.type = 'checkbox';
      toggleCb.checked = includeCreatedToken;
      toggleCb.dataset.testid = 'agent-prompt-include-token';
      toggleCb.addEventListener('change', () => {
        includeCreatedToken = toggleCb.checked;
        syncPromptPreview();
      });
      toggleLabel.append(
        toggleCb,
        element('span', `自动填入刚才创建的令牌「${lastCreatedToken.record.name}」（仅本次页面内存保留，粘贴前请确认目标 Agent 可信）`),
      );
      promptStatus.append(toggleLabel);
    } else {
      jumpToCreateBtn = element('button', '去下方生成令牌', 'btn-text');
      jumpToCreateBtn.type = 'button';
      promptStatus.append(
        element('span', '当前使用令牌占位符：在下方生成新令牌后会自动填入即用版本，也可复制后手动替换为已有令牌。', 'muted'),
        jumpToCreateBtn,
      );
    }
    promptCard.append(promptBar, promptStatus, promptPreview);

    // Card 1: Create Token Form
    const createCard = card('创建个人 Agent 令牌');
    const form = document.createElement('form');
    form.className = 'agent-token-form';
    form.dataset.testid = 'agent-token-create-form';

    const nameField = element('label', '', 'agent-token-field');
    nameField.append(element('span', '令牌名称'));
    const nameInput = document.createElement('input');
    nameInput.name = 'name';
    nameInput.required = true;
    nameInput.maxLength = 80;
    nameInput.placeholder = '如：本机 Claude Code / 看板自动化脚本';
    nameField.append(nameInput);

    const ttlField = element('label', '', 'agent-token-field');
    ttlField.append(element('span', '有效期'));
    const ttlSelect = document.createElement('select');
    ttlSelect.name = 'expires_in_days';
    for (const [days, label] of [[7, '7 天'], [30, '30 天（推荐）'], [90, '90 天'], [365, '365 天']]) {
      const opt = new Option(label, String(days));
      if (days === 30) opt.selected = true;
      ttlSelect.add(opt);
    }
    ttlField.append(ttlSelect);

    const topRow = element('div', '', 'agent-token-form-grid');
    topRow.append(nameField, ttlField);

    const scopeSet = element('fieldset', '', 'agent-token-fieldset');
    scopeSet.append(element('legend', '权限范围（按最小权限勾选）'));
    const scopeInputs = [];
    for (const scopeItem of (data.scopes || [])) {
      const id = scopeItem.id;
      const [labelText, descText] = AGENT_SCOPE_COPY[id] || [id, scopeItem.summary || ''];
      const row = element('label', '', 'agent-token-check');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.name = 'scopes';
      cb.value = id;
      if (id === 'read') cb.checked = true;
      const copy = element('span', '', 'agent-token-check-copy');
      copy.append(element('strong', labelText), element('span', descText, 'muted'));
      row.append(cb, copy);
      scopeSet.append(row);
      scopeInputs.push(cb);
    }

    const projectSet = element('fieldset', '', 'agent-token-fieldset');
    projectSet.append(element('legend', '项目范围（不勾选任何项目则默认覆盖你当前全部已授权项目）'));
    const projectInputs = [];
    if (!projects.length) {
      projectSet.append(element('p', '当前账号暂无已启动项目；你仍可创建令牌，项目授权生效后将自动可用。', 'muted'));
    } else {
      const projectGrid = element('div', '', 'agent-token-projects');
      for (const proj of projects) {
        const row = element('label', '', 'agent-token-project-chip');
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.name = 'project_ids';
        cb.value = proj.id;
        row.append(cb, element('span', proj.full_name));
        projectGrid.append(row);
        projectInputs.push(cb);
      }
      projectSet.append(projectGrid);
    }

    const formErr = element('p', '', 'view-error');
    formErr.setAttribute('role', 'alert');
    formErr.hidden = true;

    const submitRow = element('div', '', 'actions');
    const submitBtn = element('button', '生成令牌', 'btn-primary');
    submitBtn.type = 'submit';
    submitRow.append(submitBtn);

    form.append(topRow, scopeSet, projectSet, formErr, submitRow);
    form.addEventListener('submit', async e => {
      e.preventDefault();
      if (submitBtn.disabled) return;
      const chosenScopes = scopeInputs.filter(cb => cb.checked).map(cb => cb.value);
      if (!chosenScopes.length) {
        formErr.textContent = '请至少勾选一个权限范围。';
        formErr.hidden = false;
        return;
      }
      const chosenProjects = projectInputs.filter(cb => cb.checked).map(cb => cb.value);
      submitBtn.disabled = true;
      formErr.hidden = true;
      formErr.textContent = '';
      try {
        const created = await api('/api/identity/tokens', 'POST', {
          name: nameInput.value.trim(),
          scopes: chosenScopes,
          project_ids: chosenProjects.length ? chosenProjects : null,
          expires_in_days: Number(ttlSelect.value) || 30,
        });
        if (!current()) return;
        lastCreatedToken = created;
        includeCreatedToken = true;
        await loadData();
        if (current()) {
          paint();
          const banner = panel.querySelector('.agent-token-reveal');
          if (banner && typeof banner.scrollIntoView === 'function') {
            banner.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }
        }
      } catch (err) {
        if (!current()) return;
        formErr.textContent = readErrorText(err);
        formErr.hidden = false;
        submitBtn.disabled = false;
      }
    });
    createCard.append(form);

    // Card 2: Existing Tokens List
    const listCard = card(`已签发令牌（${tokens.filter(t => t.status === 'active').length} 个有效）`);
    const listErr = element('p', '', 'view-error');
    listErr.setAttribute('role', 'alert');
    listErr.hidden = true;
    listCard.append(listErr);
    if (!tokens.length) {
      listCard.append(element('p', '你还没有生成任何 Agent API 令牌。在上方创建一个即可接入外部 Agent。', 'muted'));
    } else {
      const list = element('div', '', 'agent-token-list');
      for (const tok of tokens) {
        const row = element('article', '', 'row agent-token-row');
        row.dataset.tokenId = tok.id;
        const head = element('div', '', 'agent-token-row-head');
        const [statusLabel, statusClass] = AGENT_TOKEN_STATUS_COPY[tok.status] || [tok.status, 'status-neutral'];
        const badge = element('span', statusLabel, `status ${statusClass}`);
        head.append(element('strong', tok.name), element('code', `${tok.token_prefix}…`, 'agent-token-prefix'), badge);

        const scopeSummary = (tok.scopes || []).join(', ');
        const projSummary = Array.isArray(tok.project_ids) && tok.project_ids.length
          ? tok.project_ids.map(id => projectNames.get(String(id)) || `#${id}`).join('、')
          : '全部已授权项目';

        const meta = facts([
          ['权限范围', scopeSummary],
          ['项目范围', projSummary],
          ['到期时间', agentTokenTime(tok.expires_at)],
          ['最近使用', agentTokenTime(tok.last_used_at)],
        ]);
        const body = element('div', '', 'agent-token-row-body');
        body.append(head, meta);
        row.append(body);

        if (tok.status === 'active') {
          const actions = element('div', '', 'actions');
          const revokeBtn = element('button', '撤销', 'btn-danger');
          revokeBtn.type = 'button';
          revokeBtn.addEventListener('click', async () => {
            if (!confirm(`确认撤销令牌「${tok.name}」？撤销后使用该令牌的 Agent 将立即失去访问权限。`)) return;
            revokeBtn.disabled = true;
            listErr.hidden = true;
            try {
              await api('/api/identity/tokens/' + encodeURIComponent(tok.id), 'DELETE', {});
              if (!current()) return;
              if (lastCreatedToken?.record?.id === tok.id) lastCreatedToken = null;
              await loadData();
              if (current()) paint();
            } catch (err) {
              if (!current()) return;
              listErr.textContent = readErrorText(err);
              listErr.hidden = false;
              revokeBtn.disabled = false;
            }
          });
          actions.append(revokeBtn);
          row.append(actions);
        }
        list.append(row);
      }
      listCard.append(list);
    }

    // Card 3: Quickstart for Agent Skill, MCP Streamable HTTP & Standard Web API
    const guideCard = card('快速接入（Agent Skill · MCP · Web API）');
    guideCard.append(
      element('p', '三种方式共享同一套受控工具集与权限边界：支持 HTTP MCP 的客户端可直接配置远程 MCP；不依赖 MCP 的 Agent 或脚本可安装 Skill 包或直接调用标准 Web API。', 'muted'),
      agentTokenCodeBox('1. 一键安装 Agent Skill（~/.agents/skills/launchpad/）', buildAgentSkillInstallCommand(endpoints), '复制安装命令'),
      agentTokenCodeBox('2. MCP Streamable HTTP 配置（Claude Code / Codex / Cursor / Antigravity）', buildAgentMcpSnippet(endpoints), '复制 MCP 配置'),
      agentTokenCodeBox('3. 标准 Web API 验证（curl）', buildAgentCurlSnippet(endpoints), '复制 curl 示例'),
    );

    if (jumpToCreateBtn) {
      jumpToCreateBtn.addEventListener('click', () => {
        if (typeof nameInput.scrollIntoView === 'function') nameInput.scrollIntoView({ behavior: 'smooth', block: 'center' });
        nameInput.focus();
      });
    }

    layout.append(intro, promptCard, createCard, listCard, guideCard);
    panel.replaceChildren(layout);
  };

  paint();
}
