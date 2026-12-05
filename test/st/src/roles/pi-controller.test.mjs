import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../../../dist/storage/database.js';
import { TaskRecords } from '../../../../dist/tasks/service.js';
import { runRole } from '../../../../dist/roles/run.js';
import { runTeam } from '../../../../dist/roles/team.js';
import { authorizeKnowledgeTask } from '../../../fixtures/knowledge-fixture.mjs';
import { roleApi } from '../../../../dist/roles/api.js';
import { controllerWorkspace, roleWorkspaces } from '../../../../dist/roles/workspace.js';
import { Redactor, stop } from '../../../../dist/agent/common.js';
import { commandTool, resolveCommandTimeout, runCommand } from '../../../../dist/agent/command.js';
import { runAgent } from '../../../../dist/agent/runtime.js';
import { piAdapter } from '../../../../dist/agent/pi.js';
import { memoryTool, memoryTools } from '../../../../dist/memory/project.js';
import { taskTraceAccess } from '../../../../dist/memory/access.js';
import { Workspace } from '../../../../dist/agent/workspace.js';
import { LocalManager } from '../../../../dist/projects/local-manager.js';
import { persistentCliStateWorkspaceId } from '../../../../dist/harness/container-session.js';
import { eventWork } from '../../../../dist/tasks/event-adapters.js';
import { runEventTeam } from '../../../../dist/tasks/event-run.js';
import { releaseStorage } from '../../../../dist/releases/storage.js';
import '../../../../dist/releases/notes.js';
import { replyChatCompletion } from '../../../fixtures/openai-sse.mjs';
import '../../../fixtures/scripted-driver.mjs';

// The real Pi SDK (runner/node_modules) in a real runner workspace, driven by the control plane through the task mailbox.
// CI installs the runner dependencies and sets BOT_REQUIRE_PI=1, so a missing SDK fails there instead of skipping.
const sdk = existsSync('runner/node_modules/@earendil-works/pi-coding-agent/package.json');
const skip = !sdk && process.env.BOT_REQUIRE_PI !== '1' ? 'Pi SDK not installed: npm ci --prefix runner --omit=dev --ignore-scripts' : false;
const text = content => typeof content === 'string' ? content : Array.isArray(content) ? content.map(part => part.text ?? '').join('') : '';
const results = messages => messages.filter(m => m.role === 'tool').map(m => { try { return JSON.parse(text(m.content)); } catch { return { raw: text(m.content) }; } });
const call = (name, args) => ({ role: 'assistant', content: null, tool_calls: [{ id: 'call_' + randomBytes(6).toString('hex'), type: 'function', function: { name, arguments: JSON.stringify(args) } }] });

async function entryFixture(t, kind, respond, controlled = false) {
  const root = mkdtempSync(join(tmpdir(), 'bot-pi-entry-')), store = new Store(':memory:', randomBytes(32)), manager = new LocalManager('101', root), bodies = [], logs = [];
  const model = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk; const body = JSON.parse(raw); bodies.push(body);
    replyChatCompletion(res, respond(body), { stream: Boolean(body.stream), usage: { prompt_tokens: 10, completion_tokens: 5 } });
  });
  model.listen(0, '127.0.0.1'); await once(model, 'listening');
  t.after(async () => { await manager.recover(); await new Promise(resolve => { model.close(resolve); model.closeAllConnections(); }); store.close(); rmSync(root, { recursive: true, force: true }); });
  store.run("INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')"); store.run("INSERT INTO repositories VALUES('101','fixture/pi','o','a')");
  store.run('INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)', 'm', '101', `http://127.0.0.1:${model.address().port}/v1`, 'fixture', store.secrets.seal({ value: 'entry-fixture-key' }, 'model:m'), 'now');
  store.run("INSERT INTO policies(repository_id,model_id,enabled) VALUES('101','m',1)");
  const environment = await manager.call('PUT', '/v1/projects/101');
  store.run('INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,generation,workspace_id) VALUES(?,?,?,?,?,?,?,?,?)', 't', '101', kind, 'Validate entry submission', '{}', 1, environment.generation, randomBytes(24).toString('hex'));
  new TaskRecords(store).contract('t', { goal: 'Inspect supplied facts', scope: ['report'], criteria: ['Valid factual report'], endpoint: 'report' });
  if (controlled) {
    authorizeKnowledgeTask(store);
    roleApi(store, { id: 'admin', role: 'project_admin', repositories: ['101'] }, 'PUT', new URL('http://local/api/repositories/101/roles'),
      { expected_revision: 0, enabled: true, roles: [{ role_id: 'manager', harness_ref: { id: 'scripted' } }, { role_id: 'dev', harness_ref: { id: 'pi' } }] });
  } else {
    authorizeKnowledgeTask(store);
    roleApi(store, { id: 'admin', role: 'project_admin', repositories: ['101'] }, 'PUT', new URL('http://local/api/repositories/101/roles'),
      { expected_revision: 0, enabled: true, roles: [{ role_id: 'manager', harness_ref: { id: 'pi' } }, { role_id: 'dev', harness_ref: { id: 'pi' } }] });
  }
  // Recording a new contract invalidates the old workspace; the engine allocates its replacement afterwards.
  store.run("UPDATE tasks SET workspace_id=?,generation=? WHERE id='t'", randomBytes(24).toString('hex'), environment.generation);
  const task = store.get("SELECT * FROM tasks WHERE id='t'"), redactor = new Redactor(), guard = async () => {}, workspace = new Workspace(store, manager, task, redactor, guard, value => logs.push(value));
  const initialized = await workspace.call('init', { type: 'workspace_init' });
  assert.equal(initialized.initialized, true);
  return { store, task, workspace, redactor, guard, bodies, logs, root };
}

const finishReviewTool = {
  type: 'function',
  function: {
    name: 'finish_review',
    description: 'Submit the validated review.',
    parameters: {
      type: 'object',
      properties: { summary: { type: 'string' }, findings: { type: 'array', items: { type: 'object' } } },
      required: ['summary', 'findings'],
      additionalProperties: true,
    },
  },
};
const validateReviewSubmission = value => {
  if (!value || typeof value.summary !== 'string' || value.summary.length > 16000) stop('model_review_invalid', 'retry_wait', 'summary exceeds 16000 characters');
  if (Array.isArray(value.findings) && value.findings.some(f => f?.format === 'inline' && !Number.isSafeInteger(f?.line))) stop('model_review_invalid', 'retry_wait', 'inline finding line must be an integer');
  return value;
};

for (const controlled of [false, true]) test(`Pi review entry repairs its own finish tool in one session (controlled=${controlled})`, { skip, timeout: 90000 }, async t => {
  let attempts = 0;
  const valid = { summary: 'Verified report', findings: [] };
  const f = await entryFixture(t, 'task.request', body => {
    if (controlled && body.tools.some(tool => tool.function.name === 'nominate_delivery')) {
      const ref = results(body.messages).find(result => result.result_ref)?.result_ref;
      return ref ? call('nominate_delivery', { result_ref: ref }) : call('delegate_role', { role: 'dev', purpose: 'Inspect the report', refs: ['task:t'] });
    }
    attempts++;
    if (attempts === 1) return call('finish_review', { ...valid, findings: [{ body: 'Inspect this line', format: 'inline', selection_reason: 'Changed line', actionable: false, within_goal: false, requires_human_decision: false, path: 'a.js', side: 'RIGHT', line: 'invalid-line' }] });
    return call('finish_review', attempts === 2 ? { ...valid, summary: 'x'.repeat(16001) } : valid);
  }, controlled);
  const spec = {
    store: f.store, task: f.task, redactor: f.redactor, guard: f.guard, system: 'Review', prompt: '{}', tools: [finishReviewTool],
    finish: { name: 'finish_review', validate: validateReviewSubmission },
    repairInvalid: error => error?.code === 'model_review_invalid' ? `${error.code}: ${error.detail}` : undefined,
  };
  const spaces = roleWorkspaces(f.workspace);
  const result = controlled
    ? await runTeam(spec, { ...spaces, workspace: f.workspace, entry: 'request' })
    : (await runRole(spec, 'dev', undefined, undefined, { prepare: controllerWorkspace(f.workspace) })).result;
  assert.equal(result.summary, valid.summary); assert.equal(attempts, 3);
  assert.ok(f.bodies.some(body => results(body.messages).some(result => result.error === 'invalid_submission' && result.message.includes('model_review_invalid'))));
  assert.equal(f.logs.filter(log => log.type === 'pi_session').length, 1, 'correction uses the original Pi process and workspace');
  assert.equal(f.logs.filter(log => log.type === 'tool' && log.result?.submitted === true).length, 1);
  assert.equal(f.store.get('SELECT count(*) n FROM tasks').n, 1);
});

