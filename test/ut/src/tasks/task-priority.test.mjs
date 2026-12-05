import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../../../../dist/storage/database.js';
import {TaskRecords} from '../../../../dist/tasks/service.js';
import {claimQueuedTask,setTaskPriority} from '../../../../dist/tasks/priority.js';
import {validateFollowupPlan,relateTasks} from '../../../../dist/tasks/followups.js';
import {TaskCommands} from '../../../../dist/tasks/commands.js';
const kind="kind='task.request'";
const pass={outcome:'pass',reason:'Actual goal complete',gaps:[],residuals:[],core_complete:true,required_evidence_complete:true,acceptable_risk:true};
const residual={key:'docs',description:'Stale E2E tooling description',evidence:'docs/known-issues.md says E2E is absent although package.json has test:e2e',impact:'Reader confusion',nonblocking_reason:'Core delivery and required journeys are verified',goal:'Correct only stale E2E tooling description',criteria:['Tooling description agrees with package.json']};
function fixture(t,path=':memory:'){
 const key=Buffer.alloc(32,7),s=new Store(path,key);t.after(()=>{try{s.close();}catch{}});
 s.run("INSERT OR IGNORE INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')");s.run("INSERT OR IGNORE INTO repositories VALUES('r','fixture/repo','o','a')");s.run("INSERT OR IGNORE INTO policies(repository_id,enabled,task_concurrency) VALUES('r',1,2)");
 const create=(id,priority='P2',status='queued')=>{s.run("INSERT INTO tasks(id,repository_id,kind,status,summary,input,priority,created_at,updated_at) VALUES(?,'r','task.request',?,?,'{}',?,?,?)",id,status,id,priority,new Date().toISOString(),new Date().toISOString());return s.get('SELECT * FROM tasks WHERE id=?',id);};
 return {s,key,create,records:new TaskRecords(s)};
}
function release(s,id,status='completed'){s.run('DELETE FROM task_claims WHERE task_id=?',id);s.run('UPDATE tasks SET status=? WHERE id=?',status,id);}
// #476: a running task is preemptable only through the role run it is executing right now; that run names the harness
// (pi can stop at its next safe point, an unknown or external backend cannot) and its start is the runtime clock.
let runSeq=0;
function running(f,id,{priority='P2',harness='pi',startedAt=Date.now()-30*60000,role='dev',claim='claim-'+id}={}){
 f.s.run("UPDATE tasks SET status='running',phase='model',claim_token=? WHERE id=?",claim,id);
 f.s.run('INSERT OR REPLACE INTO task_claims(task_id,repository_id,token,claimed_at) VALUES(?,?,?,?)',id,'r',claim,new Date().toISOString());
 if(priority)f.s.run('UPDATE tasks SET priority=? WHERE id=?',priority,id);
 const run='run-'+(++runSeq);
 f.s.run('INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,status,context_snapshot,config_snapshot,role,harness) VALUES(?,?,?,?,?,?,?,?,?,?,?)',run,id,'role',1,1,new Date(startedAt).toISOString(),'running','{}','{}',role,harness);
 return run;
}
function stage(f,id){f.records.contract(id,{goal:'Deliver bounded verified work',scope:['docs'],criteria:['Actual evidence'],endpoint:'artifact',source:{},completeness:'explicit'});return f.records.submit(id,[{kind:'report',reference:'report.md',version:'tree-'+id}],[],{summary:'Observed evidence'});}
function plan(f,id,candidate,items){f.s.run('INSERT INTO task_followup_plans VALUES(?,?,?,?,?,?)',id,candidate.id,candidate.revision,JSON.stringify(validateFollowupPlan(f.s,f.s.get('SELECT * FROM tasks WHERE id=?',id),candidate,items.map(i=>({...residual,key:i.key})),{items})),'manager:actual-decision','now');}
const decision=(key,priority='P3',action='new',task_id)=>({key,priority,action,needs:[],...(task_id?{task_id}:{}),reason:'Only optional documentation; no core flow or delivery blocked',evidence_refs:[residual.evidence]});

