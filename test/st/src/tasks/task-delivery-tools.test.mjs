// #814: one generic task whose deliveries are tools, the writes the Manager grants, and the project's QA gate before a PR.
// The engine tests run the real scheduler, Task Manager team, runner workspace, policy tests and Publisher against the
// GitHub protocol fixture; the model is a scripted local server.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../../../dist/storage/database.js';
import { TaskRecords } from '../../../../dist/tasks/service.js';
import { TaskCommands } from '../../../../dist/tasks/commands.js';
import { TaskEngine } from '../../../../dist/agent/engine.js';
import { LocalManager } from '../../../../dist/projects/local-manager.js';
import { Redactor } from '../../../../dist/agent/common.js';
import { roleTaskCaller } from '../../../../dist/tasks/management.js';
import { roleConfiguration } from '../../../../dist/roles/definition.js';
import { policyView } from '../../../../dist/roles/board.js';
import { grantTaskWrites, grantView, grantedWrites, pullRequestQaGate, pullRequestQaRequired, resumePermissionWaits, setDeliveryGates, taskWritesDetail } from '../../../../dist/tasks/grants.js';
import { grantedTaskWrite } from '../../../../dist/tasks/github-write.js';
import { pushBranchFromWorkspace } from '../../../../dist/tasks/git-push.js';
import { explainFailure } from '../../../../dist/agent/failures.js';
import { emptyRepositoryFixture } from '../../../fixtures/empty-repository-helpers.mjs';
import { acceptanceFixture } from '../../../fixtures/acceptance-fixture.mjs';
import { assertRequestPullRequest, policyHashSatisfies, requestPolicyHash } from '../../../../dist/tasks/pull-request.js';
import { taskPermissions } from '../../../../dist/tasks/configuration.js';
import { server as github } from '../../../fixtures/agent-server.mjs';
import { authorizeKnowledgeTask } from '../../../fixtures/knowledge-fixture.mjs';
import { scriptedRoles } from '../../../fixtures/scripted-roles.mjs';

const pass = { outcome: 'pass', reason: 'Read the fixed candidate: add now sums both numbers and the project test passes', gaps: [], residuals: [], core_complete: true, required_evidence_complete: true, acceptable_risk: true };
const call = (name, args) => ({ role: 'assistant', content: null, tool_calls: [{ id: 'call_' + randomBytes(6).toString('hex'), type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
const operator = { id: 'operator', role: 'project_admin', repositories: ['101'] };
const fixed = 'export const add = (a, b) => a + b; // REPO_101_ONLY\n';

/**
 * A project at develop with the project test `node --test`, the default role team, and a model that answers by role:
 * `manager(context)` and `dev(context)` return the next message; QA reads the candidate and passes.
 */
async function engineFixture(t, { manager, dev, qa }) {
  const root = mkdtempSync(join(tmpdir(), 'bot-delivery-tools-')), store = new Store(':memory:', randomBytes(32)), computer = new LocalManager('101', root);
  github.listen(0, '127.0.0.1'); await once(github, 'listening');
  const gh = 'http://127.0.0.1:' + github.address().port;
  await fetch(gh + '/fixture/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ github_token: 'delivery-fixture-token' }) });
  const seen = { manager: [], dev: [], qa: 0 };
  const model = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk; const body = JSON.parse(raw), messages = body.messages;
    const tools = (body.tools ?? []).map(tool => tool.function.name), names = messages.filter(m => m.role === 'assistant').flatMap(m => m.tool_calls ?? []).map(c => c.function.name);
    const results = messages.filter(m => m.role === 'tool').map(m => { try { return JSON.parse(m.content); } catch { return { raw: m.content }; } });
    const context = { body, messages, tools, names, results, store };
    let message;
    try {
      if (tools.includes('delegate_role')) { seen.manager.push(tools); message = manager(context); }
      else if (messages[0].content.includes('independent delivery acceptance evaluator')) { seen.qa++; message = qa ? qa(context) : !names.includes('read_file') ? call('read_file', { path: 'calc.mjs' }) : { role: 'assistant', content: JSON.stringify(pass) }; }
      else if (tools.includes('submit_report')) { seen.dev.push(tools); message = dev(context); }
      else throw new Error('unexpected model request: ' + tools.join(','));
    } catch (error) { seen.error ??= error; res.writeHead(500); res.end(JSON.stringify({ error: { message: 'fixture assertion failed' } })); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 8, completion_tokens: 4 } }));
  });
  model.listen(0, '127.0.0.1'); await once(model, 'listening');
  const engine = new TaskEngine(store, computer, gh + '/github');
  t.after(async () => { await engine.close(); await computer.recover(); await new Promise(r => { model.close(r); model.closeAllConnections(); });
    await new Promise(r => { github.close(r); github.closeAllConnections(); }); store.close(); rmSync(root, { recursive: true, force: true }); });
  store.run('INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES(?,?,?,?,?,?)', 'a', 'fixture', 'bot_account', null, store.secrets.seal({ token: 'delivery-fixture-token' }, 'account:a'), 'now');
  store.run("INSERT INTO repositories VALUES('101','fixture/project-101','10','a')");
  store.run('INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)', 'm', '101', 'http://127.0.0.1:' + model.address().port + '/v1', 'fixture', store.secrets.seal({ value: 'delivery-model-token' }, 'model:m'), 'now');
  store.run("INSERT INTO policies(repository_id,model_id,enabled,development_enabled,capability_ceiling,test_command) VALUES('101','m',1,1,'develop','exit 1')");
  // The scripted Manager reads the in-process message format; the default Pi backend has its own coverage.
  scriptedRoles(store, '101');
  const commands = new TaskCommands(store);
  const state = async () => (await fetch(gh + '/fixture/state')).json();
  const create = body => commands.api(operator, 'POST', new URL('http://local/api/tasks'), { repository_id: '101', ...body }).id;
  const run = async id => {
    store.run("UPDATE tasks SET status='running',claim_token='claim' WHERE id=?", id);
    store.run("INSERT OR REPLACE INTO task_claims VALUES(?,'101','claim','now')", id);
    authorizeKnowledgeTask(store, id);
    await engine.run(id, 'claim');
    assert.ifError(seen.error);
    return store.get('SELECT * FROM tasks WHERE id=?', id);
  };
  const logs = id => { const row = store.get('SELECT status,phase,attempt,error_code FROM tasks WHERE id=?', id);
    return JSON.stringify({ ...row, history: store.all('SELECT type FROM task_history WHERE task_id=? ORDER BY id DESC LIMIT 12', id).map(r => r.type) }); };
  return { store, commands, create, run, state, seen, logs };
}
// The Manager's latest delegated result in this conversation.
const latestResult = results => results.filter(r => r.result_ref).at(-1)?.result_ref;
const contract = goal => ({ goal, scope: ['calc.mjs'], criteria: ['add(2, 3) returns 5 and the project test passes'], endpoint: 'report' });