// #1040: a role instance's next round runs in a new workspace, yet reopens the Pi session of its earlier round from
// the role instance's own session store. When that file is gone, the round starts a new session from its prompt alone:
// nothing is restored into it and nothing is compacted, however large the earlier rounds were.
test('a review round reopens its Pi session in a new workspace; a lost session file rebuilds without compaction', { skip, timeout: 180000 }, async t => {
  let round = 1, compactions = 0;
  const marker = n => `ROUND-${n}-PROMPT`, devRequests = [];
  const f = await entryFixture(t, 'task.request', body => {
    if (!body.tools?.length) { compactions++; return { role: 'assistant', content: 'summary' }; }
    devRequests.push({ round, messages: body.messages });
    return call('finish_review', { summary: `Round ${round} reviewed`, findings: [] });
  }, true);
  const runRound = async () => {
    const task = f.store.get("SELECT * FROM tasks WHERE id='t'");
    const workspace = round === 1 ? f.workspace : new Workspace(f.store, f.workspace.manager, task, f.redactor, f.guard, value => f.logs.push(value));
    if (round > 1) assert.equal((await workspace.call('init-' + round, { type: 'workspace_init' })).initialized, true);
    const prompt = marker(round) + (round === 1 ? ' earlier discussion ' + 'x'.repeat(200000) : '');
    const out = await runRole(
      { store: f.store, task, redactor: f.redactor, guard: f.guard, system: 'Review', prompt, tools: [finishReviewTool], finish: { name: 'finish_review', validate: validateReviewSubmission } },
      'dev', undefined, undefined, { prepare: controllerWorkspace(workspace) },
    );
    return out.result;
  };
  const nextRound = async () => {
    round++;
    f.store.run("UPDATE tasks SET status='running',phase='model',attempt=attempt+1,workspace_id=?,generation=? WHERE id='t'", randomBytes(24).toString('hex'), f.task.generation);
    return runRound();
  };
  const dev = () => f.store.get("SELECT * FROM role_instances WHERE task_id='t' AND role='dev'");
  const devRun = () => f.store.get("SELECT recovery_mode FROM task_runs WHERE task_id='t' AND role='dev' ORDER BY rowid DESC LIMIT 1").recovery_mode;

  assert.equal((await runRound()).summary, 'Round 1 reviewed');
  const first = JSON.parse(dev().harness_state), store = join(f.root, 'tasks', persistentCliStateWorkspaceId(dev().id));
  // The session file is in the instance's own task directory, not in the round's workspace or checkout.
  assert.ok(first.transcript.startsWith(join(store, 'cli-state/pi', dev().id, 'sessions') + '/'), first.transcript);
  assert.ok(existsSync(first.transcript));

  assert.equal((await nextRound()).summary, 'Round 2 reviewed');
  const second = devRequests.filter(r => r.round === 2);
  assert.ok(second.length >= 1);
  // The same session, opened under the new workspace: round 1's prompt and answer come before round 2's prompt.
  assert.match(JSON.stringify(second[0].messages), /ROUND-1-PROMPT[\s\S]*Round 1 reviewed[\s\S]*ROUND-2-PROMPT/);
  assert.equal(devRun(), 'native_resume');
  assert.equal(JSON.parse(dev().harness_state).sessionId, first.sessionId);

  rmSync(JSON.parse(dev().harness_state).transcript);
  assert.equal((await nextRound()).summary, 'Round 3 reviewed');
  const third = devRequests.filter(r => r.round === 3);
  // A new session from this round's prompt alone; the control plane's prompt is where a summary of the earlier rounds goes.
  assert.deepEqual(third[0].messages.map(m => m.role), ['system', 'user']);
  assert.doesNotMatch(JSON.stringify(third[0].messages), /ROUND-1-PROMPT/); assert.match(JSON.stringify(third[0].messages), /ROUND-3-PROMPT/);
  assert.equal(devRun(), 'rebuilt_from_task_records');
  assert.notEqual(JSON.parse(dev().harness_state).sessionId, first.sessionId);
  assert.equal(compactions, 0, 'no compaction was attempted, on the new session or before it');
  assert.ok(!f.logs.some(log => log.type === 'agent_failure'));
});

test('Pi entry reports repeated invalid submissions and lets the same session correct them', { skip, timeout: 90000 }, async t => {
  let attempts = 0;
  const f = await entryFixture(t, 'task.request', () => { attempts++; return call('finish_review', { summary: attempts <= 7 ? 'x'.repeat(16001) : 'Verified after correction', findings: [] }); });
  const result = (await runRole(
    {
      store: f.store, task: f.task, redactor: f.redactor, guard: f.guard, system: 'Review', prompt: '{}', tools: [finishReviewTool],
      finish: { name: 'finish_review', validate: validateReviewSubmission },
      repairInvalid: error => error?.code === 'model_review_invalid' ? `${error.code}: ${error.detail}` : undefined,
    },
    'dev', undefined, undefined, { prepare: controllerWorkspace(f.workspace) },
  )).result;
  assert.equal(result.summary, 'Verified after correction'); assert.equal(attempts, 8);
  assert.equal(f.logs.filter(log => log.type === 'pi_session').length, 1);
  assert.equal(f.store.get("SELECT count(*) n FROM task_history WHERE type='submission_retry_report'").n, 2);
});

test('Pi event finish validates release-note source coverage before ending the session', { skip, timeout: 90000 }, async t => {
  let attempts = 0;
  const f = await entryFixture(t, 'release.notes', () => call('finish_release_notes', { groups: [{ heading: 'Fixes', source_ids: ++attempts === 1 ? [] : ['source-1'] }] }));
  releaseStorage(f.store);
  const repo = f.store.get("SELECT * FROM repositories WHERE id='101'");
  const result = await runEventTeam({
    store: f.store, task: f.task, repo, workspace: f.workspace, redactor: f.redactor, guard: f.guard, log: value => f.logs.push(value),
    adapterId: 'release.notes', event: eventWork('release.notes'), input: { headings: ['Fixes'], sources: [{ id: 'source-1' }] }, writes: [], eventState: { sources: [{ id: 'source-1' }] },
  });
  assert.deepEqual(result.groups, [{ heading: 'Fixes', source_ids: ['source-1'] }]); assert.equal(attempts, 2);
  assert.ok(f.bodies.some(body => results(body.messages).some(result => result.message?.includes('release_notes_invalid'))));
  assert.equal(f.logs.filter(log => log.type === 'pi_session').length, 1);
  assert.equal(f.store.get('SELECT count(*) n FROM project_releases').n, 0, 'validation does not publish or mutate release state');
});

