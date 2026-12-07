import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { openDatabase } from "./sqlite.js";
import { ChatStore } from "./chats.js";
import { PreferenceStore, extractPreferences } from "./preferences.js";
import { captureSuppressionsFromText, filterUnsuppressed } from "./capture-guard.js";
import { detectCorrection, proposeCorrection, withoutCorrectedRules } from "./corrections.js";
import { readDashboardConfig } from "./dashboard.js";
import { channels, channelsForNameGate } from "./channels.js";
import { errorReason, loadBridgeState } from "./telegram.js";
import { readActivity, recordActivity } from "./activity.js";
import { writeEpisode, type EpisodeChat } from "./episodes.js";
import { drainBackgroundTasks } from "./background.js";
import { drainCodingTasks, type CodingTask } from "./coding.js";
import { drainEngineTasks, type EngineTask } from "./engine.js";
import { drainParallelJobs } from "./parallel-coding.js";
import { revisitDueLoops, type LoopRevisitResult } from "./loop-revisit.js";
import type { GoldfishChangeInput, GoldfishRecord } from "./goldfish.js";
import { assessDelivery } from "./worthiness.js";
import { runSkillCurator } from "./skill-author.js";
import { compileSchedule, nextCronRun, ownerTimezone, scriptArgv, scriptCommandNames, validateTimezone } from "./schedule.js";
import { assertDeliveryAttempts, assertDeliveryChannelId, assertDeliveryQueuedAt, assertDeliveryRecovered, assertDeliveryStatus, assertDeliveryText, markAttemptFailed, markDelivered, markSuppressed, pendingDeliveries, queueDelivery, readDeliveries } from "./delivery-outbox.js";
import { execFile } from "node:child_process";

// Heartbeats: SAM's scheduled self-maintenance and self-directed work.
// Every tick does two things:
//  1. Consolidation - scan new user messages across chats, capture preferences,
//     and promote the ones that earned it into law. This is how SAM's memory
//     updates itself instead of waiting to be told twice.
//  2. Due jobs - standing prompts ("check the stack, flag changes") executed as
//     real chat turns under a profile, with the reply optionally delivered to a
//     channel. A heartbeat is a chat SAM has with itself on a timer.
// Every tick appends to .sam/heartbeats.jsonl, so the engine room is auditable.
export interface HeartbeatJob { id:string; name:string; minutes:number; profile:string; prompt:string; channelId:string|null; enabled:boolean; lastRun:string|null;
 // Real cron (Phase C item 1): every field below is optional and
 // absent on legacy interval jobs, which read exactly as before.
 // cron set = the job fires on a wall-clock schedule in timezone;
 // schedule keeps the owner's original phrase; mode "script" runs
 // an allowlisted no-agent command instead of a model turn;
 // createdAt anchors a cron job's first next-run computation.
 // onceAt (Telegram reminder gaps, 2026-11-10): a one-shot job -
 // the absolute UTC instant it fires, after which the tick that
 // ran it removes the job (self-retiring; see runHeartbeat).
 cron?:string|null; schedule?:string|null; timezone?:string; mode?:"agent"|"script"; script?:string|null; createdAt?:string; onceAt?:string|null }
function jobsPath(root:string){return join(resolve(root),".sam","heartbeat-jobs.json");}
function jobsDbPath(root:string){return join(resolve(root),".sam","heartbeat-jobs.db");}
function statePath(root:string){return join(resolve(root),".sam","heartbeat-state.json");}
function stateDbPath(root:string){return join(resolve(root),".sam","heartbeat-state.db");}
function logPath(root:string){return join(resolve(root),".sam","heartbeats.jsonl");}
// State convergence (UNIFICATION item 4, second store): the job
// store is SQLite (.sam/heartbeat-jobs.db, the actions pattern),
// one row per job holding the job's full JSON (the optional
// schedule fields evolve; the row is the record). The old
// heartbeat-jobs.json was rewritten whole on every create, every
// remove, and every tick that advanced a lastRun or retired a
// one-shot - and three processes write this store (the dashboard
// executing approved proposals, the CLI, the heartbeat tick), so
// two writers holding the same snapshot silently lost the second
// one's change. Here each mutation is a single-row INSERT,
// UPDATE, or DELETE, and connections carry a busy_timeout (the
// F1 cross-process lock seam) so a writer waits out a peer's
// transaction instead of dying on "database is locked". First
// open imports a legacy heartbeat-jobs.json in file order and
// renames it heartbeat-jobs.json.migrated - imported, never
// deleted; a malformed file imports nothing and is left in
// place. A pure read on an install with neither file creates
// nothing, so read-only audits stay read-only. The P9 backup
// snapshots every .sam/*.db generically, so the migrated store
// is carried with no backup change.
// Heartbeat stores failure visibility (gap found 2026-11-16,
// hourly run 03:04): this module carries TWO stores of its own
// - the jobs store above and the state store below - and every
// touch of both opened them raw. A dead heartbeat-jobs.db or
// heartbeat-state.db threw into whichever catch wrapped the
// caller with the seam unnamed (the heartbeat-log-failed kind
// covers the heartbeats.jsonl log appends, not these stores),
// and no heartbeat-jobs-store-failed or
// heartbeat-state-store-failed kind existed, so the class was
// uncountable, and any reader folding a dead jobs store as no
// jobs would silently retire every standing job dressed as an
// install that never had any, while a reader folding a dead
// state store as empty state would revert every consolidation
// watermark and every P3 diff baseline, so captured messages
// re-scan and the frozen stack re-announces as changed. Now
// each store's touches own their failure (the subagents
// precedent, helpers in this module): a failed touch ledgers
// ONE line of its store's kind (phase read for heartbeatJobs /
// loadState, write for insertJob / updateJobRow / deleteJobRow
// / saveState; actor sam; the verbatim reason collapsed and
// capped; never any job or state record - prompts and diff
// baselines are the jobs' data, not failure data), tags the
// error, and rethrows exactly, so every caller's handling is
// unchanged and reads still fail closed. A touch already
// ledgered by an inner door keeps its one line and gains no
// second (updateHeartbeatJob and removeHeartbeatJob ride
// heartbeatJobs then their write door; heartbeatState rides
// loadState). The exists checks stay outside the seams: an
// absent store still reads as no jobs / empty state with no
// line and creates nothing, torn state rows still parse
// forgiving, and a malformed legacy file still imports
// nothing - only the store touch is guarded. The jobs store's
// integrity throws at the read seam (a torn job row, the >32
// guard) ledger as read failures, because the store's own
// content is the failure there; caller-input validations
// (duplicate name, the createJob shape rules) ledger nothing
// beyond the store touch that carries them.
export type HeartbeatJobsStorePhase = "read" | "write";

export function heartbeatJobsStoreFailureSummary(phase: HeartbeatJobsStorePhase, reason: string): string {
  const clean = reason.replace(/\s+/g, " ").trim() || "unknown error";
  return ("Heartbeat jobs store " + phase + " failed: " + clean).slice(0, 200);
}

/**
 * The reason a heartbeat-jobs-store-failed line carries (census sprint
 * 2026-11-17): recordHeartbeatJobsStoreFailure took error.message alone,
 * discarding error.cause, so a failure whose wrapper hid
 * its cause was countable but never diagnosable. Now it
 * composes through errorReason (the 04:04 bridge seam):
 * causeless errors keep their plain message, a non-Error
 * reads through String, bot-token segments are redacted,
 * and no record content ever enters the line. */
export function heartbeatJobsStoreFailureReason(error: unknown): string {
  return errorReason(error);
}

export function recordHeartbeatJobsStoreFailure(root: string, phase: HeartbeatJobsStorePhase, error: unknown): void {
  const reason = heartbeatJobsStoreFailureReason(error);
  recordActivity(root, "sam", "heartbeat-jobs-store-failed", heartbeatJobsStoreFailureSummary(phase, reason));
}

function tagHeartbeatJobsStoreLedgered(error: unknown): void {
  if (error !== null && (typeof error === "object" || typeof error === "function")) {
    (error as { heartbeatJobsStoreLedgered?: boolean }).heartbeatJobsStoreLedgered = true;
  }
}

export function isHeartbeatJobsStoreLedgered(error: unknown): boolean {
  return error !== null && (typeof error === "object" || typeof error === "function")
    && (error as { heartbeatJobsStoreLedgered?: boolean }).heartbeatJobsStoreLedgered === true;
}

function failHeartbeatJobsStore(root: string, phase: HeartbeatJobsStorePhase, error: unknown): never {
  if (!isHeartbeatJobsStoreLedgered(error)) recordHeartbeatJobsStoreFailure(root, phase, error);
  tagHeartbeatJobsStoreLedgered(error);
  throw error;
}

function openJobsStoreGuarded(root: string, phase: HeartbeatJobsStorePhase): Database.Database {
  try { return openJobsStore(root); }
  catch (error) { failHeartbeatJobsStore(root, phase, error); }
}
function openJobsStore(root:string):Database.Database{
 mkdirSync(join(resolve(root),".sam"),{recursive:true});
 const db=openDatabase(jobsDbPath(root));
 db.exec("CREATE TABLE IF NOT EXISTS heartbeat_jobs (id TEXT PRIMARY KEY, data TEXT NOT NULL)");
 migrateLegacyJobs(db,root);
 return db;
}
function migrateLegacyJobs(db:Database.Database,root:string):void{
 const {n}=db.prepare("SELECT COUNT(*) AS n FROM heartbeat_jobs").get() as {n:number};
 if(n>0)return;
 const file=jobsPath(root);
 if(!existsSync(file))return;
 let data:unknown;
 try{data=JSON.parse(readFileSync(file,"utf8"));}catch{return;}
 if(!Array.isArray(data))return;
 const insert=db.prepare("INSERT OR IGNORE INTO heartbeat_jobs (id, data) VALUES (?, ?)");
 const importAll=db.transaction((rows:unknown[])=>{
  for(const raw of rows){
   if(!raw||typeof raw!=="object")continue;
   const job=raw as Partial<HeartbeatJob>;
   if(typeof job.id!=="string"||!job.id)continue;
   insert.run(job.id,JSON.stringify(job));
  }
 });
 importAll(data);
 renameSync(file,file+".migrated");
}
export function heartbeatJobs(root:string):HeartbeatJob[]{
 if(!existsSync(jobsDbPath(root))&&!existsSync(jobsPath(root)))return [];
 const db=openJobsStoreGuarded(root,"read");
 try{
  const rows=db.prepare("SELECT data FROM heartbeat_jobs ORDER BY rowid").all() as Array<{data:string}>;
  const items=rows.map(r=>JSON.parse(r.data) as HeartbeatJob);
  if(items.length>HEARTBEAT_JOB_LIMIT)throw Error("Invalid heartbeat jobs file");
  return items;
 }catch(error){failHeartbeatJobsStore(root,"read",error);}
 finally{db.close();}
}
function insertJob(root:string,job:HeartbeatJob){const db=openJobsStoreGuarded(root,"write");try{db.prepare("INSERT INTO heartbeat_jobs (id, data) VALUES (?, ?)").run(job.id,JSON.stringify(job));}catch(error){failHeartbeatJobsStore(root,"write",error);}finally{db.close();}}
function updateJobRow(root:string,job:HeartbeatJob){const db=openJobsStoreGuarded(root,"write");try{db.prepare("UPDATE heartbeat_jobs SET data = ? WHERE id = ?").run(JSON.stringify(job),job.id);}catch(error){failHeartbeatJobsStore(root,"write",error);}finally{db.close();}}
function deleteJobRow(root:string,id:string):boolean{const db=openJobsStoreGuarded(root,"write");try{return db.prepare("DELETE FROM heartbeat_jobs WHERE id = ?").run(id).changes>0;}catch(error){failHeartbeatJobsStore(root,"write",error);}finally{db.close();}}
// The store's own update door: patch one job's record in place
// (the tick's lastRun advances ride updateJobRow directly; this
// is the named seam for operator/test mutations, so nothing ever
// needs to write around the store).
export function updateHeartbeatJob(root:string,id:string,patch:Partial<HeartbeatJob>):HeartbeatJob|null{
 const job=heartbeatJobs(root).find(j=>j.id===id);
 if(!job)return null;
 const next:HeartbeatJob={...job,...patch,id:job.id};
 updateJobRow(root,next);
 return next;
}
export const HEARTBEAT_JOB_LIMIT = 32;
/** The ONE source for why a new heartbeat job cannot be created:
 *  the store is at its job limit, or the name is already taken.
 *  createJob throws it at creation time, and the ONE gate's
 *  heartbeat validation throws the identical text at proposal
 *  time - the live store sits at the limit, so without the
 *  proposal-time check every heartbeat card was a dead card
 *  whose approval could only fail in createJob. Null means a
 *  job with this name can be created. */
export function heartbeatCreationBlocker(root:string,name:string):string|null{
 const items=heartbeatJobs(root);
 if(items.some(j=>j.name===name))return "A heartbeat job named \""+name+"\" already exists - a new job needs a fresh name, or the existing job retired first.";
 if(items.length>=HEARTBEAT_JOB_LIMIT)return "The heartbeat store already holds "+HEARTBEAT_JOB_LIMIT+" jobs, the limit - retire a job before adding another, or the operator raises the limit.";
 return null;
}
/** The ONE source for why a heartbeat job cannot name this
 *  delivery channel: the value names no channel in the
 *  registry, so a job created with it would queue every
 *  changed output in the delivery outbox and fail at
 *  deliverToChannel ("Delivery channel not found") across
 *  ticks until the outbox settles it failed - created on
 *  paper, delivered nowhere. A value reads no blocker when
 *  it names a registered channel by id OR by exact name
 *  (channel names are unique - addChannel refuses a
 *  duplicate - and every other channel door accepts the
 *  name: the brief and self-work installers resolve by id
 *  or name, the bind / pair doors find by idOrName, and
 *  the connector pin doors resolved the same two-shape
 *  field at 17:04); heartbeatChannelId resolves a passing
 *  name or id to the id, so every door stores the id
 *  through the same source. The refusal lists the
 *  registry as name (id) and, when exactly one registered
 *  name matches the bad value folded for case and
 *  separators, names that correction. The ONE gate's
 *  heartbeat validation throws this text at proposal time
 *  and both CLI doors (heartbeats add / schedule) throw
 *  it before creating anything; proposeAction resolves a
 *  named channel to its id in the stored card detail, so
 *  execution delivers exactly as an id-named proposal
 *  does. The store itself stays permissive by design: a
 *  channel can be removed AFTER a job names it, and that
 *  job's deliveries must queue and fail in the outbox,
 *  never silently - creation doors are where the check
 *  belongs. A stored channel whose name is not a string
 *  never folds: the fold filter skips it (it can never
 *  match a string target) and the listing renders it
 *  through heartbeatChannelFailureName, so one misshapen
 *  row cannot wedge the gate for the well-formed channels
 *  - the row itself stays nameable by exact id, and a
 *  non-string caller value dies named in
 *  normalizeHeartbeatChannelName instead of folding to
 *  empty. Null means the channel can be named (or none
 *  was). */
/** The shape-only name a channel-gate refusal carries when
 *  the stored channel's own name is not a string (the
 *  heartbeatJobFailureName precedent: the reporting surface
 *  degrades instead of taking the refusal down with it). */