test('a report task that finds a needed change continues after grant_writes and opens the PR behind independent QA', { timeout: 240000 }, async t => {
  let granted = false, prsBefore, mediaSelectionAttempted = false, mediaRefusal, nominationRefusal;
  const h = await engineFixture(t, {
    manager: ({ tools, names, results, messages }) => {
      assert.ok(tools.includes('grant_writes'), 'the Task Manager of a generic task can change its writes');
      const prompt = JSON.parse(messages[1].content);
      const delegated = names.filter(name => name === 'delegate_role').length;
      if (!delegated) { assert.deepEqual(prompt.writes.granted, []); assert.ok(prompt.writes.grantable.includes('pull_request')); return call('delegate_role', { role: 'dev', purpose: 'Find why add(2, 3) is wrong and report it', refs: [prompt.task_ref] }); }
      if (!names.includes('grant_writes')) return call('grant_writes', { task_id: prompt.task_id, writes: ['pull_request'], reason: 'The report found that calc.mjs must change; deliver the fix as a PR in the same task' });
      if (delegated === 1) { const grant = results.at(-1); assert.deepEqual(grant.writes, ['pull_request'], JSON.stringify(grant)); granted = true;
        return call('delegate_role', { role: 'dev', purpose: 'Fix add in calc.mjs and open the pull request', refs: [prompt.task_ref, latestResult(results)] }); }
      const result_ref = latestResult(results);
      if (!names.includes('nominate_delivery'))
        return call('nominate_delivery', { result_ref, summary: '![Screenshot](workspace:.tmp/unselected.png)' });
      nominationRefusal = messages.filter(message => ['tool', 'user'].includes(message.role)).map(message => JSON.stringify(message.content))
        .find(text => text.includes('must name a selected media file') && text.includes('.tmp/unselected.png'));
      return call('nominate_delivery', { result_ref });
    },
    dev: ({ tools, names, messages }) => {
      if (!granted) {
        // Before the grant the executor has no PR tool: it reports the needed change instead.
        assert.ok(!tools.includes('push_bot_branch') && !tools.includes('open_pull_request') && !tools.includes('post_review') && !tools.includes('github_write'), tools.join(','));
        if (!names.includes('read_file')) return call('read_file', { path: 'calc.mjs' });
        return call('submit_report', { summary: 'add subtracts its second argument; calc.mjs needs a one-line code change', artifacts: [], evidence: [{ source: 'calc.mjs', result: 'add = (a, b) => a - b' }], unknowns: [] });
      }
      assert.ok(tools.includes('push_bot_branch') && tools.includes('open_pull_request') && tools.includes('github_write'), 'after the grant the executor gets push_bot_branch, open_pull_request, and scoped github_write');
      if (!names.includes('write_file')) return call('write_file', { path: 'calc.mjs', content: fixed });
      if (!mediaSelectionAttempted) {
        mediaSelectionAttempted = true;
        return call('open_pull_request', { summary: '![Screenshot](workspace:.tmp/missing.png)', media: ['.tmp/missing.png'], artifacts: [], change_title: 'fix: add sums both numbers' });
      }
      mediaRefusal = messages.filter(message => ['tool', 'user'].includes(message.role)).map(message => JSON.stringify(message.content))
        .find(text => text.includes('Cannot read') && text.includes('.tmp/missing.png'));
      return call('open_pull_request', { summary: 'add now sums both numbers', artifacts: [{ path: 'calc.mjs', description: 'Fixed add' }], evidence: [], unknowns: [], change_title: 'fix: add sums both numbers' });
    },
    qa: ({ names }) => {
      assert.equal(h.store.get("SELECT count(*) n FROM github_effects WHERE kind LIKE '%pull%'").n, 0, 'nothing is published before independent QA');
      return !names.includes('read_file') ? call('read_file', { path: 'calc.mjs' }) : { role: 'assistant', content: JSON.stringify(pass) };
    }
  });
  prsBefore = (await h.state()).prs.length;
  const id = h.create({ request: 'Find out why add(2, 3) is wrong', contract: contract('Find out why add(2, 3) is wrong') });
  assert.deepEqual(grantedWrites(h.store, id), [], 'a report task starts without writes');
  const task = await h.run(id);
  assert.equal(task.status, 'pr_opened', h.logs(id));
  assert.equal(task.kind, 'task.request');
  assert.ok(mediaRefusal, 'an invalid media file can be corrected in the active delivery turn');
  assert.ok(nominationRefusal, 'the Manager can repair a media reference before ending the nomination turn');
  const prs = (await h.state()).prs;
  assert.equal(prs.length, prsBefore + 1);
  assert.equal(prs.at(-1).head.ref, 'bot/task-' + id, 'the same task opened the PR');
  assert.ok(h.seen.qa >= 1, 'independent QA ran on the candidate');
  assert.equal(new TaskRecords(h.store).get(id).acceptance.outcome, 'pass');
  // The grant is recorded with its reason and audited; the details show which delivery tools each run had.
  const detail = taskWritesDetail(h.store, task, []);
  assert.deepEqual(detail.granted, ['pull_request']);
  assert.match(detail.changes.find(change => change.added?.includes('pull_request')).reason, /same task/);
  assert.ok(h.store.get("SELECT 1 FROM audit WHERE action='task.grant_writes' AND repository_id='101'"));
  const devRuns = detail.runs.filter(run => run.role === 'dev').reverse();
  assert.deepEqual(devRuns.map(run => run.tools), [['submit_report'], ['submit_report', 'push_bot_branch', 'open_pull_request', 'github_write']]);
});