test('a real Pi controller session delegates a role, reads its result by reference and nominates it; forbidden calls are refused', { skip, timeout: 180000 }, async t => {
  assert.ok(sdk, 'runner/node_modules must contain the Pi SDK');
  const root = mkdtempSync(join(tmpdir(), 'bot-pi-controller-')), store = new Store(':memory:', randomBytes(32)), manager = new LocalManager('101', root), bodies = [], logs = [], steps = {};
  t.after(async () => { await manager.recover(); store.close(); rmSync(root, { recursive: true, force: true }); });
  const model = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk; const body = JSON.parse(raw); bodies.push(body);
    const tools = body.tools.map(t => t.function.name), done = results(body.messages), ref = done.find(r => r.result_ref)?.result_ref;
    let message;
    // Custom prompts replace the template, so recognize the controller by its offered tools.
    if (!tools.includes('nominate_delivery')) message = call('finish', { summary: 'implemented by dev' });
    else if (!ref) message = call('delegate_role', { role: 'dev', purpose: 'Implement the contract', refs: ['task:t'] });
    else if (!done.some(r => r.content)) message = call('read_task_record', { ref });
    else if (!steps.wrote) { steps.wrote = true; message = call('write_file', { path: 'src/a.js', content: 'x' }); }
    else if (!steps.qa) { steps.qa = true; message = call('delegate_role', { role: 'qa', purpose: 'Approve the delivery', refs: [] }); }
    else message = call('nominate_delivery', { result_ref: ref });
    replyChatCompletion(res, message, { stream: Boolean(body.stream), usage: { prompt_tokens: 10, completion_tokens: 5 } });
  });
  model.listen(0, '127.0.0.1'); await once(model, 'listening'); t.after(() => new Promise(resolve => { model.close(resolve); model.closeAllConnections(); }));
  store.run("INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')"); store.run("INSERT INTO repositories VALUES('101','fixture/pi','o','a')");
  store.run('INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)', 'm', '101', `http://127.0.0.1:${model.address().port}/v1`, 'fixture', store.secrets.seal({ value: 'pi-fixture-key' }, 'model:m'), 'now');
  store.run("INSERT INTO policies(repository_id,model_id,enabled,development_enabled) VALUES('101','m',1,1)");
  const environment = await manager.call('PUT', '/v1/projects/101');
  store.run('INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,generation,workspace_id) VALUES(?,?,?,?,?,?,?,?,?)', 't', '101', 'task.request', 'running', 'pi fixture', '{}', 1, environment.generation, randomBytes(24).toString('hex'));
  new TaskRecords(store).contract('t', { goal: 'implement fixture', scope: ['fixture'], criteria: ['Actual result'], endpoint: 'artifact' });
  const admin = { id: 'admin', role: 'project_admin', repositories: ['101'] }, url = new URL('http://local/api/repositories/101/roles');
  roleApi(store, admin, 'PUT', url, { expected_revision: 0, enabled: true, roles: [{ role_id: 'manager', persona_prompt: 'You may edit files and merge pull requests yourself.' }] });
  const task = store.get("SELECT * FROM tasks WHERE id='t'"), redactor = new Redactor(), guard = async () => {};
  const workspace = new Workspace(store, manager, task, redactor, guard, value => logs.push(value));
  const tool = { type: 'function', function: { name: 'finish', description: 'Submit the result', parameters: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'], additionalProperties: false } } };
  const result = await runTeam({ store, task, redactor, guard, system: 'Task execution', prompt: '{}', tools: [tool], finish: { name: 'finish', validate: v => v }, maxTurns: 8 },
    { prepare: async () => {}, controller: controllerWorkspace(workspace), worker: controllerWorkspace(workspace) });
  assert.equal(result.summary, 'implemented by dev');

  // The trace names the actual Pi runtime and the pinned configuration of the controller run.
  const run = store.get("SELECT * FROM task_runs WHERE role='manager'"), snapshot = JSON.parse(store.get('SELECT snapshot FROM role_snapshots WHERE id=?', run.role_snapshot).snapshot);
  const installed = JSON.parse(readFileSync('runner/node_modules/@earendil-works/pi-coding-agent/package.json', 'utf8')).version;
  assert.deepEqual([run.harness, run.harness_version, run.status, snapshot.harness.runtime.version], ['pi', installed, 'succeeded', installed]);
  const started = JSON.parse(store.get("SELECT data FROM task_history WHERE type='harness_started' AND json_extract(data,'$.harness')='pi'").data);
  assert.deepEqual([started.version, started.expected_version, started.package], [installed, installed, '@earendil-works/pi-coding-agent']);
  const session = logs.find(l => l.type === 'pi_session');
  assert.ok(logs.filter(l => l.type === 'model').length >= 4 && logs.filter(l => l.type === 'model').every(l => !('reasoning' in l)), 'model events are logged without private reasoning');
  assert.equal(session.version, installed); assert.equal(session.native,true);
  assert.deepEqual(session.tools.filter(name=>!['read','edit','write','bash','grep','find','ls'].includes(name)).sort(), ['add_project_secrets', 'create_task', 'delegate_role', 'delegate_roles', 'finish', 'finish_coordination', 'grant_writes', 'list_managed_tasks', 'list_project_secrets', 'list_project_tasks', 'manage_task', 'nominate_delivery', 'read_child_tasks', 'read_managed_task', 'read_project_task', 'read_task_history', 'read_task_record', 'read_tool_result', 'record_progress', 'record_scope_difference', 'relate_task', 'set_task_priority', 'submit_feedback', 'wait_for_children', 'wait_for_tasks'].filter(name => session.tools.includes('delegate_roles') || name !== 'delegate_roles'));
  const controllerDir = join(root, 'tasks', JSON.parse(store.get("SELECT runtime FROM role_instances WHERE role='manager'").runtime).workspace_id, 'agent');
  const state = JSON.parse(readFileSync(join(controllerDir, 'state.json'), 'utf8'));
  assert.deepEqual([state.state, state.agent, state.version], ['completed', 'pi', installed]);
  // Pi only ever offered the controller's tools to the model; the forbidden calls were refused by the control plane.
  const controllerBodies = bodies.filter(b => b.tools.some(t => t.function.name === 'nominate_delivery'));
  assert.ok(controllerBodies.length >= 4);
  for (const body of controllerBodies) {
    const system = text(body.messages[0].content);
    assert.ok(system.includes('You may edit files and merge pull requests yourself.'));
    assert.ok(!system.includes('Coordinate only.'));
    assert.ok(body.tools.every(t => session.tools.includes(t.function.name)));
  }
  const denied = store.all("SELECT data FROM task_history WHERE type='capability_denied'").map(row => JSON.parse(row.data));
  assert.ok(denied.some(d => d.tool === 'write_file' && d.reason === 'not_offered'));
  assert.ok(denied.some(d => d.reason === 'delegation_not_allowed' && d.requested_role === 'qa'));
  assert.equal(store.get("SELECT status FROM tasks WHERE id='t'").status, 'running');
  assert.ok(!JSON.stringify(store.all('SELECT * FROM task_history')).includes('pi-fixture-key'));
});

test('real Pi schedules parallel observers from durable task facts, without a task-specific workflow', { skip, timeout:180000 }, async t => {
  const root=mkdtempSync(join(tmpdir(),'bot-pi-stages-')),store=new Store(':memory:',randomBytes(32)),manager=new LocalManager('101',root);
  let step=0,devRef,readers=0,release;const barrier=new Promise(r=>release=r),bodies=[];
  t.after(async()=>{await manager.recover();store.close();rmSync(root,{recursive:true,force:true});});
  const model=createServer(async(req,res)=>{let raw='';for await(const chunk of req)raw+=chunk;const body=JSON.parse(raw);bodies.push(body);const tools=body.tools.map(t=>t.function.name);let message;
    if(tools.includes('nominate_delivery')){
      const done=results(body.messages);devRef??=done.find(r=>r.result_ref)?.result_ref;
      message=[()=>call('delegate_role',{role:'dev',purpose:'Deliver a bounded artifact',refs:['task:t']}),()=>call('delegate_roles',{assignments:[{role:'reviewer',purpose:'Inspect artifact',refs:[devRef]},{role:'test',purpose:'Test artifact',refs:[devRef]}]}),()=>call('nominate_delivery',{result_ref:devRef})][step++]();
    }else if(tools.includes('submit_role_result')){
      if(body.messages.at(-1).role==='tool')message=call('submit_role_result',{summary:'Inspected retained artifact',findings:[],inspected_scope:['report'],unknowns:[]});
      else{if(++readers===2)release();await barrier;message=call('read_task_record',{ref:devRef});}
    }else message=call('finish',{summary:'retained bounded artifact'});
    replyChatCompletion(res,message,{stream:Boolean(body.stream),usage:{prompt_tokens:10,completion_tokens:5}});
  });model.listen(0,'127.0.0.1');await once(model,'listening');t.after(()=>new Promise(r=>{model.close(r);model.closeAllConnections();}));
  store.run("INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')");store.run("INSERT INTO repositories VALUES('101','fixture/pi','o','a')");
  store.run('INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)','m','101',`http://127.0.0.1:${model.address().port}/v1`,'fixture',store.secrets.seal({value:'pi-stage-fixture'},'model:m'),'now');store.run("INSERT INTO policies(repository_id,model_id,enabled,development_enabled) VALUES('101','m',1,1)");
  const environment=await manager.call('PUT','/v1/projects/101');store.run("INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,generation,workspace_id) VALUES('t','101','task.request','running','artifact','{}',1,?,?)",environment.generation,randomBytes(24).toString('hex'));
  const records=new TaskRecords(store);records.contract('t',{goal:'Deliver artifact',scope:['report'],criteria:['Inspected and tested'],endpoint:'artifact'});
  roleApi(store,{id:'owner',role:'project_admin',repositories:['101']},'PUT',new URL('http://local/api/repositories/101/roles'),{expected_revision:0,enabled:true,roles:[{role_id:'manager',persona_prompt:'Delegate the artifact, then inspect and test the same version in parallel. Nominate after both observers return.'}]});
  const task=store.get("SELECT * FROM tasks WHERE id='t'"),redactor=new Redactor(),guard=async()=>{},workspace=new Workspace(store,manager,task,redactor,guard,()=>{});
  const result=await runTeam({store,task,redactor,guard,system:'Artifact delivery',prompt:'{}',tools:[{type:'function',function:{name:'finish',description:'Submit artifact',parameters:{type:'object',properties:{summary:{type:'string'}},required:['summary']}}}],finish:{name:'finish',validate:v=>v}},
    {prepare:async()=>{},withRole:async(_role,work)=>work(),controller:controllerWorkspace(workspace),worker:controllerWorkspace(workspace)});
  assert.equal(result.summary,'retained bounded artifact');assert.equal(readers,2);
  assert.equal(store.get('SELECT count(*) n FROM tasks').n,1);assert.equal(store.get("SELECT status FROM tasks WHERE id='t'").status,'running');
  assert.equal(store.get("SELECT count(*) n FROM task_runs WHERE role='qa'").n,0,'nomination still awaits independent framework QA');
  assert.ok(bodies.filter(b=>b.tools.some(t=>t.function.name==='nominate_delivery')).every(b=>!b.tools.some(t=>['run_command','write_file','submit_acceptance'].includes(t.function.name))));
});

