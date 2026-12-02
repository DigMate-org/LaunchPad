import {reviewDependencySql} from './readiness.js';
import type {Store,Row} from '../storage/database.js';
import {fail,randomId} from '../core/security.js';
import {traceEvent} from './trace.js';
import {isRepositoryNodeClaimable} from '../cluster/storage.js';

export const priorities=['P0','P1','P2','P3'] as const;
export const preemptedCode='preempted_by_priority';
// A run is protected from preemption for its first minutes: preparing the workspace, the contract and the first model
// request are spent before any work exists, and without a floor a burst of P0 tasks would bounce a task that just
// resumed, over and over. The victim resumes from its kept workspace and ticket, so the floor only has to be long
// enough to make the interruption worth it (#476).
export const preemptionMinRuntimeMs=3*60*1000;
// Backends that stop a live run at a guard safe point, between steps, and keep their workspace: the Pi SDK loop (and its
// legacy `native` id) and the process backends this runner launches. External harnesses and ACP agents (`claude_code`,
// `codex`, `acp`) and any unknown backend are owned by another executor the runner cannot interrupt losslessly, so they
// are never preempted; they finish, and the waiting task takes the slot afterwards (#476).
export const preemptableHarnesses:string[]=['pi','native','process'];
export const priorityInstructions=`Task priority is decided by Task Manager, not QA. P0: observed or credibly imminent major damage requiring immediate containment (ongoing data loss, credential exposure/unauthorized access, widespread core-service outage without an alternative). P1: a core goal or critical delivery is blocked with no acceptable workaround. P2: ordinary planned work, final integration/acceptance, or bounded defects with an acceptable workaround. P3: non-core polish, wording, or verification beyond required acceptance. Cite occurrence conditions, affected scope, evidence, workaround and delivery impact; adjectives or your own task's importance are not evidence. Missing facts default to P2 with an explicit uncertainty; credible major risk may justify containment. Higher priority takes the next free slot, and a strictly higher priority task may take the slot of a running lower priority task: that task goes back to the queue at the position it already held, without spending an attempt or a retry, and continues when a slot frees. Same-priority tasks are FIFO and never preempt each other. Changed priority joins the new priority's tail; setting the same value does not move it. Retries receive a new queue ticket when scheduled, unless the user continues a task they paused: that one resumes at the queue position it already held. A retry is eligible only after its retry time/dependencies are ready.`;
export function priorityStorage(s:Store){
 const columns=s.all('PRAGMA table_info(tasks)');
 if(!columns.some(r=>r.name==='priority'))s.db.exec("ALTER TABLE tasks ADD COLUMN priority TEXT NOT NULL DEFAULT 'P2' CHECK(priority IN ('P0','P1','P2','P3'))");
 if(!columns.some(r=>r.name==='queue_seq'))s.db.exec('ALTER TABLE tasks ADD COLUMN queue_seq INTEGER NOT NULL DEFAULT 0');
 s.db.exec(`CREATE TABLE IF NOT EXISTS task_queue_counter(id INTEGER PRIMARY KEY CHECK(id=1),value INTEGER NOT NULL);
 INSERT OR IGNORE INTO task_queue_counter VALUES(1,0);
 CREATE TABLE IF NOT EXISTS task_relations(source_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
 candidate_id TEXT NOT NULL,residual_key TEXT NOT NULL,target_task_id TEXT NOT NULL REFERENCES tasks(id),
 relationship TEXT NOT NULL,reason TEXT NOT NULL,evidence TEXT NOT NULL,issue_url TEXT,created_at TEXT NOT NULL,
 PRIMARY KEY(source_task_id,candidate_id,residual_key));
 CREATE TABLE IF NOT EXISTS task_followup_plans(task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,candidate_id TEXT NOT NULL,
 revision INTEGER NOT NULL,plan TEXT NOT NULL,manager_ref TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(task_id,candidate_id));
 CREATE INDEX IF NOT EXISTS task_queue_fifo ON tasks(priority,queue_seq,id);
 CREATE TRIGGER IF NOT EXISTS task_queue_insert AFTER INSERT ON tasks BEGIN
 UPDATE task_queue_counter SET value=value+1 WHERE id=1;
 UPDATE tasks SET queue_seq=(SELECT value FROM task_queue_counter WHERE id=1) WHERE id=NEW.id;
 END;`);
 // A queue ticket is a place in line, and protected state keeps it: a task the user paused (`user_pause`) resumes where
 // it stood, and a task a higher priority task preempted (#476) or a safe shutdown paused (#1463) does too, while a task
 // that fails and retries takes a new ticket like new work. A draft created paused never held a place, so starting it
 // joins the tail; a new configuration is a replan (its attempt moves on) and does too.
 // The trigger is rebuilt on start so a database created before this rule gets it as well. Another worker can open
 // this database concurrently, so the DROP and the CREATE must commit together: otherwise an update can land in the
 // gap and skip re-ticketing, or a second opener can meet `trigger task_queue_reentry already exists`.
 s.transaction(()=>s.db.exec(`DROP TRIGGER IF EXISTS task_queue_reentry;
 CREATE TRIGGER task_queue_reentry AFTER UPDATE OF status,priority ON tasks
 WHEN OLD.priority<>NEW.priority OR (OLD.status<>NEW.status AND NEW.status IN ('queued','retry_wait','waiting_configuration','waiting_environment','waiting_pr_head')
   AND NOT (OLD.status='paused' AND coalesce(OLD.error_code,'')='user_pause' AND NEW.attempt=OLD.attempt)
   AND NOT (coalesce(NEW.error_code,'') IN ('preempted_by_priority','maintenance_paused') AND NEW.attempt=OLD.attempt AND NEW.priority=OLD.priority)) BEGIN
 UPDATE task_queue_counter SET value=value+1 WHERE id=1;
 UPDATE tasks SET queue_seq=(SELECT value FROM task_queue_counter WHERE id=1) WHERE id=NEW.id;
 INSERT INTO task_history(task_id,type,data,created_at) VALUES(NEW.id,'queue_entered',json_object('priority',NEW.priority,'previous_status',OLD.status,'status',NEW.status,'sequence',(SELECT value FROM task_queue_counter WHERE id=1)),strftime('%Y-%m-%dT%H:%M:%fZ','now'));
 END;`));
 // Migrate once in chronological order; reopening the database never moves existing queue entries.
 s.transaction(()=>{for(const r of s.all('SELECT id FROM tasks WHERE queue_seq=0 ORDER BY julianday(created_at),id')){
 s.run('UPDATE task_queue_counter SET value=value+1 WHERE id=1');s.run('UPDATE tasks SET queue_seq=(SELECT value FROM task_queue_counter WHERE id=1) WHERE id=?',r.id);
 }});
}
export function setTaskPriority(s:Store,id:string,priority:unknown,reason:unknown,actor:string){
 if(!priorities.includes(priority as any)||typeof reason!=='string'||!reason.trim()||reason.length>8000)fail(400,'invalid_task_priority');
 const name='priority_'+randomId();s.db.exec('SAVEPOINT '+name);try{const result=(()=>{const old=s.get('SELECT priority FROM tasks WHERE id=?',id);if(!old)fail(404,'task_not_found');
 if(old!.priority!==priority){s.run('UPDATE tasks SET priority=? WHERE id=?',String(priority),id);traceEvent(s,id,'priority_changed',{previous:old!.priority,priority,reason},null,actor);}
 return s.get('SELECT priority,queue_seq FROM tasks WHERE id=?',id)!;})();s.db.exec('RELEASE '+name);return result;}catch(e){s.db.exec('ROLLBACK TO '+name);s.db.exec('RELEASE '+name);throw e;}
}
export const queueEligible="status IN ('queued','retry_wait','waiting_configuration','waiting_environment','waiting_pr_head') AND next_run_at<=? AND "+reviewDependencySql;
/** Claim the current first eligible row under a write transaction, not a stale pre-read list. */
export function claimQueuedTask(s:Store,repo:string,kinds:string,limit:number,now=Date.now(),excluded:string[]=[],preempt=false):Row|undefined{
 return s.transaction(()=>{
 if(s.get("SELECT 1 FROM environment_operations WHERE repository_id=? AND state='pending'",repo))return;
 if(s.get('SELECT 1 FROM project_environments WHERE repository_id=? AND toolchain_pending=1',repo))return;
 if(!isRepositoryNodeClaimable(s,repo))return;
 const exclusion=excluded.length?' AND id NOT IN ('+excluded.map(()=>'?').join(',')+')':'';
 const next=()=>s.get(`SELECT * FROM tasks WHERE repository_id=? AND ${kinds} AND ${queueEligible}${exclusion} ORDER BY priority,queue_seq,id LIMIT 1`,repo,now,...excluded);
 const claimed=s.get("SELECT count(*) n FROM task_claims c JOIN tasks t ON t.id=c.task_id WHERE c.repository_id=? AND t.status='running'",repo)!.n;
 const task=next();if(!task)return;
 if(claimed>=limit){
   if(!preempt)return;
   // The victim gives up its slot and its claim in this same transaction (#476), so the higher priority task below takes
   // the freed capacity at once and no other claim can slip in between.
   // The tasks this process already runs are the candidates, not the exclusions: a victim is a running task there.
   const victim=preemptionVictim(s,repo,task.priority,now);
   if(!victim||!preemptVictim(s,victim,task,now))return;
 }
 const token=randomId();s.run('DELETE FROM task_claims WHERE task_id=?',task.id);s.run('INSERT OR IGNORE INTO task_claims(task_id,repository_id,token,claimed_at) VALUES(?,?,?,?)',task.id,repo,token,new Date(now).toISOString());
 if(s.get('SELECT token FROM task_claims WHERE task_id=?',task.id)?.token!==token)return;
 // The preemption and maintenance-pause codes belong to the waiting state they explain: claiming the task again clears
 // them, so a running task no longer reports the fault row and error cause of a task that gave up its slot (#476, #1463).
 s.run("UPDATE tasks SET claim_token=?,status='running',error_code=CASE WHEN error_code IN (?,'maintenance_paused') THEN NULL ELSE error_code END,updated_at=? WHERE id=?",token,preemptedCode,new Date(now).toISOString(),task.id);
 traceEvent(s,task.id,'queue_claimed',{priority:task.priority,sequence:task.queue_seq},null,'scheduler');
 return {...task,claim_token:token,status:'running'};
 });
}
/** The running task a waiting one may take the slot of, or undefined when none may be interrupted (#476). */
function preemptionVictim(s:Store,repo:string,waiting:string,now:number):Row|undefined{
 const merging=s.hasTable('task_merge_requests')?" AND NOT EXISTS (SELECT 1 FROM task_merge_requests m WHERE m.task_id=t.id AND m.state IN ('waiting','integrating','queued','merged','cancelling'))":'';
 // Only a strictly lower priority gives way (`t.priority>?` over P0..P3), the lowest first and, within a level, the one
 // that started last; a run inside its protected slice, in publish, or on a backend that cannot stop gracefully is skipped.
 return s.get(`SELECT t.id,t.priority,t.queue_seq,c.token FROM tasks t
  JOIN task_claims c ON c.task_id=t.id AND c.repository_id=t.repository_id
  JOIN task_runs r ON r.id=(SELECT id FROM task_runs WHERE task_id=t.id AND status='running' AND role IS NOT NULL ORDER BY started_at DESC,rowid DESC LIMIT 1)
  WHERE t.repository_id=? AND t.status='running' AND t.priority>?
  AND coalesce(t.phase,'')<>'publish' AND coalesce(t.publication_started,0)=0${merging}
  AND r.harness IN (${preemptableHarnesses.map(()=>'?').join(',')}) AND r.started_at<=?
  ORDER BY t.priority DESC,r.started_at DESC,t.id LIMIT 1`,repo,waiting,...preemptableHarnesses,new Date(now-preemptionMinRuntimeMs).toISOString());
}
/** Send the victim back to the queue at its own ticket, keeping its attempt, workspace and configuration. */
function preemptVictim(s:Store,victim:Row,by:Row,now:number):boolean{
 const iso=new Date(now).toISOString();
 s.run(`UPDATE tasks SET status='queued',claim_token=NULL,error_code=?,next_run_at=?,updated_at=?
  WHERE id=? AND status='running' AND claim_token=? AND priority=? AND coalesce(phase,'')<>'publish'`,preemptedCode,now,iso,victim.id,victim.token,victim.priority);
 const queued=s.get('SELECT status,claim_token FROM tasks WHERE id=?',victim.id);
 if(queued?.status!=='queued'||queued.claim_token!==null)return false;
 s.run('DELETE FROM task_claims WHERE task_id=? AND token=?',victim.id,victim.token);
 // No `queue_entered`: the ticket is the one it held. The history says why it gave up the slot and to whom.
 traceEvent(s,victim.id,'queue_preempted',{priority:victim.priority,sequence:victim.queue_seq,by:by.id,by_priority:by.priority},null,'scheduler');
 return true;
}

export function taskRelations(s:Store,id:string,offset=0){
 const total=s.get('SELECT count(*) n FROM task_relations WHERE source_task_id=? OR target_task_id=?',id,id)!.n;
 const items=s.all('SELECT * FROM task_relations WHERE source_task_id=? OR target_task_id=? ORDER BY created_at DESC,source_task_id,candidate_id,residual_key LIMIT 20 OFFSET ?',id,id,offset);
 return {items,total,next_offset:offset+items.length<total?offset+items.length:null};
}
