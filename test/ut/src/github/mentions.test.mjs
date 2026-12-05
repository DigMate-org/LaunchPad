import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../../../../dist/storage/database.js';
import {
  accountActorSummary,
  bodyMentionsBot,
  recordAccountActor,
  resolveMentionNames,
  resolveMentionSpec,
} from '../../../../dist/github/mentions.js';
import { mentionsBot } from '../../../../dist/review/queue.js';

function withMentionEnv(t, value) {
  const prev = process.env.BOT_MENTION_NAMES;
  t.after(() => {
    if (prev === undefined) delete process.env.BOT_MENTION_NAMES;
    else process.env.BOT_MENTION_NAMES = prev;
  });
  if (value === undefined) delete process.env.BOT_MENTION_NAMES;
  else process.env.BOT_MENTION_NAMES = value;
}

function seedStore(t) {
  const store = new Store(':memory:', Buffer.alloc(32, 7));
  t.after(() => store.close());
  store.run("INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('app-a','Alpha App','github_app','1001','{}','2026-01-01')");
  store.run("INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('app-b','Beta App','github_app','1002','{}','2026-01-01')");
  store.run("INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('bot-c','Carol Token','bot_account',NULL,'{}','2026-01-01')");
  store.run("INSERT INTO repositories VALUES('101','org/repo-a','10','app-a')");
  store.run("INSERT INTO repositories VALUES('202','org/repo-b','10','app-b')");
  store.run("INSERT INTO repositories VALUES('303','org/repo-c','10','bot-c')");
  return store;
}

test('recordAccountActor persists early login without clobbering known numeric actor_id', t => {
  const store = seedStore(t);
  recordAccountActor(store, 'app-a', 'alpha-launchpad[bot]');
  let row = store.get('SELECT actor_id,login FROM github_actors WHERE account_id=?', 'app-a');
  assert.deepEqual({ actor_id: row.actor_id, login: row.login }, { actor_id: '', login: 'alpha-launchpad[bot]' });

  // Live GitHub client upgrades empty actor_id with numeric id.
  recordAccountActor(store, 'app-a', 'alpha-launchpad[bot]', '77001');
  row = store.get('SELECT actor_id,login FROM github_actors WHERE account_id=?', 'app-a');
  assert.deepEqual({ actor_id: row.actor_id, login: row.login }, { actor_id: '77001', login: 'alpha-launchpad[bot]' });

  // Later slug-only sync (actorId = '') preserves numeric actor_id while updating login if renamed.
  recordAccountActor(store, 'app-a', 'alpha-renamed[bot]');
  row = store.get('SELECT actor_id,login FROM github_actors WHERE account_id=?', 'app-a');
  assert.deepEqual({ actor_id: row.actor_id, login: row.login }, { actor_id: '77001', login: 'alpha-renamed[bot]' });
});

test('resolveMentionSpec adapts per repository account, preserves @bot, deduplicates, and honors off', t => {
  withMentionEnv(t, undefined);
  const store = seedStore(t);
  recordAccountActor(store, 'app-a', 'alpha-launchpad[bot]');
  recordAccountActor(store, 'app-b', 'beta-launchpad[bot]');
  recordAccountActor(store, 'bot-c', 'carol-reviewer', '88001');

  assert.deepEqual(resolveMentionSpec(store, '101'), {
    names: ['bot', 'agent-ci-infra-bot', 'alpha-launchpad'],
    appSlug: 'alpha-launchpad',
  });
  assert.deepEqual(resolveMentionSpec(store, '202'), {
    names: ['bot', 'agent-ci-infra-bot', 'beta-launchpad'],
    appSlug: 'beta-launchpad',
  });
  assert.deepEqual(resolveMentionSpec(store, '303'), {
    names: ['bot', 'agent-ci-infra-bot', 'carol-reviewer'],
    appSlug: null,
  });

  // Switching repo 101 from app-a to app-b immediately adapts mention names.
  store.run("UPDATE repositories SET account_id='app-b' WHERE id='101'");
  assert.deepEqual(resolveMentionNames(store, '101'), ['bot', 'agent-ci-infra-bot', 'beta-launchpad']);

  // Deduplication is case-insensitive while retaining appSlug for [bot] matching.
  process.env.BOT_MENTION_NAMES = 'bot, Beta-Launchpad , custom-name';
  assert.deepEqual(resolveMentionSpec(store, '101'), {
    names: ['bot', 'Beta-Launchpad', 'custom-name'],
    appSlug: 'beta-launchpad',
  });

  // BOT_MENTION_NAMES=off disables everything, including adaptive App slug.
  process.env.BOT_MENTION_NAMES = ' OFF ';
  assert.deepEqual(resolveMentionSpec(store, '101'), { names: [], appSlug: null });
});