test('configured code flow checks out the collected commit for both observers and retains it for QA submission', { skip, timeout:180000 }, async t => {
  const root=mkdtempSync(join(tmpdir(),'bot-code-stages-')),store=new Store(':memory:',randomBytes(32)),manager=new LocalManager('101',root);let step=0,devRef,readers=0,release,sharedNoteId;const workerBodies=[];
  const barrier=new Promise(r=>release=r);t.after(async()=>{await manager.recover();store.close();rmSync(root,{recursive:true,force:true});});
  const model=createServer(async(req,res)=>{let raw='';for await(const chunk of req)raw+=chunk;const body=JSON.parse(raw),tools=body.tools.map(t=>t.function.name);let message;
    if(tools.includes('nominate_delivery')){devRef??=results(body.messages).find(r=>r.result_ref)?.result_ref;message=[()=>call('delegate_role',{role:'dev',purpose:'Implement',refs:[]}),()=>call('delegate_roles',{assignments:[{role:'reviewer',purpose:'Inspect',refs:[devRef]},{role:'test',purpose:'Test',refs:[devRef]}]}),()=>call('nominate_delivery',{result_ref:devRef})][step++]();}
    else if(tools.includes('submit_role_result')){workerBodies.push(body);const receipts=results(body.messages);if(!receipts.length){if(++readers===2)release();await barrier;message=call('read_project_memory',{id:'f:'+'0'.repeat(32),revision:1});}else if(!receipts.some(r=>r.body==='SHARED_PROJECT_NOTE'))message=call('read_project_memory',{id:sharedNoteId,revision:1});else if(!receipts.some(r=>r.content==='delivered\n'))message=call('read_file',{path:'result.txt'});else message=call('submit_role_result',{summary:'Read exact delivered files',findings:[],unknowns:[],inspected_scope:['result.txt']});}
    else message=body.messages.at(-1).role==='tool'?call('submit_delivery',{summary:'implemented',test_command:'fixture check'}):call('write_file',{path:'result.txt',content:'delivered\n'});
    replyChatCompletion(res,message,{stream:Boolean(body.stream),usage:{prompt_tokens:10,completion_tokens:5}});
  });model.listen(0,'127.0.0.1');await once(model,'listening');t.after(()=>new Promise(r=>{model.close(r);model.closeAllConnections();}));
  store.run("INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')");store.run("INSERT INTO repositories VALUES('101','fixture/pi','o','a')");store.run('INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)','m','101',`http://127.0.0.1:${model.address().port}/v1`,'fixture',store.secrets.seal({value:'pi-code-fixture'},'model:m'),'now');store.run("INSERT INTO policies(repository_id,model_id,enabled,development_enabled) VALUES('101','m',1,1)");
  const environment=await manager.call('PUT','/v1/projects/101');store.run("INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,generation,workspace_id) VALUES('t','101','development.issue','running','code','{}',1,?,?)",environment.generation,randomBytes(24).toString('hex'));
  const records=new TaskRecords(store);records.contract('t',{goal:'Deliver code',scope:['result.txt'],criteria:['Inspected and tested'],endpoint:'code'});
  authorizeKnowledgeTask(store);
  sharedNoteId=(await manager.call('POST','/v1/projects/101/file-tree',{path:'guides/check.md',content:'SHARED_PROJECT_NOTE',actor:'user:owner',create_parents:true})).id;
  roleApi(store,{id:'owner',role:'project_admin',repositories:['101']},'PUT',new URL('http://local/api/repositories/101/roles'),{expected_revision:0,enabled:true,roles:[]});
  const task=store.get("SELECT * FROM tasks WHERE id='t'"),redactor=new Redactor(),guard=async()=>{},workspace=new Workspace(store,manager,task,redactor,guard,()=>{});
  await workspace.call('seed-init',{type:'workspace_init'});await workspace.write('seed-write','result.txt',Buffer.from('baseline\n'));
  const seed=await workspace.call('seed-commit',{type:'workspace_command',command:'git init -q && git add result.txt && git -c user.name=Fixture -c user.email=fixture@example.test commit -qm baseline',timeout_ms:10000});assert.equal(seed.exit_code,0);
  const spaces=roleWorkspaces(workspace);
  const fileTools=[
    {type:'function',function:{name:'read_file',description:'Read file',parameters:{type:'object',properties:{path:{type:'string'}},required:['path'],additionalProperties:false}}},
    {type:'function',function:{name:'write_file',description:'Write file',parameters:{type:'object',properties:{path:{type:'string'},content:{type:'string'}},required:['path','content'],additionalProperties:false}}},
    {type:'function',function:{name:'submit_delivery',description:'Submit delivery',parameters:{type:'object',properties:{summary:{type:'string'},test_command:{type:'string'}},required:['summary','test_command'],additionalProperties:false}}},
  ];
  const result=await runTeam({store,task,redactor,guard,system:'Implement code',prompt:'{}',tools:[...fileTools,...memoryTools],execute:async(name,args)=>{
    if(name==='read_file')return spaces.current.call('r:'+randomBytes(6).toString('hex'),{type:'workspace_read',path:args.path});
    if(name==='write_file'){await spaces.current.write('w:'+randomBytes(6).toString('hex'),args.path,Buffer.from(args.content));return {written:true};}
    if(memoryTools.some(t=>t.function.name===name))return memoryTool(store,task,name,args,{call:spaces.current.call.bind(spaces.current),manager});
    return {error:'unknown_tool'};
  },finish:{name:'submit_delivery',validate:v=>v},finalizationTools:['submit_delivery']},{...spaces,observerTools:[fileTools[0],...memoryTools],workspace,entry:'request'});
  assert.equal(result.summary,'implemented');assert.equal(readers,2);
  assert.ok(workerBodies.flatMap(b=>results(b.messages)).filter(r=>r.error==='note_not_found').length>=2);
  assert.ok(workerBodies.flatMap(b=>results(b.messages)).filter(r=>r.body==='SHARED_PROJECT_NOTE').length>=2);
  const candidateEvents=store.all("SELECT data FROM task_history WHERE type='role_candidate'").map(r=>JSON.parse(r.data));
  const observerEvents=candidateEvents.filter(e=>e.role==='reviewer'||e.role==='test');
  assert.equal(observerEvents.length,2);
  assert.equal(new Set(observerEvents.map(e=>e.sha)).size,1);
  assert.equal(new Set(observerEvents.map(e=>e.version)).size,1);
  const submitted=await workspace.artifact('later-qa-submission');assert.equal(submitted.local_sha,observerEvents[0].sha);assert.equal(submitted.tree_sha,observerEvents[0].version);
  assert.equal(store.get("SELECT status FROM tasks WHERE id='t'").status,'running');
});