test('a delivery call the task no longer holds is refused with its reason, nothing is written, and a report still ends it', { timeout: 240000 }, async t => {
  let refusal = null;
  const h = await engineFixture(t, {
    manager: ({ names, results, messages }) => {
      const prompt = JSON.parse(messages[1].content);
      return !names.includes('delegate_role') ? call('delegate_role', { role: 'dev', purpose: 'Fix add and deliver it', refs: [prompt.task_ref] }) : call('nominate_delivery', { result_ref: latestResult(results) });
    },
    dev: ({ body, tools, names, messages, store }) => {
      if (!names.includes('write_file')) {
        assert.ok(tools.includes('open_pull_request'));
        // #1106: a pull request delivery says its summary is the public PR description; a report's summary is not one.
        const summary = name => body.tools.find(t => t.function.name === name).function.parameters.properties.summary.description;
        assert.match(summary('open_pull_request'), /^The public pull request description on GitHub[\s\S]*No internal references/); assert.equal(summary('submit_report'), undefined);
        return call('write_file', { path: 'calc.mjs', content: fixed });
      }
      if (!names.includes('open_pull_request')) {
        // The Manager narrows the grant while the executor works: the next call is checked against the grant as it is now.
        const id = store.get("SELECT id FROM tasks WHERE kind='task.request'").id;
        grantTaskWrites(store, store.get('SELECT * FROM tasks WHERE id=?', id), { writes: [], reason: 'Deliver a report only' }, 'user:operator', []);
        return call('open_pull_request', { summary: 'add now sums both numbers', artifacts: [{ path: 'calc.mjs', description: 'Fixed add' }], evidence: [], unknowns: [], change_title: 'fix: add sums both numbers' });
      }
      refusal = messages.filter(m => m.role === 'tool' || m.role === 'user').map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).find(text => text.includes('delivery_not_granted'));
      return call('submit_report', { summary: 'The fix is in calc.mjs; this task may not open the PR, so it is reported instead', artifacts: [{ path: 'calc.mjs', description: 'Fixed add, not published' }], evidence: [], unknowns: [] });
    }
  });
  const before = await h.state();
  // intent=development still works: it grants pull_request.
  const id = h.create({ request: 'Fix add', intent: 'development', contract: { ...contract('Fix add'), endpoint: 'reviewable_pull_request' } });
  assert.deepEqual(grantedWrites(h.store, id), ['pull_request']);
  const task = await h.run(id);
  assert.ok(refusal, 'the refusal returns to the executor');
  assert.match(refusal, /grant:pull_request/);
  assert.equal(task.status, 'completed', h.logs(id));
  const after = await h.state();
  assert.equal(after.prs.length, before.prs.length);
  assert.equal(after.refWrites.length, before.refWrites.length, 'nothing was pushed');
  assert.equal(h.store.get('SELECT count(*) n FROM github_effects WHERE task_id=?', id).n, 0);
});

// Unified Manager team mode: every task the Manager creates (whether omitting executor_role or naming manager/dev)
// enters the Task Manager team (with optional suggested_role); only a non-delegating worker role runs itself directly.
test('tasks created by Manager unify onto the Manager team; only non-delegating self-roles execute alone', { timeout: 240000 }, async t => {
  const h = await engineFixture(t, {
    // The team is offered; this turn ends without delivery so only the entry is checked.
    manager: () => call('finish_coordination', { action: 'needs_help', reason: 'Fixture stops after the first coordination turn', help_from: 'operator', resume_condition: 'An operator retries the task' }),
    dev: () => call('submit_report', { summary: 'Fixture report', artifacts: [], evidence: [], unknowns: [] })
  });
  const manager = roleTaskCaller(h.store, '101', 'manager', { conversation_id: 'chat-1250', source_message: 'message-1250', guard() {} });
  const create = (request, extra = {}) => { const result = h.commands.tool(manager, 'create_task', { request, criteria: ['add(2, 3) returns 5'], ...extra }); assert.ifError(result.error); return result.id; };
  for (const [request, extra] of [['Fix add', {}], ['Fix add again', { executor_role: 'manager' }], ['Fix a typo in the README', { executor_role: 'dev' }]]) {
    const id = create(request, extra), before = { manager: h.seen.manager.length, dev: h.seen.dev.length };
    await h.run(id);
    assert.equal(h.seen.dev.length, before.dev, `${request}: no single-role bypass`);
    const tools = h.seen.manager[before.manager];
    assert.ok(tools, `${request}: the first run is the Task Manager's team`);
    for (const name of ['delegate_role', 'nominate_delivery', 'finish_coordination', 'submit_report']) assert.ok(tools.includes(name), `${request}: ${name}`);
  }
  const devSelf = roleTaskCaller(h.store, '101', 'dev', { conversation_id: 'chat-dev-self', source_message: 'msg-self', guard() {} });
  const before = { manager: h.seen.manager.length, dev: h.seen.dev.length };
  const selfRes = h.commands.tool(devSelf, 'create_task', { request: 'Self-only report', criteria: ['add(2, 3) returns 5'] });
  assert.ifError(selfRes.error);
  await h.run(selfRes.id);
  assert.equal(h.seen.manager.length, before.manager, 'non-delegating self role stays isolated from Manager team');
  assert.equal(h.seen.dev.length, before.dev + 1);
  assert.ok(!h.seen.dev.at(-1).includes('delegate_role'));
});