test('accountActorSummary falls back to onboarding.app slug before first sync', t => {
  withMentionEnv(t, undefined);
  const store = seedStore(t);
  store.run(
    "INSERT INTO settings VALUES('onboarding.app',?)",
    JSON.stringify({ account_id: 'app-a', app_id: '1001', slug: 'onboarded-app' }),
  );
  assert.deepEqual(accountActorSummary(store, 'app-a', 'github_app'), {
    actor_login: 'onboarded-app[bot]',
    app_slug: 'onboarded-app',
  });
  assert.deepEqual(resolveMentionNames(store, '101'), ['bot', 'agent-ci-infra-bot', 'onboarded-app']);
  // Does not bleed into another account.
  assert.deepEqual(resolveMentionNames(store, '202'), ['bot', 'agent-ci-infra-bot']);
});

test('bodyMentionsBot and mentionsBot match @<slug>, @<slug>[bot], and @bot with strict boundaries', t => {
  withMentionEnv(t, undefined);
  const store = seedStore(t);
  recordAccountActor(store, 'app-a', 'alpha-launchpad[bot]');
  recordAccountActor(store, 'app-b', 'beta-launchpad[bot]');

  const specA = resolveMentionSpec(store, '101');
  for (const text of [
    '@bot please review',
    '@alpha-launchpad check this',
    '@alpha-launchpad[bot] check this',
    '@ALPHA-LAUNCHPAD[BOT], please',
    '(@alpha-launchpad[bot])',
    '[@alpha-launchpad](https://github.com/apps/alpha-launchpad)',
  ]) {
    assert.equal(bodyMentionsBot(text, specA), true, `expected match: ${text}`);
  }
  for (const text of [
    '@beta-launchpad check this',
    '@beta-launchpad[bot] check this',
    '@alpha-launchpad-extra',
    '@alpha-launchpad2',
    '@alpha-launchpad[bot]extra',
    '@alpha-launchpad[bot]-extra',
    '@alpha-launchpad[bot]2',
    'user@alpha-launchpad',
    'user@alpha-launchpad[bot]',
  ]) {
    assert.equal(bodyMentionsBot(text, specA), false, `expected non-match: ${text}`);
  }

  const makePayload = (action, body, prevBody) => ({
    action,
    sender: { type: 'User', login: 'alice' },
    issue: { number: 12, state: 'open' },
    comment: { id: 500, body },
    ...(prevBody !== undefined ? { changes: { body: { from: prevBody } } } : {}),
  });
  assert.equal(mentionsBot('issue_comment', makePayload('created', '@alpha-launchpad[bot] review'), store, '101'), true);
  assert.equal(mentionsBot('issue_comment', makePayload('created', '@beta-launchpad[bot] review'), store, '101'), false);
  assert.equal(mentionsBot('issue_comment', makePayload('created', '@beta-launchpad[bot] review'), store, '202'), true);
  // Edited comment newly adding @alpha-launchpad[bot] triggers; editing one that already mentioned @alpha-launchpad does not.
  assert.equal(mentionsBot('issue_comment', makePayload('edited', 'please @alpha-launchpad[bot]', 'please check'), store, '101'), true);
  assert.equal(mentionsBot('issue_comment', makePayload('edited', 'please @alpha-launchpad[bot]', 'please @alpha-launchpad'), store, '101'), false);
});
