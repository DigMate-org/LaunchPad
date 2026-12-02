import type { CreateOption, EventInput } from '../dispatch/store.js';
import type { Row, Store } from './database.js';
import { deliveryBody, transientBodyError } from './webhook-bodies.js';
import { atomic, TrajectoryError } from './trajectories.js';

type Merge = NonNullable<EventInput['merge']>;
type ObjectValue = Record<string, any>;
type DeliveryRef = {
  $dispatchDelivery: string;
  keys?: string[];
  aliases?: Record<string, string>;
  extra?: string;
};
type BlobRef = { $dispatchBlob: string };
type DispatchUpdate = { $dispatchMerge: string; at?: string };
const json = (value: unknown) => JSON.stringify(value);
const object = (value: unknown): value is ObjectValue => !!value && typeof value === 'object' && !Array.isArray(value);
const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const optionKeys = ['input', 'requests'];
const mergeKeys = ['data', 'trigger'];
const updateScope = 'dispatch-merge-reference';
const updateRefs = new WeakMap<object, DispatchUpdate>();

function deliveryPayload(store: Store, repositoryId: string, id: string): ObjectValue {
  const row = store.get(`SELECT payload,payload_ref,payload_sha256,payload_removed_at,dispatch_payload_sha256
    FROM deliveries WHERE id=? AND repository_id=? AND status='accepted'`, id, repositoryId);
  if (!row || (row.payload_removed_at && !row.dispatch_payload_sha256)) throw new Error('dispatch_delivery_unavailable');
  const value = row.dispatch_payload_sha256
    ? store.trajectories.getBlob(row.dispatch_payload_sha256)
    : JSON.parse(deliveryBody(store, row).toString('utf8'));
  if (!object(value)) throw new Error('dispatch_delivery_invalid');
  return value;
}

const deliveryRef = (value: unknown): value is DeliveryRef => object(value) && typeof value.$dispatchDelivery === 'string';
const blobRef = (value: unknown): value is BlobRef => object(value) && Object.keys(value).length === 1 && hash(value.$dispatchBlob);
const deliveryKey = (ref: DeliveryRef, key: string): string => ref.aliases && Object.hasOwn(ref.aliases, key) ? ref.aliases[key]! : key;

/** One viewer of the two dispatch documents. Small metadata can be read without loading a payload. */
export function dispatchPayloads(store: Store, event: Row) {
  const repositoryId = String(event.repository_id);
  let delivery: ObjectValue | undefined;
  const unpack = (value: any): any => {
    if (blobRef(value)) return store.trajectories.getBlob(value.$dispatchBlob);
    if (!deliveryRef(value)) throw new Error('dispatch_payload_ref_invalid');
    if (value.$dispatchDelivery !== event.delivery_id) throw new Error('dispatch_delivery_mismatch');
    delivery ??= deliveryPayload(store, repositoryId, value.$dispatchDelivery);
    if (!value.keys) return structuredClone(delivery);
    const body = delivery, extra = value.extra ? store.trajectories.getBlob(value.extra) as ObjectValue : {};
    return Object.fromEntries(value.keys.map(key => [key, Object.hasOwn(extra, key) ? extra[key] : structuredClone(body[deliveryKey(value, key)])]));
  };
  const readOptions = () => JSON.parse(String(event.options || '[]')) as CreateOption[];
  const readMerge = () => event.merge ? JSON.parse(String(event.merge)) as Merge : null;
  const restore = (value: ObjectValue, keys: string[]) => {
    const restored = { ...value };
    for (const key of keys) if (Object.hasOwn(restored, key + '_ref')) {
      restored[key] = unpack(restored[key + '_ref']);
      delete restored[key + '_ref'];
    }
    return restored;
  };
  let values: CreateOption[] | undefined;
  return {
    options: (metadataOnly = false) => metadataOnly ? readOptions() : values ??= readOptions().map(option => {
      return object(option?.spec) ? { ...option, spec: restore(option.spec, optionKeys) } as CreateOption : option;
    }),
    merge: (metadataOnly = false): Merge | null => {
      const merged = readMerge();
      return !merged || metadataOnly ? merged : restore(merged, mergeKeys) as Merge;
    },
  };
}