export function heartbeatChannelFailureName(channel:unknown):string{
 if(channel&&typeof channel==="object"&&typeof (channel as {name?:unknown}).name==="string")return (channel as {name:string}).name;
 return "(channel name is not a string)";
}
export function normalizeHeartbeatChannelName(value:string):string{
 if(typeof value!=="string")throw Error("Heartbeat channel name is not a string");
 return value.toLowerCase().replace(/[^a-z0-9]+/g,"");
}
export function heartbeatChannelId(root:string,value:string):string|null{
 // This gate is the channel name grade's ONE exemption
 // (channelsForNameGate): a diagnostic refusal surface
 // that degrades shape-only around a misshapen stored
 // name instead of dying on it (2026-12-04 design).
 const known=channelsForNameGate(root);
 return known.find(c=>c.id===value)?.id??known.find(c=>c.name===value)?.id??null;
}
export function heartbeatChannelBlocker(root:string,channelId:string|null|undefined):string|null{
 if(channelId===null||channelId===undefined||channelId==="")return null;
 if(heartbeatChannelId(root,channelId))return null;
 const known=channelsForNameGate(root);
 const target=normalizeHeartbeatChannelName(channelId);
 const matches=target?known.filter(c=>typeof c.name==="string"&&normalizeHeartbeatChannelName(c.name)===target):[];
 const fix=matches.length===1?matches[0]:null;
 return "Unknown channel \""+channelId+"\" in heartbeat detail. Valid channels: "+(known.length?known.map(c=>heartbeatChannelFailureName(c)+" ("+c.id+")").join(", "):"none registered")+(fix?". Did you mean \""+fix.name+"\" ("+fix.id+")?":"");
}
/** The shape-only name a profile-gate refusal carries when
 *  the stored profile's own name is not a string (the
 *  heartbeatChannelFailureName precedent: the reporting surface
 *  degrades instead of taking the refusal down with it). */
export function heartbeatProfileFailureName(profile:unknown):string{
 if(typeof profile==="string")return profile;
 return "(profile name is not a string)";
}
export function normalizeHeartbeatProfileName(name:string):string{
 if(typeof name!=="string")throw Error("Heartbeat profile name is not a string");
 return name.toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/^-+|-+$/g,"");
}
/** The ONE source for why a heartbeat job cannot name this
 *  profile: the name is not in the profile registry ("sam",
 *  the implicit core profile, plus every registered agent),
 *  so a job created with it would run every tick under a
 *  profile that does not exist. The ONE gate's heartbeat
 *  validation throws this text at proposal time and both CLI
 *  doors (heartbeats add / schedule) throw it before creating
 *  anything. The store itself stays permissive by design,
 *  exactly as for the channel check above: a profile can be
 *  removed AFTER a job names it, and the tick's failure
 *  isolation records that - creation doors are where the
 *  check belongs. When exactly one registered profile matches
 *  the bad name folded for case and separators, the refusal
 *  names it ("Second Shift" -> "second-shift"). A stored
 *  profile whose name is not a string never folds: the fold
 *  filter skips it (it can never match a string target) and the
 *  listing renders it through heartbeatProfileFailureName, so
 *  one misshapen row cannot wedge the gate for the well-formed
 *  profiles - the row itself is not nameable by exact name (a
 *  blob name never equals a string), and a non-string caller
 *  value dies named in normalizeHeartbeatProfileName instead of
 *  folding to empty. Null means
 *  the profile can be named. */
export function heartbeatProfileBlocker(root:string,profile:string):string|null{
 const db=new ChatStore(root);
 let names:unknown[];
 try{names=["sam",...db.agents().map(a=>a.name).filter(n=>n!=="sam")];}finally{db.close();}
 if(names.includes(profile))return null;
 const target=normalizeHeartbeatProfileName(profile);
 const matches=target?names.filter(n=>typeof n==="string"&&normalizeHeartbeatProfileName(n)===target):[];
 const fix=matches.length===1?matches[0]:null;
 return "Unknown profile \""+profile+"\" in heartbeat detail. Valid profiles: "+names.map(n=>heartbeatProfileFailureName(n)).join(", ")+(fix?". Did you mean \""+fix+"\"?":"");
}
function createJob(root:string,input:{name:string;minutes:number;profile:string;prompt:string;channelId:string|null;cron?:string|null;schedule?:string|null;timezone?:string;mode?:"agent"|"script";script?:string|null;onceAt?:string|null}):HeartbeatJob{
 const blocker=heartbeatCreationBlocker(root,input.name); if(blocker)throw Error(blocker);
 const item:HeartbeatJob={id:randomUUID(),name:input.name,minutes:input.minutes,profile:input.profile,prompt:input.prompt,channelId:input.channelId,enabled:true,lastRun:null,createdAt:new Date().toISOString()};
 if(input.cron||input.schedule||input.onceAt){item.cron=input.cron??null;item.schedule=input.schedule??null;item.timezone=input.timezone??ownerTimezone();}
 if(input.onceAt)item.onceAt=input.onceAt;
 if(input.mode==="script"){item.mode="script";item.script=input.script??null;}
 insertJob(root,item);return item;
}
function jobNameTaken(root:string,name:string):boolean{return heartbeatCreationBlocker(root,name)!==null;}
function validJobName(name:string){if(!/^[a-zA-Z0-9 _-]{1,80}$/.test(name))throw Error("Invalid heartbeat name");}
function validJobProfile(profile:string){if(!/^[a-z][a-z0-9._-]{0,63}$/.test(profile))throw Error("Invalid profile");}
export function addHeartbeatJob(root:string,name:string,minutes:number,profile:string,prompt:string,channelId:string|null=null):HeartbeatJob{
 validJobName(name);
 if(!Number.isSafeInteger(minutes)||minutes<5||minutes>10080)throw Error("Interval must be 5 to 10080 minutes");
 validJobProfile(profile);
 if(!prompt.trim()||prompt.length>2000)throw Error("Invalid heartbeat prompt");
 return createJob(root,{name,minutes,profile,prompt:prompt.trim(),channelId});
}
// One scheduling surface (Phase C item 1): the schedule phrase is
// an interval, a wall-clock time, a 5-field cron expression, or
// natural language compiled to cron (schedule.ts). An agent job
// carries a prompt; a script job names one allowlisted command
// and needs no prompt - its stdout is the output.
export function addScheduledJob(root:string,input:{name:string;profile:string;schedule:string;timezone?:string;prompt?:string;script?:string|null;channelId?:string|null}):HeartbeatJob{
 validJobName(input.name);validJobProfile(input.profile);
 // The timezone default is the OWNER's timezone, not UTC (Telegram
 // reminder gaps, 2026-11-10): a job the owner asked for at "8am"
 // fires at 8am where the owner lives. An explicit timezone wins.
 const timezone=validateTimezone(input.timezone??ownerTimezone());
 const compiled=compileSchedule(input.schedule,timezone);
 if(compiled.kind==="cron"&&!compiled.cron)throw Error("Invalid schedule");
 if(compiled.kind==="once"&&!compiled.onceAt)throw Error("Invalid schedule");
 if(input.script!=null&&input.script!==""){
  scriptArgv(root,input.script); // throws naming the allowlist
  return createJob(root,{name:input.name,minutes:compiled.minutes??0,profile:input.profile,prompt:"",channelId:input.channelId??null,cron:compiled.cron,schedule:input.schedule.trim(),timezone,mode:"script",script:input.script,onceAt:compiled.onceAt});
 }
 const prompt=input.prompt??"";
 if(!prompt.trim()||prompt.length>2000)throw Error("Invalid heartbeat prompt");
 return createJob(root,{name:input.name,minutes:compiled.minutes??0,profile:input.profile,prompt:prompt.trim(),channelId:input.channelId??null,cron:compiled.cron,schedule:input.schedule.trim(),timezone,onceAt:compiled.onceAt});
}
// Due-computation shape grading (gap found 2026-12-04, hourly
// run 18:04 EST, proven in this run's research): heartbeatJobs
// casts each stored row's JSON straight to HeartbeatJob and the
// tick keys its due decision on those fields with no grade, so a
// hand edit, migration, or corrupt row folded silently - enabled
// carried as the string "false" is truthy so a disabled job ran,
// minutes "abc" read an Invalid Date so the job never ran,
// minutes null read a 0 interval so the job ran every tick,
// lastRun 42 parsed as the year 2042, cron 42 threw raw out of
// parseCron, onceAt 42 read as 1970 so a one-shot fired at once,
// and the CLI next door died raw on the Invalid Date. Each field
// the due computation keys on now dies on a named plain Error,
// the shape only, never the prompt: the job itself must be an
// object; enabled, when present and non-null, a boolean
// (absent/null keeps the standing not-due read); a date field,
// when present and non-null, a string parsing to a valid date;
// cron/timezone, when present and non-null, strings; minutes,
// on the interval path only, a finite non-negative number
// (absent/null dies there - minutes is required on that path;
// cron/one-shot jobs never key on it). A date field carried as
// "" is not a valid date and dies; onceAt/cron/timezone carried
// as "" keep their standing falsy read (not a one-shot, not a
// cron job, the default timezone). The tick guards the per-job
// due check, so one misshapen row fails only its own job
// (heartbeat-failed) instead of wedging the jobs stage.
function heartbeatJobDateField(value:unknown,field:string):void{
 if(value===undefined||value===null)return;
 if(typeof value!=="string"||Number.isNaN(Date.parse(value)))throw Error("Heartbeat job "+field+" is not a valid date");
}
function assertHeartbeatJobRecord(job:unknown):asserts job is HeartbeatJob{
 if(!job||typeof job!=="object")throw Error("Heartbeat job is not an object");
}
/** The shape-only name a due-check failure line carries when
 *  the stored job's own name is not a string (the 17:04
 *  loopQuestionText precedent: the reporting surface degrades
 *  instead of taking the failure line down with it). */
export function heartbeatJobFailureName(job:unknown):string{
 if(job&&typeof job==="object"&&typeof (job as {name?:unknown}).name==="string")return (job as {name:string}).name;
 return "(job name is not a string)";
}
/** The actor a due-check failure line carries: the stored
 *  job's profile when it is a usable string, else sam (the
 *  turn-failure seam's best-effort actor resolution). */
