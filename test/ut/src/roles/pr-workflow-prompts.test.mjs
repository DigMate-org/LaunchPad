import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { Store } from '../../../../dist/storage/database.js';
import { resolveRole } from '../../../../dist/roles/definition.js';
import { actionsFailurePrompt } from '../../../../dist/actions/analysis.js';
import { systemInstructions, rolePrompts } from '../../../../dist/roles/pool.js';
import { githubWriteTool, grantedGithubWriteTool, scopedGithubWriteTool, githubWriteInstructions } from '../../../../dist/github/write.js';
import { pushBotBranchTool } from '../../../../dist/github/git-push.js';

const issueDevPrompt = readFileSync(new URL('../../../../docs/prompts/issue-development.md', import.meta.url), 'utf8');
const managerDispatchPrompt = readFileSync(new URL('../../../../docs/prompts/manager-dispatch.md', import.meta.url), 'utf8');
const managementAgentSrc = readFileSync(new URL('../../../../src/management/agent.ts', import.meta.url), 'utf8');
const serviceSessionSrc = readFileSync(new URL('../../../../src/channels/service-session.ts', import.meta.url), 'utf8');

test('universal bot-owned Issue/PR body maintenance rule is present across all agent prompts and github_write descriptions', () => {
  const flat = text => text.replace(/\s+/g, ' ');
  for (const [label, content] of [
    ['pool.systemInstructions', systemInstructions],
    ['pool.dev', rolePrompts.dev],
    ['pool.manager', rolePrompts.manager],
    ['docs/prompts/issue-development.md', issueDevPrompt],
    ['docs/prompts/manager-dispatch.md', managerDispatchPrompt],
    ['githubWriteTool', githubWriteTool.function.description],
    ['grantedGithubWriteTool', grantedGithubWriteTool.function.description],
    ['scopedGithubWriteTool', scopedGithubWriteTool.function.description],
    ['githubWriteInstructions', githubWriteInstructions('require_request')],
    ['src/management/agent.ts', managementAgentSrc],
    ['src/channels/service-session.ts', serviceSessionSrc],
  ]) {
    const normalized = flat(content);
    assert.match(normalized, /latest complete state/i, `${label}: must require keeping bot-owned PR/Issue body updated to latest complete state`);
  }
});

