import { traceStorage } from '../../dist/tasks/trace.js';

// The task_tools history triggers as v0.4.16 had them, before #1459: every state change of a runner call copied its
// request and result into task_history, or since #436 their headers and refs. Tests that model the rows of an older
// deployment record its calls under these, then get the current triggers back.
const copy = "trace_snapshot(CASE WHEN NEW.request_ref IS NULL THEN json_object('operation_id',NEW.id,'state',NEW.state,'request',NEW.request,'result',NEW.result) " +
  "ELSE json_object('operation_id',NEW.id,'state',NEW.state,'request',NEW.request,'result',NEW.result,'request_ref',NEW.request_ref,'result_ref',NEW.result_ref) END)";
const polls = "WHEN coalesce(json_extract(NEW.request,'$.request.type'),json_extract(NEW.request,'$.type'),'') NOT IN ('workspace_agent_poll','workspace_harness_poll','workspace_agent_live','workspace_agent_runtime')";

export function withLegacyOperationHistory(store, record) {
  store.db.exec('DROP TRIGGER IF EXISTS trace_task_tools_insert;DROP TRIGGER IF EXISTS trace_task_tools_update;');
  for (const [name, event] of [['insert', 'INSERT'], ['update', 'UPDATE OF state']]) store.db.exec(`CREATE TRIGGER trace_task_tools_${name} AFTER ${event} ON task_tools ${polls} BEGIN
    INSERT INTO task_history(task_id,type,data,created_at,source_ref) VALUES(NEW.task_id,'operation',${copy},strftime('%Y-%m-%dT%H:%M:%fZ','now'),'task_tools:'||NEW.id);
  END;`);
  try { return record(); } finally { traceStorage(store); }
}