export function heartbeatJobFailureActor(job:unknown):string{
 if(job&&typeof job==="object"&&typeof (job as {profile?:unknown}).profile==="string"&&(job as {profile:string}).profile)return (job as {profile:string}).profile;
 return "sam";
}
// Execution-seam shape grading (gap found 2026-12-04, hourly
// run 00:04 EST, filed at the 2026-12-05 00:04 EST run, proven
// in this run's research): heartbeatJobs casts each stored
// row's JSON straight to HeartbeatJob and the tick's agent
// path handed job.prompt to runTurn with no grade, so a stored
// prompt carried as a non-string (a number, null, a boolean,
// an object - the shapes JSON can hold) died raw inside the
// turn on relayCommandPrompt's content.trim() - the ledger
// gained a turn-failed line AND a heartbeat-failed line
// carrying the raw "content.trim is not a function", neither
// naming the prompt field, and the agent-path catch advanced
// lastRun, so the corrupt row refired every interval dressed
// as a generic turn failure forever. The agent path now
// grades the prompt before the turn: a non-string prompt dies
// on this named plain Error (the shape only, never the
// prompt's value), and the tick isolates the failure exactly
// like a due-check grade failure - the job did not run, so
// its lastRun does not advance, a one-shot that never fired
// is not retired, and no turn-failed line is manufactured for
// a turn that never happened. Script jobs never key on the
// prompt (they carry "" by construction), so the grade sits
// on the agent path only.
export function assertHeartbeatJobPrompt(job:HeartbeatJob):void{
 if(typeof job.prompt!=="string")throw Error("Heartbeat job prompt is not a string");
}
// Script shape grading (gap found 2026-12-05, hourly run
// 01:04 EST): the sibling execution seam to the prompt grade
// above. heartbeatJobs casts each stored row's JSON straight
// to HeartbeatJob and the tick's script path handed job.script
// to the script runner with no grade (job.script??"" - the ??
// masks only null/undefined, every other non-string rides
// through), so a stored script carried as a non-string reached
// scriptArgv raw and died on scriptNameBlocker's "Unknown
// script '42'..." - the stored VALUE echoed into the ledger,
// the failure dressed as an ordinary script failure, and the
// script-path catch advanced lastRun (a one-shot carrying the
// corrupt row would even retire), burying the defect after
// one complaint. The script path now grades the script before
// the runner: a non-string script dies on this named plain
// Error (the shape only, never the script's value), and the
// tick isolates the failure exactly like a due-check grade
// failure - the job did not run, so its lastRun does not
// advance, a one-shot that never fired is not retired, and
// the next tick complains again until the row is fixed. A
// string script naming no allowlisted command keeps the
// standing scriptArgv refusal - a value problem, not a shape
// problem. Agent jobs never key on the script (they carry
// none by construction), so the grade sits on the script
// path only.
export function assertHeartbeatJobScript(job:HeartbeatJob):void{
 if(typeof job.script!=="string")throw Error("Heartbeat job script is not a string");
}
// Channel shape grading (gap found 2026-12-05, hourly run
// 02:04 EST): the third execution seam of the grading
// series, after the prompt (00:04) and script (01:04)
// grades. heartbeatJobs casts each stored row's JSON
// straight to HeartbeatJob and the tick consumed
// job.channelId ungraded at the delivery leg
// (if(job.channelId) - every non-string truthy value rides
// through), so a stored channelId carried as a non-string
// reached the channel send raw: the job ran a full turn,
// read changed, advanced lastRun, deliverToChannel threw
// "Delivery channel not found: 42" (the stored VALUE echoed
// into the ledger), the failure ledgered as an ordinary
// delivery-failed, and the durable outbox kept a poisoned
// pending record carrying the misshapen channelId that
// every later tick redelivers and fails again until the
// attempt cap settles it - store corruption dressed as a
// flaky channel, a wasted turn in front of it, a poisoned
// queue record behind it. A falsy non-string (false, 0)
// was silently swallowed by the truthiness check instead:
// the job read as channel-less and no line ever named the
// field. The tick now grades the channelId for EVERY due
// job right after the due check, before either path
// executes (channelId is a job-level field both paths
// consume at the shared delivery leg; grading only at
// that leg would still spend the turn and save the
// changed output before refusing): a stored channelId
// that is neither a string nor null/undefined dies on
// this named plain Error (the shape only, never the
// value), and the tick isolates the failure exactly like
// a due-check grade failure - the job did not run, so its
// lastRun does not advance, a one-shot that never fired
// is not retired, and no outbox record is queued. A string
// channelId naming no registered channel keeps the
// standing deliverToChannel refusal - a value problem,
// not a shape problem.
export function assertHeartbeatJobChannelId(job:HeartbeatJob):void{
 if(job.channelId!==null&&job.channelId!==undefined&&typeof job.channelId!=="string")throw Error("Heartbeat job channelId is not a string or null");
}
// Mode shape grading (gap found 2026-12-06, hourly run
// 08:04 EST): the routing seam of the grading series, after
// the prompt (2026-12-05 00:04), script (01:04), and
// channelId (02:04) grades. heartbeatJobs casts each stored
// row's JSON straight to HeartbeatJob and the tick routes
// the job on ONE exact comparison - isScript =
// job.mode === "script" - with no grade, and every other
// mode consumer compares exactly too (the brief and
// self-work finders look their standing script jobs up by
// mode === "script", the CLI next door prints mode ??
// "agent"). So a stored mode carried as "SCRIPT", "Agent",
// or a non-string (42, true, an object) read back raw and
// routed by default: a script job - which carries prompt ""
// by construction - ran as an AGENT turn, spending a model
// call on an empty prompt, advancing lastRun (a one-shot
// carrying the corrupt row would even retire), and
// delivering whatever the model made of nothing, dressed
// as an ordinary changed/unchanged job; the brief and
// self-work finders meanwhile missed the folded job
// entirely. No line ever named the mode field. The tick
// now grades the mode for EVERY due job right after the
// channelId grade, before either path executes (mode is
// the routing field both paths are chosen by; grading only
// on one path would still misroute the other): a stored
// mode that is present and non-null and not exactly
// "agent" or "script" dies on this named plain Error (the
// shape only, never the value), and the tick isolates the
// failure exactly like the due-check grade - the job did
// not run, so its lastRun does not advance, a one-shot that
// never fired is not retired, and no turn is spent - until
// the row is fixed. An absent or null mode keeps its
// standing agent read (legacy interval jobs carry no mode
// by construction; createJob and addScheduledJob write
// exactly "script" for script jobs and no mode otherwise,
// so a value outside the vocabulary exists only from a
// pre-grade record or a hand edit of heartbeat-jobs.db).
export function assertHeartbeatJobMode(job:HeartbeatJob):void{
 if(job.mode!==null&&job.mode!==undefined&&job.mode!=="agent"&&job.mode!=="script")throw Error("Heartbeat job mode is not a known heartbeat job mode");
}
// Profile shape grading (gap found 2026-12-06, hourly run
// 09:04 EST): the identity seam of the grading series, after
// the prompt (2026-12-05 00:04), script (01:04), channelId
// (02:04), and mode (2026-12-06 08:04) grades. heartbeatJobs
// casts each stored row's JSON straight to HeartbeatJob and
// the tick rode job.profile raw into every consumer: the
// agent path hands it to ensureChat (the CLI door binds any
// profile other than exactly "sam" as a chat's agent name,
// so a folded "SAM" runs the turn in a chat bound to a
// nonexistent agent instead of the core, and 42 / null bind
// as agent names outright), both paths ledger every line
// under it as the activity actor (a numeric or null actor
// lands in the ledger JSON as a number / null, a folded
// string as a phantom actor distinct from the real profile
// in every actor fold), and the delivery leg queues and
// worthiness-checks under it. The writers grade the shape
// by construction (validJobProfile below, on both
// addHeartbeatJob and addScheduledJob), and the failure
// lines already treat a non-string profile as unusable
// (heartbeatJobFailureActor falls back to "sam") - the
// execution paths were the ones still riding it bare. The
// tick now grades the profile for EVERY due job right
// after the mode grade, before either path executes
// (profile is job-level: the script path consumes it as
// the ledger actor on every line, so grading only on the
// agent path would still ledger a script job under a
// phantom): a stored profile that is not a string in the
// writers' own profile shape dies on this named plain
// Error (the shape only, never the value), and the tick
// isolates the failure exactly like the mode grade - the
// job did not run, so its lastRun does not advance, a
// one-shot that never fired is not retired, and no turn
// is spent - until the row is fixed. Unlike mode, profile
// is a required field on every job (legacy interval jobs
// carry one by construction), so an absent or null
// profile is misshapen, not a standing read.
export function assertHeartbeatJobProfile(job:HeartbeatJob):void{
 if(typeof job.profile!=="string"||!/^[a-z][a-z0-9._-]{0,63}$/.test(job.profile))throw Error("Heartbeat job profile is not a valid heartbeat job profile");
}
// Name shape grading (gap found 2026-12-06, hourly run
// 10:04 EST): the display-identity seam of the grading
// series, after the prompt (2026-12-05 00:04), script
// (01:04), channelId (02:04), mode (2026-12-06 08:04),
// and profile (09:04) grades. heartbeatJobs casts each
// stored row's JSON straight to HeartbeatJob and the
// tick rode job.name raw into every consumer: the agent
// path builds its chat title from it, both paths push
// it into the tick result lists, every heartbeat log
// line carries it as the line's name, every activity
// summary interpolates it, one-shot retirement logs
// it, and the delivery leg queues it as the outbox
// record's jobName. The writers grade the shape by
// construction (validJobName above, on both
// addHeartbeatJob and addScheduledJob), and the
// failure and registry surfaces already treat a
// non-string name as unusable (heartbeatJobFailureName
// falls back to "(job name is not a string)"; the
// heartbeatJobBlocker fold skips non-string names) -
// the execution paths were the ones still riding it
// bare. The tick now grades the name for EVERY due job
// right after the profile grade, before either path
// executes (name is job-level: both paths file every
// output under it, so grading only on one path would
// still file the other path's outputs under a
// phantom): a stored name that is not a string in the
// writers' own name shape dies on this named plain
// Error (the shape only, never the value), and the
// tick isolates the failure exactly like the profile
// grade - the job did not run, so its lastRun does not
// advance, a one-shot that never fired is not retired,
// and no turn is spent - until the row is fixed. Name
// is a required field on every job (legacy interval
// jobs carry one by construction), so an absent or
// null name is misshapen, not a standing read.
export function assertHeartbeatJobName(job:HeartbeatJob):void{
 if(typeof job.name!=="string"||!/^[a-zA-Z0-9 _-]{1,80}$/.test(job.name))throw Error("Heartbeat job name is not a valid heartbeat job name");
}
// Id shape grading (gap found 2026-12-06, hourly run
// 11:04 EST): the key seam of the grading series, after
// the prompt (2026-12-05 00:04), script (01:04),
// channelId (02:04), mode (2026-12-06 08:04), profile
// (09:04), and name (10:04) grades. heartbeatJobs reads
// each row's JSON payload straight to HeartbeatJob and
// never compares the payload id with the row's own id
// column, and the tick rode job.id raw into every write
// it addresses: the ran set and the closing updateJobRow
// (UPDATE ... WHERE id = job.id), one-shot retirement
// (the retired list and deleteJobRow), the P3 state
// outputs map keyed by job.id, and the delivery outbox
// record's jobId. So a stored id carried as a non-string
// (42, null, an object) or an empty string read back
// raw, the job RAN, and its lastRun never persisted -
// the update's WHERE keyed on the misshapen id matches
// no row - so the job refired every tick forever,
// spending a turn each time, dressed as an ordinary
// changed job; a one-shot carrying the corrupt row
// never retired either (the delete matches nothing),
// and an object id keyed the outputs map under
// "[object Object]", colliding distinct jobs. The
// writers grade the shape by construction (createJob
// mints randomUUID; the legacy migration guard refuses
// a row whose id is not a non-empty string) - the
// execution path was the one still riding it bare. The
// tick now grades the id for EVERY due job right after
// the name grade, before either path executes (id is
// job-level: both paths write under it, so grading on
// one path only would still strand the other path's
// writes): a stored id that is not a non-empty string
// dies on this named plain Error (the shape only, never
// the value), and the tick isolates the failure exactly
// like the name grade - the job did not run, so its
// lastRun does not advance, a one-shot that never fired
// is not retired, and no turn is spent - until the row
// is fixed. Id is a required field on every job, so an
// absent or null id is misshapen, not a standing read.
export function assertHeartbeatJobId(job:HeartbeatJob):void{
 if(typeof job.id!=="string"||!job.id)throw Error("Heartbeat job id is not a valid heartbeat job id");
}
// When a job next fires: interval jobs keep the legacy arithmetic
// (last run + interval, due now if never run); cron jobs fire at
// the next wall-clock match after their last run (or creation)
// in their own timezone.
export function jobNextRun(job:HeartbeatJob,from:Date=new Date()):Date|null{
 assertHeartbeatJobRecord(job);
 heartbeatJobDateField(job.lastRun,"lastRun");
 // A one-shot fires at its stored instant, once: before it, that
 // instant; after it has run, never again (the running tick also
 // removes the job - this guard is the belt to that brace).
 if(job.onceAt){
  heartbeatJobDateField(job.onceAt,"onceAt");
  if(job.lastRun)return null;
  return new Date(job.onceAt);
 }
 if(job.cron){
  if(typeof job.cron!=="string")throw Error("Heartbeat job cron is not a string");
  if(job.timezone!==undefined&&job.timezone!==null&&typeof job.timezone!=="string")throw Error("Heartbeat job timezone is not a string");
  let anchor:number;
  if(job.lastRun)anchor=Date.parse(job.lastRun);
  else if(job.createdAt){heartbeatJobDateField(job.createdAt,"createdAt");anchor=Date.parse(job.createdAt);}
  else anchor=from.getTime();
  const next=nextCronRun(job.cron,job.timezone??"UTC",new Date(anchor));
  if(!next)return null;
  return next.getTime()<=from.getTime()?from:next;
 }
 if(!job.lastRun)return from;
 if(typeof job.minutes!=="number"||!Number.isFinite(job.minutes)||job.minutes<0)throw Error("Heartbeat job minutes is not a non-negative number");
 return new Date(Date.parse(job.lastRun)+job.minutes*60000);
}
export function jobDue(job:HeartbeatJob,now:Date=new Date()):boolean{
 assertHeartbeatJobRecord(job);
 if(job.enabled!==undefined&&job.enabled!==null&&typeof job.enabled!=="boolean")throw Error("Heartbeat job enabled is not a boolean");
 if(!job.enabled)return false;
 const next=jobNextRun(job,now);
 return next!==null&&next.getTime()<=now.getTime();
}
export function removeHeartbeatJob(root:string,id:string):boolean{
 if(!heartbeatJobs(root).some(j=>j.id===id))return false;
 return deleteJobRow(root,id);
}
export function normalizeHeartbeatJobName(value:string):string{
 if(typeof value!=="string")throw Error("Heartbeat job name is not a string");
 return value.toLowerCase().replace(/[^a-z0-9]+/g,"");
}
/** The ONE source for why a heartbeat-job door cannot pick
 *  this job: the value names no job in the registry, so a
 *  door acting on it would act on nothing - and the remove
 *  door, riding removeHeartbeatJob's boolean alone, said
 *  exactly that ({removed:false}) and nothing more, naming
 *  none of the jobs the store holds. Jobs are created by
 *  NAME (unique - heartbeatCreationBlocker refuses a
 *  duplicate), listed by name, and diffed and delivered by
 *  name in every ledger line, yet `sam heartbeats remove`
 *  took an id ONLY and accepted no name at all (the
 *  channel-remove shape). A value reads no blocker when it
 *  names a job by exact id OR by exact name. Anything else
 *  is refused with the jobs listed as name (id) and, when
 *  exactly one job name matches the bad value folded for
 *  case and separators, that correction. The CLI remove
 *  door resolves through findHeartbeatJob, which throws
 *  this text before anything is removed.
 *  removeHeartbeatJob keeps its boolean contract (false on
 *  a miss) for internal callers - the store seam stays
 *  permissive by design. Null means the job can be named.
 *  A stored job whose name is not a string never folds: the
 *  fold filter skips it (it can never match a string target)
 *  and the listing renders it through
 *  heartbeatJobFailureName, so one misshapen row cannot wedge
 *  the gate for the well-formed jobs - the row itself stays
 *  removable by exact id, and a non-string caller value dies
 *  named in normalizeHeartbeatJobName instead of folding to
 *  empty. */
export function heartbeatJobBlocker(root:string,idOrName:string):string|null{
 const known=heartbeatJobs(root);
 if(known.some(j=>j.id===idOrName||j.name===idOrName))return null;
 const target=normalizeHeartbeatJobName(idOrName);
 const matches=target?known.filter(j=>typeof j.name==="string"&&normalizeHeartbeatJobName(j.name)===target):[];
 const fix=matches.length===1?matches[0]:null;
 return "Heartbeat job not found: \""+idOrName+"\". Heartbeat jobs: "+(known.length?known.map(j=>heartbeatJobFailureName(j)+" ("+j.id+")").join(", "):"none registered")+(fix?". Did you mean \""+fix.name+"\" ("+fix.id+")?":"");
}
export function findHeartbeatJob(root:string,idOrName:string):HeartbeatJob{
 const found=heartbeatJobs(root).find(j=>j.id===idOrName)??heartbeatJobs(root).find(j=>j.name===idOrName);
 if(!found)throw Error(heartbeatJobBlocker(root,idOrName)??("Heartbeat job not found: "+idOrName));
 return found;
}
export interface HeartbeatOutputRecord { hash:string; at:string; preview:string; sig?:string }
interface HeartbeatState { chats:Record<string,string>; lastTick:string|null; outputs?:Record<string,HeartbeatOutputRecord> }
// State convergence (UNIFICATION item 4, third store): the tick's
// diff/watermark state is SQLite (.sam/heartbeat-state.db, the
// actions/jobs pattern), one keyed row per part - "meta" holds
// lastTick, "chat:<id>" one consolidation watermark, "output:<id>"
// one job's P3 diff record (its JSON). The old
// heartbeat-state.json was rewritten whole on every consolidation
// and every tick that recorded an output, and two tick processes
// (the systemd timer's, a manual CLI tick's) holding the same
// snapshot silently lost the second writer's parts: watermarks
// reverted (consolidation re-scans and re-notes captured
// messages) or a job's diff baseline reverted (an unchanged stack
// re-announces as changed - the noise P3 killed). Here each save
// upserts exactly the parts the in-memory state carries, in one
// transaction, and connections carry a busy_timeout (the F1
// cross-process lock seam) so a writer waits out a peer's
// transaction instead of dying on "database is locked". First
// open imports a legacy heartbeat-state.json and renames it
// heartbeat-state.json.migrated - imported, never deleted; a
// malformed file imports nothing and is left in place (the
// actions/jobs contract; the old reader threw on one, which
// killed the whole tick). A pure read on an install with neither
// file creates nothing, so read-only audits stay read-only. The
// P9 backup snapshots every .sam/*.db generically, so the
// migrated store is carried with no backup change.
export type HeartbeatStateStorePhase = "read" | "write";

export function heartbeatStateStoreFailureSummary(phase: HeartbeatStateStorePhase, reason: string): string {
  const clean = reason.replace(/\s+/g, " ").trim() || "unknown error";
  return ("Heartbeat state store " + phase + " failed: " + clean).slice(0, 200);
}

/**
 * The reason a heartbeat-state-store-failed line carries (census sprint
 * 2026-11-17): recordHeartbeatStateStoreFailure took error.message alone,
 * discarding error.cause, so a failure whose wrapper hid
 * its cause was countable but never diagnosable. Now it
 * composes through errorReason (the 04:04 bridge seam):
 * causeless errors keep their plain message, a non-Error
 * reads through String, bot-token segments are redacted,
 * and no record content ever enters the line. */
export function heartbeatStateStoreFailureReason(error: unknown): string {
  return errorReason(error);
}

export function recordHeartbeatStateStoreFailure(root: string, phase: HeartbeatStateStorePhase, error: unknown): void {
  const reason = heartbeatStateStoreFailureReason(error);
  recordActivity(root, "sam", "heartbeat-state-store-failed", heartbeatStateStoreFailureSummary(phase, reason));
}

function tagHeartbeatStateStoreLedgered(error: unknown): void {
  if (error !== null && (typeof error === "object" || typeof error === "function")) {
    (error as { heartbeatStateStoreLedgered?: boolean }).heartbeatStateStoreLedgered = true;
  }
}

export function isHeartbeatStateStoreLedgered(error: unknown): boolean {
  return error !== null && (typeof error === "object" || typeof error === "function")
    && (error as { heartbeatStateStoreLedgered?: boolean }).heartbeatStateStoreLedgered === true;
}

function failHeartbeatStateStore(root: string, phase: HeartbeatStateStorePhase, error: unknown): never {
  if (!isHeartbeatStateStoreLedgered(error)) recordHeartbeatStateStoreFailure(root, phase, error);
  tagHeartbeatStateStoreLedgered(error);
  throw error;
}