test('a project that turns off the QA gate skips independent QA regardless of legacy test_command, while deterministic safety preflight still blocks unsafe candidates', { timeout: 240000 }, async t => {
  // Role sessions continue across attempts, so the script follows the task's attempt rather than the conversation.
  const attempt = store => store.get("SELECT attempt FROM tasks WHERE kind='task.request'").attempt;
  const h = await engineFixture(t, {
    manager: ({ names, results, messages, store }) => {
      const prompt = JSON.parse(messages[1].content);
      assert.equal(prompt.writes.pull_request_qa, false);
      const delegated = names.filter(name => name === 'delegate_role').length;
      return delegated < attempt(store) ? call('delegate_role', { role: 'dev', purpose: 'Fix add and open the PR (attempt ' + attempt(store) + ')', refs: [prompt.task_ref] }) : call('nominate_delivery', { result_ref: latestResult(results) });
    },
    dev: ({ names, store }) => {
      // Attempt 1 leaves unresolved conflict markers (blocked by deterministic safety preflight); attempt 2 delivers clean fixed code.
      const writes = names.filter(name => name === 'write_file').length;
      if (attempt(store) === 1 && writes < 1) return call('write_file', { path: 'calc.mjs', content: '<<<<<<< HEAD\nexport const add = (a, b) => a - b;\n=======\nexport const add = (a, b) => a + b;\n>>>>>>> branch\n' });
      if (attempt(store) > 1 && writes < attempt(store)) return call('write_file', { path: 'calc.mjs', content: fixed });
      return call('open_pull_request', { summary: 'Deliver add', artifacts: [{ path: 'calc.mjs', description: 'add' }], evidence: [], unknowns: [], change_title: 'fix: add sums both numbers', test_command: 'node --test' });
    }
  });
  setDeliveryGates(h.store, '101', { pull_request_qa: false }, 'operator');
  assert.equal(pullRequestQaGate(h.store, '101'), false);
  assert.ok(h.store.get("SELECT 1 FROM audit WHERE action='policy.delivery_gates'"));
  const before = (await h.state()).prs.length;
  const id = h.create({ request: 'Fix add', contract: { ...contract('Fix add'), endpoint: 'reviewable_pull_request' } });
  let task = await h.run(id);
  assert.equal(task.status, 'queued', h.logs(id));
  const first = JSON.parse(h.store.get("SELECT data FROM task_history WHERE task_id=? AND type='acceptance_evaluated' ORDER BY id DESC LIMIT 1", id).data);
  assert.equal(first.method, 'deterministic_preflight'); assert.equal(first.verdict.outcome, 'return');
  assert.equal((await h.state()).prs.length, before, 'deterministic safety preflight still blocks unsafe candidates even with QA gate off');
  task = await h.run(id);
  assert.equal(task.status, 'pr_opened', h.logs(id));
  assert.equal((await h.state()).prs.length, before + 1);
  assert.equal(h.seen.qa, 0, 'no independent QA ran');
  const second = JSON.parse(h.store.get("SELECT data FROM task_history WHERE task_id=? AND type='acceptance_evaluated' ORDER BY id DESC LIMIT 1", id).data);
  assert.equal(second.method, 'pull_request_qa_gate_off');
});

// The Manager's GitHub resources set to read: it then holds no GitHub write to lend.
function setGithubWrites(s, mode) {
  const cfg = roleConfiguration(s, 'r'), manager = cfg.roles.find(role => role.role_id === cfg.controller.role);
  for (const resource of ['issues', 'pull_requests', 'contents', 'actions']) manager.permissions['github_' + resource] = mode;
  s.run("UPDATE settings SET value=? WHERE key='roles:r'", JSON.stringify(cfg));
}
const noGithubWrites = s => setGithubWrites(s, 'read'), restoreGithubWrites = s => setGithubWrites(s, 'write');
// Grants without a model: the ceilings, the source, older tasks and the post_review boundary.
function grantFixture(t) {
  const s = new Store(':memory:', Buffer.alloc(32, 9)); t.after(() => s.close());
  s.run("INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')"); s.run("INSERT INTO repositories VALUES('r','fixture/r','1','a')");
  s.run("INSERT INTO policies(repository_id,enabled,development_enabled,capability_ceiling) VALUES('r',1,1,'develop')");
  const cfg = roleConfiguration(s, 'r'); cfg.enabled = true; s.run("INSERT INTO settings VALUES('roles:r',?)", JSON.stringify(cfg));
  s.run("INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('parent','r','task.request','running','Parent','{}')");
  s.run("INSERT INTO task_write_grants VALUES('parent','[\"pull_request\",\"review\",\"github\",\"actions_rerun\"]',1,'now')");
  new TaskRecords(s).contract('parent', { goal: 'Parent', scope: ['Parent'], criteria: ['Done'], endpoint: 'report' });
  const caller = roleTaskCaller(s, 'r', 'manager', { source_task_id: 'parent', guard() {} }), commands = new TaskCommands(s);
  const create = (args = {}) => commands.tool(caller, 'create_task', { request: 'Look into it', criteria: ['A factual answer'], ...args });
  return { s, caller, commands, create, task: id => s.get('SELECT * FROM tasks WHERE id=?', id) };
}