export function hasInlineDispatchPayload(options: CreateOption[], merge: Merge | null): boolean {
  return options.some(option => object(option?.spec) && optionKeys.some(key => (option.spec as ObjectValue)[key] != null))
    || !!merge && mergeKeys.some(key => (merge as ObjectValue)[key] != null);
}

/** A matching delivery field needs only its key. Values added or enriched by dispatch are content-addressed. */
export function storeDispatchPayloads(
  store: Store, repositoryId: string, deliveryId: string | null, options: CreateOption[], merge: Merge | null,
  archivedBody?: ObjectValue,
) {
  if (!hasInlineDispatchPayload(options, merge)) return { options: json(options), merge: merge ? json(merge) : null, blobs: [] };
  let body = archivedBody;
  if (!body && deliveryId) {
    try { body = deliveryPayload(store, repositoryId, deliveryId); }
    catch (error) {
      // A legacy option can outlive its delivery. It still carries the value to store safely as a blob.
      if (transientBodyError(error)) throw error;
    }
  }
  const blobs = new Set<string>();
  const stored = new Map<string, string>();
  const put = (value: unknown, text = json(value)) => {
    let ref = stored.get(text);
    if (!ref) {
      ref = store.trajectories.putBlob(value, repositoryId).$blob;
      stored.set(text, ref);
      blobs.add(ref);
    }
    return ref;
  };
  const whole = body && json(body);
  const pack = (value: any, matchObject = false): any => {
    const serialized = json(value);
    if (body && deliveryId && object(value)) {
      if (serialized === whole) return { $dispatchDelivery: deliveryId };
      const extra = [], aliases = [];
      const keys = Object.keys(value), rawObject = body.issue ? 'issue' : 'pull_request';
      for (const key of keys) {
        const source = matchObject && key === 'object' ? rawObject : key;
        if (!Object.hasOwn(body, source) || json(value[key]) !== json(body[source])) extra.push([key, value[key]]);
        else if (key !== source) aliases.push([key, source]);
      }
      if (extra.length < keys.length) return {
        $dispatchDelivery: deliveryId, keys,
        ...(aliases.length ? { aliases: Object.fromEntries(aliases) } : {}),
        ...(extra.length ? { extra: put(Object.fromEntries(extra)) } : {}),
      };
    }
    return { $dispatchBlob: put(value, serialized) };
  };
  const externalize = (value: ObjectValue, keys: string[]) => {
    const stored = { ...value };
    for (const key of keys) if (stored[key] != null) {
      stored[key + '_ref'] = pack(stored[key], key === 'data');
      delete stored[key];
    }
    return stored;
  };
  const storedOptions = options.map(option => object(option?.spec) ? { ...option, spec: externalize(option.spec, optionKeys) } : option);
  const storedMerge = merge ? externalize(merge, mergeKeys) : null;
  return { options: json(storedOptions), merge: storedMerge ? json(storedMerge) : null, blobs: [...blobs] };
}

/** Explicit webhook expiry retains only the archival fields still used by dispatch. */
export function retainDispatchDelivery(store: Store, row: Row): string | null {
  if (!row.repository_id) return null;
  const events = store.all(`SELECT options,merge FROM dispatch_events WHERE delivery_id=? AND repository_id=?
    AND (instr(options,'"$dispatchDelivery":')>0 OR instr(merge,'"$dispatchDelivery":')>0)`, row.id, row.repository_id);
  let whole = false;
  const keys = new Set<string>();
  for (const event of events) {
    const payloads = dispatchPayloads(store, event);
    const merge = payloads.merge(true) as ObjectValue | null;
    const refs = [...payloads.options(true).flatMap(option => optionKeys.map(key => (option?.spec as ObjectValue | undefined)?.[key + '_ref'])),
      ...mergeKeys.map(key => merge?.[key + '_ref'])];
    for (const ref of refs) {
      if (!deliveryRef(ref) || ref.$dispatchDelivery !== row.id) continue;
      if (!ref.keys) { whole = true; break; }
      const extra = ref.extra ? store.trajectories.getBlob(ref.extra) as ObjectValue : {};
      for (const key of ref.keys) if (!Object.hasOwn(extra, key)) keys.add(deliveryKey(ref, key));
    }
    if (whole) break;
  }
  if (!whole && !keys.size) return null;
  const repositoryId = String(row.repository_id), body = deliveryPayload(store, repositoryId, String(row.id));
  return store.trajectories.putBlob(whole ? body : Object.fromEntries(Object.entries(body).filter(([key]) => keys.has(key))), repositoryId).$blob;
}

