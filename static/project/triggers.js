// Project automation permissions (unified PATCH /policy form) and event intake (PUT /manager).
const projectEventCaptions = [['actions.run_failed', '接收默认分支和版本标签的 Actions 失败事件'], ['issue.opened', 'Issue 打开'], ['issue.updated', 'Issue 修改或可信评论'], ['issue.mention', 'Issue 评论提到 bot'], ['issue.development_label', '有人加上开发标签'],
  ['pull_request.opened', 'PR 打开或 Ready for review'], ['pull_request.synchronize', 'PR 推送新提交'], ['pull_request.updated', 'PR 修改、讨论或检视'], ['pull_request.mention', 'PR 评论提到 bot'], ['pull_request.checks_failed', '他人 PR 检查失败分析'],
  ['review.published.issue', 'Issue 检视发布（可能开始开发）'], ['review.published.pr', 'bot PR 检视发布（可能修订 PR）']];

const projectTriggerError = err => {
  const code = err.code || /· (\w+)$/.exec(err.message)?.[1];
  return code === 'manager_revision_conflict' ? '项目配置已被修改，请刷新后再保存事件开关。'
    : code === 'invalid_event_filters' ? '事件开关或标签无效：标签最多 50 个字符，最多 30 个。' : readErrorText(err);
};

// Cohesive single PATCH /policy card combining capability ceiling, QA gate, auto-merge policy, and direct branch writes (#1555).
function projectPermissionsPolicyForm(save, editable) {
  const target = current, policy = target.policy;
  const savedCeiling = projectCeilingOf(policy);
  const savedQa = policy.delivery_gates?.pull_request_qa !== false;
  const savedAutoMerge = policy.auto_merge_policy || 'disallow';
  const savedDirectWrites = Number(policy.direct_branch_writes ?? 0) === 1;

  const ceilingGroup = element('fieldset', '', 'project-ceiling-choices');
  ceilingGroup.append(element('legend', '能力上限（bot 在本项目最高写入档位）'));
  for (const [level, title, detail] of projectCeilingOptions) {
    const label = element('label', '', 'check');
    label.append(input('capability_ceiling', level, { type: 'radio', checked: level === savedCeiling }), ' ' + title);
    ceilingGroup.append(label, note(detail));
  }
  const qaGate = checkbox('pull_request_qa', savedQa, '普通任务开 PR 前需要独立 QA 通过');

  const autoMergeGroup = element('fieldset', '', 'project-auto-merge-choices');
  autoMergeGroup.append(element('legend', '自动合并策略'));
  for (const [level, title, detail] of projectAutoMergeOptions) {
    const label = element('label', '', 'check');
    label.append(input('auto_merge_policy', level, { type: 'radio', checked: level === savedAutoMerge }), ' ' + title);
    autoMergeGroup.append(label, note(detail));
  }

  const directWrites = checkbox('direct_branch_writes', savedDirectWrites, '允许直接写分支');
  const mergeCapHint = note('');
  mergeCapHint.dataset.testid = 'policy-merge-cap-hint';
  const syncMergeHint = level => {
    const covered = projectCeilingCovers(level, 'merge');
    mergeCapHint.hidden = covered;
    if (!covered) {
      mergeCapHint.textContent = `当前能力上限是「${projectCeilingTitle(level)}」，低于「可合并」，自动合并与直接写分支不会生效；调高上限后按此处策略执行。`;
    }
  };
  syncMergeHint(savedCeiling);

  const formCard = settingsForm('能力与交付权限', [
    ceilingGroup,
    qaGate,
    note('角色、飞书群与私聊的 GitHub 写入档位均以能力上限为顶；关闭独立 QA 后，普通任务通过安全与冲突预检即可开 PR。'),
    autoMergeGroup,
    directWrites,
    note('允许直接写分支仅对「可合并」档项目角色生效（飞书群和助手始终只通过任务改代码）；写默认分支仍受自动合并策略约束。'),
    mergeCapHint,
  ], async form => {
    const nextCeiling = form.elements.capability_ceiling.value;
    const nextQa = form.elements.pull_request_qa.checked;
    const nextAutoMerge = form.elements.auto_merge_policy.value;
    const nextDirect = form.elements.direct_branch_writes.checked;
    const patch = {};
    if (nextCeiling !== savedCeiling) patch.capability_ceiling = nextCeiling;
    if (nextQa !== savedQa) patch.delivery_gates = { pull_request_qa: nextQa };
    if (nextAutoMerge !== savedAutoMerge) patch.auto_merge_policy = nextAutoMerge;
    if (nextDirect !== savedDirectWrites) patch.direct_branch_writes = nextDirect;
    if (Object.keys(patch).length) await save(patch);
  }, { editable, draftKey: 'policy-permissions', hideActions: true });

  formCard.settingForm.addEventListener('change', event => {
    if (event.target?.name === 'capability_ceiling') syncMergeHint(event.target.value);
  });
  // Sync hint with restored draft if any.
  syncMergeHint(formCard.settingForm.elements.capability_ceiling.value || savedCeiling);
  return formCard;
}