test('grant_writes widens within the ceilings and the Manager\'s own authority, narrows at once, and leaves older tasks on their path', t => {
  const { s, caller, commands, create, task } = grantFixture(t);
  const { id } = create();
  assert.deepEqual(grantedWrites(s, id), []);
  assert.throws(() => assertRequestPullRequest(s, task(id)), { code: 'delivery_not_granted' });
  // Unknown writes and a missing reason change nothing.
  assert.equal(commands.tool(caller, 'grant_writes', { task_id: id, writes: ['merge'], reason: 'x' }).error, 'invalid_task_writes');
  assert.equal(commands.tool(caller, 'grant_writes', { task_id: id, writes: ['pull_request'], reason: ' ' }).error, 'invalid_grant_reason');
  // Below develop the project refuses a PR, with the level it needs.
  s.run("UPDATE policies SET capability_ceiling='comment'");
  const refused = commands.tool(caller, 'grant_writes', { task_id: id, writes: ['pull_request'], reason: 'Needs a code change' });
  assert.equal(refused.error, 'capability_ceiling'); assert.equal(refused.granted, false); assert.equal(refused.write, 'pull_request'); assert.match(refused.instruction, /Nothing was changed/);
  assert.deepEqual(grantedWrites(s, id), []);
  // A Manager without a GitHub write cannot lend one: the source's tier and its own authority bound the grant, a pull
  // request included (#1540, which replaced #381's exemption).
  noGithubWrites(s);
  const github = commands.tool(caller, 'grant_writes', { task_id: id, writes: ['github'], reason: 'Comment on the Issue' });
  assert.equal(github.error, 'task_external_write_forbidden', JSON.stringify(github)); assert.deepEqual(grantedWrites(s, id), []);
  s.run("UPDATE policies SET capability_ceiling='develop'");
  // What the Manager is shown as grantable leaves out what it cannot lend.
  const readOnly = roleConfiguration(s, 'r').roles.find(role => role.role_id === 'manager').permissions;
  assert.deepEqual(grantView(s, task(id), [readOnly]).grantable, []);
  const pullRequest = commands.tool(caller, 'grant_writes', { task_id: id, writes: ['pull_request'], reason: 'Needs a code change' });
  assert.equal(pullRequest.error, 'task_external_write_forbidden', JSON.stringify(pullRequest));
  assert.match(pullRequest.message, /「只读」\(read\).*「可开 PR」\(develop\)/);
  restoreGithubWrites(s);
  const manager = roleConfiguration(s, 'r').roles.find(role => role.role_id === 'manager').permissions;
  assert.deepEqual(grantView(s, task(id), [manager]).grantable, ['pull_request', 'review', 'github', 'actions_rerun']);
  const ok = commands.tool(caller, 'grant_writes', { task_id: id, writes: ['pull_request'], reason: 'Needs a code change' });
  assert.deepEqual(ok.writes, ['pull_request']); assert.deepEqual(ok.effective, ['pull_request']);
  assert.deepEqual(taskPermissions(s, task(id)).writes, ['code', 'pull_request']);
  assertRequestPullRequest(s, task(id));
  assert.equal(s.get("SELECT count(*) n FROM audit WHERE action='task.grant_writes'").n, 1);
  // Lowering the ceiling narrows what the task holds at once, without changing the grant: the delivery waits (#1540).
  s.run("UPDATE policies SET capability_ceiling='comment'");
  assert.throws(() => assertRequestPullRequest(s, task(id)), { code: 'granted_write_lowered', state: 'waiting_permission' });
  assert.deepEqual(grantedWrites(s, id), ['pull_request']);
  s.run("UPDATE policies SET capability_ceiling='develop'");
  // Narrowing needs no ceiling and takes effect at the next call.
  assert.deepEqual(commands.tool(caller, 'grant_writes', { task_id: id, writes: [], reason: 'A report is enough' }).writes, []);
  assert.throws(() => assertRequestPullRequest(s, task(id)), { code: 'delivery_not_granted' });
  // Only the Manager grants; a finished task and a task created before #814 cannot be granted writes.
  s.run("INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('old','r','task.development','queued','Old','{}')");
  const origin = { ...s.get('SELECT * FROM task_origins WHERE task_id=?', id), task_id: 'old' };
  s.run(`INSERT INTO task_origins(${Object.keys(origin).join(',')}) VALUES(${Object.keys(origin).map(() => '?').join(',')})`, ...Object.values(origin));
  assert.equal(commands.tool(caller, 'grant_writes', { task_id: 'old', writes: ['pull_request'], reason: 'x' }).error, 'task_writes_not_grantable');
  s.run("UPDATE tasks SET status='completed' WHERE id=?", id);
  assert.equal(commands.tool(caller, 'grant_writes', { task_id: id, writes: ['pull_request'], reason: 'x' }).error, 'task_already_delivered');
  // Managing tasks needs the delegation permission; even with it, only the controller grants writes.
  const cfg = roleConfiguration(s, 'r'); cfg.roles.find(role => role.role_id === 'dev').permissions.delegation = 'allow';
  s.run("UPDATE settings SET value=? WHERE key='roles:r'", JSON.stringify(cfg));
  const dev = roleTaskCaller(s, 'r', 'dev', { source_task_id: 'parent', guard() {} }), own = commands.tool(dev, 'create_task', { request: 'Dev work', criteria: ['Done'] });
  assert.ok(own.id, JSON.stringify(own));
  assert.equal(commands.tool(dev, 'grant_writes', { task_id: own.id, writes: ['pull_request'], reason: 'x' }).error, 'grant_writes_manager_only');
  // A person who manages the project's tasks may grant too.
  assert.deepEqual(commands.api({ id: 'operator', role: 'project_admin', repositories: ['r'] }, 'POST', new URL('http://local/api/tasks/' + create({ request: 'Another' }).id + '/writes'), { writes: ['pull_request'], reason: 'A person may grant too' }).writes, ['pull_request']);
});

test('creation maps intent and endpoint to writes and refuses what the ceilings do not allow, creating nothing', t => {
  const { s, create } = grantFixture(t);
  const development = create({ intent: 'development' }), endpoint = create({ request: 'By endpoint', endpoint: 'reviewable_pull_request' }), explicit = create({ request: 'Explicit', writes: ['pull_request'] });
  for (const { id } of [development, endpoint, explicit]) { assert.equal(s.get('SELECT kind FROM tasks WHERE id=?', id).kind, 'task.request'); assert.deepEqual(grantedWrites(s, id), ['pull_request']); }
  assert.equal(create({ request: 'Report', intent: 'report', writes: ['pull_request'] }).error, 'invalid_task_intent');
  const before = s.get('SELECT count(*) n FROM tasks').n;
  noGithubWrites(s);
  assert.equal(create({ request: 'Review', writes: ['review'] }).error, 'task_external_write_forbidden');
  s.run("UPDATE policies SET capability_ceiling='read'");
  const refused = create({ request: 'Comment', writes: ['github'] });
  assert.equal(refused.error, 'capability_ceiling'); assert.equal(refused.created, false);
  assert.equal(s.get('SELECT count(*) n FROM tasks').n, before);
});

test('post_review and github_write refuse without the grant and write nothing', async t => {
  const { s, create, task } = grantFixture(t);
  const { id } = create();
  let requests = 0;
  const server = createServer((_, res) => { requests++; res.writeHead(500); res.end('{}'); }); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const write = grantedTaskWrite(s, task(id), new Redactor(), async () => {}, 'http://127.0.0.1:' + server.address().port);
  for (const [name, args] of [['post_review', { pull_number: 1, body: 'Looks fine', key: 'r1' }], ['github_write', { method: 'POST', path: '/issues/1/comments', body: { body: 'hi' }, key: 'c1' }]]) {
    const result = await write(name, args);
    assert.equal(result.error, 'delivery_not_granted'); assert.equal(result.tool, name); assert.match(result.missing, /^grant:/);
  }
  // With the grant, an inline comment without the line GitHub needs is refused before anything is sent.
  grantTaskWrites(s, task(id), { writes: ['review'], reason: 'Post the review' }, 'user:operator', []);
  const invalid = await grantedTaskWrite(s, task(id), new Redactor(), async () => {}, 'http://127.0.0.1:' + server.address().port)('post_review', { pull_number: 1, body: 'See inline', key: 'r2', comments: [{ path: 'calc.mjs', body: 'No line' }] });
  assert.equal(invalid.error, 'invalid_arguments');
  assert.equal(requests, 0);
});