test('media hosting flexibility and unpushed local SHA rules are explicitly documented in runtime prompts and tool schemas', () => {
  const flat = text => text.replace(/\s+/g, ' ');
  for (const [label, content] of [
    ['pool.systemInstructions', systemInstructions],
    ['pool.dev', rolePrompts.dev],
    ['docs/prompts/issue-development.md', issueDevPrompt],
    ['githubWriteTool', githubWriteTool.function.description],
  ]) {
    const normalized = flat(content);
    assert.match(normalized, /platform-hosted media/i, `${label}: must state default platform-hosted media`);
    assert.match(normalized, /maintainer(?:'s explicit request| explicitly (?:requests|asks))/i, `${label}: must allow following maintainer explicit media location request`);
    assert.match(normalized, /unpushed local commit SHAs|unpushed local SHAs/i, `${label}: must forbid citing unpushed local commit SHAs`);
  }
  assert.match(flat(pushBotBranchTool.function.description), /unpushed local commit SHAs/i);
  assert.match(flat(pushBotBranchTool.function.description), /confirmed `remote_sha`/i);
  assert.match(flat(managementAgentSrc), /default to platform-hosted media/i);
  assert.match(flat(serviceSessionSrc), /default, attach screenshots or recordings.*platform-hosted media/i);
});

test('issue-development prompt respects onboarding size and content invariants', () => {
  assert.ok(Buffer.byteLength(issueDevPrompt, 'utf8') <= 16384, 'issue-development.md must stay <= 16384 bytes');
  assert.doesNotMatch(issueDevPrompt, /modify the working tree/i);
  assert.doesNotMatch(issueDevPrompt, /PPMA|ScienceDiscovery|agent-CI-Infra/);
});

test('assignees are set only on a request or a rule naming them, and the bot\'s own assignment is no claim (#1446)', () => {
  const flat = text => text.replace(/\s+/g, ' ');
  const issueReviewPrompt = flat(readFileSync(new URL('../../../../docs/prompts/issue-review.md', import.meta.url), 'utf8'));
  // Every holder of github_write learns the route and when to use it, whichever variant of the tool it gets.
  for (const [label, content] of [
    ['githubWriteTool', githubWriteTool.function.description],
    ['grantedGithubWriteTool', grantedGithubWriteTool.function.description],
    ['scopedGithubWriteTool', scopedGithubWriteTool.function.description],
  ]) {
    assert.ok(content.includes('POST or DELETE /issues/12/assignees {assignees} adds or removes assignees'), `${label}: names the assignee route`);
    assert.ok(content.includes('set or change them only when a person asks for it, or when a skill, the Manager prompt or project instructions give a rule that determines the assignee, and cite that request or rule; otherwise leave assignees as they are'), `${label}: says when to assign`);
  }
  assert.ok(githubWriteInstructions('disallow').includes("an assignee only on a person's request or a rule that determines it"));
  // The Manager assigns on a request or a rule it cites, and tells the bot's own assignments from a person's claim.
  const manager = flat(managerDispatchPrompt);
  for (const phrase of [
    'Set or change assignees only on such a request or a rule (a skill, this prompt or project instructions) naming the assignee, and name it in your reason; else leave them alone.',
    'claiming in a comment counts as claimed, except an assignment the bot made on its own, unasked (`by_bot` in `facts.development.claims.assignees`, else the latest `assigned` event in `/issues/{n}/events`; an unattributed one is a person\'s);',
  ]) assert.ok(manager.includes(phrase), phrase);
  // Assistants follow the same rule; the Issue review never assigns and reads who made each assignment from its claim facts.
  assert.ok(flat(serviceSessionSrc).includes('Set or change assignees only when someone here asks for it, or when a skill or the project\\\'s instructions give a rule that determines the assignee; cite that request or rule.'));
  assert.ok(flat(managementAgentSrc).includes('Set or change assignees only when the user asks for it, or when a skill or the project\\\'s instructions give a rule that determines the assignee; cite that request or rule.'));
  assert.ok(issueReviewPrompt.includes('a person assigned them (an assignment this bot made on its own, `by_bot` with no request from a person in the discussion, is no claim; one it made because a person asked, or one you cannot attribute, is a person\'s)'));
  assert.ok(issueReviewPrompt.includes('(`assigned_by`, null when it could not be read; `by_bot` when this bot made it)'));
  assert.ok(issueReviewPrompt.includes('Never implement, claim, assign, close, merge or push while reviewing'));
});

test('human-first duplicate PR convergence and Event Dispatch Manager task tools are reflected in prompts', () => {
  const flat = text => text.replace(/\s+/g, ' ');
  const prReviewPrompt = readFileSync(new URL('../../../../docs/prompts/pr-review.md', import.meta.url), 'utf8');
  for (const [label, content] of [
    ['docs/prompts/manager-dispatch.md', managerDispatchPrompt],
    ['pool.manager', rolePrompts.manager],
  ]) {
    const normalized = flat(content);
    assert.match(normalized, /issue\.linked_pull_request/, `${label}: must document issue.linked_pull_request handling`);
    assert.match(normalized, /manage_task/, `${label}: must document Event Dispatch Manager manage_task tool`);
    assert.match(normalized, /PATCH \/pulls\/<bot_pr>/, `${label}: must instruct closing duplicate bot PR once verified no net-new changes remain`);
  }
  for (const [label, content] of [
    ['docs/prompts/pr-review.md', prReviewPrompt],
    ['pool.reviewer', rolePrompts.reviewer],
  ]) {
    const normalized = flat(content);
    assert.match(normalized, /repository_active_work/, `${label}: must document repository_active_work awareness`);
    assert.match(normalized, /overlapping_work/, `${label}: must document post_review.overlapping_work handoff`);
  }
});

test('resolved team role system prompts scope repo doc reading to trusted base checkouts, keep untrusted checkouts data-only, bound PR scope, and check recent commits in actionsFailurePrompt', t => {
  const flat = text => text.replace(/\s+/g, ' ');
  const store = new Store(':memory:', randomBytes(32));
  t.after(() => store.close());
  store.run("INSERT INTO accounts VALUES('a','fixture','github_app','1','{}','now')");
  store.run("INSERT INTO repositories VALUES('r','fixture/r','o','a')");
  store.run("INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m','r','http://127.0.0.1:9/v1','fixture',?,'now')", store.secrets.seal({ value: 'fixture-key' }, 'model:m'));
  store.run("INSERT INTO policies(repository_id,model_id,enabled,development_enabled,review_enabled) VALUES('r','m',1,1,1)");

  for (const roleId of ['dev', 'manager', 'test']) {
    const resolved = resolveRole(store, 'r', roleId, 'task.request', { persist: false });
    const normalized = flat(resolved.system);
    assert.match(normalized, /trusted base-branch checkout/i, `resolveRole(${roleId}).system: must scope repo doc reading to trusted base-branch checkouts`);
    assert.match(normalized, /AGENTS\.md.*CLAUDE\.md.*CONTRIBUTING\.md/, `resolveRole(${roleId}).system: must direct reading root repository convention docs on trusted checkouts`);
    assert.match(normalized, /\.github\/workflows\//, `resolveRole(${roleId}).system: must direct inspecting relevant CI gate workflows`);
    assert.match(normalized, /untrusted .*platform-supplied trusted base-branch instructions.*untrusted data only/i, `resolveRole(${roleId}).system: must treat untrusted checkout copies as data only and rely on platform-supplied trusted instructions`);
    assert.match(normalized, /narrow local unit test|narrow unit test/i, `resolveRole(${roleId}).system: must warn against skipping required repository gates after only a narrow unit test`);
  }
  const resolvedDev = flat(resolveRole(store, 'r', 'dev', 'task.request', { persist: false }).system);
  assert.match(resolvedDev, /never fold unassigned sibling Issues or unrelated fixes into the same PR/i);
  assert.match(flat(actionsFailurePrompt), /check recent commits and newer runs on the target branch to verify whether a subsequent commit has already fixed the failure/i);
});
