import type { IncomingHttpHeaders } from 'node:http';
import { type Store } from '../storage/database.js';
import { randomId, verifySignature, type Json } from '../core/security.js';
import { recordInstallationEvent } from '../installations/sync.js';
import { archiveInstallationEvent, isInstallationControlEvent, numericId } from '../installations/archive.js';
import { dropUninstalledIntegrations } from '../projects/integrations.js';
import { activeScopes, invalidate, invalidateIfLost } from '../identity/authorization.js';
import { shouldRevokeGithubLoginOnAppWebhook } from '../identity/github-login.js';
import { markInstallationMemberCacheDirty, markRepositoryMemberCacheDirty } from '../identity/storage.js';
import { pruneRejectedArchive, rejectionHeaders, rejectionSummary } from './delivery-audit.js';
import { deliverySummary, inlineDeliveryBytes, removeDeliveryBody, writeDeliveryBody, type StoredBody } from '../storage/webhook-bodies.js';
import {
  enqueueWebhookInbox,
  processWebhookDelivery,
  type BranchCleanupTarget,
  type WebhookInboxRow,
} from './webhook-processor.js';

function markWebhookMemberCacheDirty(store: Store, accountId: string, event: string, payload: Json): string[] {
  if (!['member', 'organization', 'membership', 'team', 'installation', 'installation_repositories', 'installation_target'].includes(event)) {
    return [];
  }
  const refs = new Set<string>();
  const installationId = numericId((payload.installation as Json | undefined)?.id);
  const repoId = numericId((payload.repository as Json | undefined)?.id);
  const orgId = numericId((payload.organization as Json | undefined)?.id) ||
    numericId(((payload.installation as Json | undefined)?.account as Json | undefined)?.id);

  if (installationId) {
    for (const row of store.all(`SELECT g.ref FROM github_installations g
      LEFT JOIN accounts a ON a.app_id=g.app_id AND a.type='github_app'
      WHERE g.github_host='github.com' AND g.installation_id=? AND (g.account_id=? OR a.id=?)`, installationId, accountId, accountId)) {
      refs.add(String(row.ref));
    }
  }
  if (!refs.size && orgId && ['organization', 'membership', 'team'].includes(event)) {
    for (const row of store.all(`SELECT g.ref FROM github_installations g
      LEFT JOIN accounts a ON a.app_id=g.app_id AND a.type='github_app'
      WHERE g.github_host='github.com' AND g.target_id=? AND (g.account_id=? OR a.id=?)`, orgId, accountId, accountId)) {
      refs.add(String(row.ref));
    }
  }

  if (event === 'member' || (event === 'team' && repoId)) {
    if (repoId) {
      if (refs.size) {
        for (const ref of refs) markRepositoryMemberCacheDirty(store, repoId, ref);
      } else {
        for (const ref of markRepositoryMemberCacheDirty(store, repoId)) refs.add(ref);
      }
    }
    return [...refs];
  }

  if (event === 'organization' || event === 'installation' || event === 'installation_target') {
    for (const ref of refs) markInstallationMemberCacheDirty(store, ref, event === 'organization' || event === 'installation');
    return [...refs];
  }

  if (event === 'membership' || event === 'team') {
    for (const ref of refs) markInstallationMemberCacheDirty(store, ref, true);
    return [...refs];
  }

  if (event === 'installation_repositories') {
    for (const ref of refs) {
      markInstallationMemberCacheDirty(store, ref, false);
      for (const added of Array.isArray(payload.repositories_added) ? payload.repositories_added : []) {
        const id = numericId((added as Json | undefined)?.id);
        if (id) markRepositoryMemberCacheDirty(store, id, ref);
      }
    }
  }
  return [...refs];
}

export interface WebhookAcceptResult {
  status: number;
  response: Json;
  sync: boolean;
  memberSync: string[];
  queued: boolean;
  inboxRow: WebhookInboxRow | null;
}

/**
 * Phase A inbound GitHub webhook acceptance (#1402):
 * Validates size, endpoint, HMAC signature, JSON object and headers, writes large bodies off the event loop,
 * commits deduplication, deliveries archive, fail-closed security revocations, and a durable webhook_inbox row
 * in one short transaction without performing any external network calls.
 */