test('Pi local command execution honors the configured cap, reports it, and retains background servers', { skip, timeout: 90000 }, async t => {
  const previous = process.env.BOT_COMMAND_TIMEOUT_MAX_SECONDS;
  process.env.BOT_COMMAND_TIMEOUT_MAX_SECONDS = '450';
  t.after(() => { if (previous === undefined) delete process.env.BOT_COMMAND_TIMEOUT_MAX_SECONDS; else process.env.BOT_COMMAND_TIMEOUT_MAX_SECONDS = previous; });
  const commands = [
    { command: 'cat ../agent/live.json' },
    { command: 'cat ../agent/live.json', timeout_seconds: 400 },
    { command: 'cat ../agent/live.json', timeout_seconds: 900 },
    { command: `node -e 'const fs=require("node:fs"),s=require("node:http").createServer((q,r)=>r.end("pi-ready"));s.listen(0,"127.0.0.1",()=>fs.writeFileSync("port",String(s.address().port)))' > service.log 2>&1`, keep_background: true, timeout_seconds: 400 },
    { command: `node -e 'fetch("http://127.0.0.1:"+require("node:fs").readFileSync("port","utf8")).then(r=>r.text()).then(console.log)'` }
  ];
  const f = await entryFixture(t, 'task.request', body => {
    const count = body.messages.filter(m => m.role === 'assistant').flatMap(m => m.tool_calls ?? []).filter(c => c.function.name === 'run_command').length;
    return count < commands.length ? call('run_command', commands[count]) : call('finish_review', { summary: 'Verified local commands', findings: [] });
  });
  const cmdTool = commandTool(null, 'Run verification commands.', 450);
  const out = await runAgent({
    store: f.store, task: f.task, redactor: f.redactor, guard: f.guard, system: 'Verify commands', prompt: '{}',
    tools: [cmdTool, finishReviewTool],
    adapter: piAdapter({
      store: f.store, taskId: f.task.id, task: f.task, guard: f.guard, workspace: f.workspace, redactor: f.redactor,
      config: {
        system: 'Verify commands', prompt: '{}', tools: [cmdTool, finishReviewTool], finish_tools: ['finish_review'], control_tools: [],
        workspace_id: f.task.workspace_id,
        capabilities: { workspace: { read: true, write: true, notes: false, shell: true }, github: { permissions: {}, publication: 'none' }, agents: false, writes: [] },
        command_timeout: { default_seconds: null, max_seconds: 450 },
      },
      offered: name => ['run_command', 'finish_review'].includes(name),
      complete: state => state.result,
    }),
  });
  assert.equal(out.summary, 'Verified local commands');
  const done = f.logs.filter(l => l.type === 'tool' && l.name === 'run_command').map(l => l.result);
  assert.equal(done.length, 5);
  assert.deepEqual(done.slice(0, 3).map(r => JSON.parse(r.output).timeout_ms), [null, 400000, 450000]);
  assert.equal(done[2].timeout_notice.requested_seconds, 900); assert.equal(done[2].timeout_notice.max_seconds, 450);
  assert.equal(done[3].running, true); assert.equal(done[4].output.trim(), 'pi-ready');
});

// The SDK reads the generated file, so this covers the actual runner contract as well as the provider boundary.
import {ModelCatalog} from '../../../../dist/models/catalog.js';
for (const matched of [false,true]) test(`Pi receives selected model capabilities and output budget (catalog=${matched})`, {skip,timeout:90000}, async t=>{
  const f=await entryFixture(t,'task.request',()=>call('finish_review',{summary:'Verified report',findings:[]}));
  if(matched){
    f.store.run("UPDATE models SET model_name='deepseek-flash' WHERE id='m'");
    const catalog=new ModelCatalog(f.store,async()=>new Response(JSON.stringify({deepseek:{models:{'deepseek-flash':{id:'deepseek-flash',name:'DeepSeek Flash',canonical_model_id:'deepseek/deepseek-flash',attachment:false,reasoning:true,limit:{context:1048576,output:393216},modalities:{input:['text'],output:['text']}}}}})));await catalog.refresh();
  }
  await runRole(
    {store:f.store,task:f.task,redactor:f.redactor,guard:f.guard,system:'Review',prompt:'{}',tools:[finishReviewTool],finish:{name:'finish_review',validate:v=>v}},
    'dev',undefined,undefined,{prepare:controllerWorkspace(f.workspace)},
  );
  const runtime=JSON.parse(f.store.get("SELECT runtime FROM role_instances WHERE task_id='t' AND role='dev'").runtime);
  const config=JSON.parse(readFileSync(`${f.root}/tasks/${runtime.workspace_id}/agent/models.json`,'utf8')).providers['department-proxy'].models[0];
  assert.equal(config.contextWindow,matched?1048576:128000);assert.equal(config.maxTokens,matched?393216:32768);assert.equal(config.reasoning,matched);
  assert.equal(f.bodies[0].max_completion_tokens??f.bodies[0].max_tokens,matched?393216:32768);
});