function openStateStoreGuarded(root: string, phase: HeartbeatStateStorePhase): Database.Database {
  try { return openStateStore(root); }
  catch (error) { failHeartbeatStateStore(root, phase, error); }
}
function openStateStore(root:string):Database.Database{
 mkdirSync(join(resolve(root),".sam"),{recursive:true});
 const db=openDatabase(stateDbPath(root));
 db.exec("CREATE TABLE IF NOT EXISTS heartbeat_state (key TEXT PRIMARY KEY, data TEXT NOT NULL)");
 migrateLegacyState(db,root);
 return db;
}
function migrateLegacyState(db:Database.Database,root:string):void{
 const {n}=db.prepare("SELECT COUNT(*) AS n FROM heartbeat_state").get() as {n:number};
 if(n>0)return;
 const file=statePath(root);
 if(!existsSync(file))return;
 let value:unknown;
 try{value=JSON.parse(readFileSync(file,"utf8"));}catch{return;}
 if(!value||typeof value!=="object"||Array.isArray(value))return;
 const legacy=value as Partial<HeartbeatState>;
 const upsert=db.prepare("INSERT OR IGNORE INTO heartbeat_state (key, data) VALUES (?, ?)");
 const importAll=db.transaction(()=>{
  if(typeof legacy.lastTick==="string")upsert.run("meta",JSON.stringify({lastTick:legacy.lastTick}));
  if(legacy.chats&&typeof legacy.chats==="object"&&!Array.isArray(legacy.chats)){
   for(const [chatId,watermark] of Object.entries(legacy.chats))if(typeof watermark==="string")upsert.run("chat:"+chatId,JSON.stringify(watermark));
  }
  if(legacy.outputs&&typeof legacy.outputs==="object"&&!Array.isArray(legacy.outputs)){
   for(const [jobId,record] of Object.entries(legacy.outputs))if(record&&typeof record==="object")upsert.run("output:"+jobId,JSON.stringify(record));
  }
 });
 importAll();
 renameSync(file,file+".migrated");
}
function loadState(root:string):HeartbeatState{
 if(!existsSync(stateDbPath(root))&&!existsSync(statePath(root)))return {chats:{},lastTick:null,outputs:{}};
 const db=openStateStoreGuarded(root,"read");
 try{
  const state:HeartbeatState={chats:{},lastTick:null,outputs:{}};
  const rows=db.prepare("SELECT key, data FROM heartbeat_state").all() as Array<{key:string;data:string}>;
  for(const row of rows){
   try{
    if(row.key==="meta"){const meta=JSON.parse(row.data) as {lastTick?:unknown};if(typeof meta.lastTick==="string")state.lastTick=meta.lastTick;}
    else if(row.key.startsWith("chat:")){const watermark:unknown=JSON.parse(row.data);if(typeof watermark==="string")(state.chats as Record<string,string>)[row.key.slice(5)]=watermark;}
    else if(row.key.startsWith("output:")){const record:unknown=JSON.parse(row.data);if(record&&typeof record==="object")(state.outputs as Record<string,HeartbeatOutputRecord>)[row.key.slice(7)]=record as HeartbeatOutputRecord;}
   }catch{/* a torn row never kills a tick; its part reads as absent */}
  }
  return state;
 }catch(error){failHeartbeatStateStore(root,"read",error);}
 finally{db.close();}
}
// The store's read door (tests and audits read the state through
// the store's own shape, never around it - the actions precedent).
export function heartbeatState(root:string):HeartbeatState{return loadState(root);}
// Heartbeat diffing (program P3): a job's reply is compared with its last one
// before anything is announced. The comparison is over a normalized form, not
// the raw text, so the model rephrasing the same facts (markdown, casing,
// punctuation, a fresh snapshot timestamp) still reads as unchanged, while
// any fact change (a number, a date, a verdict) reads as changed. The bias is
// fail-open: anything the normalizer cannot prove identical is delivered.
export function normalizeHeartbeatOutput(text:string):string{
 const kept:string[]=[];
 for(const rawLine of text.split(/\r?\n/)){
  // Volatile metadata lines carry a fresh clock reading every run, never a fact.
  if(/\b(as_of|snapshot|generated at|checked at|run at|report time)\b/i.test(rawLine))continue;
  const line=rawLine
   .replace(/\[([^\]]*)\]\([^)]*\)/g,"$1")
   .replace(/[*_`#>]/g,"")
   .toLowerCase()
   .replace(/[^a-z0-9]+/g," ")
   .trim();
  if(line)kept.push(line);
 }
 return kept.join("\n");
}
export function heartbeatOutputHash(text:string):string{
 return createHash("sha256").update(normalizeHeartbeatOutput(text)).digest("hex");
}
// Fact signatures (P3 follow-up, found live 2026-11-09): normalized text
// cannot absorb the model paraphrasing whole clauses between runs - stack
// watch announced a frozen stack as "changed" five due runs in a row while
// every fact (282,966 candidates, newest 2026-11-04, ALERT 9, 20 entered)
// stayed identical. So a second comparison rides alongside the text hash:
// the extracted facts - ISO dates and canonical numbers, as an
// order-insensitive bag. Two outputs whose fact bags are both rich (at
// least two facts) and identical are the same news however they are
// worded. Anything thinner falls back to the text comparison, and any
// fact difference delivers: the fail-open bias is unchanged, silence now
// requires proof from the facts as well as from the wording.
const MONTH_DATE=/\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+\d{1,2}(?:st|nd|rd|th)?\b/gi;
// Second-precision canonicalization (P3 follow-up, found live 2026-11-09
// 12:56 UTC): the model sometimes renders the same candidate timestamp
// WITH milliseconds (2026-11-04T22:45:59.894Z) and sometimes truncated to
// the second (2026-11-04T22:45:59Z). Those are the same fact; a rendering
// wobble must not break fact-bag inclusion and re-announce a frozen
// stack. Canonicalize every ISO date fact to second precision - drop
// fractional seconds - both when a signature is extracted and when bags
// are compared, so a legacy stored signature that still carries
// milliseconds heals on the first comparison instead of delivering once
// more.
export function canonicalHeartbeatDateFact(fact:string):string{
 return fact.replace(/(\d{2}:\d{2}:\d{2})\.\d+/, "$1");
}
function canonicalDateMatch(m:string):string{
 return canonicalHeartbeatDateFact("d:"+m.toLowerCase().replace(" ","t"));
}
export function heartbeatFactSignature(text:string):string[]{
 const kept:string[]=[];
 for(const rawLine of text.split(/\r?\n/)){
  if(/\b(as_of|snapshot|generated at|checked at|run at|report time)\b/i.test(rawLine))continue;
  kept.push(rawLine);
 }
 // Textual dates ("Nov 4") duplicate the ISO date beside them in every
 // observed reply; left in, their day number would poison the bag.
 let body=kept.join("\n").replace(MONTH_DATE," ");
 const facts:string[]=[];
 body=body.replace(/\d{4}-\d{2}-\d{2}(?:[t ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:z|[+-]\d{2}:?\d{2})?)?/gi,m=>{facts.push(canonicalDateMatch(m));return " ";});
 body.replace(/\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?/g,m=>{const n=Number(m.replace(/,/g,""));facts.push("n:"+(Number.isSafeInteger(n)?String(n):String(n)));return " ";});
 return facts.sort();
}
export function heartbeatFactSignatureString(text:string):string{return heartbeatFactSignature(text).join("|");}
// Paraphrases also drop or repeat facts (one run spells out PASS/PENDING
// counts, the next omits them; one says "20 rows" twice), so the bags are
// compatible when neither contradicts the other: one is a multiset subset
// of the other. A changed value breaks inclusion in both directions, and
// both bags must carry at least two facts before they prove anything.
export function heartbeatFactBagsCompatible(a:string,b:string):boolean{
 const bagA=a.split("|").filter(Boolean).map(f=>f.startsWith("d:")?canonicalHeartbeatDateFact(f):f),bagB=b.split("|").filter(Boolean).map(f=>f.startsWith("d:")?canonicalHeartbeatDateFact(f):f);
 if(bagA.length<2||bagB.length<2)return false;
 const counts=(bag:string[])=>{const m=new Map<string,number>();for(const f of bag)m.set(f,(m.get(f)??0)+1);return m;};
 const within=(inner:Map<string,number>,outer:Map<string,number>)=>[...inner].every(([f,n])=>n<=(outer.get(f)??0));
 const mapA=counts(bagA),mapB=counts(bagB);
 return within(mapA,mapB)||within(mapB,mapA);
}
export function heartbeatOutputsEquivalent(prior:{hash:string;sig?:string}|undefined,hash:string,sig:string):boolean{
 if(!prior)return false;
 if(prior.hash===hash)return true;
 if(!prior.sig)return false;
 return heartbeatFactBagsCompatible(prior.sig,sig);
}
function saveState(root:string,state:HeartbeatState){
 const db=openStateStoreGuarded(root,"write");
 try{
  const upsert=db.prepare("INSERT INTO heartbeat_state (key, data) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET data = excluded.data");
  const writeAll=db.transaction(()=>{
   upsert.run("meta",JSON.stringify({lastTick:state.lastTick}));
   for(const [chatId,watermark] of Object.entries(state.chats))upsert.run("chat:"+chatId,JSON.stringify(watermark));
   for(const [jobId,record] of Object.entries(state.outputs??{}))upsert.run("output:"+jobId,JSON.stringify(record));
  });
  writeAll();
 }catch(error){failHeartbeatStateStore(root,"write",error);}
 finally{db.close();}
}
export function heartbeatLogFailureSummary(phase:string,entryType:string,name:string|null,reason:string):string{
 const clean=reason.replace(/\s+/g," ").trim()||"unknown error";
 if(phase==="read")return ("Heartbeat log read failed for ledger: "+clean).slice(0,300);
 return ("Heartbeat log append failed for "+entryType+(name?" job '"+name+"'":"")+": "+clean).slice(0,300);
}
/**
 * The reason a heartbeat-log-failed line carries (census sprint
 * 2026-11-17): recordHeartbeatLogFailure took error.message alone,
 * discarding error.cause, so a failure whose wrapper hid
 * its cause was countable but never diagnosable. Now it
 * composes through errorReason (the 04:04 bridge seam):
 * causeless errors keep their plain message, a non-Error
 * reads through String, bot-token segments are redacted,
 * and no record content ever enters the line. */
export function heartbeatLogFailureReason(error: unknown): string {
  return errorReason(error);
}

export function recordHeartbeatLogFailure(root:string,phase:string,entryType:string,name:string|null,error:unknown):void{
 const reason=heartbeatLogFailureReason(error);
 recordActivity(root,"sam","heartbeat-log-failed",heartbeatLogFailureSummary(phase,entryType,name,reason));
}
// The heartbeat log failed history scorecard (2026-11-22,
// the measured-proof series): a failed touch of the
// heartbeat log ledgers as a heartbeat-log-failed line
// through the ONE writer heartbeatLogFailureSummary, and
// self-work ranks the class as a defect - but the class
// was never folded, so how often the log that status and
// the daily brief fold as truth failed to land or to read
// back was invisible in aggregate; the log's append is
// also the seam the tick guard's own tick-failed line
// rides, so a dead log can erase a stage failure's trace.
// A recorded failure is itself the signal, so the verdict
// is attention when any failure was ever recorded or any
// line is unparseable, else clear (the outbox-failed
// precedent, the same phase / label shape). This text
// folds the whole ledger's heartbeat-log-failed lines to
// counts only, on ONE line: the append count, the read
// count, the distinct-entry-type count as a number only,
// and the total. No stamp, no actor, no entry type, no
// job name, and no verbatim reason enters the text: the
// entry type and the job name are consumed by the fold
// and never printed. The writer caps its own line at 300
// chars, so the stored shape is the writer's shape alone;
// a job name long enough to push the reason separator
// past the cap folds as unparseable rather than as a
// guessed count, and a capped reason still parses from
// its head. A summary matching the fixed shape with an
// empty or whitespace reason matches nothing: it counts
// toward the total and the unparseable count only, and
// is never printed. A pure read: it creates nothing,
// sends nothing, retries nothing, and runs no tick - the
// ledger and the log seams are untouched beyond riding
// their writer.
const HEARTBEAT_LOG_NAMED_ENTRY_TYPES=new Set(["job","job-failed","job-unchanged","job-retired","delivery-failed","delivery-recovered","delivery-suppressed"]);
const HEARTBEAT_LOG_UNNAMED_ENTRY_TYPES=new Set(["consolidate","tick-failed","background","coding","engine","parallel","loops"]);
export function parseHeartbeatLogFailedSummary(summary:string):{phase:"append"|"read";entryType:string}|null{
 const read=/^Heartbeat log read failed for ledger: ([\s\S]+)$/.exec(summary);
 if(read)return (read[1]??"").trim()?{phase:"read",entryType:"ledger"}:null;
 const m=/^Heartbeat log append failed for ([a-z][a-z0-9-]*)(?: job '([^']+)')?: ([\s\S]+)$/.exec(summary);
 if(!m)return null;
 const entryType=m[1]??"";
 const name=m[2] as string|undefined;
 const reason=m[3]??"";
 if(!reason.trim())return null;
 if(HEARTBEAT_LOG_NAMED_ENTRY_TYPES.has(entryType))return name?{phase:"append",entryType}:null;
 if(HEARTBEAT_LOG_UNNAMED_ENTRY_TYPES.has(entryType))return name===undefined?{phase:"append",entryType}:null;
 if(entryType==="entry")return {phase:"append",entryType};
 return null;
}
export function heartbeatLogFailedHistoryScorecardText(root:string):string{
 const lines=readActivity(root,Number.MAX_SAFE_INTEGER,{kind:"heartbeat-log-failed"});
 let append=0;
 let read=0;
 let unparseable=0;
 const entryTypes=new Set<string>();
 for(const line of lines){
  const parsed=parseHeartbeatLogFailedSummary(line.summary);
  if(parsed){
   if(parsed.phase==="append")append+=1;else read+=1;
   entryTypes.add(parsed.entryType);
   continue;
  }
  unparseable+=1;
 }
 const parts:string[]=[];
 parts.push("Heartbeat log failed history: "+(append+read>0||unparseable>0?"attention":"clear"));
 parts.push(String(append)+" append");
 parts.push(String(read)+" read");
 parts.push(String(entryTypes.size)+" distinct entry types");
 parts.push(String(lines.length)+" total");
 if(unparseable>0)parts.push(String(unparseable)+" unparseable");
 return parts.join(", ");
}
export function heartbeatLog(root:string,limit=20):Array<Record<string,unknown>>{
 // Read seam (gap found 2026-11-13, hourly run 21:04): this log is
 // folded as truth by status and the daily brief (failed-job counts,
 // last-tick state), so a dead read fails closed - one
 // heartbeat-log-failed line, then the rethrow - instead of folding
 // to [] and reporting no failed jobs and no ticks ever. An absent
 // log still reads [] and torn-line parsing stays forgiving.
 let raw:string;
 try{
  if(!existsSync(logPath(root)))return [];
  raw=readFileSync(logPath(root),"utf8");
 }catch(e){recordHeartbeatLogFailure(root,"read","ledger",null,e);throw e;}
 return raw.split("\n").filter(Boolean).slice(-limit).map(line=>{try{return JSON.parse(line) as Record<string,unknown>;}catch{return {raw:line};}});
}
function appendLog(root:string,entry:Record<string,unknown>):boolean{
 // Append seam (same gap): the heartbeat log must never break the
 // work it records - above all the tick guard, whose tick-failed
 // line rides this append BEFORE its activity line. A dead append
 // ledgers ONE heartbeat-log-failed activity line (the entry's type
 // and job name only, never any other payload - job lines carry
 // reply previews) and returns whether the line landed.
 try{
  mkdirSync(join(resolve(root),".sam"),{recursive:true});
  appendFileSync(logPath(root),JSON.stringify({at:new Date().toISOString(),...entry})+"\n");
  return true;
 }catch(e){
  const name=typeof entry.name==="string"?entry.name:null;
  recordHeartbeatLogFailure(root,"append",typeof entry.type==="string"?entry.type:"entry",name,e);
  return false;
 }
}
export function consolidatePreferences(root:string):{scanned:number;noted:number;promoted:string[];episodes:string[];corrections:number;visitorSkipped:number;curator:string[];correctionFailures:number;curatorFailed:boolean}{
 const state=loadState(root);
 const config=readDashboardConfig(root);
 const db=new ChatStore(root);const prefs=new PreferenceStore(root);
 let scanned=0,noted=0,corrections=0,visitorSkipped=0;
 // Sub-step failure tallies (gap found 2026-11-13, hourly run
 // 10:04): the correction routing and curator catches below
 // used to swallow their throws outright, so a failing
 // sub-step read exactly like a healthy one in every record.
 // The failures are counted here and ledgered ONCE per run
 // through recordConsolidationFailure after the scan - the
 // guards still never break the tick.
 let correctionFailures=0;let correctionFailureError:unknown=null;
 let curatorFailed=false;let curatorFailureError:unknown=null;
 // Episodic evidence (P4): every new message, both roles, grouped by
 // profile and by the message's own date, on the same watermark scan.
 const evidence=new Map<string,Map<string,Map<string,EpisodeChat>>>();
 try{
  for(const chat of db.list()){
   const profile=chat.agent_name??config.defaultAgent;
   const watermark=state.chats[chat.id]??"";
   let newest=watermark;
   for(const msg of db.messages(chat.id)){
    if(msg.created_at>newest)newest=msg.created_at;
    if(msg.created_at<=watermark)continue;
    const date=msg.created_at.slice(0,10);
    if(/^\d{4}-\d{2}-\d{2}$/.test(date)){
     let byDate=evidence.get(profile);if(!byDate){byDate=new Map();evidence.set(profile,byDate);}
     let byChat=byDate.get(date);if(!byChat){byChat=new Map();byDate.set(date,byChat);}
     let entry=byChat.get(chat.id);if(!entry){entry={chatId:chat.id,title:chat.title,messages:[]};byChat.set(chat.id,entry);}
     entry.messages.push({role:msg.role,content:msg.content,created_at:msg.created_at});
    }
    if(msg.role!=="user")continue;
    scanned++;
    // Visitor chats (P12): episodes above still record that the visit
    // happened, but capture NEVER runs on visitor text - a customer's
    // words are not the owner's preferences, corrections, or facts.
    if(chat.visitor===1){visitorSkipped++;continue;}
    // Corrections (P6): this scan is the second capture path, so it routes
    // corrections to the same P1 gate (deduped against the turn path) and
    // never lets a corrected rule slip in here as instant law.
    let correction=null as ReturnType<typeof detectCorrection>;
    try{correction=detectCorrection(msg.content);if(correction){const routed=proposeCorrection(root,{actor:profile,chatId:chat.id,text:msg.content});if(routed?.created)corrections++;}}catch(e){/* the gate never breaks a tick - but its failure is counted and ledgered once per run below, never silent: this scan is the last capture path and the watermark advances past the message either way */correctionFailures++;if(correctionFailureError===null)correctionFailureError=e;}
    // The capture guard (Program H item A): this scan is the
    // second capture path, so do-not-store instructions are
    // recorded here too, before the preference extraction they
    // bind - a suppressed statement never reaches the store.
    captureSuppressionsFromText(root,profile,msg.content,chat.id);
    for(const found of filterUnsuppressed(root,profile,withoutCorrectedRules(extractPreferences(msg.content),correction))){prefs.note(profile,found.statement,found.kind,chat.id);noted++;}
   }
   state.chats[chat.id]=newest;
  }
  const promoted=prefs.promote().map(p=>p.profile+": "+p.statement);
  const episodes:string[]=[];
  for(const profile of [...evidence.keys()].sort()){
   const byDate=evidence.get(profile) as Map<string,Map<string,EpisodeChat>>;
   for(const date of [...byDate.keys()].sort()){
    if(writeEpisode(root,profile,date,[...(byDate.get(date) as Map<string,EpisodeChat>).values()]))episodes.push(profile+":"+date);
   }
  }
  // Skill curator (Phase B item 3): a deterministic pass over the
  // skill library on the same tick - no model call, so the cheap
  // tier costs zero. It flags duplicate, shadowed, orphaned, and
  // unmatchable skills into .sam/skill-curator.db with a suggested
  // patch each, and ledgers only when the finding set changes. A
  // curator failure never breaks a tick.
  let curator:string[]=[];
  try{curator=runSkillCurator(root).findings.map(f=>f.kind+":"+f.skills.join("+"));}catch(e){/* the curator never breaks a tick - but its failure is ledgered once below, never silent: a dead curator otherwise reads curator:[] forever */curatorFailed=true;curatorFailureError=e;}
  // One ledger line per failed sub-step per run (the seam in
  // recordConsolidationFailure): the tick guard around this
  // whole stage can only see a throw that escapes, and these
  // two catches are inside it by design.
  if(correctionFailures>0)recordConsolidationFailure(root,"corrections",correctionFailures,correctionFailureError);
  if(curatorFailed)recordConsolidationFailure(root,"curator",1,curatorFailureError);
  state.lastTick=new Date().toISOString();saveState(root,state);
  appendLog(root,{type:"consolidate",scanned,noted,promoted,episodes,corrections,visitorSkipped,curator,correctionFailures,curatorFailed});
  return {scanned,noted,promoted,episodes,corrections,visitorSkipped,curator,correctionFailures,curatorFailed};
 }finally{db.close();prefs.close();}
}
export interface HeartbeatDeps { runTurn:(chatId:string,content:string)=>Promise<string>; runBackgroundTurn?:(chatId:string,content:string)=>Promise<string>; ensureChat:(title:string,profile:string)=>Promise<string>; deliver?:(channelId:string,text:string)=>Promise<void>; runScript?:(name:string)=>Promise<{stdout:string;code:number;stderr?:string}>; reviewCoding?:(task:CodingTask)=>Promise<GoldfishRecord>; reviewEngine?:(task:EngineTask)=>Promise<GoldfishRecord>; reviewParallel?:(spec:string,changes:GoldfishChangeInput[])=>Promise<GoldfishRecord> }
// Script-failure reason (gap found 2026-11-13): a script job that
// exits non-zero used to record ONLY its exit code - the journal,
// heartbeats.jsonl, and the activity ledger all said "script
// exited 1" while the script's actual diagnostic sat on stderr,
// which defaultRunScript discarded. Every sibling failure path
// in the tick (a thrown script run, a thrown agent turn) records
// a reason; this is the non-zero path's. The reason is the
// stderr tail's last non-empty line, whitespace-collapsed and
// capped - a CLI report's error line, not its whole output -
// and an empty stderr reads "no error output" so the record
// says plainly there was nothing more to know.
export function scriptFailureReason(stderr:string|undefined):string{
 const lines=String(stderr??"").split(/\r?\n/).map(l=>l.replace(/\s+/g," ").trim()).filter(l=>l.length>0);
 if(!lines.length)return "no error output";
 const last=lines[lines.length-1];
 return last.length>300?last.slice(0,297)+"...":last;
}
// Default no-agent script runner: execFile on the allowlist argv -
// no shell, a 60s timeout, a bounded buffer. A non-zero exit is a
// result the caller logs, not a throw; an unknown script name or a
// spawn failure throws (the allowlist check happens at job creation
// too, so this is a belt-and-braces refusal).
export function defaultRunScript(root:string):(name:string)=>Promise<{stdout:string;code:number;stderr:string}>{
 return (name:string)=>new Promise((resolvePromise,reject)=>{
  let argv:string[];
  try{argv=scriptArgv(root,name);}catch(e){reject(e as Error);return;}
  execFile(argv[0],argv.slice(1),{timeout:60000,maxBuffer:256*1024,windowsHide:true},(err,stdout,stderr)=>{
   const code=(err as (NodeJS.ErrnoException&{code?:number|string})|null)?.code;
   if(err&&typeof code!=="number"){reject(err);return;}
   resolvePromise({stdout:String(stdout??""),code:typeof code==="number"?code:0,stderr:String(stderr??"")});
  });
 });
}
// Tick-stage isolation (gap found 2026-11-13): the per-job isolation
// keeps one job's failure from wedging a tick, but the tick's own
// stages ran bare - a throw out of consolidation (which runs FIRST)
// or out of any drain leg propagated out of runHeartbeat, killed
// every later stage, and left no trace in SAM's own ledgers (only
// the caller's stderr), so a persistent stage failure silently
// stopped the whole heartbeat on every tick. Each stage now runs
// through this guard: a throw writes ONE tick-failed line to
// heartbeats.jsonl and ONE tick-failed activity line (stage +
// verbatim reason, capped; never message content), the stage's
// empty result stands in, and the tick continues.
// Follow-on (gap found 2026-11-13, 04:04 run): the guard's first
// pass covered consolidate and the four drains, but the tick's
// other two sections still ran bare - the delivery-recovery leg
// (a throw in the pending read or in a mark append killed the
// tick before any job ran) and the jobs section's own
// infrastructure (the registry load, the state load, the outbox
// queue / worthiness / mark calls around a changed reply, and
// the closing row / state saves - a throw there also lost the
// ran jobs' lastRun advances, so those jobs refired and
// re-delivered next tick). Both sections now run as guarded
// stages too ("deliveries" and "jobs"); the jobs stage fills a
// shared result object incrementally, so progress made before a
// throw stays reported instead of being discarded.
// Delivery failures ledger in the activity record (gap found
// 2026-11-13, hourly run 06:04): a failed channel delivery used
// to exist only in the outbox's own event fold - the fresh-send
// path wrote a reason-less heartbeats line, the recovery leg
// wrote nothing outside the outbox, and the terminal settle at
// the attempt cap was announced nowhere - while a delivery
// SUPPRESSED by the worthiness gate (a deliberate hold) did
// write an activity line. Both send paths now write ONE
// delivery-failed activity line per failed attempt through this
// seam (actor = the delivery's profile, the verbatim reason
// capped, the attempt count, the terminal settle named; never
// the delivery text), so the owner console, the brief, and
// self-work's defect queue can count the class.
// The ONE writer for the heartbeat delivery-suppressed
// activity line, so the suppressed-history scorecard's
// parser below can never drift from the seam it counts. Its
// shape is byte-identical to what the tick wrote inline
// before this writer existed (the S5 worthiness hold: the
// verbatim reason, never the delivery text).
export function heartbeatSuppressedLedgerSummary(jobName:string,reason:string):string{
 return "Heartbeat '"+jobName+"' update held: "+reason;
}
export function deliveryFailureSummary(jobName:string,reason:string,attempts:number,settled:boolean):string{
 const base="Delivery for heartbeat '"+jobName+"' failed (attempt "+attempts+" of 5): "+reason.replace(/\s+/g," ").trim();
 return (settled?base+" - gave up after 5 attempts; the update will not be retried":base).slice(0,200);
}
export function recordDeliveryFailure(root:string,profile:string,jobName:string,error:unknown,failure:{attempts:number;settled:boolean}):void{
 // The reason carries its cause (gap found 2026-11-16, hourly
 // run 05:04 EST): a channel delivery is a fetch, so a bare
 // error.message is the undici wrapper "fetch failed" for
 // every transport failure at once - the live ledger's one
 // delivery-failed line said exactly that and named nothing.
 // errorReason (the 04:04 bridge seam) walks the cause chain
 // and redacts any bot-token segment, so this line, the
 // outbox fold, and the heartbeats log all name the cause.
 const reason=errorReason(error);
 recordActivity(root,profile,"delivery-failed",deliveryFailureSummary(jobName,reason,failure.attempts,failure.settled));
}
// Heartbeat job failures carry their cause (gap found
// 2026-11-16, hourly run 13:04 EST): both job-failure catch
// sites in the tick took e.message alone - the agent path
// (a job's thrown chat turn) and the script path (the
// script runner's throw) - and each wrote the bare reason
// into TWO records, the job-failed line in heartbeats.jsonl
// and the heartbeat-failed activity line, so a job dying on
// transport ledgered the undici wrapper "fetch failed" in
// both and named nothing. Both reasons now compose through
// errorReason (the 04:04 bridge seam, already the delivery
// paths' seam in this module): the cause chain is walked
// bounded and deduped, errno-style codes are appended, and
// bot-token segments are redacted. Causeless errors read
// byte-identically, each summary keeps its existing prefix
// and its reason slice at 160, and the non-zero-exit script
// path (scriptFailureReason over stderr) is a different
// record and stays untouched.
export function heartbeatFailureReason(error:unknown):string{
 return errorReason(error);
}
export function heartbeatFailedSummary(jobName:string,error:unknown):string{
 return "Heartbeat '"+jobName+"' failed: "+heartbeatFailureReason(error).slice(0,160);
}
export function heartbeatScriptFailedSummary(jobName:string,error:unknown):string{
 return "Heartbeat '"+jobName+"' script failed: "+heartbeatFailureReason(error).slice(0,160);
}
// The heartbeat-failure scorecard (2026-11-18, the
// measured-proof series): Phase C's failure isolation made
// job deaths countable - every death ledgers one
// heartbeat-failed activity line beside its job-failed
// heartbeats.jsonl line - but no daily surface ever counted
// the class: the brief folds only the last day's failed
// jobs, and self-work ranks the class as a defect queue,
// not a measurement. This text folds the whole ledger's
// heartbeat-failed lines to counts only: the total, counts
// per fixed mode parsed from the summary's own shape
// (agent / script / script-exit), and counts per fixed
// reason bucket (the turn-failure enum shapes; a reason
// matching no shape is "other" and is never printed). No
// stamp, no job name, no actor, and no verbatim reason
// enters the text, so a day no job dies is byte-identical
// and P3-silent, and the first new failed job is the news.
// A pure read: it creates nothing, spends no model call,
// and retries nothing - the ledger and the tick are
// untouched.
export type HeartbeatFailureMode = "agent" | "script" | "script-exit";
export type HeartbeatFailureBucket = "unsafe-output" | "empty-response" | "too-many-tool-calls" | "timeout" | "not-configured" | "provider-error" | "invalid-request" | "other";
export function heartbeatFailureBucket(reason:string):HeartbeatFailureBucket{
 if(/unsafe model output/i.test(reason))return "unsafe-output";
 if(/empty model response/i.test(reason))return "empty-response";
 if(/too many tool calls/i.test(reason))return "too-many-tool-calls";
 if(/timed out|timeout/i.test(reason))return "timeout";
 if(/not configured/i.test(reason))return "not-configured";
 if(/connector request failed|http \d{3}/i.test(reason))return "provider-error";
 if(/^invalid /i.test(reason))return "invalid-request";
 return "other";
}
export function parseHeartbeatFailure(summary:string):{mode:HeartbeatFailureMode;reason:string}{
 const exit=summary.match(/^Heartbeat '[\s\S]*?' script exited \d+:?\s?([\s\S]*)$/);
 if(exit)return {mode:"script-exit",reason:exit[1]??""};
 const script=summary.match(/^Heartbeat '[\s\S]*?' script failed: ([\s\S]*)$/);
 if(script)return {mode:"script",reason:script[1]??""};
 const agent=summary.match(/^Heartbeat '[\s\S]*?' failed: ([\s\S]*)$/);
 if(agent)return {mode:"agent",reason:agent[1]??""};
 // A legacy or hand-shaped line that matches no summary
 // shape still counts: mode agent, the whole summary as
 // its (never printed) reason, so the count is never hidden.
 return {mode:"agent",reason:summary};
}
export function heartbeatFailureScorecardText(root:string):string{
 const lines=readActivity(root,Number.MAX_SAFE_INTEGER,{kind:"heartbeat-failed"});
 const modes=new Map<HeartbeatFailureMode,number>();
 const buckets=new Map<HeartbeatFailureBucket,number>();
 for(const line of lines){
  const parsed=parseHeartbeatFailure(line.summary);
  modes.set(parsed.mode,(modes.get(parsed.mode)??0)+1);
  const bucket=heartbeatFailureBucket(parsed.reason);
  buckets.set(bucket,(buckets.get(bucket)??0)+1);
 }
 const byMode=[...modes.entries()].sort((a,b)=>a[0].localeCompare(b[0]));
 const byBucket=[...buckets.entries()].sort((a,b)=>a[0].localeCompare(b[0]));
 const out:string[]=[];
 out.push("Heartbeat failures: "+(lines.length>0?"attention":"clear"));
 out.push("Failed jobs: "+String(lines.length));
 out.push("By mode: "+(byMode.length?byMode.map(([mode,n])=>mode+" "+String(n)).join(", "):"none"));
 out.push("By reason: "+(byBucket.length?byBucket.map(([bucket,n])=>bucket+" "+String(n)).join(", "):"none"));
 out.push("Note: counts only, cumulative over the activity ledger - the scorecard never retries a job or prints a job name or reason; a new failed job is the news");
 return out.join("\n");
}
// The ONE writer for the heartbeat changed-delivery activity
// line, so the scorecard's parser below can never drift from
// the seam it counts. Its shape is byte-identical to what the
// tick wrote inline before this writer existed.
export function heartbeatChangedLedgerSummary(jobName:string,reply:string):string{
 return "Heartbeat '"+jobName+"' changed: "+reply.replace(/\s+/g," ").trim().slice(0,180);
}
// The heartbeat delivery scorecard (2026-11-19, the
// measured-proof series): the tick's changed deliveries have
// ledgered as "heartbeat" lines since P3 landed, but the class
// was never folded - its failure sibling is measured and its
// unchanged sibling ledgers in heartbeats.jsonl, yet how many
// changed updates SAM has ever delivered, and across how many
// distinct jobs, was invisible in aggregate. A changed
// delivery is the system's normal news, not an alarm, so the
// verdict is attention only when a line is unparseable, else
// clear. This text folds the class to counts only, on ONE
// line: the changed count, the distinct-job count as a number
// only, and the total. No stamp, no actor, no job name, no
// reply preview, and no verbatim summary enters the text - a
// fold that printed names or previews would change on every
// delivery even at an identical shape. A pure read: it
// creates nothing, spends no model call, runs no job, and
// delivers nothing - the tick seam itself is untouched.
export function parseHeartbeatChangedSummary(summary:string):{job:string}|null{
 const m=/^Heartbeat '([^']+)' changed: ([\s\S]*)$/.exec(summary);
 if(!m)return null;
 return {job:m[1]??""};
}
export function heartbeatDeliveryScorecardText(root:string):string{
 const lines=readActivity(root,Number.MAX_SAFE_INTEGER,{kind:"heartbeat"});
 let changed=0;
 let unparseable=0;
 const jobs=new Set<string>();
 for(const line of lines){
  const parsed=parseHeartbeatChangedSummary(line.summary);
  if(!parsed){unparseable+=1;continue;}
  changed+=1;
  jobs.add(parsed.job);
 }
 const parts:string[]=[];
 parts.push("Heartbeat deliveries: "+(unparseable>0?"attention":"clear"));
 parts.push(String(changed)+" changed");
 parts.push(String(jobs.size)+" distinct jobs");
 parts.push(String(lines.length)+" total");
 if(unparseable>0)parts.push(String(unparseable)+" unparseable");
 return parts.join(", ");
}
// The delivery-failure history scorecard (2026-11-21, the
// measured-proof series): failed channel deliveries have
// ledgered as "delivery-failed" lines since 2026-11-13 from
// TWO writers shaped alike - this module's
// deliveryFailureSummary (both heartbeat send paths) and
// loop-revisit's loopDeliveryFailureSummary (the second-
// answer channel leg) - and self-work's defect queue counts
// the class, but no scorecard ever folded it: the outbox
// scorecard folds the outbox STORE, not these ledger lines,
// so how many deliveries ever failed, from which sender,
// how many attempts they burned, and how many settled as
// gave-up was invisible in aggregate. Every line in this
// family IS a failure, so the verdict is attention when any
// line exists or any line is unparseable, else clear (the
// heartbeat-failures precedent). This text folds the class
// to counts only, on ONE line: the failed count per fixed
// source (heartbeat / second answer), the settled count,
// the summed attempts, the distinct-job count as a number
// only, and the total. The reason each writer carries is
// consumed by the parse and never printed, and no stamp, no
// actor, no job name, and no verbatim summary enters the
// text. A pure read: it creates nothing, spends no model
// call, sends nothing, and retries nothing - the ledger and
// both delivery seams are untouched.
export function parseDeliveryFailureSummary(summary:string):{source:"heartbeat"|"second-answer";job:string|null;attempts:number;settled:boolean}|null{
 const settledTail=" - gave up after 5 attempts; the update will not be retried";
 const settled=summary.endsWith(settledTail);
 const body=settled?summary.slice(0,summary.length-settledTail.length):summary;
 const hb=/^Delivery for heartbeat '([^']+)' failed \(attempt (\d+) of 5\): ([\s\S]+)$/.exec(body);
 if(hb){const attempts=Number(hb[2]);if(attempts<1)return null;return {source:"heartbeat",job:hb[1]??"",attempts,settled};}
 const loop=/^Delivery for second answer failed \(attempt (\d+) of 5\): ([\s\S]+)$/.exec(body);
 if(loop){const attempts=Number(loop[1]);if(attempts<1)return null;return {source:"second-answer",job:null,attempts,settled};}
 return null;
}
export function deliveryFailureHistoryScorecardText(root:string):string{
 const lines=readActivity(root,Number.MAX_SAFE_INTEGER,{kind:"delivery-failed"});
 let failed=0;
 let unparseable=0;
 let heartbeatCount=0;
 let secondAnswerCount=0;
 let settledCount=0;
 let attemptsTotal=0;
 const jobs=new Set<string>();
 for(const line of lines){
  const parsed=parseDeliveryFailureSummary(line.summary);
  if(!parsed){unparseable+=1;continue;}
  failed+=1;
  if(parsed.source==="heartbeat"){heartbeatCount+=1;if(parsed.job)jobs.add(parsed.job);}
  else secondAnswerCount+=1;
  if(parsed.settled)settledCount+=1;
  attemptsTotal+=parsed.attempts;
 }
 const parts:string[]=[];
 parts.push("Delivery failure history: "+(failed>0||unparseable>0?"attention":"clear"));
 parts.push(String(failed)+" failed");
 parts.push("heartbeat "+String(heartbeatCount)+" / second answer "+String(secondAnswerCount));
 parts.push(String(settledCount)+" settled");
 parts.push(String(attemptsTotal)+" attempts");
 parts.push(String(jobs.size)+" distinct jobs");
 parts.push(String(lines.length)+" total");
 if(unparseable>0)parts.push(String(unparseable)+" unparseable");
 return parts.join(", ");
}
// The delivery-suppressed history scorecard (2026-11-22,
// the measured-proof series): channel updates the S5
// worthiness gate HOLD have ledgered as "delivery-suppressed"
// lines from two seams shaped alike - this module's
// heartbeatSuppressedLedgerSummary (the tick, when a changed
// reply is held) and loop-revisit's loopSuppressedLedgerSummary
// (the second-answer channel leg) - but no scorecard ever
// folded the kind: the outbox scorecard folds the outbox
// STORE's suppressed records, not these ledger lines (the
// delivery-failed gap, closed for failures on 2026-11-21),
// so how many updates the gate has ever held, from which
// sender, and across how many jobs was invisible in
// aggregate - the gate's own restraint was unmeasured. A
// hold is the worthiness gate working as designed, not an
// alarm, so the verdict is attention only when a line is
// unparseable, else clear (the heartbeat-retired precedent).
// This text folds the class to counts only, on ONE line:
// the held count per fixed source (heartbeat / second
// answer), the distinct-job count as a number only, and the
// total. The reason each writer carries is consumed by the
// parse and never printed, and no stamp, no actor, no job
// name, and no verbatim summary enters the text. A pure
// read: it creates nothing, spends no model call, sends
// nothing, and holds nothing - both delivery seams are
// untouched beyond riding their writers.
export function parseDeliverySuppressedSummary(summary:string):{source:"heartbeat"|"second-answer";job:string|null}|null{
 const hb=/^Heartbeat '([^']+)' update held: ([\s\S]+)$/.exec(summary);
 if(hb)return {source:"heartbeat",job:hb[1]??""};
 const loop=/^Second-answer channel update held: ([\s\S]+)$/.exec(summary);
 if(loop)return {source:"second-answer",job:null};
 return null;
}
export function deliverySuppressedHistoryScorecardText(root:string):string{
 const lines=readActivity(root,Number.MAX_SAFE_INTEGER,{kind:"delivery-suppressed"});
 let held=0;
 let unparseable=0;
 let heartbeatCount=0;
 let secondAnswerCount=0;
 const jobs=new Set<string>();
 for(const line of lines){
  const parsed=parseDeliverySuppressedSummary(line.summary);
  if(!parsed){unparseable+=1;continue;}
  held+=1;
  if(parsed.source==="heartbeat"){heartbeatCount+=1;if(parsed.job)jobs.add(parsed.job);}
  else secondAnswerCount+=1;
 }
 const parts:string[]=[];
 parts.push("Delivery suppressed history: "+(unparseable>0?"attention":"clear"));
 parts.push(String(held)+" held");
 parts.push("heartbeat "+String(heartbeatCount)+" / second answer "+String(secondAnswerCount));
 parts.push(String(jobs.size)+" distinct jobs");
 parts.push(String(lines.length)+" total");
 if(unparseable>0)parts.push(String(unparseable)+" unparseable");
 return parts.join(", ");
}
// The ONE writer for the heartbeat-retired activity line, so
// the history scorecard's parser below can never drift from
// the seam it counts. Its shape is byte-identical to what the
// tick's retireIfOnce wrote inline before this writer existed.
export function heartbeatRetiredLedgerSummary(jobName:string):string{
 return "One-shot heartbeat '"+jobName+"' fired and retired";
}
// The heartbeat-retired history scorecard (2026-11-21, the
// measured-proof series): a one-shot job that has had its run
// is removed from the job store by the tick and ledgers
// exactly one "heartbeat-retired" line - but the class was
// never folded, so how many one-shot reminders ever fired
// and retired, and across how many distinct jobs, was
// invisible in aggregate; the job store by construction
// holds nothing about a retired job, so the ledger line is
// the only record the retirement ever happened. Retirement
// is the one-shot lifecycle working as designed, not an
// alarm, so the verdict is attention only when a line is
// unparseable, else clear (the heartbeat-deliveries
// precedent). This text folds the class to counts only, on
// ONE line: the retired count, the distinct-job count as a
// number only, and the total. No stamp, no actor, no job
// name, and no verbatim summary enters the text. A pure
// read: it creates nothing, spends no model call, runs no
// job, and retires nothing - the tick seam itself is
// untouched beyond riding the writer above.
export function parseHeartbeatRetiredSummary(summary:string):{job:string}|null{
 const m=/^One-shot heartbeat '([^']+)' fired and retired$/.exec(summary);
 if(!m)return null;
 return {job:m[1]??""};
}
export function heartbeatRetiredHistoryScorecardText(root:string):string{
 const lines=readActivity(root,Number.MAX_SAFE_INTEGER,{kind:"heartbeat-retired"});
 let retired=0;
 let unparseable=0;
 const jobs=new Set<string>();
 for(const line of lines){
  const parsed=parseHeartbeatRetiredSummary(line.summary);
  if(!parsed){unparseable+=1;continue;}
  retired+=1;
  jobs.add(parsed.job);
 }
 const parts:string[]=[];
 parts.push("Heartbeat retired history: "+(unparseable>0?"attention":"clear"));
 parts.push(String(retired)+" retired");
 parts.push(String(jobs.size)+" distinct jobs");
 parts.push(String(lines.length)+" total");
 if(unparseable>0)parts.push(String(unparseable)+" unparseable");
 return parts.join(", ");
}
// Consolidation sub-step failures ledger in the activity
// record (gap found 2026-11-13, hourly run 10:04): inside
// consolidatePreferences, two sub-steps swallowed their throws
// entirely - the scan's correction routing ("the gate never
// breaks a tick") and the skill curator pass ("the curator
// never breaks a tick") - so the tick-stage guard around the
// whole consolidation stage never saw them, and the
// consolidate line read corrections:0 / curator:[] exactly as
// a healthy run's does. The correction step is the LAST
// capture path for an owner's correction (the live turn
// path's identical swallow is backstopped by this scan,
// deduped through the gate), and the scan's watermark
// advances past a failed message in the same run, so a
// correction whose routing threw was lost for good, not
// delayed; a curator whose store throws on open read as a
// clean library on every tick while curation was dead. Each
// failed sub-step now writes ONE consolidate-failed activity
// line per consolidation run through this seam: the
// corrections step aggregates the run's failures (a count
// plus the first verbatim reason, capped; never a message's
// content), the curator step names its reason, and self-work
// classifyDefect keys the class by step. The guards do not
// move: a failing sub-step still never breaks the tick.
export function consolidationFailureSummary(step:string,count:number,reason:string):string{
 const clean=reason.replace(/\s+/g," ").trim()||"unknown error";
 if(step==="curator")return ("Consolidation skill curator failed: "+clean).slice(0,200);
 return ("Consolidation correction routing failed for "+count+(count===1?" message":" messages")+": "+clean).slice(0,200);
}
/**
 * The reason a consolidate-failed line carries (census sprint
 * 2026-11-17): recordConsolidationFailure took error.message alone,
 * discarding error.cause, so a failure whose wrapper hid
 * its cause was countable but never diagnosable. Now it
 * composes through errorReason (the 04:04 bridge seam):
 * causeless errors keep their plain message, a non-Error
 * reads through String, bot-token segments are redacted,
 * and no record content ever enters the line. */
export function consolidationFailureReason(error: unknown): string {
  return errorReason(error);
}

export function recordConsolidationFailure(root:string,step:string,count:number,error:unknown):void{
 const reason=consolidationFailureReason(error);
 recordActivity(root,"sam","consolidate-failed",consolidationFailureSummary(step,count,reason));
}
/**
 * The reason a tick-failed line carries (census sprint
 * 2026-11-17): tickStageFailure took error.message alone,
 * discarding error.cause, so a failure whose wrapper hid
 * its cause was countable but never diagnosable. Now it
 * composes through errorReason (the 04:04 bridge seam):
 * causeless errors keep their plain message, a non-Error
 * reads through String, bot-token segments are redacted,
 * and no record content ever enters the line. */
export function tickStageFailureReason(error: unknown): string {
  return errorReason(error);
}

/**
 * The ONE writer for the tick-failed activity line, so the
 * tick failed history scorecard's parser below can never
 * drift from the seam it counts. Its shape is byte-identical
 * to what tickStageFailure wrote inline before this writer
 * existed (the stage name plus the verbatim reason, capped;
 * never message content). */
export function tickFailedLedgerSummary(stage:string,reason:string):string{
 return ("Heartbeat tick stage '"+stage+"' failed: "+reason).slice(0,200);
}

export function tickStageFailure(root:string,stage:string,error:unknown):void{
 const reason=tickStageFailureReason(error);
 appendLog(root,{type:"tick-failed",stage,reason:reason.slice(0,300)});
 recordActivity(root,"sam","tick-failed",tickFailedLedgerSummary(stage,reason));
}
// The tick failed history scorecard (2026-11-22, the
// measured-proof series): a heartbeat tick stage that throws
// ledgers as a tick-failed line through the ONE writer
// tickFailedLedgerSummary, and self-work ranks the class as
// a defect keyed by stage - but the class was never folded,
// so how often a tick lost a stage (and whether the same
// stage keeps dying every 15 minutes) was invisible in
// aggregate. A recorded failure is itself the signal, so
// the verdict is attention when any failure was ever
// recorded or any line is unparseable, else clear (the
// heartbeat-log-failed precedent, the same shape). This
// text folds the whole ledger's tick-failed lines to
// counts only, on ONE line: the failed count, the
// distinct-stage count as a number only, and the total. No
// stamp, no actor, no stage name, and no verbatim reason
// enters the text: the stage is consumed by the fold and
// never printed. The writer caps its own line at 200
// chars, so the stored shape is the writer's shape alone;
// a capped reason still parses from its head because the
// stage prefix is fixed and short. A summary matching the
// fixed shape with an empty or whitespace reason, or
// naming a stage the guard never runs, matches nothing: it
// counts toward the total and the unparseable count only,
// and is never printed. A pure read: it creates nothing,
// sends nothing, retries nothing, and runs no tick - the
// ledger and the tick seams are untouched beyond riding
// their writer.
const TICK_STAGES=new Set(["consolidate","deliveries","jobs","background","coding","engine","parallel","loops"]);
export function parseTickFailedSummary(summary:string):{stage:string}|null{
 const m=/^Heartbeat tick stage '([a-z]+)' failed: ([\s\S]+)$/.exec(summary);
 if(!m)return null;
 const stage=m[1]??"";
 const reason=m[2]??"";
 if(!reason.trim())return null;
 if(!TICK_STAGES.has(stage))return null;
 return {stage};
}
// The consolidate failed history scorecard (2026-11-22,
// the measured-proof series): a consolidation sub-step
// that throws ledgers as a consolidate-failed line through
// the ONE writer consolidationFailureSummary (the
// corrections step aggregated, the curator step named),
// and self-work ranks the class as a defect keyed by step
// - but the class was never folded, so how often a
// sub-step died (and how many correction messages were
// lost with it) was invisible in aggregate. A recorded
// failure is itself the signal, so the verdict is
// attention when any failure was ever recorded or any
// line is unparseable, else clear (the tick-failed
// precedent). This text folds the whole ledger's
// consolidate-failed lines to counts only, on ONE line:
// the failed count, the distinct-step count as a number
// only, the summed affected messages (corrections lines
// only; a curator line carries no message count), and
// the total. No stamp, no actor, no step name, and no
// verbatim reason enters the text. The writer caps its
// own line at 200 chars, so a capped reason still parses
// from its fixed head. A summary matching neither fixed
// shape, with an empty reason, a zero count, or a plural
// that disagrees with its count, counts toward the total
// and the unparseable count only, and is never printed.
// A pure read: it creates nothing, sends nothing, retries
// nothing, and runs no consolidation.
export function parseConsolidateFailedSummary(summary:string):{step:string;messages:number}|null{
 const curator=/^Consolidation skill curator failed: ([\s\S]+)$/.exec(summary);
 if(curator){
  if(!(curator[1]??"").trim())return null;
  return {step:"curator",messages:0};
 }
 const corr=/^Consolidation correction routing failed for (\d+) (message|messages): ([\s\S]+)$/.exec(summary);
 if(corr){
  const count=Number(corr[1]??"0");
  const word=corr[2]??"";
  const reason=corr[3]??"";
  if(!Number.isSafeInteger(count)||count<1)return null;
  if((count===1)!==(word==="message"))return null;
  if(!reason.trim())return null;
  return {step:"corrections",messages:count};
 }
 return null;
}
export function consolidateFailedHistoryScorecardText(root:string):string{
 const lines=readActivity(root,Number.MAX_SAFE_INTEGER,{kind:"consolidate-failed"});
 let failed=0;
 let unparseable=0;
 let affected=0;
 const steps=new Set<string>();
 for(const line of lines){
  const parsed=parseConsolidateFailedSummary(line.summary);
  if(parsed){
   failed+=1;
   steps.add(parsed.step);
   affected+=parsed.messages;
   continue;
  }
  unparseable+=1;
 }
 const parts:string[]=[];
 parts.push("Consolidate failed history: "+(failed>0||unparseable>0?"attention":"clear"));
 parts.push(String(failed)+" failed");
 parts.push(String(steps.size)+" distinct steps");
 parts.push(String(affected)+" affected messages");
 parts.push(String(lines.length)+" total");
 if(unparseable>0)parts.push(String(unparseable)+" unparseable");
 return parts.join(", ");
}
export function tickFailedHistoryScorecardText(root:string):string{
 const lines=readActivity(root,Number.MAX_SAFE_INTEGER,{kind:"tick-failed"});
 let failed=0;
 let unparseable=0;
 const stages=new Set<string>();
 for(const line of lines){
  const parsed=parseTickFailedSummary(line.summary);
  if(parsed){
   failed+=1;
   stages.add(parsed.stage);
   continue;
  }
  unparseable+=1;
 }
 const parts:string[]=[];
 parts.push("Tick failed history: "+(failed>0||unparseable>0?"attention":"clear"));
 parts.push(String(failed)+" failed");
 parts.push(String(stages.size)+" distinct stages");
 parts.push(String(lines.length)+" total");
 if(unparseable>0)parts.push(String(unparseable)+" unparseable");
 return parts.join(", ");
}
async function guardTickStage<T>(root:string,stage:string,fallback:T,stageFailures:string[],run:()=>T|Promise<T>):Promise<T>{
 try{return await run();}
 catch(e){tickStageFailure(root,stage,e);stageFailures.push(stage);return fallback;}
}
export async function runHeartbeat(root:string,deps:HeartbeatDeps):Promise<{consolidation:ReturnType<typeof consolidatePreferences>;ran:string[];changed:string[];unchanged:string[];failed:string[];stageFailures:string[];deliveries:{delivered:string[];recovered:string[];pending:number};background:{ran:string[];failed:string[];recovered:string[]};coding:{ran:string[];blocked:string[];failed:string[];recovered:string[]};engine:{ran:string[];blocked:string[];failed:string[];recovered:string[]};parallel:{ran:string[];blocked:string[];failed:string[];recovered:string[]};loops:LoopRevisitResult}>{
 const stageFailures:string[]=[];
 const consolidation=await guardTickStage(root,"consolidate",{scanned:0,noted:0,promoted:[],episodes:[],corrections:0,visitorSkipped:0,curator:[],correctionFailures:0,curatorFailed:false},stageFailures,()=>consolidatePreferences(root));
 const tickStart=new Date();
 const deliveryResult:{delivered:string[];recovered:string[];pending:number}={delivered:[],recovered:[],pending:0};
 // Durable delivery outbox (Phase C item 1): deliveries a previous
 // tick queued but never completed (a crash between the job's
 // reply and the channel send, a failed attempt) are redelivered
 // FIRST, before any new work, and land marked recovered - the
 // at-least-once leg of the ledger. Without a deliver door the
 // pending records simply stay pending, untouched.
 if(deps.deliver){
  const deliverPending=deps.deliver;
  await guardTickStage(root,"deliveries",undefined,stageFailures,async()=>{
  for(const pending of readDeliveries(root)){
   // Redelivery status grading (gap found 2026-12-05,
   // hourly run 07:04 EST): this loop used to iterate
   // pendingDeliveries, which filters status ===
   // "pending", so a record whose stored status was
   // misshapen (a folded "PENDING", a typo, a number)
   // never reached the loop at all - never redelivered,
   // counted in no deliverySummary bucket, and graded
   // by nobody: a delivery owed, silently absent. The
   // loop now iterates the full fold, grades every
   // record's status FIRST (a grade failure is isolated
   // per record exactly like the field grades below -
   // ONE heartbeat-failed line for that record's job,
   // no deliver call, no attempt mark, no settle - and
   // the record stays as stored and complains again
   // next tick until the row is fixed), and skips a
   // record whose status is a valid terminal state
   // silently, exactly as the pending filter skipped
   // it. Only a record graded "pending" rides the
   // field grades and the deliver path below.
   try{assertDeliveryStatus(pending);}
   catch(e){
    appendLog(root,{type:"job-failed",name:pending.jobName,profile:pending.profile,reason:heartbeatFailureReason(e)});
    recordActivity(root,pending.profile,"heartbeat-failed",heartbeatFailedSummary(pending.jobName,e));
    continue;
   }
   // Redelivery recovered grading (gap found 2026-12-05,
   // hourly run 14:04 EST): the record's recovered flag
   // rides beside its status, graded for EVERY record
   // before the terminal skip below, because
   // deliverySummary counts recovered on records of
   // every status (d.deliveredAt && d.recovered) - a
   // stored truthy non-boolean on a delivered record is
   // the same false recovered count as on a pending
   // one, and the fold's delivered transition
   // (!!event.recovered || rec.recovered) lets it
   // survive even a fresh delivery whose own flag is
   // false. A grade failure is isolated per record
   // exactly like the status grade above - ONE
   // heartbeat-failed line for that record's job, no
   // deliver call, no attempt mark, no settle - and
   // the record stays as stored and complains again
   // next tick until the row is fixed. The grades run
   // status, then recovered: one record, one complaint
   // per tick, naming the first bad field.
   try{assertDeliveryRecovered(pending);}
   catch(e){
    appendLog(root,{type:"job-failed",name:pending.jobName,profile:pending.profile,reason:heartbeatFailureReason(e)});
    recordActivity(root,pending.profile,"heartbeat-failed",heartbeatFailedSummary(pending.jobName,e));
    continue;
   }
   if(pending.status!=="pending")continue;
   // Redelivery channel shape grading (gap found
   // 2026-12-05, hourly run 03:04 EST): a pending record
   // queued before the job-side channelId grade existed,
   // or left by a hand edit of the outbox file, carried
   // its stored channelId into deliver raw and failed as
   // an ordinary delivery attempt until the cap buried it
   // as FAILED. The grade failure is isolated per record
   // exactly like the tick's other execution grades - ONE
   // heartbeat-failed line for that record's job (the
   // grade-failure seam, NOT the delivery-failed attempt
   // shape, whose scorecard parser would fold a
   // non-attempt line as unparseable) - and the loop moves
   // on WITHOUT calling deliver, WITHOUT an attempt mark,
   // and WITHOUT settling the record: it stays pending and
   // complains again next tick until the row is fixed.
   // The record's text rides the same grade (gap found
   // 2026-12-05, hourly run 04:04 EST): it is the payload
   // argument of the same send, and a non-string text
   // reached the channel send raw and buried the record
   // at the attempt cap exactly as a bad channelId did.
   // The record's queuedAt rides it too (gap found
   // 2026-12-05, hourly run 05:04 EST): the recovered
   // verdict below parses it, and Date.parse coerces a
   // misshapen stamp (a number parses as a far-future
   // year, an unparseable string as NaN) into a silent
   // "not recovered", so a crash redelivery masqueraded
   // as a fresh delivery. The record's attempts rides it
   // too (gap found 2026-12-05, hourly run 06:04 EST):
   // the recovered verdict below compares it and the
   // fold increments it, and a misshapen count (a string
   // concatenates in the fold and never reaches the cap,
   // a fraction reports "attempt 3.5 of 5") misstates
   // the attempt number, the settled verdict, and the
   // recovered verdict at once. The grades run status
   // (above), then channelId, then text, then queuedAt,
   // then attempts: one record, one complaint per tick,
   // naming the first bad field.
   try{assertDeliveryChannelId(pending);assertDeliveryText(pending);assertDeliveryQueuedAt(pending);assertDeliveryAttempts(pending);}
   catch(e){
    appendLog(root,{type:"job-failed",name:pending.jobName,profile:pending.profile,reason:heartbeatFailureReason(e)});
    recordActivity(root,pending.profile,"heartbeat-failed",heartbeatFailedSummary(pending.jobName,e));
    continue;
   }
   const recovered=pending.attempts>0||Date.parse(pending.queuedAt)<tickStart.getTime();
   try{
    await deliverPending(pending.channelId,pending.text);
    markDelivered(root,pending.id,recovered);
    deliveryResult.delivered.push(pending.jobName);
    if(recovered)deliveryResult.recovered.push(pending.jobName);
    appendLog(root,{type:"delivery-recovered",name:pending.jobName,profile:pending.profile,recovered});
   }catch(e){const failure=markAttemptFailed(root,pending.id,errorReason(e));appendLog(root,{type:"delivery-failed",name:pending.jobName,reason:errorReason(e).slice(0,300)});recordDeliveryFailure(root,pending.profile,pending.jobName,e,failure);}
  }
  });
 }
 const ran:string[]=[];const changed:string[]=[];const unchanged:string[]=[];const failed:string[]=[];
 const jobsResult={ran,changed,unchanged,failed};
 const runJobsStage=async()=>{
 const jobs=heartbeatJobs(root);const now=new Date();
 // Loaded after consolidation, which saves this same state file for its
 // watermarks; the outputs map below is this tick's addition to it.
 const state=loadState(root);
 let stateDirty=false;
 // Per-job persistence (item 4 store): a tick updates exactly the
 // rows of the jobs that ran, and deletes exactly the retired
 // one-shots - no whole-store rewrite rides a tick anymore.
 const ranJobs=new Set<string>();
 const retired:string[]=[];
 // One-shot retirement (Telegram reminder gaps, 2026-11-10): a
 // one-shot job that has had its run - a delivered or quiet reply,
 // or an isolated failure (already logged as job-failed; leaving
 // the job in place would refire it on every tick forever) - is
 // removed when this tick saves the jobs file, with one ledger
 // line naming the retirement.
 const retireIfOnce=(job:HeartbeatJob)=>{
  if(!job.onceAt||retired.includes(job.id))return;
  retired.push(job.id);
  appendLog(root,{type:"job-retired",name:job.name,profile:job.profile,onceAt:job.onceAt});
  recordActivity(root,job.profile,"heartbeat-retired",heartbeatRetiredLedgerSummary(job.name));
 };
 for(const job of jobs){
  // Due-check shape grading (gap found 2026-12-04, hourly run
  // 18:04 EST): the due check used to ride bare at the top of
  // this loop, so one misshapen stored job (a non-string cron,
  // a non-boolean enabled) threw out of jobDue and the
  // guardTickStage "jobs" catch killed the whole stage - every
  // due job behind it skipped for the tick, the ledger holding
  // only tick-failed. A grade failure now ledgers ONE
  // heartbeat-failed line for that job alone (the turn-failure
  // path's records, job-failed in heartbeats.jsonl beside it)
  // and moves on: the job did not run, so its lastRun does not
  // advance and a one-shot that never fired is not retired -
  // the next tick complains again until the row is fixed.
  let due:boolean;
  try{due=jobDue(job,now);}
  catch(e){
   const actor=heartbeatJobFailureActor(job);
   const name=heartbeatJobFailureName(job);
   failed.push(name);
   appendLog(root,{type:"job-failed",name,profile:actor,reason:heartbeatFailureReason(e)});
   recordActivity(root,actor,"heartbeat-failed",heartbeatFailedSummary(name,e));
   continue;
  }
  if(!due)continue;
  // Channel shape grading (gap found 2026-12-05, hourly
  // run 02:04 EST): the stored channelId rides to the
  // delivery leg bare, so a non-string channelId spent a
  // full turn, advanced lastRun, and poisoned the durable
  // outbox as an ordinary delivery failure. The grade sits
  // here, before either path executes, because channelId
  // is a job-level field both paths consume; a grade
  // failure is isolated exactly like the due-check grade
  // above - ONE heartbeat-failed line for this job alone
  // and the tick moves on, lastRun untouched, no one-shot
  // retirement, no outbox record - until the row is fixed.
  try{assertHeartbeatJobChannelId(job);}
  catch(e){
   const actor=heartbeatJobFailureActor(job);
   const name=heartbeatJobFailureName(job);
   failed.push(name);
   appendLog(root,{type:"job-failed",name,profile:actor,reason:heartbeatFailureReason(e)});
   recordActivity(root,actor,"heartbeat-failed",heartbeatFailedSummary(name,e));
   continue;
  }
  // Mode shape grading (gap found 2026-12-06, hourly
  // run 08:04 EST): the stored mode rides the routing
  // comparison bare, so a folded or non-string mode sent
  // a script job down the agent path as a model turn on
  // an empty prompt and advanced lastRun on a job that
  // never ran its script. The grade sits here, after the
  // channelId grade and before the routing comparison,
  // because mode chooses the path; a grade failure is
  // isolated exactly like the due-check grade above -
  // ONE heartbeat-failed line for this job alone and the
  // tick moves on, lastRun untouched, no one-shot
  // retirement, no turn spent - until the row is fixed.
  try{assertHeartbeatJobMode(job);}
  catch(e){
   const actor=heartbeatJobFailureActor(job);
   const name=heartbeatJobFailureName(job);
   failed.push(name);
   appendLog(root,{type:"job-failed",name,profile:actor,reason:heartbeatFailureReason(e)});
   recordActivity(root,actor,"heartbeat-failed",heartbeatFailedSummary(name,e));
   continue;
  }
  // Profile shape grading (gap found 2026-12-06, hourly
  // run 09:04 EST): the stored profile rides into
  // ensureChat, every ledger line's actor, and the
  // delivery leg bare, so a folded or non-string profile
  // ran the job under a phantom profile and ledgered it
  // under a phantom actor. The grade sits here, after the
  // mode grade and before the routing comparison, because
  // profile is the identity both paths execute under; a
  // grade failure is isolated exactly like the mode grade
  // above - ONE heartbeat-failed line for this job alone
  // and the tick moves on, lastRun untouched, no one-shot
  // retirement, no turn spent, no script run - until the
  // row is fixed.
  try{assertHeartbeatJobProfile(job);}
  catch(e){
   const actor=heartbeatJobFailureActor(job);
   const name=heartbeatJobFailureName(job);
   failed.push(name);
   appendLog(root,{type:"job-failed",name,profile:actor,reason:heartbeatFailureReason(e)});
   recordActivity(root,actor,"heartbeat-failed",heartbeatFailedSummary(name,e));
   continue;
  }
  // Name shape grading (gap found 2026-12-06, hourly
  // run 10:04 EST): the stored name rides into the
  // chat title, the tick result lists, every log line,
  // every activity summary, retirement, and the
  // outbox jobName bare, so a misshapen or off-shape
  // name ran and filed every output under a phantom.
  // The grade sits here, after the profile grade and
  // before the routing comparison, because name is
  // the display identity both paths file under; a
  // grade failure is isolated exactly like the profile
  // grade above - ONE heartbeat-failed line for this
  // job alone (named through heartbeatJobFailureName)
  // and the tick moves on, lastRun untouched, no
  // one-shot retirement, no turn spent - until the
  // row is fixed.
  try{assertHeartbeatJobName(job);}
  catch(e){
   const actor=heartbeatJobFailureActor(job);
   const name=heartbeatJobFailureName(job);
   failed.push(name);
   appendLog(root,{type:"job-failed",name,profile:actor,reason:heartbeatFailureReason(e)});
   recordActivity(root,actor,"heartbeat-failed",heartbeatFailedSummary(name,e));
   continue;
  }
  // Id shape grading (gap found 2026-12-06, hourly
  // run 11:04 EST): the stored id rides into the ran
  // set, the closing updateJobRow WHERE clause,
  // one-shot retirement, the outputs map key, and
  // the outbox jobId bare, so a misshapen id ran the
  // job while its lastRun never persisted - the job
  // refired every tick forever and a one-shot never
  // retired. The grade sits here, after the name
  // grade and before the routing comparison, because
  // id is the key both paths write under; a grade
  // failure is isolated exactly like the name grade
  // above - ONE heartbeat-failed line for this job
  // alone and the tick moves on, lastRun untouched,
  // no one-shot retirement, no turn spent - until
  // the row is fixed.
  try{assertHeartbeatJobId(job);}
  catch(e){
   const actor=heartbeatJobFailureActor(job);
   const name=heartbeatJobFailureName(job);
   failed.push(name);
   appendLog(root,{type:"job-failed",name,profile:actor,reason:heartbeatFailureReason(e)});
   recordActivity(root,actor,"heartbeat-failed",heartbeatFailedSummary(name,e));
   continue;
  }
  const isScript=job.mode==="script";
  let reply:string;
  if(isScript){
   // Script shape grading (gap found 2026-12-05, hourly run
   // 01:04 EST): the stored script rides into the runner
   // bare, so a non-string script died as an "unknown
   // script" script failure and the catch below advanced
   // lastRun on a job that never ran. A grade failure is
   // isolated exactly like the due-check grade above - ONE
   // heartbeat-failed line for this job alone and the tick
   // moves on, lastRun untouched, no one-shot retirement -
   // until the row is fixed.
   try{assertHeartbeatJobScript(job);}
   catch(e){
    const actor=heartbeatJobFailureActor(job);
    const name=heartbeatJobFailureName(job);
    failed.push(name);
    appendLog(root,{type:"job-failed",name,profile:actor,reason:heartbeatFailureReason(e)});
    recordActivity(root,actor,"heartbeat-failed",heartbeatFailedSummary(name,e));
    continue;
   }
   const runScript=deps.runScript??defaultRunScript(root);
   let outcome:{stdout:string;code:number;stderr?:string};
   try{outcome=await runScript(job.script??"");}
   catch(e){
    job.lastRun=new Date().toISOString();ranJobs.add(job.id);ran.push(job.name);failed.push(job.name);
    appendLog(root,{type:"job-failed",name:job.name,profile:job.profile,reason:heartbeatFailureReason(e)});
    recordActivity(root,job.profile,"heartbeat-failed",heartbeatScriptFailedSummary(job.name,e));
    retireIfOnce(job);
    continue;
   }
   job.lastRun=new Date().toISOString();ranJobs.add(job.id);ran.push(job.name);
   if(outcome.code!==0){
    failed.push(job.name);
    const reason=scriptFailureReason(outcome.stderr);
    appendLog(root,{type:"job-failed",name:job.name,profile:job.profile,code:outcome.code,reason});
    recordActivity(root,job.profile,"heartbeat-failed",("Heartbeat '"+job.name+"' script exited "+outcome.code+": "+reason).slice(0,200));
    retireIfOnce(job);
    continue;
   }
   reply=outcome.stdout.replace(/\s+$/,"").slice(0,4000);
   if(!reply.trim()){
    // A quiet script is an unchanged job: silence, one log line.
    unchanged.push(job.name);
    appendLog(root,{type:"job-unchanged",name:job.name,profile:job.profile,script:job.script});
    retireIfOnce(job);
    continue;
   }
  }else{
   // Prompt shape grading (gap found 2026-12-04, hourly run
   // 00:04 EST, filed at the 2026-12-05 00:04 EST run): the
   // stored prompt rides into runTurn bare, so a non-string
   // prompt died raw inside the turn and the catch below
   // advanced lastRun on a job that never ran. A grade
   // failure is isolated exactly like the due-check grade
   // above - ONE heartbeat-failed line for this job alone
   // and the tick moves on, lastRun untouched, no one-shot
   // retirement - until the row is fixed.
   try{assertHeartbeatJobPrompt(job);}
   catch(e){
    const actor=heartbeatJobFailureActor(job);
    const name=heartbeatJobFailureName(job);
    failed.push(name);
    appendLog(root,{type:"job-failed",name,profile:actor,reason:heartbeatFailureReason(e)});
    recordActivity(root,actor,"heartbeat-failed",heartbeatFailedSummary(name,e));
    continue;
   }
   // Job-failure isolation (gap found 2026-11-10, Phase C item 1 live
   // review): one job's failed turn must not fail the whole tick. The
   // script path already isolates; the agent path now does the same -
   // a thrown turn logs job-failed with the reason, writes one activity
   // line, advances lastRun (the schedule moves on; the failure is the
   // news, recorded once), and the tick continues to the remaining
   // jobs and the background drain instead of wedging every later job
   // on the same failing turn at every tick.
   try{
    const chatId=await deps.ensureChat("Heartbeat · "+job.name,job.profile);
    reply=await deps.runTurn(chatId,job.prompt);
   }catch(e){
    job.lastRun=new Date().toISOString();ranJobs.add(job.id);ran.push(job.name);failed.push(job.name);
    appendLog(root,{type:"job-failed",name:job.name,profile:job.profile,reason:heartbeatFailureReason(e)});
    recordActivity(root,job.profile,"heartbeat-failed",heartbeatFailedSummary(job.name,e));
    retireIfOnce(job);
    continue;
   }
   job.lastRun=new Date().toISOString();ranJobs.add(job.id);ran.push(job.name);
  }
  const hash=heartbeatOutputHash(reply);
  const sig=heartbeatFactSignatureString(reply);
  const prior=(state.outputs??{})[job.id];
  const isChanged=!heartbeatOutputsEquivalent(prior,hash,sig);
  state.outputs={...(state.outputs??{}),[job.id]:{hash,sig,at:new Date().toISOString(),preview:reply.slice(0,300)}};stateDirty=true;
  if(!isChanged){
   // Unchanged: a silent ledger line only. No channel delivery, no activity
   // entry, no preview spam - a frozen stack stops announcing itself.
   unchanged.push(job.name);
   appendLog(root,{type:"job-unchanged",name:job.name,profile:job.profile});
   retireIfOnce(job);
   continue;
  }
  changed.push(job.name);
  appendLog(root,{type:"job",name:job.name,profile:job.profile,changed:true,replyPreview:reply.slice(0,300)});
  recordActivity(root,job.profile,"heartbeat",heartbeatChangedLedgerSummary(job.name,reply));
  if(job.channelId){
   // Queue FIRST in the durable outbox, then decide, then send:
   // a crash anywhere after this line leaves a pending record the
   // next tick redelivers instead of a delivery nobody can prove
   // was ever owed.
   const queued=queueDelivery(root,{jobId:job.id,jobName:job.name,profile:job.profile,channelId:job.channelId,text:"🫀 SAM heartbeat · "+job.name+"\n\n"+reply});
   // Notification worthiness (S5): the reply is already the chat
   // record; pushing it to a channel must first be worth the
   // owner's attention - duplicates, floods, and law-denied
   // topics are held, and the hold is ledgered either way.
   const verdict=assessDelivery(root,{profile:job.profile,kind:"heartbeat",text:reply});
   if(!verdict.deliver){
    markSuppressed(root,queued.id,verdict.reason);
    appendLog(root,{type:"delivery-suppressed",name:job.name,profile:job.profile,reason:verdict.reason});
    recordActivity(root,job.profile,"delivery-suppressed",heartbeatSuppressedLedgerSummary(job.name,verdict.reason));
   }else if(deps.deliver){
    try{await deps.deliver(job.channelId,queued.text);markDelivered(root,queued.id,false);deliveryResult.delivered.push(job.name);}
    catch(e){const failure=markAttemptFailed(root,queued.id,errorReason(e));appendLog(root,{type:"delivery-failed",name:job.name,reason:errorReason(e).slice(0,300)});recordDeliveryFailure(root,job.profile,job.name,e,failure);}
   }
  }
  retireIfOnce(job);
 }
 for(const job of jobs){if(ranJobs.has(job.id)&&!retired.includes(job.id))updateJobRow(root,job);}
 for(const id of retired)deleteJobRow(root,id);
 if(stateDirty)saveState(root,state);
 deliveryResult.pending=pendingDeliveries(root).length;
 return jobsResult;
 };
 await guardTickStage(root,"jobs",jobsResult,stageFailures,runJobsStage);
 // Legs (P5): every tick also drains the background queue, so a task a chat
 // handed off runs within one tick on the deep background budget tier and
 // posts its result back into its chat. Drained after due jobs so a poll's
 // cheap tier never competes with the deep work.
 const background=await guardTickStage(root,"background",{ran:[],failed:[],recovered:[]},stageFailures,()=>drainBackgroundTasks(root,{runTurn:deps.runBackgroundTurn??deps.runTurn}));
 if(background.ran.length||background.failed.length||background.recovered.length)appendLog(root,{type:"background",ran:background.ran.length,failed:background.failed.length,recovered:background.recovered.length});
 // Coder C3: the same tick drains the coding loop, after background
 // work, on the same deep tier - a queued coding task plans, edits,
 // verifies, and iterates without the owner watching it happen.
 const coding=await guardTickStage(root,"coding",{ran:[],blocked:[],failed:[],recovered:[]},stageFailures,()=>drainCodingTasks(root,{runTurn:deps.runBackgroundTurn??deps.runTurn,review:deps.reviewCoding}));
 if(coding.ran.length||coding.blocked.length||coding.failed.length||coding.recovered.length)appendLog(root,{type:"coding",ran:coding.ran.length,blocked:coding.blocked.length,failed:coding.failed.length,recovered:coding.recovered.length});
 // Coder C6: the same tick drains the managed engine queue, after
 // the coding loop - one owner-approved engine run per tick inside
 // its branch sandbox, with SAM verifying and reviewing its work.
 const engine=await guardTickStage(root,"engine",{ran:[],blocked:[],failed:[],recovered:[]},stageFailures,()=>drainEngineTasks(root,{review:deps.reviewEngine}));
 if(engine.ran.length||engine.blocked.length||engine.failed.length||engine.recovered.length)appendLog(root,{type:"engine",ran:engine.ran.length,blocked:engine.blocked.length,failed:engine.failed.length,recovered:engine.recovered.length});
 // Program E: the same tick drains the parallel coding queue,
 // after the engine - one fan-out job per tick: slices run the
 // engine concurrently in isolated worktrees, the coordinator
 // merges and verifies, the merged diff is reviewed.
 const parallel=await guardTickStage(root,"parallel",{ran:[],blocked:[],failed:[],recovered:[]},stageFailures,()=>drainParallelJobs(root,{reviewDiff:deps.reviewParallel}));
 if(parallel.ran.length||parallel.blocked.length||parallel.failed.length||parallel.recovered.length)appendLog(root,{type:"parallel",ran:parallel.ran.length,blocked:parallel.blocked.length,failed:parallel.failed.length,recovered:parallel.recovered.length});
 // SECOND ANSWERS: the same tick revisits due open loops, last -
 // a loop's re-check is a cheap-tier turn in its own check chat,
 // and only a proven change crosses into the owner's conversation
 // (plus its channel, through the outbox and the S5 gate, inside
 // the revisit engine itself).
 const loops=await guardTickStage(root,"loops",{checked:[],changed:[],resolved:[],failed:[],held:[]},stageFailures,()=>revisitDueLoops(root,{runTurn:deps.runTurn,deliver:deps.deliver}));
 if(loops.checked.length)appendLog(root,{type:"loops",checked:loops.checked.length,changed:loops.changed.length,resolved:loops.resolved.length,failed:loops.failed.length,held:loops.held.length});
 return {consolidation,ran,changed,unchanged,failed,stageFailures,deliveries:deliveryResult,background,coding,engine,parallel,loops};
}
// Default delivery: Telegram channels send to their known owner chats, Discord
// channels post via webhook. Delivered must mean at least one real send was
// handed to the channel's transport (gap found 2026-11-13): this door used to
// no-op silently for a missing or disabled channel, for a telegram channel
// with zero bridged chats, and for a webhook channel (an inbound trigger
// door with no outbound handler), and every caller then marked the outbox
// record DELIVERED - a false success record the brief's stuck-deliveries
// item trusts. Each undeliverable shape now throws a named refusal, so the
// failure rides the delivery-failed seam (ledgered with the reason, the
// record stays pending, retries settle it failed at the attempt cap).
export async function deliverToChannel(root:string,channelId:string,text:string,sendTelegram:(chatId:number,text:string)=>Promise<void>,postDiscordFn:(channel:ReturnType<typeof channels>[number],text:string)=>Promise<number>):Promise<void>{
 const channel=channels(root).find(c=>c.id===channelId);
 if(!channel)throw Error("Delivery channel not found: "+channelId);
 if(!channel.enabled)throw Error("Delivery channel disabled: "+channel.name);
 if(channel.kind==="discord"){await postDiscordFn(channel,text);return;}
 if(channel.kind==="telegram"){
  const state=loadBridgeState(root);
  const keys=Object.keys(state.chats);
  if(keys.length===0)throw Error("Telegram channel '"+channel.name+"' has no bridged chats to deliver to");
  // Chat keys are telegram chat ids, optionally suffixed ":<profile>"
  // when a binding routed that chat to another profile (Phase C item 3);
  // the numeric id is always the part before the suffix.
  for(const key of keys)await sendTelegram(Number(key.split(":")[0]),text);
  return;
 }
 throw Error("Channel '"+channel.name+"' ("+channel.kind+") cannot deliver messages");
}