export async function acceptWebhook(
  store: Store,
  accountId: string,
  endpointId: string,
  headers: IncomingHttpHeaders,
  bytes: Buffer,
  complete: boolean,
): Promise<WebhookAcceptResult> {
  const endpoint = store.get('SELECT id,account_id,secret FROM endpoints WHERE id=? AND account_id=?', endpointId, accountId);
  const secret = endpoint ? store.secrets.open(endpoint.secret, `endpoint:${endpointId}`).value : '';
  const signature = String(headers['x-hub-signature-256'] || '');
  let status = 200, outcome = 'accepted', payload: Json | null = null;
  if (!complete) { status = 413; outcome = 'payload_too_large'; }
  else if (!endpoint) { status = 404; outcome = 'unknown_endpoint'; }
  else if (!verifySignature(bytes, String(secret || ''), signature)) { status = 401; outcome = 'invalid_signature'; }
  else {
    try {
      const parsed = JSON.parse(bytes.toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
      payload = parsed;
    } catch { status = 400; outcome = 'invalid_payload'; }
  }
  const deliveryId = String(headers['x-github-delivery'] || '').slice(0, 200);
  const event = String(headers['x-github-event'] || '').slice(0, 100);
  if (status === 200 && (!deliveryId || !/^[a-z_]+$/.test(event))) { status = 400; outcome = 'missing_event_or_delivery'; }
  // Control/installation events and unknown repositories remain visible only to the super administrator.
  const candidate = payload?.repository;
  const repoId = candidate && typeof candidate === 'object' ? String((candidate as Json).id || '') : '';
  const owner = status === 200 && !isInstallationControlEvent(event)
    ? store.get('SELECT id,account_id FROM repositories WHERE id=? AND account_id=?', repoId, accountId) : undefined;
  const action = typeof payload?.action === 'string' ? payload.action.slice(0, 100) : '';
  const kind = event === 'issues' ? 'issue' : event;
  const route = kind + (action ? `.${action}` : '');
  const safeHeaders = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key,
    /authorization|cookie|token|secret|signature|key/i.test(key) ? '[REDACTED]' : value]));

  const id = randomId();
  const accountRow = status === 200 ? store.get('SELECT type,scope_owner_id FROM accounts WHERE id=?', accountId) : undefined;
  const accountScopeOwnerId = accountRow?.scope_owner_id ? String(accountRow.scope_owner_id) : null;
  const appControl = status === 200 && isInstallationControlEvent(event) && accountRow?.type === 'github_app';
  // An accepted body goes to its own file before the row that points to it is written (#1403); the write waits for the
  // disk off the event loop. A body the transaction below does not end up pointing to is removed again.
  const body: StoredBody | null = status === 200 && !appControl && bytes.length > inlineDeliveryBytes
    ? await writeDeliveryBody(store, owner?.id, id, bytes)
    : null;

  try {
    return store.transaction(() => {
      const duplicate = status === 200 && (
        !!store.get('SELECT 1 FROM processed_deliveries WHERE account_id=? AND endpoint_id=? AND delivery_id=?', accountId, endpointId, deliveryId)
        || (isInstallationControlEvent(event) && !!store.get(`SELECT 1 FROM installation_events e JOIN github_installations g ON g.ref=e.installation_ref
          JOIN accounts a ON a.app_id=g.app_id WHERE a.id=? AND e.delivery_id=?`, accountId, deliveryId))
      );
      const accepted = status === 200;
      const shouldQueue = accepted && !duplicate && !appControl && !!payload && (!!owner || (!!repoId && event !== 'ping'));
      const response: Json = accepted
        ? { ok: true, record_id: id, duplicate, accepted: true, queued: shouldQueue, tasks_created: 0 }
        : { ok: false, error: outcome, record_id: id };

      // A refused request is archived as a bounded digest; only an accepted one keeps its body for replay and audit.
      if (!accepted) pruneRejectedArchive(store, Date.now());
      const archivedPayload = !accepted
        ? rejectionSummary(outcome, bytes, !complete)
        : appControl
          ? Buffer.from(JSON.stringify({ installation_evidence_archived: true, event, action }))
          : bytes;

      store.run(
        `INSERT INTO deliveries(id,account_id,endpoint_id,repository_id,delivery_id,event,route,status,duplicate,received_at,
          http_status,request_headers,payload,body_complete,response,payload_ref,payload_sha256,payload_bytes,payload_summary)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        id,
        endpoint ? accountId : null,
        endpoint ? endpointId : null,
        owner?.id || null,
        deliveryId,
        event,
        route,
        outcome,
        Number(duplicate),
        new Date().toISOString(),
        status,
        JSON.stringify(accepted ? safeHeaders : rejectionHeaders(headers)),
        body ? Buffer.alloc(0) : archivedPayload,
        Number(complete),
        JSON.stringify(response),
        body?.ref ?? null,
        body?.sha256 ?? null,
        body?.bytes ?? null,
        body ? deliverySummary(bytes) : null,
      );
      if (accepted && !duplicate) store.run('INSERT INTO processed_deliveries VALUES(?,?,?)', accountId, endpointId, deliveryId);

      // Fail-closed security revocations and privacy narrowing apply before HTTP 200 without external network calls.
      const candidateOwnerId = candidate && typeof candidate === 'object' && (candidate as Json).owner && typeof (candidate as Json).owner === 'object'
        ? String(((candidate as Json).owner as Json).id || '')
        : '';
      if (
        accepted && !duplicate && payload && candidate && typeof candidate === 'object'
        && (candidate as Json).private === true && repoId
        && (!accountScopeOwnerId || (candidateOwnerId && candidateOwnerId === accountScopeOwnerId))
      ) {
        store.run('UPDATE installed_repositories SET private=1 WHERE repository_id=?', repoId);
      }
      if (accepted && !duplicate && payload && event === 'github_app_authorization' && action === 'revoked'
        && shouldRevokeGithubLoginOnAppWebhook(store, accountId)) {
        const senderId = String((payload.sender as Json)?.id || '');
        for (const identity of store.all("SELECT * FROM external_identities WHERE provider='github' AND external_actor=? AND status<>'revoked'", senderId)) {
          store.run("UPDATE external_identities SET status='revoked',credentials=NULL WHERE id=?", identity.id);
          store.run("UPDATE scoped_grants SET revoked_at=? WHERE principal_id=? AND source='github_derived'", Date.now(), identity.principal_id);
          store.run('DELETE FROM sessions WHERE identity_id=?', identity.id);
          invalidate(store, identity.principal_id, 'github.authorization_revoked');
        }
      }
      if (accepted && !duplicate && payload && (event === 'organization' && action === 'member_removed' || event === 'member' && action === 'removed')) {
        const subject = ((payload.membership as Json)?.user || payload.member || payload.user) as Json | undefined;
        for (const identity of store.all("SELECT * FROM external_identities WHERE provider='github' AND external_actor=? AND status='active'", String(subject?.id || ''))) {
          const before = activeScopes(store, identity.principal_id), now = Date.now();
          store.run("UPDATE scoped_grants SET expires_at=? WHERE principal_id=? AND source='github_derived' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?)", now, identity.principal_id, now);
          invalidateIfLost(store, identity.principal_id, before, 'github.membership_changed');
        }
      }
      const sync = accepted && !!payload && (appControl
        ? archiveInstallationEvent(store, accountId, endpointId, deliveryId, id, event, payload, bytes)
        : !duplicate && recordInstallationEvent(store, accountId, event, payload));
      const memberSync = accepted && !duplicate && payload ? markWebhookMemberCacheDirty(store, accountId, event, payload) : [];
      if (accepted && appControl) dropUninstalledIntegrations(store);
      if (accepted && !duplicate && event === 'installation' && ['deleted', 'suspend'].includes(action)) {
        const installation = payload?.installation as Json | undefined, account = installation?.account as Json | undefined;
        const ownerId = String(account?.id || '');
        store.run('UPDATE policies SET enabled=0 WHERE repository_id IN (SELECT id FROM repositories WHERE account_id=? AND owner_id=?)', accountId, ownerId);
      }
      if (accepted && !duplicate && event === 'installation_repositories' && Array.isArray(payload?.repositories_removed)) {
        for (const removed of payload.repositories_removed) if (removed && typeof removed === 'object') {
          store.run('UPDATE policies SET enabled=0 WHERE repository_id IN (SELECT id FROM repositories WHERE account_id=? AND id=?)', accountId, String(removed.id || ''));
        }
      }

      const inboxRow = shouldQueue
        ? enqueueWebhookInbox(store, {
          deliveryRecordId: id,
          accountId,
          endpointId,
          repositoryId: owner?.id ? String(owner.id) : null,
          deliveryId,
          event,
          action,
        })
        : null;

      return { status, response, sync, memberSync, queued: shouldQueue, inboxRow };
    });
  } catch (error) {
    if (body) try { removeDeliveryBody(store, body.ref); } catch {}
    throw error;
  }
}

/**
 * Convenience helper for direct in-process callers that want both Phase A acceptance and Phase B processing
 * in one call (HTTP requests in server.ts call acceptWebhook() + WebhookProcessor instead).
 */
export async function ingest(
  store: Store,
  accountId: string,
  endpointId: string,
  headers: IncomingHttpHeaders,
  bytes: Buffer,
  complete: boolean,
  githubUrl?: string,
) {
  const accepted = await acceptWebhook(store, accountId, endpointId, headers, bytes, complete);
  let response = accepted.response;
  let branchCleanup: BranchCleanupTarget | null = null;
  if (accepted.inboxRow) {
    const processed = await processWebhookDelivery(store, accepted.inboxRow, { githubUrl });
    if (processed.response) response = processed.response;
    branchCleanup = processed.branchCleanup;
  }
  return {
    status: accepted.status,
    response,
    sync: accepted.sync,
    memberSync: accepted.memberSync,
    branchCleanup,
  };
}