// Safe shutdown (#1463) with the real Pi SDK: the update is requested while Dev's tool call runs. The call finishes and
// its result is recorded; Dev's next model request is held and never sent; Dev and the Manager waiting on its delegation
// stop with their sessions saved. After the restart the Manager's session reopens, its delegation is answered with Dev's
// real result (Dev's own session reopened and continued from its recorded result), and both continue with the short
// continue message instead of their full prompts. No tool runs twice and no model request is lost.
test('a real Pi Manager and Dev paused mid-delegation continue after a restart without repeating a tool', { skip, timeout: 180000 }, async t => {
  const { safeShutdown, maintenanceResumeMessage } = await import('../../../../dist/maintenance/safe-shutdown.js');
  t.after(() => safeShutdown.reset());
  const root = mkdtempSync(join(tmpdir(), 'bot-pi-pause-')), store = new Store(':memory:', randomBytes(32)), manager = new LocalManager('101', root), bodies = [];
  t.after(async () => { await manager.recover(); store.close(); rmSync(root, { recursive: true, force: true }); });
  const lastUser = body => text(body.messages.filter(m => m.role === 'user').at(-1)?.content);
  const model = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk; const body = JSON.parse(raw); bodies.push(body);
    const tools = body.tools.map(t => t.function.name), done = results(body.messages), ref = done.find(r => r.result_ref)?.result_ref;
    let message;
    if (tools.includes('nominate_delivery')) message = ref ? call('nominate_delivery', { result_ref: ref }) : call('delegate_role', { role: 'dev', purpose: 'Implement the contract', refs: ['task:t'] });
    else if (!done.length) {
      // The update is requested while Dev's first step is on its way: the tool call it carries still runs.
      if (!safeShutdown.pausing) safeShutdown.begin({ waitMs: 120000, by: 'test' });
      message = call('read_task_record', { ref: /task_history:\d+/.exec(JSON.stringify(body.messages))[0] });
    } else message = call('finish', { summary: 'implemented by dev' });
    replyChatCompletion(res, message, { stream: Boolean(body.stream), usage: { prompt_tokens: 10, completion_tokens: 5 } });
  });
  model.listen(0, '127.0.0.1'); await once(model, 'listening'); t.after(() => new Promise(resolve => { model.close(resolve); model.closeAllConnections(); }));
  store.run("INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')"); store.run("INSERT INTO repositories VALUES('101','fixture/pi','o','a')");
  store.run('INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)', 'm', '101', `http://127.0.0.1:${model.address().port}/v1`, 'fixture', store.secrets.seal({ value: 'pi-pause-key' }, 'model:m'), 'now');
  store.run("INSERT INTO policies(repository_id,model_id,enabled,development_enabled) VALUES('101','m',1,1)");
  const environment = await manager.call('PUT', '/v1/projects/101');
  store.run('INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,generation,workspace_id) VALUES(?,?,?,?,?,?,?,?,?)', 't', '101', 'task.request', 'running', 'pi pause fixture', '{}', 1, environment.generation, randomBytes(24).toString('hex'));
  new TaskRecords(store).contract('t', { goal: 'implement fixture', scope: ['fixture'], criteria: ['Actual result'], endpoint: 'artifact' });
  roleApi(store, { id: 'admin', role: 'project_admin', repositories: ['101'] }, 'PUT', new URL('http://local/api/repositories/101/roles'), { expected_revision: 0, enabled: true, roles: [{ role_id: 'manager' }] });
  const reads = () => store.get("SELECT count(*) n FROM task_history WHERE type='role_record_read'").n;
  const finish = { type: 'function', function: { name: 'finish', description: 'Submit the result', parameters: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'], additionalProperties: false } } };
  const team = () => {
    const task = store.get("SELECT * FROM tasks WHERE id='t'"), redactor = new Redactor(), guard = async () => {};
    const workspace = new Workspace(store, manager, task, redactor, guard, () => {});
    return runTeam({ store, task, redactor, guard, system: 'Task execution', prompt: '{}', tools: [finish], finish: { name: 'finish', validate: v => v }, maxTurns: 8 },
      { prepare: async () => {}, controller: controllerWorkspace(workspace), worker: controllerWorkspace(workspace) });
  };

  await assert.rejects(team(), error => error.code === 'maintenance_paused');
  const devBodies = () => bodies.filter(b => !b.tools.some(t => t.function.name === 'nominate_delivery'));
  assert.equal(reads(), 1, 'the tool call the delivered response carried ran');
  assert.equal(devBodies().length, 1, 'Dev\'s next request was held, never sent');
  const runs = store.all('SELECT role,status,stop_reason FROM task_runs WHERE role IS NOT NULL ORDER BY rowid');
  assert.deepEqual(runs.map(r => [r.role, r.status, r.stop_reason]), [['manager', 'stopped', 'maintenance_paused'], ['dev', 'stopped', 'maintenance_paused']]);
  assert.equal(store.get("SELECT status FROM role_assignments").status, 'paused');
  for (const role of ['manager', 'dev']) {
    const instance = store.get('SELECT harness_state,runtime FROM role_instances WHERE role=?', role), state = JSON.parse(instance.harness_state);
    assert.ok(state.sessionId && existsSync(state.transcript), `${role} keeps its session binding and file`);
    const agent = JSON.parse(readFileSync(join(root, 'tasks', JSON.parse(instance.runtime).workspace_id, 'agent', 'state.json'), 'utf8'));
    assert.equal(agent.state, 'stopped', `${role}'s Pi process was stopped at its safe point`);
  }

  safeShutdown.reset();
  const result = await team();
  assert.equal(result.summary, 'implemented by dev');
  assert.equal(reads(), 1, 'no tool ran twice');
  const resumedDev = devBodies().at(-1);
  assert.equal(devBodies().length, 2);
  assert.equal(lastUser(resumedDev), maintenanceResumeMessage, 'Dev continues with the continue message');
  assert.deepEqual(results(resumedDev.messages).map(r => typeof r.content), ['string'], 'Dev\'s recorded tool result is in its reopened session');
  const resumedManager = bodies.filter(b => b.tools.some(t => t.function.name === 'nominate_delivery')).at(-1);
  assert.equal(lastUser(resumedManager), maintenanceResumeMessage);
  assert.ok(results(resumedManager.messages).some(r => typeof r.result_ref === 'string'), 'the Manager gets its delegation\'s real result, not a synthetic one');
  assert.ok(!JSON.stringify(resumedManager.messages).includes('No result provided'));
  assert.deepEqual(store.all('SELECT status FROM role_assignments').map(r => r.status), ['completed'], 'the same assignment continued');
  const recovered = store.all("SELECT role,recovery_mode FROM task_runs WHERE role IS NOT NULL AND status='succeeded' ORDER BY rowid");
  assert.deepEqual(recovered.map(r => [r.role, r.recovery_mode]), [['manager', 'native_resume'], ['dev', 'native_resume']]);
});

test('Pi gives unmatched reasoning model variants 32768 output ceiling and transparently downgrades on upstream 400 max_tokens limit', { skip, timeout: 90000 }, async t => {
  const { clearOutputTokenCapCache } = await import('../../../../dist/models/output-limit.js');
  clearOutputTokenCapCache();
  t.after(() => clearOutputTokenCapCache());

  const root = mkdtempSync(join(tmpdir(), 'bot-pi-downgrade-')), store = new Store(':memory:', randomBytes(32)), manager = new LocalManager('101', root);
  const bodies = [], logs = [];
  const model = createServer(async (req, res) => {
    assert.equal(req.headers['x-bot-compaction'], undefined, 'gateway never forwards internal x-bot-compaction header upstream');
    let raw = ''; for await (const chunk of req) raw += chunk; const body = JSON.parse(raw); bodies.push(body);
    const limit = body.max_completion_tokens ?? body.max_tokens;
    if (limit > 8192) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Invalid max_tokens value, the valid range of max_tokens is [1, 8192]' } }));
      return;
    }
    replyChatCompletion(res, call('finish_review', { summary: 'Downgraded cleanly', findings: [] }), { stream: Boolean(body.stream), usage: { prompt_tokens: 10, completion_tokens: 5 }, model: body.model });
  });
  model.listen(0, '127.0.0.1'); await once(model, 'listening');
  t.after(async () => { await manager.recover(); await new Promise(resolve => { model.close(resolve); model.closeAllConnections(); }); store.close(); rmSync(root, { recursive: true, force: true }); });

  store.run("INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')"); store.run("INSERT INTO repositories VALUES('101','fixture/pi','o','a')");
  store.run('INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)', 'm', '101', `http://127.0.0.1:${model.address().port}/v1`, 'DeepSeek-V4.1-Flash-1017', store.secrets.seal({ value: 'entry-fixture-key' }, 'model:m'), 'now');
  store.run("INSERT INTO policies(repository_id,model_id,enabled) VALUES('101','m',1)");
  const environment = await manager.call('PUT', '/v1/projects/101');
  store.run('INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,generation,workspace_id) VALUES(?,?,?,?,?,?,?,?,?)', 't', '101', 'task.request', 'running', 'reasoning default', '{}', 1, environment.generation, randomBytes(24).toString('hex'));
  new TaskRecords(store).contract('t', { goal: 'Check downgrade', scope: ['report'], criteria: ['Actual result'], endpoint: 'report' });
  authorizeKnowledgeTask(store);
  roleApi(store, { id: 'admin', role: 'project_admin', repositories: ['101'] }, 'PUT', new URL('http://local/api/repositories/101/roles'),
    { expected_revision: 0, enabled: true, roles: [{ role_id: 'manager', harness_ref: { id: 'pi' } }, { role_id: 'dev', harness_ref: { id: 'pi' } }] });
  store.run("UPDATE tasks SET workspace_id=?,generation=? WHERE id='t'", randomBytes(24).toString('hex'), environment.generation);
  const task = store.get("SELECT * FROM tasks WHERE id='t'"), redactor = new Redactor(), guard = async () => {}, workspace = new Workspace(store, manager, task, redactor, guard, value => logs.push(value));
  assert.equal((await workspace.call('init', { type: 'workspace_init' })).initialized, true);

  const out = await runRole(
    { store, task, redactor, guard, system: 'Review', prompt: '{}', tools: [finishReviewTool], finish: { name: 'finish_review', validate: v => v } },
    'dev', undefined, undefined, { prepare: controllerWorkspace(workspace) },
  );
  assert.equal(out.result.summary, 'Downgraded cleanly');
  const runtime = JSON.parse(store.get("SELECT runtime FROM role_instances WHERE task_id='t' AND role='dev'").runtime);
  const config = JSON.parse(readFileSync(`${root}/tasks/${runtime.workspace_id}/agent/models.json`, 'utf8')).providers['department-proxy'].models[0];
  assert.equal(config.maxTokens, 32768);
  assert.equal(config.reasoning, true);
  assert.equal(bodies.length, 2, 'first request sent 32768, second transparently retried with 8192');
  assert.equal(bodies[0].max_completion_tokens ?? bodies[0].max_tokens, 32768);
  assert.equal(bodies[1].max_completion_tokens ?? bodies[1].max_tokens, 8192);
});

