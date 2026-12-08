// Shared role labels and editable definitions; roles.js renders the overview and role forms.
const modelSources = { role: '角色', project: '项目默认', local_config: '项目电脑内自行配置' };

/**
 * The roles the controller may delegate in one entry (src/roles/team.ts). Unified project requests offer every
 * enabled writer and observer role; QA is never delegated and accepts candidates nominated or submitted for delivery.
 */
const entryWorkers = (config, _entry) => config.roles.filter(role => role.enabled && ['writer', 'observer'].includes(role.kind));
const workerNames = roles => roles.map(role => roleLabel(role.role_id, role.name)).join('、') || '无';
const entryDevText = config => { const dev = entryDevBackend(config); return `只委派 ${dev.name}，使用这个入口的工具和工作区，后端 ${harnessName(dev.id)}${dev.kept ? '（旧 V2 配置沿用 Pi，该角色的后端选择改变后才换）' : ''}`; };
/**
 * The backend Dev uses when the controller delegates it in review or Actions analysis (src/roles/definition.ts): Dev's
 * own backend once its choice applies to these entries (entry_harness_source "role"); an older V2 configuration keeps
 * Pi there until Dev's backend selection changes.
 */
function entryDevBackend(config) {
  const dev = config.roles.find(role => role.role_id === 'dev');
  const own = dev?.entry_harness_source === 'role';
  return { name: dev?.name || 'dev', id: own ? dev.harness_ref.id : 'pi', kept: !own && !!dev && dev.harness_ref.id !== 'pi' };
}
function roleModelText(preview) {
  if (!preview) return '—';
  if (preview.error === 'subscription_mode_not_implemented') return '仅 Claude Code 与 Codex 支持项目电脑内自行配置';
  if (preview.error) return `${preview.error}${preview.detail ? '：' + preview.detail : ''}`;
  if (preview.model.source === 'local_config') return '由项目电脑内的配置决定';
  return preview.model.source === 'external_harness' ? '后端自带模型' : `${preview.model.name}（${own(modelSources, preview.model.source) || preview.model.source}）`;
}
// Only editable fields cross the API; saved versions are pinned again by the server.
const editableRole = r => ({
  role_id: r.role_id, enabled: r.enabled, name: r.name, responsibility: r.responsibility, persona_prompt: r.persona_prompt,
  model_profile_ref: r.model_profile_ref ? { model_id: r.model_profile_ref.model_id } : null,
  skill_refs: Array.isArray(r.skill_refs) ? r.skill_refs.map(ref => ({ skill_id: ref.skill_id, version: Number(ref.version) })) : [],
  harness_ref: { id: r.harness_ref.id, ...(['claude_code', 'codex'].includes(r.harness_ref.id) ? { model_source: r.harness_ref.model_source === 'subscription' || r.harness_ref.model_source === 'local_config' ? 'local_config' : 'gateway' } : r.harness_ref.model_source && r.harness_ref.model_source !== 'gateway' ? { model_source: r.harness_ref.model_source } : {}) },
  permissions: structuredClone(r.permissions),
  budget_policy_ref: Object.fromEntries(Object.entries(r.budget_policy_ref).filter(([key]) => key !== 'version')),
});

function rolesSection() { return rolesConsole(); }
function basicSection() {
  const target = current, { repository, policy, installed } = target;
  const id = target.id, save = values => api(`/api/repositories/${id}/policy`, 'PATCH', values);
  const editable = target.canConfigure !== false;
  const info = card('项目概况');
  info.classList.add('project-overview-strip');
  // Issue #1: 项目概况 is the first-screen status row, so its 停用/启用 action is visible without opening the danger area.
  const statusCell = element('span', '', 'project-status-facts');
  statusCell.append(element('span', policy.enabled ? '已启用' : '已停用'));
  const statusLifecycle = typeof projectLifecycleControl === 'function'
    ? projectLifecycleControl({ id, full_name: repository.full_name, enabled: !!policy.enabled }, () => reloadProject(), { caption: policy.enabled ? '停用' : '启用' })
    : null;
  if (statusLifecycle) statusCell.append(statusLifecycle);
  info.append(facts([
    ['仓库', link(`https://github.com/${repository.full_name}`, repository.full_name)],
    ['可见性', installed ? installed.private ? '私有' : '公开' : null],
    ['项目状态', statusCell],
  ]));
  if (target.rules?.retired_files?.length) info.append(retiredRulesNotice(target.rules));

  const permissionsForm = projectPermissionsPolicyForm(save, editable);
  const branchLabelsForm = projectBranchLabelsForm(save, editable);
  const eventsSection = projectEventsContainer();

  const layout = element('div', '', 'project-settings-layout');
  layout.append(info, permissionsForm, branchLabelsForm, eventsSection);
  if (editable) attachUnifiedSettingsBar(layout, [permissionsForm, branchLabelsForm]);
  return [layout];
}

function projectBranchLabelsForm(save, editable) {
  const policy = current.policy;
  const initial = {
    base_branch: policy.base_branch || '',
    review_label: policy.review_label ?? '',
    development_label: policy.development_label ?? '',
    developing_label: policy.developing_label ?? '',
    needs_human_label: policy.needs_human_label ?? '',
  };
  const labelGrid = element('div', '', 'field-grid');
  labelGrid.append(
    field('检视标签', input('review_label', initial.review_label, { maxLength: 50, placeholder: '留空不加标签' })),
    field('开发标签', input('development_label', initial.development_label, { maxLength: 50, required: true })),
    field('开发中标签', input('developing_label', initial.developing_label, { maxLength: 50, placeholder: '留空不加标签' })),
    field('需人工标签', input('needs_human_label', initial.needs_human_label, { maxLength: 50, placeholder: '留空不加标签' })),
  );
  return settingsForm('分支与标签', [
    field('基准分支', input('base_branch', initial.base_branch, { maxLength: 256, placeholder: '留空使用仓库默认分支' })),
    note('开发任务基于此分支拉取并提 PR，检视 Issue 时也读取该分支代码。'),
    labelGrid,
    note('检视发布后加检视标签；人工加开发标签触发开发；开发中与需人工标签由 bot 自动维护，不存在时自动创建（最长 50 字符，首尾不含空格）。'),
  ], form => save(changed({
    base_branch: form.elements.base_branch.value.trim(),
    review_label: form.elements.review_label.value,
    development_label: form.elements.development_label.value,
    developing_label: form.elements.developing_label.value,
    needs_human_label: form.elements.needs_human_label.value,
  }, initial)), { editable, draftKey: 'branch-labels', hideActions: true });
}