export function dispatchUpdateRef(store: Store, eventId: string): DispatchUpdate {
  // Task input can also carry user values. Only references issued by the control plane may load another row.
  return { $dispatchMerge: store.secrets.seal({ eventId }, updateScope) };
}

export function resolvedDispatchUpdate(store: Store, value: any): any {
  if (!object(value) || typeof value.$dispatchMerge !== 'string' || Object.keys(value).some(key => key !== '$dispatchMerge' && key !== 'at')) return value;
  let eventId: unknown;
  try { ({ eventId } = store.secrets.open(value.$dispatchMerge, updateScope)); }
  catch { return value; }
  if (typeof eventId !== 'string') return value;
  const event = store.get('SELECT repository_id,delivery_id,merge FROM dispatch_events WHERE id=?', eventId);
  const merge = event && dispatchPayloads(store, event).merge();
  if (!merge) throw new Error('dispatch_merge_unavailable');
  const data = { ...merge.data, ...(Object.hasOwn(value, 'at') ? { at: value.at } : {}) };
  updateRefs.set(data, value as DispatchUpdate);
  return data;
}

export const storedDispatchUpdate = (value: any): any => object(value) ? updateRefs.get(value) ?? value : value;

export const inlineReviewUpdateBytes = 2048;
const reviewUpdateHash = (value: unknown) => object(value) && Object.keys(value).length === 1 && hash(value.$reviewBody) ? String(value.$reviewBody) : null;

/** A review update may be either an older inline row, a dispatch merge reference or a standalone body. */
export function dispatchUpdateData(store: Store, text: unknown, invalid?: (raw: string) => unknown): any {
  let raw = String(text);
  const parse = () => {
    try { return JSON.parse(raw); } catch (error) { if (!invalid) throw error; return invalid(raw); }
  };
  let value = parse();
  const ref = reviewUpdateHash(value);
  if (ref) {
    const stored = store.trajectories.getBlob(ref);
    if (typeof stored !== 'string') throw new TrajectoryError('trajectory_corrupt', 'invalid review update body');
    raw = stored;
    value = parse();
  }
  return resolvedDispatchUpdate(store, value);
}

export function storeReviewUpdate(store: Store, repository: string, raw: string) {
  if (!repository || Buffer.byteLength(raw) <= inlineReviewUpdateBytes) return { data: raw };
  // Existing compact references are below the threshold. Leave any older padded form alone too.
  let value: unknown;
  try { value = JSON.parse(raw); } catch { /* Preserve the raw text for legacy fallback readers. */ }
  if (reviewUpdateHash(value) || object(value) && typeof value.$dispatchMerge === 'string'
    && Object.keys(value).every(key => key === '$dispatchMerge' || key === 'at')) return { data: raw };
  const hash = store.trajectories.putBlob(raw, repository).$blob;
  return { data: json({ $reviewBody: hash }), hash };
}

export function insertReviewUpdate(store: Store, taskId: string, repository: string, eventKey: string, value: unknown) {
  const raw = json(value);
  const insert = (data: string) => store.run('INSERT OR IGNORE INTO review_updates(task_id,event_key,data) VALUES(?,?,?)', taskId, eventKey, data);
  if (!repository || Buffer.byteLength(raw) <= inlineReviewUpdateBytes) return insert(raw);
  return atomic(store.db, () => insert(storeReviewUpdate(store, repository, raw).data));
}
