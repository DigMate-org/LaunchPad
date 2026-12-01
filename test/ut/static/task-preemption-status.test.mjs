import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

// #476: a task preempted by a higher priority one is queued again, keeps its queue ticket and does not spend an attempt.
// The console must explain that instead of showing a bare error code (or the generic queue line) as the reason.
const scripts = ['static/app/states.js', 'static/app/state.js', 'static/app/api.js', 'static/app/addresses.js', 'static/views/status-text.js',
  'static/views/widgets.js', 'static/views/task-session.js', 'static/views/task-records.js'];
const preempted = caption => ({ id: 'task-1', repository_id: '101', status: 'queued', error_code: 'preempted_by_priority', queue_seq: 12,
  summary: 'Docs task', error_detail: caption, error_cause: { cause: 'task_changed', label: '任务条件已变化', action: caption, automatic: true } });

test('#476: a preempted task says it kept its queue ticket and its retry budget', () => {
  const page = loadConsole(scripts, async () => [200, {}]);
  const text = page.run(`liveText(${JSON.stringify(preempted('被更高优先级任务抢占，保留原排队序号、不消耗重试'))})`);
  assert.match(text, /更高优先级/);
  assert.match(text, /排队序号/);
  assert.match(text, /不消耗重试/);
  assert.match(text, /第 12 位/);
  // The task card names the same reason where it shows a fault, instead of the raw error code.
  assert.equal(page.run('taskErrorText("preempted_by_priority")'), '被更高优先级任务抢占，保留原排队序号、不消耗重试');
  // A plain queued task, and a task waiting for another reason, keep their existing wording.
  const plain = { ...preempted(null), error_code: null, error_cause: null };
  assert.equal(page.run(`liveText(${JSON.stringify(plain)})`), '排队中，等待这个仓库的虚拟电脑空闲…');
  assert.equal(page.run('taskErrorText("model_unavailable")'), 'model_unavailable');
});