// #1446: whichever flow runs, a task that may publish a review or a bot PR may also set the assignees of its own Issue or
// pull request when a request or a rule calls for it; github_write stays scoped to that one route on that one object and
// still needs the role's write on it.
test('a review or pull_request task may change only its own object\'s assignees through github_write, with the role\'s write', async t => {
  const { s, create, task } = grantFixture(t);
  s.run("UPDATE accounts SET credentials=? WHERE id='a'", s.secrets.seal({ token: 'fixture-bot-token' }, 'account:a'));
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const path = new URL(req.url, 'http://fixture').pathname;
    requests.push({ method: req.method, path, body: raw ? JSON.parse(raw) : null });
    const send = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (path === '/repositories/r') return send({ id: 'r', owner: { id: '1' }, full_name: 'fixture/r', default_branch: 'main' });
    const issue = /^\/repos\/fixture\/r\/issues\/(\d+)$/.exec(path);
    if (issue && req.method === 'GET') return send({ number: Number(issue[1]), state: 'open', assignees: [] });
    const assign = /^\/repos\/fixture\/r\/issues\/(\d+)\/assignees$/.exec(path);
    if (assign) return send({ number: Number(assign[1]), assignees: req.method === 'POST' ? [{ login: 'alice' }] : [] }, req.method === 'POST' ? 201 : 200);
    send({ message: 'Not Found' }, 404);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const apiUrl = 'http://127.0.0.1:' + server.address().port;
  const writes = () => requests.filter(r => r.method !== 'GET');
  // An Issue review holding only the review write, as the standing rule creates it for a new Issue.
  const { id } = create({ request: 'Review Issue #7', target: { type: 'issue', number: 7 }, writes: ['review'] });
  assert.deepEqual(grantedWrites(s, id), ['review']);
  const write = (args) => grantedTaskWrite(s, task(id), new Redactor(), async () => {}, apiUrl)('github_write', args);
  const assigned = await write({ method: 'POST', path: '/issues/7/assignees', body: { assignees: ['alice'] }, key: 'assign-alice' });
  assert.equal(assigned.error, undefined, JSON.stringify(assigned));
  assert.deepEqual(writes(), [{ method: 'POST', path: '/repos/fixture/r/issues/7/assignees', body: { assignees: ['alice'] } }]);
  assert.equal((await write({ method: 'DELETE', path: '/issues/7/assignees', body: { assignees: ['alice'] }, key: 'unassign-alice' })).error, undefined);
  // Anything else stays out of the review write: another object, a comment, a label; nothing reaches GitHub.
  const before = writes().length;
  for (const args of [
    { method: 'POST', path: '/issues/8/assignees', body: { assignees: ['alice'] }, key: 'other' },
    { method: 'POST', path: '/issues/7/comments', body: { body: 'hi' }, key: 'comment' },
    { method: 'POST', path: '/issues/7/labels', body: { labels: ['bug'] }, key: 'label' },
  ]) {
    const refused = await write(args);
    assert.equal(refused.error, 'github_write_scope_forbidden', JSON.stringify(refused));
    assert.match(refused.detail, /assignees of this task's own Issue or pull request \(POST or DELETE \/issues\/7\/assignees\)/);
  }
  assert.equal(writes().length, before);
  // The tiers still decide (#1540): a Manager (the task's source) that writes nothing on GitHub no longer holds the review
  // write, so the task cannot assign.
  noGithubWrites(s);
  const forbidden = await write({ method: 'POST', path: '/issues/7/assignees', body: { assignees: ['alice'] }, key: 'assign-again' });
  assert.equal(forbidden.error, 'delivery_not_granted', JSON.stringify(forbidden));
  assert.equal(writes().length, before);
  // A development task holding only pull_request may assign its target Issue too, with the same write.
  restoreGithubWrites(s);
  const dev = create({ request: 'Fix Issue #9', target: { type: 'issue', number: 9 }, writes: ['pull_request'] });
  const devAssigned = await grantedTaskWrite(s, task(dev.id), new Redactor(), async () => {}, apiUrl)('github_write', { method: 'POST', path: '/issues/9/assignees', body: { assignees: ['alice'] }, key: 'assign-dev' });
  assert.equal(devAssigned.error, undefined, JSON.stringify(devAssigned));
  assert.deepEqual(writes().at(-1), { method: 'POST', path: '/repos/fixture/r/issues/9/assignees', body: { assignees: ['alice'] } });
  // Without the review or pull_request write the tool is not held at all.
  const report = create({ request: 'Report on Issue #7', target: { type: 'issue', number: 7 } });
  assert.equal((await grantedTaskWrite(s, task(report.id), new Redactor(), async () => {}, apiUrl)('github_write', { method: 'POST', path: '/issues/7/assignees', body: { assignees: ['alice'] }, key: 'assign-report' })).error, 'delivery_not_granted');
});

test('the QA gate before a PR is on by default, shown with the policy, decoupled from legacy test_command, and only takes a boolean', t => {
  const { s } = grantFixture(t);
  assert.equal(pullRequestQaGate(s, 'r'), true, 'independent QA before a PR is on by default');
  assert.equal(pullRequestQaRequired(s, 'r'), true);
  assert.deepEqual(policyView(s, s.get("SELECT * FROM policies WHERE repository_id='r'"), 'r').delivery_gates, { pull_request_qa: true });
  assert.throws(() => setDeliveryGates(s, 'r', { pull_request_qa: 'no' }, 'operator'), { code: 'invalid_delivery_gates' });
  assert.throws(() => setDeliveryGates(s, 'r', { merge: true }, 'operator'), { code: 'invalid_delivery_gates' });
  setDeliveryGates(s, 'r', { pull_request_qa: false }, 'operator');
  assert.equal(pullRequestQaGate(s, 'r'), false);
  // Decoupled from retired policies.test_command: turning the gate off takes effect immediately without requiring any test_command.
  assert.equal(pullRequestQaRequired(s, 'r'), false);
  // Retired test_command column is silently ignored and omitted from policyView even when a legacy DB row still holds a value.
  s.run("UPDATE policies SET test_command='node --test' WHERE repository_id='r'");
  const view = policyView(s, s.get("SELECT * FROM policies WHERE repository_id='r'"), 'r');
  assert.equal(view.test_command, undefined);
  assert.deepEqual(view.delivery_gates, { pull_request_qa: false });
  // Tightening pull_request_qa back on invalidates any QA-off policy hash, whereas relaxing it keeps a QA-on hash valid.
  const taskRow = { repository_id: 'r' };
  const qaOffHash = requestPolicyHash(s, taskRow);
  assert.equal(policyHashSatisfies(s, taskRow, qaOffHash), true);
  setDeliveryGates(s, 'r', { pull_request_qa: true }, 'operator');
  assert.equal(policyHashSatisfies(s, taskRow, qaOffHash), false);
  const qaOnHash = requestPolicyHash(s, taskRow);
  assert.equal(policyHashSatisfies(s, taskRow, qaOnHash), true);
  setDeliveryGates(s, 'r', { pull_request_qa: false }, 'operator');
  assert.equal(policyHashSatisfies(s, taskRow, qaOnHash), true);
});

// #1540: a delivery the task was granted but may not make now (the ceiling or a source's tier went down) waits for the
// permission instead of ending as a report, and goes on by itself once the write is held again; one never granted is a
// plain refusal the agent reports, and a task parked before this rule stays where it is.
test('a granted pull request refused for its permission waits and resumes once the permission is back; a missing grant stays a refusal', async t => {
  const { s, create, task, commands, caller } = grantFixture(t);
  const { id } = create({ request: 'Fix it', writes: ['pull_request'] });
  const parked = () => { s.run("UPDATE tasks SET status='waiting_permission',error_code='granted_write_lowered' WHERE id=?", id); };
  // The source (the Manager) drops below develop: the delivery waits, recording what it waits for.
  noGithubWrites(s);
  assert.throws(() => assertRequestPullRequest(s, task(id)), error => error.code === 'granted_write_lowered' && error.state === 'waiting_permission' && /自动继续/.test(error.detail));
  const wait = JSON.parse(s.get("SELECT data FROM task_history WHERE task_id=? AND type='permission_wait'", id).data);
  assert.deepEqual([wait.write, wait.cause, wait.missing], ['pull_request', 'task_external_write_forbidden', 'source:pull_request']);
  // The card says it goes on by itself, not to press retry.
  const card = explainFailure('granted_write_lowered', 'waiting_permission');
  assert.equal(card.automatic, true); assert.match(card.action, /自动继续，不用点「重试」/);
  parked(); resumePermissionWaits(s, () => false);
  assert.equal(task(id).status, 'waiting_permission', 'still waiting while the source cannot open a PR');
  restoreGithubWrites(s);
  resumePermissionWaits(s, () => true);
  assert.equal(task(id).status, 'waiting_permission', 'a running task is left alone');
  resumePermissionWaits(s, () => false);
  assert.deepEqual([task(id).status, task(id).error_code], ['queued', null]);
  assert.ok(s.get("SELECT 1 FROM task_history WHERE task_id=? AND type='permission_resumed'", id));
  assert.match(s.get('SELECT content FROM task_logs WHERE task_id=? ORDER BY rowid DESC LIMIT 1', id).content, /权限已经补上，任务自动续上/);
  assert.equal(s.get('SELECT count(*) n FROM task_permission_waits WHERE task_id=?', id).n, 0);
  // Under the pull_request grant github_write opens the bot PR: the project's ceiling below develop makes it wait the same way.
  s.run("UPDATE policies SET capability_ceiling='issue'");
  await assert.rejects(grantedTaskWrite(s, task(id), new Redactor(), async () => {}, 'http://127.0.0.1:1')('github_write', { method: 'POST', path: '/pulls', body: { title: 'Fix', head: 'bot/fix', base: 'main' } }),
    { code: 'granted_write_lowered', state: 'waiting_permission' });
  assert.equal(JSON.parse(s.get("SELECT data FROM task_history WHERE task_id=? AND type='permission_wait' ORDER BY id DESC LIMIT 1", id).data).cause, 'capability_ceiling');
  parked(); s.run("UPDATE policies SET capability_ceiling='develop'"); resumePermissionWaits(s, () => false);
  assert.equal(task(id).status, 'queued');
  // push_bot_branch, the step before the bot PR, waits the same way when the source drops below develop.
  noGithubWrites(s);
  const push = () => pushBranchFromWorkspace({ store: s, task: task(id), input: {}, workspace: null, redactor: new Redactor(), guard: async () => {}, log: () => {}, budgetRole: 'dev', args: {}, execution: 'push' });
  await assert.rejects(push(), { code: 'granted_write_lowered', state: 'waiting_permission' });
  assert.equal(s.get('SELECT write FROM task_permission_waits WHERE task_id=?', id).write, 'pull_request');
  parked(); restoreGithubWrites(s); resumePermissionWaits(s, () => false);
  assert.equal(task(id).status, 'queued');
  // A contract revision only checks the delivery: it answers with the refusal's own code and records no wait.
  const revise = create({ request: 'Report first', writes: ['pull_request'] }).id, record = new TaskRecords(s).get(revise);
  const waits = () => s.get("SELECT count(*) n FROM task_history WHERE task_id=? AND type='permission_wait'", revise).n;
  noGithubWrites(s);
  assert.throws(() => commands.api({ id: 'operator', role: 'project_admin', repositories: ['r'] }, 'PATCH', new URL('http://local/api/tasks/' + revise + '/contract'),
    { expected_revision: record.revision, contract: { ...record.contract, endpoint: 'reviewable_pull_request' } }, caller), { code: 'task_external_write_forbidden' });
  assert.deepEqual([waits(), s.get('SELECT count(*) n FROM task_permission_waits WHERE task_id=?', revise).n], [0, 0]);
  restoreGithubWrites(s);
  // A wait row does not resume a task that stopped again for another reason (here: retried and then refused a grant).
  noGithubWrites(s);
  assert.throws(() => assertRequestPullRequest(s, task(id)), { code: 'granted_write_lowered' });
  s.run("UPDATE tasks SET status='waiting_permission',error_code='delivery_not_granted' WHERE id=?", id);
  restoreGithubWrites(s); resumePermissionWaits(s, () => false);
  assert.equal(task(id).status, 'waiting_permission');
  // Never granted: the old refusal, no wait.
  const report = create({ request: 'Report on it' });
  assert.throws(() => assertRequestPullRequest(s, task(report.id)), error => error.code === 'delivery_not_granted' && error.state === 'waiting_permission');
  const comment = create({ request: 'Comment on it', writes: ['github'] });
  s.run("UPDATE policies SET capability_ceiling='read'");
  const refused = await grantedTaskWrite(s, task(comment.id), new Redactor(), async () => {}, 'http://127.0.0.1:1')('github_write', { method: 'POST', path: '/issues/1/comments', body: { body: 'x' } });
  assert.deepEqual([refused.error, refused.cause], ['delivery_not_granted', 'capability_ceiling'], 'a comment is not a delivery: refused, not parked');
  assert.equal(s.get("SELECT count(*) n FROM task_history WHERE task_id IN (?,?) AND type='permission_wait'", report.id, comment.id).n, 0);
  // A task parked in waiting_permission before this rule has no wait row and stays parked, even though it holds the write.
  s.run("UPDATE policies SET capability_ceiling='develop'");
  s.run("INSERT INTO tasks(id,repository_id,kind,status,error_code,summary,input) VALUES('parked','r','task.request','waiting_permission','granted_write_lowered','Parked','{}')");
  s.run("INSERT INTO task_write_grants VALUES('parked','[\"pull_request\"]',1,'now')");
  resumePermissionWaits(s, () => false);
  assert.equal(task('parked').status, 'waiting_permission');
  // A finished task's wait row goes with it.
  noGithubWrites(s);
  assert.throws(() => assertRequestPullRequest(s, task(id)), { code: 'granted_write_lowered' });
  assert.equal(s.get('SELECT count(*) n FROM task_permission_waits WHERE task_id=?', id).n, 1);
  s.run("UPDATE tasks SET status='cancelled' WHERE id=?", id);
  assert.equal(s.get('SELECT count(*) n FROM task_permission_waits WHERE task_id=?', id).n, 0);
});

test('a waiting task whose sources cannot be read keeps waiting without stopping the others from resuming (#1540)', t => {
  const { s, create, task } = grantFixture(t);
  const broken = create({ request: 'Fix it', writes: ['pull_request'] }).id, healthy = create({ request: 'Fix that', writes: ['pull_request'] }).id;
  noGithubWrites(s);
  for (const id of [broken, healthy]) {
    assert.throws(() => assertRequestPullRequest(s, task(id)), { code: 'granted_write_lowered' });
    s.run("UPDATE tasks SET status='waiting_permission',error_code='granted_write_lowered' WHERE id=?", id);
  }
  restoreGithubWrites(s);
  // The broken task's source task is gone from the project: reading its sources fails.
  s.run("UPDATE task_origins SET source_task_id='missing' WHERE task_id=?", broken);
  const logged = t.mock.method(console, 'error', () => {});
  resumePermissionWaits(s, () => false); resumePermissionWaits(s, () => false);
  assert.deepEqual([task(broken).status, task(healthy).status], ['waiting_permission', 'queued']);
  assert.equal(logged.mock.callCount(), 1, 'logged once, not on every tick');
  assert.match(logged.mock.calls[0].arguments[0], new RegExp(`permission wait of task ${broken}: `));
});

// #1540: a saved review whose write the ceiling took away waits; once the ceiling is back it is published on the head it
// reviewed (a moved head is reviewed again instead: git-cache.test.mjs, where the worktree can move in place).
test('a saved review waits for its permission and is published on the head it reviewed once the ceiling is back (#1540)', async t => {
  const reviewed = 'a'.repeat(40), writes = [];
  const pr = { number: 1, state: 'open', draft: false, title: 'Change', body: '', user: { id: 5 }, head: { sha: reviewed, ref: 'feature' }, base: { ref: 'main', sha: reviewed } };
  let lower = true;
  const h = await emptyRepositoryFixture(t, {
    github: (path, send, res, body) => {
      if (path.endsWith('/pulls/1')) { send(pr); return true; }
      if (/\/pulls\/1\/(reviews|comments)$/.test(path) || path.endsWith('/issues/1/comments')) {
        if (res.req.method === 'POST') { writes.push(path); send({ id: writes.length, html_url: 'https://github.invalid/r', user: { id: 999 }, body: body?.body }, 201); } else send([]);
        return true;
      }
      if (path.endsWith('/pulls/1/files')) { send([]); return true; }
    },
    // The ceiling goes below comment after the review was accepted, before it is published.
    evaluate: async (store, task) => { const verdict = await acceptanceFixture(store, task); if (lower) { lower = false; store.run("UPDATE policies SET capability_ceiling='read' WHERE repository_id='101'"); } return verdict; },
  });
  h.setBranch('ready');
  h.store.run("UPDATE policies SET capability_ceiling='comment' WHERE repository_id='101'");
  h.store.run("UPDATE tasks SET kind='task.request',head_sha=?,input=? WHERE id=?", reviewed, JSON.stringify({ generic: true, intent: 'review', target: { type: 'pr', number: 1 }, request: 'Review PR #1' }), h.taskId);
  h.store.run("INSERT OR REPLACE INTO task_write_grants VALUES(?,'[\"review\"]',1,'now')", h.taskId);
  const settle = async () => { let task; for (let i = 0; i < 6; i++) { h.due(); task = await h.run(); if (!['queued', 'result_ready', 'running'].includes(task.status)) break; } return task; };
  let task = await settle();
  assert.deepEqual([task.status, task.error_code, task.phase], ['waiting_permission', 'granted_write_lowered', 'publish'], h.store.all('SELECT type FROM task_history WHERE task_id=?', h.taskId).map(r => r.type).join());
  assert.deepEqual(JSON.parse(h.store.get("SELECT data FROM task_history WHERE task_id=? AND type='permission_wait'", h.taskId).data).target, { number: 1, head_sha: reviewed });
  assert.deepEqual(writes, []);
  // Raising the ceiling again is all it takes: the engine's tick queues the task.
  h.store.run("UPDATE policies SET capability_ceiling='comment' WHERE repository_id='101'");
  task = await h.run();
  assert.deepEqual([task.status, task.head_sha], ['succeeded', reviewed], task.error_code);
  assert.ok(writes.length > 0, 'the saved review is published');
  assert.equal(h.store.get('SELECT count(*) n FROM task_permission_waits WHERE task_id=?', h.taskId).n, 0);
});
