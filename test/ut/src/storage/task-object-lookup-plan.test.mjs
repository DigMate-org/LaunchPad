import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../../../../dist/storage/database.js';
import { dispatchProjectTaskRows } from '../../../../dist/dispatch/manager.js';
import { dispatchContext } from '../../../../dist/dispatch/store.js';
import { inspectLocalBotPrTasks } from '../../../../dist/review/bot-pr-wake.js';
import { queueWebhook } from '../../../../dist/review/queue.js';
import { followupTarget, objectFacts } from '../../../../dist/tasks/followups.js';
import { boardIssueDetail } from '../../../../dist/board/issues.js';
import { boardPrDetail } from '../../../../dist/board/prs.js';

// Production (#1457, v0.4.16): the reads of an Issue's or a PR's tasks by its number walked every task of the
// repository. Without statistics SQLite takes tasks_repo_created (repository_id,created_at DESC,id DESC), whose order
// spares the sort, over board_task_object (repository_id,object_number,kind,created_at DESC), and every row it skips is
// read past its input and result (a DigitalMate task input averages 160 KB): list_project_tasks with object_number
// averaged 5.8 s, the related tasks of a dispatch event 0.35 s, the PR tasks of a bot PR patrol 0.9 s. Each read below
// runs through its production function on a Store without statistics, and its plan must start from the object's number.
const objectIndex = /SEARCH \w+ USING (?:COVERING )?INDEX board_task_(?:object|latest|cover) \((?:kind=\? AND )?repository_id=\? AND object_number=\?/;
const repositoryWalk = /INDEX (?:tasks_repo_created|board_task_\w+) \(repository_id=\?\)/;

function fixture(t) {
  const store = new Store(':memory:', Buffer.alloc(32, 3)); t.after(() => store.close());
  store.db.exec('PRAGMA foreign_keys=OFF');
  const at = i => new Date(Date.parse('2026-11-24T00:00:00Z') + i * 1000).toISOString();
  const task = (id, { repo = 'r1', kind = 'task.request', number = null, status = 'completed', created, updated = created, input = {} }) => store.run(
    'INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,input,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
    id, repo, kind, status, `task ${id}`, number, JSON.stringify(input), at(created), at(updated));
  store.transaction(() => {
    store.run("INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('r1','o/r1','o','a')");
    store.run("INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('r2','o/r2','o','a')");
    store.run("INSERT INTO policies(repository_id,enabled,review_issues) VALUES('r1',1,1)");
    const kinds = ['review.issue', 'development.pr', 'task.request', 'review.pr'];
    for (let i = 0; i < 500; i++) task(`noise-${i}`, { kind: kinds[i % 4], number: i % 100 + 1, created: i, input: { target: { type: 'issue', number: i % 100 + 1 } } });
  });
  // Every statement the call runs, with its arguments, so each can be explained exactly as it ran.
  const statements = run => {
    const seen = [], all = store.all, get = store.get;
    store.all = (sql, ...args) => { seen.push({ sql, args }); return all.call(store, sql, ...args); };
    store.get = (sql, ...args) => { seen.push({ sql, args }); return get.call(store, sql, ...args); };
    try { return { result: run(), seen }; } finally { delete store.all; delete store.get; }
  };
  const plan = ({ sql, args }) => store.all('EXPLAIN QUERY PLAN ' + sql, ...args).map(row => row.detail).join(' | ');
  const byNumber = seen => seen.filter(({ sql }) => /\bFROM tasks\b/.test(sql) && /\bobject_number(?:=\?| IN \()/.test(sql));
  return { store, at, task, statements, plan, byNumber };
}

const ids = rows => rows.map(row => row.id);

test('list_project_tasks with an object number reads that object’s tasks, in the same order and pages', t => {
  const { store, task, statements, plan, byNumber } = fixture(t);
  store.transaction(() => {
    task('a', { number: 4242, status: 'running', created: 1000, input: { generic: true, target: { type: 'issue', number: 4242 } } });
    task('b', { kind: 'development.issue', number: 4242, status: 'pr_opened', created: 1001 });
    task('c', { kind: 'review.issue', number: 4242, status: 'succeeded', created: 1001 }); // Same time as b: rowid decides.
    task('d', { number: 4242, status: 'queued', created: 1002, input: { generic: true, target: { type: 'pr', number: 4242 } } });
    task('other-repository', { repo: 'r2', number: 4242, status: 'queued', created: 1003 });
    // A schedule's task.request has no target, and so neither an object_number nor a target.number.
    task('scheduled', { status: 'queued', created: 1004, input: { request: 'Check the nightly build.' } });
  });

  const { result, seen } = statements(() => [
    dispatchProjectTaskRows(store, 'r1', { objectNumber: 4242 }, 21, 0),
    dispatchProjectTaskRows(store, 'r1', { objectNumber: 4242, status: 'active' }, 21, 0),
    dispatchProjectTaskRows(store, 'r1', { objectNumber: 4242 }, 2, 1),
  ]);
  assert.deepEqual(result.map(ids), [['d', 'c', 'b', 'a'], ['d', 'a'], ['c', 'b']]);
  // The statement this replaced, which also matched target.number in every input, returns the same pages: every
  // task.request for an Issue or a PR stores the number in object_number.
  const legacy = (active, limit, offset) => ids(store.all(
    `SELECT t.id FROM tasks t LEFT JOIN task_records r ON r.task_id=t.id
     WHERE t.repository_id=?${active ? " AND t.status NOT IN ('succeeded','pr_opened','completed','cancelled','superseded')" : ''}
       AND (t.object_number=? OR json_extract(t.input,'$.target.number')=?)
     ORDER BY t.created_at DESC,t.rowid DESC LIMIT ? OFFSET ?`, 'r1', 4242, 4242, limit, offset));
  assert.deepEqual([legacy(false, 21, 0), legacy(true, 21, 0), legacy(false, 2, 1)], result.map(ids));

  assert.equal(byNumber(seen).length, 3);
  for (const statement of byNumber(seen)) {
    assert.match(plan(statement), objectIndex, plan(statement));
    assert.doesNotMatch(plan(statement), repositoryWalk, plan(statement));
  }
  const legacyPlan = plan({ sql: byNumber(seen)[0].sql.replace('t.object_number=?', "(t.object_number=? OR json_extract(t.input,'$.target.number')=?)").replace('+t.created_at', 't.created_at'), args: ['r1', 4242, 4242, 21, 0] });
  assert.match(legacyPlan, repositoryWalk, legacyPlan);

  // Without a number the page is the repository's newest tasks, still read in tasks_repo_created order.
  const { seen: unfiltered } = statements(() => dispatchProjectTaskRows(store, 'r1', {}, 21, 0));
  const listing = plan(unfiltered.find(({ sql }) => /FROM tasks t/.test(sql)));
  assert.match(listing, /tasks_repo_created \(repository_id=\?\)/, listing);
  assert.doesNotMatch(listing, /USE TEMP B-TREE FOR ORDER BY/, listing);
});

test('the bot PR patrol reads the PR’s tasks and the task that opened it by index, with the same rows as before', t => {
  const { store, task, statements, plan, byNumber } = fixture(t);
  store.transaction(() => {
    // Bot PR #2468 was opened by the development of Issue #77.
    task('dev-77', { kind: 'development.issue', number: 77, status: 'pr_opened', created: 1000, updated: 1013 });
    store.run("INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id) VALUES('r1',2468,'PR_1','99','r1','bot/77',?,'dev-77')", 'a'.repeat(40));
    // Twelve tasks of the PR (pr-6 updated with dev-77), and a task for the PR that is not its own work.
    for (let i = 0; i < 12; i++) {
      const kind = ['development.pr', 'review.pr', 'task.request'][i % 3];
      task(`pr-${i}`, { kind, number: 2468, status: 'completed', created: 1001 + i, updated: 1001 + i * 2,
        input: kind === 'task.request' ? { generic: true, target: { type: 'pr', number: 2468 } } : {} });
    }
    task('pr-issue-request', { number: 2468, status: 'completed', created: 1030, input: { generic: true, target: { type: 'issue', number: 2468 } } });
    task('other-repository', { repo: 'r2', kind: 'development.pr', number: 2468, status: 'completed', created: 1031 });
    // An active development of Issue #77, read by the second statement.
    task('dev-77-again', { kind: 'development.issue', number: 77, status: 'running', created: 1032 });
    // A source task without a number, as a schedule's task.request would be.
    task('scheduled', { status: 'pr_opened', created: 1033, updated: 1040, input: { request: 'Check the nightly build.' } });
  });
  const verified = { number: 2468, headSha: 'a'.repeat(40), owned: { source_task_id: 'dev-77' } };
  const { result, seen } = statements(() => inspectLocalBotPrTasks(store, 'r1', verified, 77, 'thread', Date.parse('2026-11-25T00:00:00Z'), 7_200_000, false, undefined));
  assert.equal(result.lastPrTask.id, 'pr-11');
  assert.equal(result.hasActiveExecutingTask, true, 'the running development of the root Issue counts');

  const [prTasks] = seen.filter(({ sql }) => /WHERE rowid IN \(/.test(sql));
  assert.ok(prTasks, seen.map(({ sql }) => sql).join('\n'));
  // The statement this replaced: the same rows in the same order, for a source task among the newest ten (dev-77), one
  // outside them (dev-77 when older), one that is also a task of the PR (counted once), one without a number, and none.
  const legacySql = `SELECT id FROM tasks WHERE repository_id=? AND (
       (object_number=? AND (kind LIKE '%.pr' OR (kind='task.request' AND json_extract(input,'$.target.type')='pr')))
       OR id=?
     ) ORDER BY updated_at DESC, rowid DESC LIMIT 10`;
  const compare = source => assert.deepEqual(ids(store.all(prTasks.sql, 'r1', 2468, source, 'r1')), ids(store.all(legacySql, 'r1', 2468, source)), source);
  assert.deepEqual(ids(store.all(prTasks.sql, ...prTasks.args)),
    ['pr-11', 'pr-10', 'pr-9', 'pr-8', 'pr-7', 'pr-6', 'dev-77', 'pr-5', 'pr-4', 'pr-3']);
  for (const source of ['dev-77', 'pr-4', 'scheduled', '']) compare(source);
  store.run("UPDATE tasks SET updated_at=created_at WHERE id='dev-77'");
  compare('dev-77');

  const prPlan = plan(prTasks);
  assert.match(prPlan, objectIndex, prPlan);
  assert.match(prPlan, /SEARCH tasks USING (?:COVERING )?INDEX sqlite_autoindex_tasks_1 \(id=\?\)/, prPlan);
  assert.doesNotMatch(prPlan, repositoryWalk, prPlan);
  const legacyPlan = plan({ sql: legacySql, args: ['r1', 2468, 'dev-77'] });
  assert.match(legacyPlan, repositoryWalk, legacyPlan);
  // The root Issue's active developments: already by number, kept that way.
  const issueActive = byNumber(seen).filter(statement => statement !== prTasks);
  assert.equal(issueActive.length, 1);
  assert.match(plan(issueActive[0]), objectIndex, plan(issueActive[0]));
});

test('dispatch context, follow-ups and development offers read an object’s tasks by its number', t => {
  const { store, task, statements, plan, byNumber } = fixture(t);
  store.transaction(() => {
    // Issue #77 with its bot PR #2468; ten tasks between them for the related list (eight shown), two at the same time.
    task('dev-77', { kind: 'development.issue', number: 77, status: 'pr_opened', created: 1000 });
    store.run("INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id) VALUES('r1',2468,'PR_1','99','r1','bot/77',?,'dev-77')", 'a'.repeat(40));
    task('review-77', { kind: 'review.issue', number: 77, status: 'succeeded', created: 1001, input: { issue: { title: 'Old', body: '', user: { id: 5, login: 'maria' } } } });
    task('request-77', { number: 77, status: 'queued', created: 1002, input: { generic: true, target: { type: 'issue', number: 77 }, issue: { title: 'New', body: '', user: { id: 6, login: 'ines' } } } });
    task('release-77', { kind: 'release.notes', number: 77, status: 'completed', created: 1003 });
    for (let i = 0; i < 6; i++) task(`pr-${i}`, { kind: i % 2 ? 'review.pr' : 'development.pr', number: 2468, status: i === 4 ? 'running' : 'completed', created: 1004 + Math.min(i, 4) });
    task('other-repository', { repo: 'r2', kind: 'development.pr', number: 2468, status: 'running', created: 1020 });
  });
  const event = merge => {
    store.run(`INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,merge,state,created_at)
      VALUES('e77','r1','r1:e77','issue.updated','github','issue',77,'','{}','[]',?,'pending',?)`, JSON.stringify(merge), new Date().toISOString());
    return store.get("SELECT * FROM dispatch_events WHERE id='e77'");
  };
  const issueEvent = event({ kinds: ['development.issue', 'review.issue'] });
  const { result: context, seen: dispatch } = statements(() => dispatchContext(store, issueEvent));
  // Related: the newest eight of both objects without release work, ties by rowid, as the statement this replaced.
  const legacyRelated = ids(store.all(`SELECT id FROM tasks WHERE repository_id=? AND object_number IN (?,?)
    AND kind NOT IN ('release.observe','release.notes','actions.failures') ORDER BY created_at DESC,rowid DESC LIMIT 8`, 'r1', 77, 2468));
  assert.deepEqual(ids(context.related), legacyRelated);
  assert.deepEqual(ids(context.related), ['pr-5', 'pr-4', 'pr-3', 'pr-2', 'pr-1', 'pr-0', 'request-77', 'review-77']);
  // Continuations: the Issue's queued request and its bot PR's running development.
  assert.deepEqual(context.continuations.map(option => option.task_id).sort(), ['pr-4', 'request-77']);

  const { result: facts, seen: followups } = statements(() => [
    objectFacts(store, 'r1', { type: 'issue', number: 77 }),
    followupTarget(store, { repository_id: 'r1' }, {}, {}, { issue_url: 'https://github.com/o/r1/issues/77' }),
  ]);
  assert.equal(facts[0].author, 'ines', 'the newest task’s copy of the Issue');
  assert.equal(facts[1].id, 'request-77');

  const { seen: webhook } = statements(() => queueWebhook(store, 'r1', 'issues', { action: 'opened', sender: { type: 'User', login: 'maria', id: 5 },
    issue: { number: 77, state: 'open', title: 'Crash', body: 'It crashes.', user: { login: 'maria', id: 5 }, assignees: [] } }, 'delivery-77'));

  const reads = byNumber([...dispatch, ...followups, ...webhook]);
  // related, the Issue's continuations, its bot PR's developments, objectFacts, followupTarget and the development offer.
  assert.ok(reads.length >= 6, reads.map(({ sql }) => sql).join('\n'));
  for (const statement of reads) {
    assert.match(plan(statement), objectIndex, `${statement.sql}\n${plan(statement)}`);
    assert.doesNotMatch(plan(statement), repositoryWalk, `${statement.sql}\n${plan(statement)}`);
  }
});

test('boardIssueDetail and boardPrDetail read an object’s tasks through board_task_object instead of scanning tasks_repo_created', t => {
  const { store, at, task, statements, plan, byNumber } = fixture(t);
  store.transaction(() => {
    store.run("INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,last_seen) VALUES('r1','issue',4277,'Issue 4277','open',NULL,?)", at(1000));
    store.run("INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,last_seen) VALUES('r1','pr',4288,'PR 4288','open',0,?)", at(1001));
    store.run("INSERT INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,last_seen) VALUES('r1','pr',4289,'Bot PR 4289','open',0,?)", at(1002));
    task('issue-4277-t1', { kind: 'review.issue', number: 4277, created: 1002 });
    task('issue-4277-dev', { kind: 'development.issue', number: 4277, status: 'retry_wait', created: 1003, updated: 1010 });
    task('pr-4288-t1', { kind: 'review.pr', number: 4288, created: 1003 });
    task('pr-4289-rev', { kind: 'review.pr', number: 4289, created: 1004, updated: 1005 });
    store.run(
      "INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions) VALUES('r1',4289,'PR_4289','99','r1','bot/issue-4277',?,'issue-4277-dev',0)",
      'b'.repeat(40),
    );
  });
  const admin = { id: 'admin', role: 'super_admin', repositories: [] };
  const { result: issueRes, seen: issueSeen } = statements(() => boardIssueDetail(store, admin, 'r1', 4277));
  const { result: prRes, seen: prSeen } = statements(() => boardPrDetail(store, admin, 'r1', 4288));
  const { result: botPrRes, seen: botPrSeen } = statements(() => boardPrDetail(store, admin, 'r1', 4289));
  assert.equal(issueRes.tasks_total, 2);
  assert.equal(prRes.tasks_total, 1);
  assert.equal(botPrRes.tasks_total, 2);
  assert.deepEqual(botPrRes.tasks.map(row => row.id), ['issue-4277-dev', 'pr-4289-rev']);
  assert.equal(botPrRes.pr.status, 'revising');

  const reads = byNumber([...issueSeen, ...prSeen, ...botPrSeen]);
  assert.ok(reads.length >= 6, `expected count and list queries for issue and PR details, got ${reads.length}`);
  for (const statement of reads) {
    assert.match(plan(statement), objectIndex, `${statement.sql}\n${plan(statement)}`);
    assert.doesNotMatch(plan(statement), repositoryWalk, `${statement.sql}\n${plan(statement)}`);
  }

  const pkReads = botPrSeen.filter(({ sql }) => /\bFROM tasks\b/.test(sql) && /\bWHERE id(?:=\?| IN \()/.test(sql));
  assert.ok(pkReads.length >= 1, `expected PK lookup for Bot PR source_task_id`);
  for (const statement of pkReads) {
    assert.match(plan(statement), /SEARCH tasks USING (?:COVERING )?INDEX sqlite_autoindex_tasks_1 \(id=\?\)/, `${statement.sql}\n${plan(statement)}`);
    assert.doesNotMatch(plan(statement), repositoryWalk, `${statement.sql}\n${plan(statement)}`);
  }
});