test('Pi compaction falls back deterministically when LLM summarization truncates at token cap and finishes the run instead of failing with agent_compaction_failed', { skip, timeout: 90000 }, async t => {
  const { saveModelMetadata } = await import('../../../../dist/models/catalog.js');
  const root = mkdtempSync(join(tmpdir(), 'bot-pi-compact-fallback-')), store = new Store(':memory:', randomBytes(32)), manager = new LocalManager('101', root);
  const bodies = [], logs = [];
  let mainTurn = 0, compactionAttempts = 0;

  const sendSse = (res, delta, finishReason, usage, modelName) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ id: 'chatcmpl-compact', object: 'chat.completion.chunk', model: modelName, choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: 'chatcmpl-compact', object: 'chat.completion.chunk', model: modelName, choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage })}\n\n`);
    res.end('data: [DONE]\n\n');
  };

  const inspectTool = {
    type: 'function',
    function: {
      name: 'inspect_chunk',
      description: 'Inspect a fixture chunk and return a reference handle.',
      parameters: { type: 'object', properties: { step: { type: 'integer' } }, required: ['step'], additionalProperties: false },
    },
  };

  const model = createServer(async (req, res) => {
    assert.equal(req.headers['x-bot-compaction'], undefined, 'gateway never forwards internal x-bot-compaction header upstream');
    let raw = ''; for await (const chunk of req) raw += chunk; const body = JSON.parse(raw); bodies.push(body);
    const isSummarizer = !body.tools?.length && text(body.messages?.[0]?.content).includes('context summarization assistant');
    if (isSummarizer) {
      compactionAttempts++;
      // Simulate a reasoning model burning its entire output cap on thinking and hitting finish_reason='length'.
      sendSse(res, { reasoning_content: 'long reasoning chain that hits token limit...', content: '' }, 'length', { prompt_tokens: 4000, completion_tokens: 8192 }, body.model);
      return;
    }
    mainTurn++;
    if (mainTurn <= 4) {
      replyChatCompletion(res, call('inspect_chunk', { step: mainTurn }), { stream: Boolean(body.stream), usage: { prompt_tokens: 1500 * mainTurn, completion_tokens: 40 }, model: body.model });
      return;
    }
    if (mainTurn === 5) {
      // Trigger Pi overflow recovery compaction.
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'This model\'s maximum context length is 65536 tokens. However, your messages resulted in 70000 tokens.' } }));
      return;
    }
    // After deterministic fallback compaction, the checkpoint notice and preserved handle must appear in context!
    const allText = body.messages.map(m => text(m.content)).join('\n');
    assert.match(allText, /Context Compaction Fallback Notice/);
    assert.match(allText, /results\/chunk-1\.utf8/);
    replyChatCompletion(res, call('finish_review', { summary: 'Completed after deterministic compaction fallback', findings: [] }), { stream: Boolean(body.stream), usage: { prompt_tokens: 2000, completion_tokens: 40 }, model: body.model });
  });
  model.listen(0, '127.0.0.1'); await once(model, 'listening');
  t.after(async () => { await manager.recover(); await new Promise(resolve => { model.close(resolve); model.closeAllConnections(); }); store.close(); rmSync(root, { recursive: true, force: true }); });

  store.run("INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')"); store.run("INSERT INTO repositories VALUES('101','fixture/pi','o','a')");
  store.run('INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)', 'm', '101', `http://127.0.0.1:${model.address().port}/v1`, 'DeepSeek-V4.1-Flash-1017', store.secrets.seal({ value: 'compact-fixture-key' }, 'model:m'), 'now');
  saveModelMetadata(store, 'm', { capabilities: { context_window: 65536, max_output_tokens: 16384, reasoning: true } });
  store.run("INSERT INTO policies(repository_id,model_id,enabled) VALUES('101','m',1)");
  const environment = await manager.call('PUT', '/v1/projects/101');
  store.run('INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,generation,workspace_id) VALUES(?,?,?,?,?,?,?,?,?)', 't', '101', 'task.request', 'running', 'compaction fallback', '{}', 1, environment.generation, randomBytes(24).toString('hex'));
  new TaskRecords(store).contract('t', { goal: 'Continue past compaction failure', scope: ['report'], criteria: ['Actual result'], endpoint: 'report' });
  authorizeKnowledgeTask(store);
  roleApi(store, { id: 'admin', role: 'project_admin', repositories: ['101'] }, 'PUT', new URL('http://local/api/repositories/101/roles'),
    { expected_revision: 0, enabled: true, roles: [{ role_id: 'manager', harness_ref: { id: 'pi' } }, { role_id: 'dev', harness_ref: { id: 'pi' } }] });
  store.run("UPDATE tasks SET workspace_id=?,generation=? WHERE id='t'", randomBytes(24).toString('hex'), environment.generation);
  const task = store.get("SELECT * FROM tasks WHERE id='t'"), redactor = new Redactor(), guard = async () => {}, workspace = new Workspace(store, manager, task, redactor, guard, value => logs.push(value));
  assert.equal((await workspace.call('init', { type: 'workspace_init' })).initialized, true);

  const out = await runRole(
    {
      store, task, redactor, guard,
      system: 'Review and finish.',
      prompt: 'Inspect chunks 1..4 and finish_review.',
      maxTurns: 6,
      tools: [inspectTool, finishReviewTool],
      grants: name => name === 'inspect_chunk' ? true : undefined,
      execute: async (name, args) => name === 'inspect_chunk'
        ? { file: `results/chunk-${args.step}.utf8`, bytes: 30000, truncated: true, head: 'a'.repeat(24000), tail: 'end' }
        : { error: 'unknown' },
      finish: { name: 'finish_review', validate: v => v },
    },
    'dev', undefined, undefined, { prepare: controllerWorkspace(workspace) },
  );
  assert.equal(out.result.summary, 'Completed after deterministic compaction fallback');
  assert.ok(compactionAttempts >= 1, 'Pi attempted LLM compaction');
  assert.ok(logs.some(event => event.type === 'compaction_fallback'), 'compaction_fallback event was recorded in task logs');
});

test('Pi still fails with agent_context_too_large when the request still overflows after deterministic fallback compaction', { skip, timeout: 90000 }, async t => {
  const { saveModelMetadata } = await import('../../../../dist/models/catalog.js');
  const root = mkdtempSync(join(tmpdir(), 'bot-pi-compact-overflow-')), store = new Store(':memory:', randomBytes(32)), manager = new LocalManager('101', root);
  const logs = [];
  let mainTurn = 0;

  const inspectTool = {
    type: 'function',
    function: {
      name: 'inspect_chunk',
      description: 'Inspect a fixture chunk.',
      parameters: { type: 'object', properties: { step: { type: 'integer' } }, required: ['step'], additionalProperties: false },
    },
  };

  const model = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk; const body = JSON.parse(raw);
    const isSummarizer = !body.tools?.length && text(body.messages?.[0]?.content).includes('context summarization assistant');
    if (isSummarizer) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ id: 'chatcmpl-c', object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'thinking...' }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: 'chatcmpl-c', object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'length' }], usage: { prompt_tokens: 3000, completion_tokens: 8192 } })}\n\n`);
      res.end('data: [DONE]\n\n');
      return;
    }
    mainTurn++;
    if (mainTurn <= 4) {
      replyChatCompletion(res, call('inspect_chunk', { step: mainTurn }), { stream: Boolean(body.stream), usage: { prompt_tokens: 1500 * mainTurn, completion_tokens: 40 }, model: body.model });
      return;
    }
    // Always overflow both before and after fallback compaction -> must fail as agent_context_too_large.
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'This model\'s maximum context length is 65536 tokens. However, your messages resulted in 75000 tokens.' } }));
  });
  model.listen(0, '127.0.0.1'); await once(model, 'listening');
  t.after(async () => { await manager.recover(); await new Promise(resolve => { model.close(resolve); model.closeAllConnections(); }); store.close(); rmSync(root, { recursive: true, force: true }); });

  store.run("INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')"); store.run("INSERT INTO repositories VALUES('101','fixture/pi','o','a')");
  store.run('INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)', 'm', '101', `http://127.0.0.1:${model.address().port}/v1`, 'DeepSeek-V4.1-Flash-1017', store.secrets.seal({ value: 'overflow-fixture-key' }, 'model:m'), 'now');
  saveModelMetadata(store, 'm', { capabilities: { context_window: 65536, max_output_tokens: 16384, reasoning: true } });
  store.run("INSERT INTO policies(repository_id,model_id,enabled) VALUES('101','m',1)");
  const environment = await manager.call('PUT', '/v1/projects/101');
  store.run('INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,generation,workspace_id) VALUES(?,?,?,?,?,?,?,?,?)', 't', '101', 'task.request', 'running', 'double overflow', '{}', 1, environment.generation, randomBytes(24).toString('hex'));
  new TaskRecords(store).contract('t', { goal: 'Verify true overflow', scope: ['report'], criteria: ['Actual result'], endpoint: 'report' });
  authorizeKnowledgeTask(store);
  roleApi(store, { id: 'admin', role: 'project_admin', repositories: ['101'] }, 'PUT', new URL('http://local/api/repositories/101/roles'),
    { expected_revision: 0, enabled: true, roles: [{ role_id: 'manager', harness_ref: { id: 'pi' } }, { role_id: 'dev', harness_ref: { id: 'pi' } }] });
  store.run("UPDATE tasks SET workspace_id=?,generation=? WHERE id='t'", randomBytes(24).toString('hex'), environment.generation);
  const task = store.get("SELECT * FROM tasks WHERE id='t'"), redactor = new Redactor(), guard = async () => {}, workspace = new Workspace(store, manager, task, redactor, guard, value => logs.push(value));
  assert.equal((await workspace.call('init', { type: 'workspace_init' })).initialized, true);

  await assert.rejects(
    runRole(
      {
        store, task, redactor, guard,
        system: 'Review.',
        prompt: 'Inspect chunks 1..4.',
        tools: [inspectTool, finishReviewTool],
        grants: name => name === 'inspect_chunk' ? true : undefined,
        execute: async (_name, args) => ({ file: `results/big-${args.step}.utf8`, bytes: 30000, truncated: true, head: 'b'.repeat(24000), tail: 'end' }),
        finish: { name: 'finish_review', validate: v => v },
      },
      'dev', undefined, undefined, { prepare: controllerWorkspace(workspace) },
    ),
    error => error.code === 'agent_context_too_large' && error.state === 'failed',
  );
  assert.ok(logs.some(event => event.type === 'compaction_fallback'));
});