test('P0-P3 and FIFO use persistent tickets and not task IDs or creation timestamps',t=>{
 const f=fixture(t);f.create('z-first','P2');f.create('a-second','P2');f.create('low','P3');f.create('critical','P0');
 const a=claimQueuedTask(f.s,'r',kind,2),b=claimQueuedTask(f.s,'r',kind,2);assert.deepEqual([a.id,b.id],['critical','z-first']);assert.equal(claimQueuedTask(f.s,'r',kind,2),undefined);
 f.create('urgent','P1');assert.equal(f.s.get("SELECT status FROM tasks WHERE id='z-first'").status,'running');release(f.s,a.id);assert.equal(claimQueuedTask(f.s,'r',kind,2).id,'urgent');release(f.s,b.id);assert.equal(claimQueuedTask(f.s,'r',kind,2).id,'a-second');
});
test('a strictly higher priority task preempts one running task, which keeps its queue ticket and place',t=>{
 const f=fixture(t);f.create('solo','P2');f.create('peer','P2');f.create('tail','P3');f.create('last','P3');
 assert.equal(claimQueuedTask(f.s,'r',kind,1).id,'solo');running(f,'solo');
 const victim=f.s.get("SELECT queue_seq FROM tasks WHERE id='solo'").queue_seq;f.create('critical','P0');
 // Without preemption a full queue still waits; with it, only a strictly higher level takes the slot.
 assert.equal(claimQueuedTask(f.s,'r',kind,1),undefined);
 assert.equal(claimQueuedTask(f.s,'r',kind,1,Date.now(),[],true).id,'critical');
 assert.equal(claimQueuedTask(f.s,'r',kind,1,Date.now(),[],true),undefined);
 const queued=f.s.get("SELECT * FROM tasks WHERE id='solo'");
 assert.equal(queued.status,'queued');assert.equal(queued.error_code,'preempted_by_priority');assert.equal(queued.queue_seq,victim);assert.equal(queued.phase,'model');assert.equal(f.s.get("SELECT 1 FROM task_claims WHERE task_id='solo'"),undefined);
 // Returning to the queue keeps the ticket without writing a new queue entry: only the preemption itself is recorded.
 assert.equal(f.s.get("SELECT count(*) n FROM task_history WHERE task_id='solo' AND type='queue_entered'").n,0);
 assert.deepEqual(JSON.parse(f.s.get("SELECT data FROM task_history WHERE task_id='solo' AND type='queue_preempted'").data),{priority:'P2',sequence:victim,by:'critical',by_priority:'P0'});
 // Freed slots go in order to the tasks that kept their place, ahead of the tasks that queued after them.
 release(f.s,'critical');assert.equal(claimQueuedTask(f.s,'r',kind,1).id,'solo');
 // The preemption code describes the waiting task only: once it holds its own claim again the fault row and the console's
 // error cause must not report a healthy running task as still preempted.
 assert.equal(f.s.get("SELECT status FROM tasks WHERE id='solo'").status,'running');
 assert.equal(f.s.get("SELECT error_code FROM tasks WHERE id='solo'").error_code,null);
 release(f.s,'solo');assert.equal(claimQueuedTask(f.s,'r',kind,1).id,'peer');
});
test('preemption leaves attempt, retry counters, workspace, generation and input untouched',t=>{
 const f=fixture(t);f.create('work','P2');claimQueuedTask(f.s,'r',kind,1);running(f,'work');
 f.s.run("UPDATE tasks SET attempt=3,retry_count=2,retry_cycle_started_at=1700000000000,workspace_id='w-work',generation=4,input='{\"kept\":true}',head_sha='abc' WHERE id='work'");
 f.create('critical','P0');assert.equal(claimQueuedTask(f.s,'r',kind,1,Date.now(),[],true).id,'critical');
 const row=f.s.get("SELECT * FROM tasks WHERE id='work'");assert.equal(row.attempt,3);assert.equal(row.retry_count,2);assert.equal(row.retry_cycle_started_at,1700000000000);assert.equal(row.workspace_id,'w-work');assert.equal(row.generation,4);assert.equal(row.input,'{"kept":true}');assert.equal(row.head_sha,'abc');assert.equal(row.error_code,'preempted_by_priority');
 release(f.s,'critical');assert.equal(claimQueuedTask(f.s,'r',kind,1).id,'work');assert.equal(f.s.get("SELECT workspace_id FROM tasks WHERE id='work'").workspace_id,'w-work');
 // Resuming clears the preemption code; the counters and the workspace it kept are untouched.
 assert.notEqual(f.s.get("SELECT 1 FROM tasks WHERE id='work' AND error_code IS NULL"),undefined);
 assert.notEqual(f.s.get("SELECT 1 FROM tasks WHERE id='work' AND status='running' AND attempt=3 AND retry_count=2"),undefined);
});
// #1463: a task the safe shutdown paused keeps its place in line, and claiming it again clears the pause code.
test('a task paused for maintenance keeps its queue ticket and loses the pause code when claimed again',t=>{
 const f=fixture(t);f.create('work','P2');f.create('later','P2');claimQueuedTask(f.s,'r',kind,1);
 const ticket=f.s.get("SELECT queue_seq FROM tasks WHERE id='work'").queue_seq;
 f.s.run("DELETE FROM task_claims WHERE task_id='work'");
 f.s.run("UPDATE tasks SET status='queued',error_code='maintenance_paused',next_run_at=0 WHERE id='work'");
 assert.equal(f.s.get("SELECT queue_seq FROM tasks WHERE id='work'").queue_seq,ticket,'the paused task keeps its ticket');
 assert.equal(claimQueuedTask(f.s,'r',kind,1).id,'work','it goes before work queued after it');
 assert.deepEqual({...f.s.get("SELECT status,error_code FROM tasks WHERE id='work'")},{status:'running',error_code:null});
});
test('preemption skips publish, merging, external or unknown backends and too short a running slice',t=>{
 const f=fixture(t);f.create('work','P2');claimQueuedTask(f.s,'r',kind,1);const run=running(f,'work');f.create('critical','P0');
 const tryPreempt=()=>claimQueuedTask(f.s,'r',kind,1,Date.now(),[],true);
 f.s.run("UPDATE tasks SET phase='publish' WHERE id='work'");assert.equal(tryPreempt(),undefined);
 f.s.run("UPDATE tasks SET phase='model',publication_started=1 WHERE id='work'");assert.equal(tryPreempt(),undefined);
 f.s.run("UPDATE tasks SET publication_started=0 WHERE id='work'");
 f.s.run("INSERT INTO task_merge_requests(task_id,expected_sha,method,revision,state,next_run_at,updated_at,actor) VALUES('work','abc','squash',1,'queued',0,'now','{}')");assert.equal(tryPreempt(),undefined);
 f.s.run("DELETE FROM task_merge_requests WHERE task_id='work'");
 // An equal priority never preempts: only a strictly higher level may.
 f.s.run("UPDATE tasks SET priority='P2' WHERE id='critical'");assert.equal(tryPreempt(),undefined);f.s.run("UPDATE tasks SET priority='P0' WHERE id='critical'");
 // An external executor's own agent, an unknown backend, or a run whose backend is unrecorded cannot be stopped gracefully.
 // External harnesses and ACP agents the runner cannot interrupt losslessly, any unknown backend, and a run whose
 // backend is unrecorded are all skipped; only pi/native/process-like backends yield at a guard.
 for(const harness of ['claude_code','codex','acp','external_harness','icode','unknown_backend',null]){f.s.run('UPDATE task_runs SET harness=? WHERE id=?',harness,run);assert.equal(tryPreempt(),undefined);}
 f.s.run("UPDATE task_runs SET status='stopped' WHERE id=?",run);assert.equal(tryPreempt(),undefined);
 // A run that started a moment ago is inside its protected slice; once that has passed the same task is preemptable.
 const fresh=running(f,'work',{startedAt:Date.now()-5000});assert.equal(tryPreempt(),undefined);
 f.s.run('UPDATE task_runs SET started_at=? WHERE id=?',new Date(Date.now()-3*60000).toISOString(),fresh);assert.equal(tryPreempt().id,'critical');
});
test('changing priority joins the target tail; no-op changes preserve position; retries cannot monopolize the head',t=>{
 const f=fixture(t);f.create('one');f.create('two');f.create('three','P3');const old=f.s.get("SELECT queue_seq FROM tasks WHERE id='two'").queue_seq;
 setTaskPriority(f.s,'two','P2','No change','user:owner');assert.equal(f.s.get("SELECT queue_seq FROM tasks WHERE id='two'").queue_seq,old);
 setTaskPriority(f.s,'three','P2','Now normal scope','role:manager');assert.equal(claimQueuedTask(f.s,'r',kind,1).id,'one');release(f.s,'one','retry_wait');f.s.run("UPDATE tasks SET next_run_at=? WHERE id='one'",Date.now()+60000);
 assert.equal(claimQueuedTask(f.s,'r',kind,1).id,'two');release(f.s,'two');assert.equal(claimQueuedTask(f.s,'r',kind,1).id,'three');
});
test('unready dependencies do not hold the queue, and restart plus competing SQLite claimants preserve FIFO/capacity',t=>{
 const dir=mkdtempSync(join(tmpdir(),'priority-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const path=join(dir,'state.sqlite'),f=fixture(t,path);
 f.create('dependency','P3','paused');f.create('waiting','P0');f.s.run("UPDATE tasks SET input=? WHERE id='waiting'",JSON.stringify({wait_for_review:'dependency'}));f.create('missing','P0');f.s.run("UPDATE tasks SET input=? WHERE id='missing'",JSON.stringify({wait_for_review:'not-created'}));f.create('first');f.create('second');const sequence=f.s.get("SELECT queue_seq FROM tasks WHERE id='first'").queue_seq;
 const other=new Store(path,f.key);t.after(()=>other.close());assert.equal(other.get("SELECT queue_seq FROM tasks WHERE id='first'").queue_seq,sequence);
 assert.equal(claimQueuedTask(f.s,'r',kind,2).id,'first');assert.equal(claimQueuedTask(other,'r',kind,2).id,'second');assert.equal(claimQueuedTask(other,'r',kind,2),undefined);
});
test('QA cannot schedule urgency; residuals enter the normal queue and Manager plans may choose P3',t=>{
 const f=fixture(t);f.create('parent');const c=stage(f,'parent');const v={...pass,outcome:'pass_with_issues',residuals:[{...residual,priority:'P0'}]};const result=f.records.decide('parent',c.id,c.revision,v);assert.deepEqual(result.followups,[]);assert.equal(f.s.get("SELECT priority FROM tasks WHERE id='parent'").priority,'P2');
 f.create('second');const b=stage(f,'second');plan(f,'second',b,[decision('docs')]);const r=f.records.decide('second',b.id,b.revision,{...pass,outcome:'pass_with_issues',residuals:[residual]});assert.equal(f.s.get('SELECT priority FROM tasks WHERE id=?',r.followups[0]).priority,'P3');
 f.create('final-integration');assert.equal(claimQueuedTask(f.s,'r',kind,1).priority,'P2');
});
test('different parents/keys can supplement one issue with complete multi-source evidence and replay idempotence',t=>{
 const f=fixture(t);f.create('existing','P3');for(const [id,key] of [['parent-a','doc-claim'],['parent-b','different-wording']]){
 f.create(id);const c=stage(f,id);const d={...decision(key,'P3','supplement','existing'),issue_url:'https://github.com/fixture/repo/issues/42'};plan(f,id,c,[d]);const verdict={...pass,outcome:'pass_with_issues',residuals:[{...residual,key}]};const a=f.records.decide(id,c.id,c.revision,verdict);assert.deepEqual(a.followups,['existing']);assert.deepEqual(f.records.decide(id,c.id,c.revision,verdict).followups,['existing']);}
 assert.equal(f.s.get('SELECT count(*) n FROM tasks').n,3);assert.equal(f.s.get("SELECT count(*) n FROM task_relations WHERE target_task_id='existing'").n,2);
});
test('related and supplemental follow-ups record relations without pausing running work or creating coordinations',t=>{
 const f=fixture(t);f.create('active','P2','running');f.create('parent');const c=stage(f,'parent');plan(f,'parent',c,[decision('docs','P3','related','active')]);const result=f.records.decide('parent',c.id,c.revision,{...pass,outcome:'pass_with_issues',residuals:[residual]});assert.equal(f.s.get('SELECT status FROM tasks WHERE id=?',result.followups[0]).status,'queued');assert.equal(f.s.get('SELECT count(*) n FROM task_coordinations').n,0);
 f.create('another');const b=stage(f,'another');plan(f,'another',b,[decision('docs','P3','supplement','active')]);assert.deepEqual(f.records.decide('another',b.id,b.revision,{...pass,outcome:'pass_with_issues',residuals:[residual]}).followups,['active']);assert.equal(f.s.get('SELECT count(*) n FROM task_coordinations').n,0);assert.equal(f.s.get("SELECT priority FROM tasks WHERE id='active'").priority,'P2');const activeCandidate=stage(f,'active');assert.equal(f.records.decide('active',activeCandidate.id,activeCandidate.revision,pass).outcome,'pass');
});
test('distinct causes with the same title stay separate, and a solved issue recurs without rewriting its historical acceptance',t=>{
 const f=fixture(t);f.create('solved');const accepted=stage(f,'solved');f.records.decide('solved',accepted.id,accepted.revision,pass);f.create('parent');const c=stage(f,'parent');plan(f,'parent',c,[decision('docs','P2','supplement','solved')]);const result=f.records.decide('parent',c.id,c.revision,{...pass,outcome:'pass_with_issues',residuals:[residual]});assert.notEqual(result.followups[0],'solved');assert.equal(f.records.get('solved').acceptance.outcome,'pass');assert.equal(f.s.get("SELECT relationship FROM task_relations WHERE source_task_id=? AND target_task_id='solved'",result.followups[0]).relationship,'recurrence');
});
test('management priority/association APIs enforce project scope and retain reasons',t=>{
 const f=fixture(t);f.create('a');f.create('b');const commands=new TaskCommands(f.s),owner={id:'u',username:'u',role:'super_admin',repositories:[]};
 commands.api(owner,'POST',new URL('http://local/api/tasks/a/priority'),{priority:'P1',reason:'Core export blocks required delivery, no workaround'});assert.equal(f.records.get('a').priority.level,'P1');assert.throws(()=>commands.api(owner,'POST',new URL('http://local/api/tasks/a/priority'),{priority:'P9',reason:'urgent'}),e=>e.code==='invalid_task_priority');
 const args={key:'same-report',task_id:'b',relationship:'related',reason:'Different cause, related surface',evidence:'Observed separate failure'};assert.equal(relateTasks(f.s,f.s.get("SELECT * FROM tasks WHERE id='a'"),args).target_task_id,'b');assert.equal(relateTasks(f.s,f.s.get("SELECT * FROM tasks WHERE id='a'"),args).reused,true);
});

test('two real worker processes claim FIFO exactly once under the shared project capacity',async t=>{
 const {execFile}=await import('node:child_process'),{promisify}=await import('node:util');
 const dir=mkdtempSync(join(tmpdir(),'priority-workers-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const path=join(dir,'db'),f=fixture(t,path);f.create('z-first');f.create('a-second');f.create('third');
 const database=new URL('../../../../dist/storage/database.js',import.meta.url).href,priority=new URL('../../../../dist/tasks/priority.js',import.meta.url).href;
 const script=`import {Store} from ${JSON.stringify(database)};import {claimQueuedTask} from ${JSON.stringify(priority)};const s=new Store(process.argv[1],Buffer.alloc(32,7));const row=claimQueuedTask(s,'r',"kind='task.request'",2);console.log(JSON.stringify(row?.id??null));s.close();`;
 const outputs=await Promise.all([1,2].map(()=>promisify(execFile)(process.execPath,['--input-type=module','-e',script,path])));
 assert.deepEqual(outputs.map(r=>JSON.parse(r.stdout)).sort(),['a-second','z-first']);assert.deepEqual(f.s.all("SELECT task_id FROM task_history WHERE type='queue_claimed' ORDER BY id").map(r=>r.task_id),['z-first','a-second']);assert.equal(claimQueuedTask(f.s,'r',kind,2),undefined);
});

test('Manager cannot silently create duplicate work with a contradictory new-plus-existing-reference plan',t=>{
 const f=fixture(t);f.create('parent');f.create('existing');const candidate=stage(f,'parent');
 assert.throws(()=>validateFollowupPlan(f.s,f.s.get("SELECT * FROM tasks WHERE id='parent'"),candidate,[residual],{items:[decision('docs','P3','new','existing')]}),/followup_new_has_reference/);
});