// Asynchronous holder for event intake inside「自动化与权限」; keeps policy cards usable even if /manager read fails.
function projectEventsContainer() {
  const target = current, id = target.id, token = renderToken, holder = element('div', '', 'project-events-host');
  const message = element('p', '', 'view-error'); message.setAttribute('role', 'alert');
  const live = () => current === target && renderToken === token && current.section === 'basic' && holder.isConnected;
  const refresh = async () => {
    try {
      const { manager } = await api(`/api/repositories/${id}/manager`);
      if (!live()) return;
      holder.replaceChildren(projectEventFiltersCard(manager, target, live), message);
      message.textContent = '';
      target.eventsAnchor?.(); target.eventsAnchor = null;
    } catch (err) {
      if (!live()) return;
      holder.replaceChildren(consoleState('事件来源配置读取失败', '当前状态未知，请重新读取。', { retry: refresh, retryLabel: '重新读取事件配置' }), message);
      message.textContent = projectTriggerError(err);
    }
  };
  holder.append(card('监听的事件来源'));
  holder.firstChild.append(note('正在读取项目事件来源配置…'));
  void refresh();
  return holder;
}

function projectEventFiltersCard(manager, target, live) {
  const id = target.id, editable = target.canConfigure !== false;
  const section = card('监听的事件来源'), form = document.createElement('form'), message = element('p', '', 'view-error'), events = manager.events;
  section.dataset.overviewAnchor = 'project-events'; form.className = 'project-form'; message.setAttribute('role', 'alert');
  section.append(note(`草稿、已关闭对象、bot 自身内容与仓库外评论不触发自动处理；关闭的来源不产生分派调用。提及名称：${manager.mention_names.map(name => '@' + name).join('、') || '（已关闭）'}。`));
  section.append(note('Actions 失败事件会随 Webhook 接收并每 10 分钟补扫默认分支与版本标签失败；「他人 PR 检查失败分析」聚合分析他人开放非草稿 PR 的失败检查并仅回复建议。开启来源不会扩大 GitHub 写权限。'));
  const fields = document.createElement('fieldset'); fields.disabled = !editable;
  const boxes = element('div', '', 'manager-events');
  for (const [key, caption] of projectEventCaptions) boxes.append(checkbox('event:' + key, events[key], caption));
  const labels = (key, caption) => field(caption, input(key, events[key].join(', '), { placeholder: '逗号分隔；留空不监听' }));
  const submit = element('button', '保存事件开关'), buttons = element('div', '', 'actions form-actions'); submit.type = 'submit';
  if (editable) buttons.append(submit);
  const status = element('p', '', 'muted'); status.dataset.actionsStatus = '';
  status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite'); status.setAttribute('aria-atomic', 'true');
  const policy = element('p', '', 'muted'); policy.dataset.actionsPolicy = ''; policy.hidden = true;
  if (target.policy.actions_failures_enabled) showActionsFailureStatus(status, target.actionsFailures, target.actionsFailuresRead, policy); else status.textContent = '未开启。';
  fields.append(boxes, labels('issue.labels', '有人给 Issue 加上这些标签时'), labels('pull_request.labels', '有人给 PR 加上这些标签时'));
  form.append(fields, status, policy, message, buttons);
  form.addEventListener('submit', async event => {
    event.preventDefault(); if (!editable || !live()) return; submit.disabled = true; message.textContent = '';
    const list = key => form.elements[key].value.split(',').map(label => label.trim()).filter(Boolean);
    const value = Object.fromEntries(projectEventCaptions.map(([key]) => [key, form.elements['event:' + key].checked]));
    try {
      await api(`/api/repositories/${id}/manager`, 'PUT', { expected_revision: manager.prompt.revision, events: { ...value, 'issue.labels': list('issue.labels'), 'pull_request.labels': list('pull_request.labels') } });
      if (live()) await reloadWith('已保存事件开关');
    } catch (err) { if (live()) message.textContent = projectTriggerError(err); }
    finally { if (live()) submit.disabled = false; }
  });
  section.append(form); return section;
}