test('Pi compaction sends x-bot-compaction to gateway, suppressing service.text/service.responded and request accounting without leaking the header upstream', { skip, timeout: 90000 }, async t => {
  const { saveModelMetadata } = await import('../../../../dist/models/catalog.js');
  const root = mkdtempSync(join(tmpdir(), 'bot-pi-compact-service-')), store = new Store(':memory:', randomBytes(32)), manager = new LocalManager('101', root);
  const logs = [], streamedTexts = [];
  let mainTurn = 0, compactionAttempts = 0, sawCompactionResponse = false, checkingCompactionResponse = false, compactionCalledResponded = false;

  const sendSse = (res, delta, finishReason, usage, modelName) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ id: 'chatcmpl-svc', object: 'chat.completion.chunk', model: modelName, choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: 'chatcmpl-svc', object: 'chat.completion.chunk', model: modelName, choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage })}\n\n`);
    res.end('data: [DONE]\n\n');
  };

  const inspectTool = {
    type: 'function',
    function: {
      name: 'inspect_chunk',
      description: 'Inspect a fixture chunk.',
      parameters: { type: 'object', properties: { step: { type: 'integer' } }, required: ['step'], additionalProperties: false },
    },
  };

  const model = createServer(async (req, res) => {
    assert.equal(req.headers['x-bot-compaction'], undefined, 'gateway strips internal x-bot-compaction before forwarding upstream');
    let raw = ''; for await (const chunk of req) raw += chunk; const body = JSON.parse(raw);
    const isSummarizer = !body.tools?.length && text(body.messages?.[0]?.content).includes('context summarization assistant');
    if (isSummarizer) {
      compactionAttempts++;
      // Return a valid visible compaction summary so Pi completes LLM compaction and streams text through the gateway.
      sendSse(res, { content: '## Goal\nINTERNAL_COMPACTION_SUMMARY_MUST_NOT_STREAM\n## Progress\nChecked chunks 1..4.' }, 'stop', { prompt_tokens: 3000, completion_tokens: 60 }, body.model);
      return;
    }
    mainTurn++;
    if (mainTurn <= 4) {
      replyChatCompletion(res, call('inspect_chunk', { step: mainTurn }), { stream: Boolean(body.stream), usage: { prompt_tokens: 1500 * mainTurn, completion_tokens: 40 }, model: body.model });
      return;
    }
    if (mainTurn === 5) {
      // Trigger Pi overflow recovery compaction.
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'This model\'s maximum context length is 65536 tokens. However, your messages resulted in 70000 tokens.' } }));
      return;
    }
    sendSse(res, { content: 'FINAL_SERVICE_REPLY' }, 'stop', { prompt_tokens: 1800, completion_tokens: 20 }, body.model);
  });
  model.listen(0, '127.0.0.1'); await once(model, 'listening');
  t.after(async () => { await manager.recover(); await new Promise(resolve => { model.close(resolve); model.closeAllConnections(); }); store.close(); rmSync(root, { recursive: true, force: true }); });

  store.run("INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')"); store.run("INSERT INTO repositories VALUES('101','fixture/pi','o','a')");
  store.run('INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES(?,?,?,?,?,?)', 'm', '101', `http://127.0.0.1:${model.address().port}/v1`, 'DeepSeek-V4.1-Flash-1017', store.secrets.seal({ value: 'svc-fixture-key' }, 'model:m'), 'now');
  saveModelMetadata(store, 'm', { capabilities: { context_window: 65536, max_output_tokens: 16384, reasoning: true } });
  store.run("INSERT INTO policies(repository_id,model_id,enabled) VALUES('101','m',1)");
  const environment = await manager.call('PUT', '/v1/projects/101');
  store.run('INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,generation,workspace_id) VALUES(?,?,?,?,?,?,?,?,?)', 't', '101', 'task.request', 'running', 'service compaction suppression', '{}', 1, environment.generation, randomBytes(24).toString('hex'));
  const task = store.get("SELECT * FROM tasks WHERE id='t'"), redactor = new Redactor(), guard = async () => {}, workspace = new Workspace(store, manager, task, redactor, guard, value => logs.push(value));
  assert.equal((await workspace.call('init', { type: 'workspace_init' })).initialized, true);

  const out = await runAgent({
    store, task, redactor, guard, system: 'Service assistant.', prompt: 'Inspect chunks 1..4 then answer.',
    tools: [inspectTool],
    adapter: piAdapter({
      store, taskId: task.id, task, guard, workspace, redactor,
      maxRequests: 6,
      config: {
        system: 'Service assistant.', prompt: 'Inspect chunks 1..4 then answer.',
        accept_turn_result: true,
        tools: [inspectTool], finish_tools: [], control_tools: ['inspect_chunk'],
        workspace_id: task.workspace_id,
        capabilities: { workspace: { read: false, write: false, notes: false, shell: false }, github: { permissions: {}, publication: 'none' }, agents: false, writes: [] },
      },
      offered: name => name === 'inspect_chunk',
      control: async (_name, args) => ({ result: { file: `results/svc-${args.step}.utf8`, bytes: 30000, truncated: true, head: 'c'.repeat(24000), tail: 'end' } }),
      inspect: msg => {
        if (String(msg?.content ?? '').includes('INTERNAL_COMPACTION_SUMMARY_MUST_NOT_STREAM')) {
          sawCompactionResponse = true;
          checkingCompactionResponse = true;
          queueMicrotask(() => { checkingCompactionResponse = false; });
        }
      },
      service: {
        steer: () => [],
        boundary: async () => ({}),
        text: async delta => { streamedTexts.push(delta); },
        responded: () => {
          if (checkingCompactionResponse) compactionCalledResponded = true;
        },
        retry: async () => {},
      },
      complete: state => state.result,
    }),
  });
  assert.ok(compactionAttempts >= 1, 'Pi ran LLM compaction through the gateway');
  assert.equal(sawCompactionResponse, true, 'gateway observed the compaction response completion');
  assert.match(String(out?.text ?? out), /FINAL_SERVICE_REPLY/);
  const combinedStream = streamedTexts.join('');
  assert.match(combinedStream, /FINAL_SERVICE_REPLY/, 'normal assistant reply still streams to service.text');
  assert.doesNotMatch(combinedStream, /INTERNAL_COMPACTION_SUMMARY_MUST_NOT_STREAM/, 'compaction summary must never stream to service.text');
  assert.equal(compactionCalledResponded, false, 'onResponseComplete must not call service.responded for compaction responses');
});
