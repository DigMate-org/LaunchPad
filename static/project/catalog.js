// Project work pages live in the scope navigation; settings share one secondary category list.
// Loaded after app.js and views.js and reuses their helpers.
const projectSections = [['overview', '项目总览'], ['management', '管理助手'], ['inbox', '待处理'], ['costs', '用量与成本'], ['new-task', '新建任务'], ['release', '发版本'], ['knowledge', '项目知识'], ['activity', '运行状态'], ['basic', '基本设置'], ['triggers', '监听与触发'], ['machine', '机器配置'], ['secrets', '环境与密钥'], ['roles', '角色'], ['model', '模型'], ['schedules', '定时任务与通知'], ['external', '外部执行'], ['members', '成员'], ['board', '看板']];
// Settings categories are shared by the secondary nav and the phone page picker.
const projectSettingsSections = [
  ['basic', '基本设置', '项目概况、分支与启停'],
  ['triggers', '监听与触发', '项目事件来源与自动处理范围'],
  ['machine', '机器配置', '虚拟电脑与运行环境'],
  ['secrets', '环境与密钥', '按环境分组管理运行变量与加密密钥'],
  ['roles', '角色', '角色分工与权限'],
  ['model', '模型', '项目默认模型'],
  ['schedules', '定时任务与通知', '项目定时任务与事件通知'],
  ['external', '外部执行', '外部执行端'],
  ['members', '成员', '项目成员与权限'],
  ['board', '看板', '公开看板状态、基础参数与内置页签']
];
// One source for the scope sidebar and the phone page picker; the same for every role (#1369).
function projectWorkSections() {
  return [['overview', t('nav.project_overview')], ['inbox', t('nav.inbox')], ['management', t('nav.management')],
    ['release', t('nav.project_release')], ['knowledge', t('nav.project_knowledge')], ['activity', t('nav.project_activity')],
    ['costs', t('nav.costs')]];
}
function projectNavigationGroups() { return [[t('nav.project_work'), projectWorkSections()], [t('nav.project_settings_group'), projectSettingsSections]]; }
// Older addresses open the Manager page: the workflows page it replaced, the task overview and the review, development and rule pages.
const legacyProjectSections = { workflows: 'manager-prompt', tasks: '', review: '', development: '', rules: 'rule-sources' };
// The only files the bot reads from a repository are its skills (#935): the rule texts are Manager prompt sections, the
// labels project settings and the computer the machine page. layerNames still names the sources of older records.
const layerNames = { builtin: '内置默认', console: '项目控制台', repository: '仓库文件' };
const ruleInfo = path => [path, 'skill ' + path.replace(/^\.agents\/skills\/|\/SKILL\.md$/g, ''), '全部任务', 'tasks'];
const specFields = ['cpus', 'memory_mb', 'pids', 'tmp_mb'];
const packagesText = list => (list || []).join(' '), envText = env => Object.entries(env || {}).map(([k, v]) => `${k}=${v}`).join('\n');
const bytes = value => value == null ? '—' : value >= 1073741824 ? (value / 1073741824).toFixed(2) + ' GB' : value >= 1048576 ? (value / 1048576).toFixed(1) + ' MB' : Math.round(value / 1024) + ' KB';
function parseEnv(text) {
  const env = {};
  text.split('\n').forEach((line, index) => {
    if (!line.trim() || line.trim().startsWith('#')) return; const at = line.indexOf('=');
    if (at < 1) throw new Error(`环境变量第 ${index + 1} 行需要写成 名称=值`); env[line.slice(0, at).trim()] = line.slice(at + 1);
  });
  return env;
}
// The project's capability ceiling (#850): the one setting of what the bot may write here, on the GitHub write ladder
// (#1540) that roles, Feishu groups and personal grants share. Each tier includes the one above it in this list.
const projectCeilingOptions = [
  ['read', '只读', '在飞书和控制台里回答、检视讨论；不在 GitHub 上写任何内容。'],
  ['comment', '可评论', '在 Issue 和 PR 上评论、发检视和行内评论。'],
  ['issue', '可提 Issue', '另外可以新建 Issue，改 Issue 和 PR 的标题、正文、开关状态，加删标签、指派负责人（assignees）、里程碑、请求检视人；Actions 失败可以重跑。不改代码。'],
  ['develop', '可开 PR', '另外可以改代码、交付 bot PR、更新 PR 分支，触发或取消 Actions 工作流（例如定时触发 Nightly）。飞书群和助手自己不开 PR，派出的任务可以。'],
  ['merge', '可合并', '另外可以按下方的自动合并策略合并 PR；打开「允许直接写分支」时，项目角色还可以直接写文件和分支。']];
const projectCeilingTitle = level => projectCeilingOptions.find(([value]) => value === level)?.[1] || level;
const projectCeilingCovers = (level, needed) => projectCeilingOptions.findIndex(([value]) => value === level) >= projectCeilingOptions.findIndex(([value]) => value === needed);
// The auto-merge policy (#1170): whether agents merge pull requests on their own. The API value is the first entry.
const projectAutoMergeOptions = [
  ['disallow', '不允许自动合并', 'Agent 不自行合并或送入合并队列，bot 自己的 PR 也一样；只有对仓库有写权限的维护者在 GitHub 评论、飞书或管理会话里明确要求合并某条 PR 时才合并。默认是这一档。'],
  ['non_bot_only', '不自动合并 bot 开发的 PR', 'bot 开发的 PR 仍要维护者明确要求才合并；其他 PR 满足仓库规则时，Agent 可以自动合并。'],
  ['allow_all', '允许所有自动合并', '包括 bot 自己的 PR，满足仓库规则时 Agent 都可以自动合并。']];
const projectCeilingOf = policy => policy.capability_ceiling || (policy.development_enabled ? 'merge' : policy.review_enabled ? 'issue' : 'read');
