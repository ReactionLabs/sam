import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { openDatabase } from "./sqlite.js";
import { readActivity, recordActivity } from "./activity.js";
import { getVaultCredentialValue, vaultCredentialBlocker, vaultConnectorUseLedgerSummary, VAULT_NAME_RE } from "./vault.js";
import { errorReason } from "./telegram.js";

// A connector's credential comes from exactly one of two places:
// the process environment (tokenEnv, the original shape) or the
// SAM VAULT (vaultKey, SELF-PAIRING, Dip ruling 2026-11-12 13:18
// EST) - referenced by NAME only and resolved by the executor at
// call time. A vault-resolved value never enters the process
// environment, a log, or the model's view; every resolution is
// ledgered as a vault-use line carrying the credential name, the
// connector, and the outcome - never the value.
export type Connector = { id:string; name:string; url:string; tokenEnv:string; vaultKey?:string|null; enabled:boolean; allowedTools:string[] };
// Every tool SAM may ever call, across all known MCP servers. All are read-only by
// construction on their servers; authorization still intersects this set with the
// connector's own allowedTools and the tools the server actually advertises.
export const readOnlyTools = new Set(["whoami","list_leads","get_lead","pipeline_summary","analytics_summary","coin_lookup","list_candidates","list_alerts","paper_setups","stack_health","list_edit_requests","get_edit_request","list_hq_clients","get_hq_client","list_hq_recipients","list_hq_notifications","get_hq_insights"]);
const namePattern = /^[A-Za-z0-9 _.-]{1,64}$/;
const envPattern = /^SAM_MCP_TOKEN_[A-Z0-9_]{1,64}$/;
function connectorsFile(root:string){return join(resolve(root),".sam","connectors.json");}
function connectorsDbFile(root:string){return join(resolve(root),".sam","connectors.db");}
// State convergence (UNIFICATION item 4, twelfth store): the connector
// registry is SQLite (.sam/connectors.db, the channels pattern), one
// row per connector holding the connector's full JSON, rowid order =
// the old file order. The old connectors.json was rewritten whole on
// every add and remove, and its writers (the dashboard connector
// routes and the CLI) ran beside readers in every turn process, so
// two writers holding the same snapshot silently lost the second
// one's change: a removed connector could resurrect, an added one
// could vanish, and a snapshot save could restore an enabled flag or
// a wider allowedTools set than the registry currently holds - the
// turn loops authorize from exactly those fields. Here each mutation
// is a single-row INSERT, UPDATE, or DELETE, and connections carry a
// busy_timeout so a writer waits out a peer's transaction instead of
// dying on "database is locked". First open imports a legacy
// connectors.json in file order and renames it
// connectors.json.migrated - imported, never deleted; a malformed
// file, a non-array payload, or an over-cap payload imports nothing
// and is left in place (the migrated shape reads it as an empty
// registry instead of throwing "Invalid connector registry", the
// channels precedent - strictly safer for an authorization store).
// A pure read on an install with neither file creates nothing. The
// P9 backup snapshots every .sam/*.db generically, so the migrated
// store is carried with no backup change.
function openConnectorsStore(root:string):Database.Database{
 const dir=join(resolve(root),".sam");
 mkdirSync(dir,{recursive:true,mode:0o700});
 if(lstatSync(dir).isSymbolicLink())throw new Error("Unsafe SAM state directory");
 const db=openDatabase(connectorsDbFile(root));
 db.exec("CREATE TABLE IF NOT EXISTS connectors (id TEXT PRIMARY KEY, data TEXT NOT NULL)");
 migrateLegacyConnectors(db,root);
 return db;
}
function migrateLegacyConnectors(db:Database.Database,root:string):void{
 const {n}=db.prepare("SELECT COUNT(*) AS n FROM connectors").get() as {n:number};
 if(n>0)return;
 const file=connectorsFile(root);
 if(!existsSync(file))return;
 let data:unknown;
 try{data=JSON.parse(readFileSync(file,"utf8"));}catch{return;}
 if(!Array.isArray(data)||data.length>32)return;
 const insert=db.prepare("INSERT OR IGNORE INTO connectors (id, data) VALUES (?, ?)");
 const importAll=db.transaction((rows:unknown[])=>{
  for(const raw of rows){
   if(!raw||typeof raw!=="object")continue;
   const connector=raw as Partial<Connector>;
   if(typeof connector.id!=="string"||!connector.id)continue;
   insert.run(connector.id,JSON.stringify(connector));
  }
 });
 importAll(data);
 renameSync(file,file+".migrated");
}
function rowToConnector(data:string):Connector|null{
 try{const value:unknown=JSON.parse(data);return value&&typeof value==="object"?value as Connector:null;}
 catch{return null;}
}
// The allowed-tools grade (gap found 2026-12-06, hourly
// run 23:04 EST): rowToConnector cast each stored row's
// JSON straight to Connector, so allowedTools rode the
// fold ungraded while allowedTools IS the per-connector
// tool allowlist every MCP call is authorized against
// (mcpCall and readConnectorTool refuse on
// !c.allowedTools.includes(tool); testConnector's
// approved list, stack watch's connector pick, and the
// status payload ride the same field, and mission-status
// and self-audit read its .length as the approved-tool
// count). Proven against the built dist on scratch beside
// one clean control: a connector stored with allowedTools
// "stack_healthpaper_setups" (a bare string) read back raw
// and includes() became SUBSTRING matching -
// includes("paper_setups") read true off a concatenation
// that was never a granted list, and .length read 24
// characters; ["stack_health", 42] read the number raw;
// 42, null, and an absent allowedTools died as raw
// TypeErrors at the consumers, unnamed at the connector
// seam. The writers grade the shape by construction
// (addConnector and addConnectorVault both store exactly
// [...readOnlyTools]) - the read fold was the one place
// it rode bare. The readers (connectors(), findConnectorRow
// - rowToConnector's only consumers) now grade every
// returned record through assertConnectorAllowedTools (an
// array of non-empty strings passes - the empty list is
// the standing "no tools approved yet" read, duplicates
// are harmless to every includes/length consumer, and an
// entry naming no known tool is a dead entry every
// authorization intersects with readOnlyTools anyway, so
// set membership is NOT graded; anything else dies on
// "Connector allowed tools is not a valid tool list",
// shape only, never a value - allowedTools are
// authorization data and never enter an error), with the
// grade running after both doors' store-touch try closes
// so a shape failure ledgers no connector-failed line of
// its own (failConnector skips the ledger for a
// shape-tagged error, so getConnector's lookup catch and
// updateConnector's write catch pass it through plainly).
// updateConnector rides findConnectorRow, so a write
// against a misshapen record fails at its read instead of
// patching blind. rowToConnector keeps its torn-JSON
// contract (an unparseable row still reads as no
// connector; only a parsed record is graded).
export function assertConnectorAllowedTools(connector:Connector):void{
 const tools=(connector as {allowedTools?:unknown}).allowedTools;
 if(!Array.isArray(tools)||tools.some((t)=>typeof t!=="string"||!t)){
  const error=new Error("Connector allowed tools is not a valid tool list") as Error&{connectorShape?:boolean};
  error.connectorShape=true;
  throw error;
 }
}
// The enabled grade (gap found 2026-12-07, hourly run
// 00:04 EST): rowToConnector cast each stored row's JSON
// straight to Connector, so enabled rode the fold
// ungraded while enabled IS the connector on/off switch
// and every consumer reads it by truthiness (getConnector
// refuses only when !c.enabled, mcpCall refuses only
// when !c.enabled, testConnector and the turn loops ride
// the same field). Proven against the built dist on
// scratch beside one clean control: a connector stored
// with enabled "false" and with enabled 42 read back raw
// through connectors() and getConnector() RETURNED the
// record as enabled in both cases - a connector meant to
// be off, or whose flag is corrupt, runs; 0, null, and
// an absent enabled read back raw and read as disabled
// only by accident of falsiness, unnamed at the
// connector seam. The writers grade the shape by
// construction (addConnector and addConnectorVault both
// store enabled:true; updateConnector patches through
// the read) - the read fold was the one place it rode
// bare. The readers (connectors(), findConnectorRow -
// rowToConnector's only consumers) now grade every
// returned record through assertConnectorEnabled beside
// assertConnectorAllowedTools (a real boolean passes -
// true and false are both standing reads, false being
// the disabled read getConnector names "not found or
// disabled"; anything else dies on "Connector enabled is
// not a boolean", shape only, never a value), with the
// grade running after both doors' store-touch try closes
// so a shape failure ledgers no connector-failed line of
// its own (failConnector skips the ledger for a
// shape-tagged error). updateConnector rides
// findConnectorRow, so a write against a misshapen record
// fails at its read instead of patching blind.
// rowToConnector keeps its torn-JSON contract (an
// unparseable row still reads as no connector; only a
// parsed record is graded).
export function assertConnectorEnabled(connector:Connector):void{
 const enabled=(connector as {enabled?:unknown}).enabled;
 if(typeof enabled!=="boolean"){
  const error=new Error("Connector enabled is not a boolean") as Error&{connectorShape?:boolean};
  error.connectorShape=true;
  throw error;
 }
}
// The credential-source grade (gap found 2026-12-07,
// hourly run 01:04 EST): rowToConnector cast each stored
// row's JSON straight to Connector, so tokenEnv and
// vaultKey rode the fold ungraded while together they
// ARE the connector's credential source -
// resolveConnectorCredential resolves a truthy vaultKey
// against the vault by name, else reads
// process.env[tokenEnv] as the credential that goes
// into the MCP exchange's Authorization header. Proven
// against the built dist on scratch beside one clean
// control: a connector stored with tokenEnv "PATH" read
// back raw and the resolver yielded the PATH value
// itself as the connector credential (an arbitrary
// environment variable becomes the credential - the
// channel tokenEnv class, one store over); a lowercase
// tokenEnv silently resolved to nothing; tokenEnv 42
// and tokenEnv "" with no vaultKey read back raw,
// credential-less and unnamed; vaultKey "Bridge_Key"
// (a non-slug) read back raw and silently resolved to
// nothing (the vault reader matches exact slugs only);
// vaultKey 42 read back raw; and a record carrying BOTH
// a valid vault slug and a valid env name read back raw
// with the vault silently winning, the env name dead
// data no writer ever stores. The writers grade the
// source by construction (addConnector stores exactly
// an envPattern tokenEnv and no vaultKey;
// addConnectorVault stores tokenEnv "" and a vaultKey
// naming a deposited credential, whose writer-side
// shape is the vault's own VAULT_NAME_RE slug) - the
// read fold was the one place the pair rode bare. The
// readers (connectors(), findConnectorRow -
// rowToConnector's only consumers) now grade every
// returned record through assertConnectorCredential
// beside assertConnectorAllowedTools and
// assertConnectorEnabled (exactly ONE source, in the
// writers' shapes: a VAULT_NAME_RE vaultKey paired with
// an empty-or-absent tokenEnv, or no vaultKey - absent
// or null - paired with an envPattern tokenEnv;
// anything else dies on "Connector credential source is
// not a valid credential source", shape only, never a
// value - credential names are authorization data and
// never enter an error), with the grade running after
// both doors' store-touch try closes so a shape failure
// ledgers no connector-failed line of its own
// (failConnector skips the ledger for a shape-tagged
// error). A vault key naming a credential the vault no
// longer holds keeps its standing credential-absent
// read at call time (existence is not shape; the
// resolver already fails closed on it). updateConnector
// rides findConnectorRow, so a write against a
// misshapen record fails at its read instead of
// patching blind. rowToConnector keeps its torn-JSON
// contract (an unparseable row still reads as no
// connector; only a parsed record is graded).
export function assertConnectorCredential(connector:Connector):void{
 const vaultKey=(connector as {vaultKey?:unknown}).vaultKey;
 const tokenEnv=(connector as {tokenEnv?:unknown}).tokenEnv;
 const vaultOk=typeof vaultKey==="string"&&VAULT_NAME_RE.test(vaultKey);
 const valid=vaultOk
  ? tokenEnv===""||tokenEnv===undefined
  : (vaultKey===undefined||vaultKey===null)&&typeof tokenEnv==="string"&&envPattern.test(tokenEnv);
 if(!valid){
  const error=new Error("Connector credential source is not a valid credential source") as Error&{connectorShape?:boolean};
  error.connectorShape=true;
  throw error;
 }
}
// The name grade (gap found 2026-12-07, hourly run
// 02:04 EST): rowToConnector cast each stored row's JSON
// straight to Connector, so name rode the fold ungraded
// while name IS the connector's human identity and its
// name-addressing key (addConnector's duplicate check is
// c.name === name, connectorPinId / connectorPinBlocker
// match and fold c.name, connector-pairing's rebind
// refusal is c.name === name, stack watch names its
// connector pick, status / CLI / self-audit print it
// raw). Proven against the built dist on scratch beside
// one clean control: a connector stored with name 42
// read back raw and connectorPinBlocker died on a raw
// TypeError ((value ?? '').toLowerCase is not a
// function) at the pin gate; name "" read back raw with
// a blank registry label in the pin refusal; "Bad\nName!"
// and a 65-char name read back raw; null and an absent
// name read back raw unnamed. The writers grade the
// shape by construction (addConnector and
// addConnectorVault both refuse a name failing
// namePattern) - the read fold was the one place it
// rode bare. The readers (connectors(), findConnectorRow
// - rowToConnector's only consumers) now grade every
// returned record through assertConnectorName beside
// assertConnectorAllowedTools, assertConnectorEnabled,
// and assertConnectorCredential (a string matching the
// writers' namePattern passes; anything else dies on
// "Connector name is not a valid connector name", shape
// only, never a value), with the grade running after
// both doors' store-touch try closes so a shape failure
// ledgers no connector-failed line of its own
// (failConnector skips the ledger for a shape-tagged
// error). No diagnostic exemption is needed (the
// channel-name precedent's heartbeat gate has no
// connector analogue: the one defensive reader, code.ts's
// env-name scrub, already wraps connectors() in
// try/catch, and the pin gate that died rides
// connectors() itself, so the grade fixes it at the
// source). updateConnector rides findConnectorRow, so a
// write against a misshapen record fails at its read
// instead of patching blind. rowToConnector keeps its
// torn-JSON contract (an unparseable row still reads as
// no connector; only a parsed record is graded).
export function assertConnectorName(connector:Connector):void{
 const name=(connector as {name?:unknown}).name;
 if(typeof name!=="string"||!namePattern.test(name)){
  const error=new Error("Connector name is not a valid connector name") as Error&{connectorShape?:boolean};
  error.connectorShape=true;
  throw error;
 }
}
// The url grade (gap found 2026-12-07, hourly run
// 03:04 EST): rowToConnector cast each stored row's JSON
// straight to Connector, so url rode the fold ungraded
// while url IS the connector's endpoint (exchange
// fetches it with the resolved credential in the
// Authorization header, and the registry read serves it
// raw to the status payload, the CLI, self-audit, stack
// watch's connector pick, and spawn validation). The
// call seams (getConnector, mcpCall, testConnector)
// re-run allowedUrl, so a misshapen string died there
// on named errors - but the registry read never graded,
// and a non-string or unparseable url died at the call
// seam on a raw TypeError. Proven against the built
// dist on scratch beside one clean control: url 42,
// "", "not a url", null, and an absent url all read
// back raw through connectors() and getConnector died
// on a raw "TypeError: Invalid URL" for each; a url
// carrying embedded credentials and one carrying a
// query token read back raw through connectors() (a
// credential spelled into an endpoint is served to
// every print surface that reads the registry); a
// non-loopback http url and an https url with an
// explicit port read back raw the same way. The
// writers grade the shape by construction (addConnector
// and addConnectorVault both store only allowedUrl's
// normalized return) - the read fold was the one place
// it rode bare. The readers (connectors(),
// findConnectorRow - rowToConnector's only consumers)
// now grade every returned record through
// assertConnectorUrl beside assertConnectorAllowedTools,
// assertConnectorEnabled, assertConnectorCredential,
// and assertConnectorName: the writers' STRUCTURAL
// shape only (a string that parses as a URL, carrying
// no username, password, hash, or search, and either a
// loopback host on plain http with an explicit port or
// any other host on https with no port; anything else
// dies on "Connector url is not a valid MCP endpoint
// URL", shape only, never a value - an endpoint can
// carry a credential in its userinfo or query, so the
// stored value never enters an error), with the grade
// running after both doors' store-touch try closes so
// a shape failure ledgers no connector-failed line of
// its own (failConnector skips the ledger for a
// shape-tagged error). The env / pair allowlist
// membership is NOT graded: it is an environment fact,
// not a shape (the credential grade's
// existence-is-not-shape rule) - a host the operator
// later de-allowlistes keeps its standing call-time
// refusal, because allowedUrl still runs at
// getConnector, mcpCall, and testConnector exactly as
// before. updateConnector rides findConnectorRow, so a
// write against a misshapen record fails at its read
// instead of patching blind. rowToConnector keeps its
// torn-JSON contract (an unparseable row still reads as
// no connector; only a parsed record is graded). With
// this grade the connector registry's five stored
// fields are all graded at the read seams.
export function assertConnectorUrl(connector:Connector):void{
 const url=(connector as {url?:unknown}).url;
 let valid=false;
 if(typeof url==="string"&&url){
  try{
   const u=new URL(url);
   if(!u.username&&!u.password&&!u.hash&&!u.search){
    const host=u.hostname.toLowerCase();
    const loopback=host==="127.0.0.1"||host==="localhost"||host==="::1";
    valid=loopback?(u.protocol==="http:"&&!!u.port):(u.protocol==="https:"&&!u.port);
   }
  }catch{valid=false;}
 }
 if(!valid){
  const error=new Error("Connector url is not a valid MCP endpoint URL") as Error&{connectorShape?:boolean};
  error.connectorShape=true;
  throw error;
 }
}
// The id grade (gap found 2026-12-08, hourly run
// 22:04 EST): rowToConnector cast each stored row's JSON
// straight to Connector, so id rode the fold ungraded
// beside the allowedTools, enabled, credential, name,
// and url grades while id IS the connector's key: the
// store's primary key, the handle getConnector,
// updateConnector, and removeConnector address a
// connector by, the handle connector pins resolve
// through (connectorPinId matches c.id, profiles pin a
// connector by it, spawn validation re-checks it), and
// the value the status payload and CLI views print as
// the connector's identity, so a stored record whose
// data id is misshapen claims a key that is not the key
// of the row that holds it, or no key at all. Proven
// against the built dist on scratch beside one clean
// control: connectors stored with id 42, "", "   ",
// " padded", "padded ", null, true, {}, [], or absent
// all read back raw through connectors() AND
// getConnector unnamed. The writers' only stored shape
// is a real key: addConnector and addConnectorVault
// stamp a randomUUID, updateConnector forces the
// current id on every patch, and the legacy migration
// imports connectors.json rows checking only a
// non-empty string id, so every record the writers
// store carries a string that is its own trim and at
// least one character, the same shape this codebase's
// other id grades measure (channels, drafts, bindings,
// minis). The readers (connectors(), findConnectorRow
// - rowToConnector's only consumers) now grade every
// returned record through assertConnectorId beside the
// five standing grades, in the same positions those
// grades occupy (anything else dies on "Connector id
// is not a valid connector id", shape only, never a
// value - an id can be pasted into operator surfaces,
// so the stored value never enters an error), with the
// grade running after both doors' store-touch try
// closes so a shape failure ledgers no
// connector-failed line of its own (failConnector
// skips the ledger for a shape-tagged error).
// updateConnector rides findConnectorRow, so a write
// against a misshapen record fails at its read instead
// of patching blind. rowToConnector keeps its
// torn-JSON contract (an unparseable row still reads
// as no connector; only a parsed record is graded).
// With this grade the connector registry's six stored
// fields are all graded at the read seams.
export function assertConnectorId(connector:Connector):void{
 const id=(connector as {id?:unknown}).id;
 if(typeof id!=="string"||id!==id.trim()||id.length<1){
  const error=new Error("Connector id is not a valid connector id") as Error&{connectorShape?:boolean};
  error.connectorShape=true;
  throw error;
 }
}
export function isConnectorShapeError(error:unknown):boolean{
 return error!==null&&typeof error==="object"&&(error as {connectorShape?:boolean}).connectorShape===true;
}
function storeExists(root:string):boolean{
 return existsSync(connectorsDbFile(root))||existsSync(connectorsFile(root));
}
// Failure visibility (gap found 2026-11-14, hourly run
// 19:04 EST): the connector store holds the MCP connector
// registry - every connector's URL, credential NAME (env or
// vault), enabled flag, and allowedTools set, the fields the
// turn loops authorize from - and every touch opened it raw.
// connectors() rides the status payload, stack watch, config
// detection, self-audit, agent turns, connector-chat, the
// CLI, and spawn validation; getConnector is the dashboard's
// lookup door; addConnector / addConnectorVault /
// updateConnector / removeConnector are the writes; the pair
// allowlist doors ride the same store. A dead connectors.db
// threw into whichever catch happened to wrap the call with
// the seam unnamed, and no connector-failed kind existed, so
// the class was uncountable - and any reader folding a dead
// store as "no connectors" would silently strip every
// connector pin and tool authorization dressed as an empty
// registry. Now the store's touches own their failure (the
// channels / contacts precedent): a failed touch ledgers ONE
// connector-failed line (phase read for connectors() and the
// pair allowlist read, lookup for getConnector's store touch,
// write for the mutation doors; actor sam; the verbatim
// reason collapsed and capped; never any connector record -
// URLs, credential names, and allowedTools are authorization
// data, not failure data), tags the error, and rethrows
// exactly, so every caller's handling is unchanged and
// authorization still fails closed. A touch already ledgered
// by an inner door (the pair read inside allowedUrl, the
// registry read inside an add) keeps its one line and gains
// no second. Validation errors (bad name / env / vault key,
// URL allowlist refusals, duplicate / limit, not-found-or-
// disabled) are not store failures and ledger nothing. An
// absent store still reads as no connectors with no line and
// creates nothing, and torn row payloads still parse
// forgiving - only the store touch is guarded.
export type ConnectorPhase = "read" | "lookup" | "write";

export function connectorFailureSummary(phase: ConnectorPhase, reason: string): string {
  const clean = reason.replace(/\s+/g, " ").trim() || "unknown error";
  return ("Connector " + phase + " failed: " + clean).slice(0, 200);
}

/**
 * The reason a connector-failed line carries (census sprint
 * 2026-11-17): recordConnectorFailure took error.message alone,
 * discarding error.cause, so a failure whose wrapper hid
 * its cause was countable but never diagnosable. Now it
 * composes through errorReason (the 04:04 bridge seam):
 * causeless errors keep their plain message, a non-Error
 * reads through String, bot-token segments are redacted,
 * and no record content ever enters the line. */
export function connectorFailureReason(error: unknown): string {
  return errorReason(error);
}

export function recordConnectorFailure(root: string, phase: ConnectorPhase, error: unknown): void {
  const reason = connectorFailureReason(error);
  recordActivity(root, "sam", "connector-failed", connectorFailureSummary(phase, reason));
}

// The connector failed history scorecard (2026-11-23, the
// measured-proof series): the connector registry ledgers every
// failed store touch as a "connector-failed" line through the
// ONE writer above (connectorFailureSummary, one fixed shape:
// "Connector <phase> failed: <reason>", phases read / lookup /
// write, ledger actor sam always) - but the class was never
// folded, so how often the registry every turn loop authorizes
// from itself died was invisible in aggregate. The parser
// learns only the writer's fixed shape: one of the three
// phases and a non-empty reason, the reason consumed and
// never printed. A line from any other kind never parses.
// The fold is counts only: no stamp, no phase name beyond the
// fixed per-phase counts, no reason, no verbatim summary, and
// no connector record (URLs, credential names, and
// allowedTools are authorization data, never failure data).
export function parseConnectorFailedSummary(summary: string): { phase: ConnectorPhase } | null {
  const m = /^Connector (read|lookup|write) failed: ([\s\S]+)$/.exec(summary);
  if (!m) return null;
  const reason = m[2] ?? "";
  if (!reason.trim()) return null;
  return { phase: m[1] as ConnectorPhase };
}

export function connectorFailedHistoryScorecardText(root: string): string {
  const lines = readActivity(root, Number.MAX_SAFE_INTEGER, { kind: "connector-failed" });
  let failed = 0;
  let read = 0;
  let lookup = 0;
  let write = 0;
  let unparseable = 0;
  for (const line of lines) {
    const parsed = parseConnectorFailedSummary(line.summary);
    if (parsed) { failed += 1; if (parsed.phase === "read") read += 1; else if (parsed.phase === "lookup") lookup += 1; else write += 1; continue; }
    unparseable += 1;
  }
  const parts: string[] = [];
  parts.push("Connector failed history: " + (failed > 0 || unparseable > 0 ? "attention" : "clear"));
  parts.push(String(failed) + " failed");
  parts.push(String(read) + " read");
  parts.push(String(lookup) + " lookup");
  parts.push(String(write) + " write");
  parts.push(String(lines.length) + " total");
  if (unparseable > 0) parts.push(String(unparseable) + " unparseable");
  return parts.join(", ");
}

function tagConnectorLedgered(error: unknown): void {
  if (error !== null && (typeof error === "object" || typeof error === "function")) {
    (error as { connectorLedgered?: boolean }).connectorLedgered = true;
  }
}

export function isConnectorLedgered(error: unknown): boolean {
  return error !== null && (typeof error === "object" || typeof error === "function")
    && (error as { connectorLedgered?: boolean }).connectorLedgered === true;
}

function failConnector(root: string, phase: ConnectorPhase, error: unknown): never {
  if (!isConnectorLedgered(error) && !isConnectorShapeError(error)) recordConnectorFailure(root, phase, error);
  tagConnectorLedgered(error);
  throw error;
}
// The pairing flow's persisted loopback allowlist: when SAM pairs
// himself to a same-machine MCP (the Desktop Bridge shape), the
// loopback host is recorded here - in the connector store itself -
// because the env allowlist (SAM_MCP_ALLOWED_HOSTS) is an operator
// boot-time act no SAM flow can persist. Only loopback hosts may
// ever be recorded, and recording one never widens remote access:
// allowedUrl still demands plain http on an explicit port for a
// loopback endpoint, and HTTPS + the env allowlist for anything else.
const LOOPBACK_HOSTS = new Set(["127.0.0.1","localhost","::1"]);
export function isLoopbackHost(host:string):boolean{return LOOPBACK_HOSTS.has(host.toLowerCase());}
export function pairAllowlistedHosts(root:string):string[]{
 if(!existsSync(connectorsDbFile(root)))return [];
 let db:Database.Database;
 try{db=openConnectorsStore(root);}catch(error){failConnector(root,"read",error);}
 try{
  db!.exec("CREATE TABLE IF NOT EXISTS pair_allowlist (host TEXT PRIMARY KEY)");
  return (db!.prepare("SELECT host FROM pair_allowlist ORDER BY rowid").all() as Array<{host:string}>).map(r=>r.host);
 }catch(error){failConnector(root,"read",error);}
 finally{db!.close();}
}
export function allowlistPairHost(root:string,host:string):string{
 const h=host.trim().toLowerCase();
 if(!isLoopbackHost(h))throw Error("Only a loopback host can be allowlisted by pairing");
 let db:Database.Database;
 try{db=openConnectorsStore(root);}catch(error){failConnector(root,"write",error);}
 try{
  db!.exec("CREATE TABLE IF NOT EXISTS pair_allowlist (host TEXT PRIMARY KEY)");
  db!.prepare("INSERT OR IGNORE INTO pair_allowlist (host) VALUES (?)").run(h);
 }catch(error){failConnector(root,"write",error);}
 finally{db!.close();}
 return h;
}
function allowedUrl(raw:string,root?:string):string{
 const u=new URL(raw);
 if(u.username||u.password||u.hash||u.search)throw Error("MCP endpoint must be a plain URL");
 const allowed=(process.env.SAM_MCP_ALLOWED_HOSTS??"mcp.secondshiftos.com").split(",").map(x=>x.trim().toLowerCase()).filter(Boolean);
 if(root)for(const h of pairAllowlistedHosts(root))if(!allowed.includes(h))allowed.push(h);
 const host=u.hostname.toLowerCase();
 const loopback=host==="127.0.0.1"||host==="localhost"||host==="::1";
 // Narrow loopback exception: a same-machine MCP server (e.g. the Nines MCP on
 // Johnny's box) may use plain http on an explicit port, but only when the
 // operator allowlisted the loopback host by name. Remote stays HTTPS-only.
 if(loopback&&allowed.includes(host)){
  if(u.protocol!=="http:")throw Error("Loopback MCP endpoint must use plain http on this machine");
  if(!u.port)throw Error("Loopback MCP endpoint needs an explicit port");
  return u.toString();
 }
 if(u.protocol!=="https:"||u.port)throw Error("MCP endpoint must be a plain HTTPS URL");
 if(!allowed.includes(host))throw Error("MCP host not allowlisted. Set SAM_MCP_ALLOWED_HOSTS locally.");
 return u.toString();
}
export function connectors(root:string):Connector[]{
 if(!storeExists(root))return [];
 let db:Database.Database;
 try{db=openConnectorsStore(root);}catch(error){failConnector(root,"read",error);}
 let items:Connector[]=[];
 try{
  const rows=db!.prepare("SELECT data FROM connectors ORDER BY rowid").all() as Array<{data:string}>;
  for(const row of rows){const connector=rowToConnector(row.data);if(connector)items.push(connector);}
 }catch(error){failConnector(root,"read",error);}
 finally{db!.close();}
 // The allowed-tools, enabled, credential-source,
 // name, url, and id grades (see
 // assertConnectorAllowedTools /
 // assertConnectorEnabled / assertConnectorCredential /
 // assertConnectorName / assertConnectorUrl /
 // assertConnectorId) run after
 // the store touch closes: a shape failure is not a
 // store failure and ledgers no connector-failed line
 // of its own.
 for(const connector of items){assertConnectorAllowedTools(connector);assertConnectorEnabled(connector);assertConnectorCredential(connector);assertConnectorName(connector);assertConnectorUrl(connector);assertConnectorId(connector);}
 return items;
}
// The connector-pin field gate (gap found 2026-11-25,
// hourly run 17:04 EST): two CLI doors write a connector
// pin onto a profile - `minis spawn --connector` and
// `agents set-connector` - and neither read the
// connector registry for a UUID-shaped value.
// ChatStore.createAgent / setAgentConnector check only
// that a pin is UUID-SHAPED, so a phantom UUID minted a
// mini pinned to a connector that does not exist (the
// scoped SAM's every turn routes at a missing
// connector; the mini built to serve one person's data
// source silently has none) and silently re-pinned a
// profile the same way, while a connector NAME - the
// value an operator naturally types - died obscurely
// on "Invalid agent profile" at spawn. The proposal
// door got this right (validateSpawnDetail refuses a
// pin naming no connector this install holds).
// connectorPinBlocker is the ONE source carrying the
// refusal text for the pin field: a value reads no
// blocker when it names a registered connector by id
// OR by exact name; anything else is refused with the
// registry listed as name (id) and a fold correction
// when exactly one registered name matches folded for
// case and separators. connectorPinId resolves a
// passing value (name or id) to the connector's id,
// so both doors pin the resolved id through the same
// source. The stores stay permissive by design (a
// connector removed after a profile names it keeps its
// stored pin; validateSpawnDetail re-checks existence
// at execution; the pair flow pins a connector it just
// registered by construction), so the gate lives at
// the CLI doors, not in the stores.
export function normalizeConnectorPinName(value:string):string{
 return (value??"").toLowerCase().replace(/[^a-z0-9]+/g,"");
}
export function connectorPinId(root:string,value:string):string|null{
 const known=connectors(root);
 return known.find(c=>c.id===value)?.id??known.find(c=>c.name===value)?.id??null;
}
export function connectorPinBlocker(root:string,value:string|null|undefined):string|null{
 if(value===null||value===undefined||value==="")return null;
 if(connectorPinId(root,value))return null;
 const known=connectors(root);
 const target=normalizeConnectorPinName(value);
 const matches=target?known.filter(c=>normalizeConnectorPinName(c.name)===target):[];
 const fix=matches.length===1?matches[0]:null;
 return "Unknown connector \""+value+"\" in connector pin. Valid connectors: "+(known.length?known.map(c=>c.name+" ("+c.id+")").join(", "):"none registered")+(fix?". Did you mean \""+fix.name+"\" ("+fix.id+")?":"");
}
function findConnectorRow(root:string,id:string):Connector|null{
 if(!storeExists(root))return null;
 const db=openConnectorsStore(root);
 let found:Connector|null=null;
 try{
  const row=db.prepare("SELECT data FROM connectors WHERE id = ?").get(id) as {data:string}|undefined;
  found=row?rowToConnector(row.data):null;
 }finally{db.close();}
 // The allowed-tools, enabled, credential-source,
 // name, url, and id grades (see
 // assertConnectorAllowedTools /
 // assertConnectorEnabled / assertConnectorCredential /
 // assertConnectorName / assertConnectorUrl /
 // assertConnectorId) run after
 // the store touch closes, for the same reason as in
 // connectors().
 if(found){assertConnectorAllowedTools(found);assertConnectorEnabled(found);assertConnectorCredential(found);assertConnectorName(found);assertConnectorUrl(found);assertConnectorId(found);}
 return found;
}
function insertConnectorRow(root:string,item:Connector):void{
 const db=openConnectorsStore(root);
 try{db.prepare("INSERT INTO connectors (id, data) VALUES (?, ?)").run(item.id,JSON.stringify(item));}
 finally{db.close();}
}
function updateConnectorRow(root:string,item:Connector):void{
 const db=openConnectorsStore(root);
 try{db.prepare("UPDATE connectors SET data = ? WHERE id = ?").run(JSON.stringify(item),item.id);}
 finally{db.close();}
}
// The store's update door (the updateChannel precedent): patch one
// connector by id through the store's own shape. Returns the updated
// connector, or null when no such connector exists - and a miss on
// an install with no store at all creates nothing.
export function updateConnector(root:string,id:string,patch:Partial<Connector>):Connector|null{
 if(!storeExists(root))return null;
 try{
  const current=findConnectorRow(root,id);
  if(!current)return null;
  const next:Connector={...current,...patch,id:current.id};
  updateConnectorRow(root,next);
  return next;
 }catch(error){failConnector(root,"write",error);}
}
export function addConnector(root:string,name:string,url:string,tokenEnv:string):Connector{
 if(!namePattern.test(name)||!envPattern.test(tokenEnv))throw Error("Invalid connector name or environment variable");
 const endpoint=allowedUrl(url,root), items=connectors(root);
 if(items.length>=32||items.some(c=>c.name===name))throw Error("Connector limit or duplicate name");
 const item:Connector={id:randomUUID(),name,url:endpoint,tokenEnv,enabled:true,allowedTools:[...readOnlyTools]};
 try{insertConnectorRow(root,item);}catch(error){failConnector(root,"write",error);}
 return item;
}
// The vault-bound registration (SELF-PAIRING): the connector names
// a vault credential instead of an env var. The credential must
// EXIST in the vault by name at registration time - pairing to a
// name the owner never deposited is refused here, so a paired
// connector can never point at an invented secret. tokenEnv is
// stored empty: this connector's credential lives in the vault only.
export function addConnectorVault(root:string,name:string,url:string,vaultKey:string):Connector{
 if(!namePattern.test(name))throw Error("Invalid connector name");
 const vaultBlocker=vaultCredentialBlocker(root,vaultKey);
 if(vaultBlocker)throw Error(vaultBlocker);
 const endpoint=allowedUrl(url,root), items=connectors(root);
 if(items.length>=32||items.some(c=>c.name===name))throw Error("Connector limit or duplicate name");
 const item:Connector={id:randomUUID(),name,url:endpoint,tokenEnv:"",vaultKey,enabled:true,allowedTools:[...readOnlyTools]};
 try{insertConnectorRow(root,item);}catch(error){failConnector(root,"write",error);}
 return item;
}
// EXECUTOR-ONLY credential resolution: env-backed connectors read
// their named env var (unchanged); vault-backed connectors resolve
// the value from the vault at call time. The value goes into the
// Authorization header of the MCP exchange and nowhere else.
export function resolveConnectorCredential(root:string|undefined,c:Connector):string|null{
 // A vault-backed connector resolves ONLY against a real workspace
 // root; without one it fails closed rather than ever reading a
 // vault relative to some other directory.
 if(c.vaultKey)return root?getVaultCredentialValue(root,c.vaultKey):null;
 return c.tokenEnv?process.env[c.tokenEnv]??null:null;
}
export function connectorCredentialPresent(root:string,c:Connector):boolean{
 return resolveConnectorCredential(root,c)!==null;
}
// Failure outcomes on the vault-use lines compose through
// errorReason (gap found 2026-11-16, hourly run 08:04 EST):
// the MCP exchange rides fetch, whose transport failures all
// wear the bare "fetch failed" wrapper with the real reason
// (DNS / connect / socket / TLS) on error.cause, so a message-
// alone line named nothing. Causeless errors read exactly as
// before, and the line still carries name + connector +
// outcome only - never the credential value.
function ledgerConnectorVaultUse(root:string,c:Connector,purpose:string,outcome:string):void{
 if(!c.vaultKey)return;
 try{recordActivity(root,"sam","vault-use",vaultConnectorUseLedgerSummary(c.vaultKey,c.name,purpose,outcome));}catch{/* the ledger never breaks a connector call */}
}
export function removeConnector(root:string,id:string):boolean{
 if(!storeExists(root))return false;
 let db:Database.Database;
 try{db=openConnectorsStore(root);}catch(error){failConnector(root,"write",error);}
 try{
  const result=db!.prepare("DELETE FROM connectors WHERE id = ?").run(id);
  return result.changes>0;
 }catch(error){failConnector(root,"write",error);}
 finally{db!.close();}
}
export function getConnector(root:string,id:string):Connector{
 let c:Connector|null;
 try{c=findConnectorRow(root,id);}catch(error){failConnector(root,"lookup",error);}
 if(!c!||!c!.enabled)throw Error("Connector not found or disabled");
 allowedUrl(c!.url,root);return c!;
}
type RpcEnvelope={jsonrpc?:string;id?:string|number;result?:unknown;error?:unknown};
type Session={id?:string;version:string};
function parseResponse(raw:string,contentType:string):RpcEnvelope{
 let parsed:unknown;
 if(contentType.includes("text/event-stream")){
  // Read event by event, and answer with the response
  // event, not the first event (2026-12-03, hourly run
  // 07:04 EST): the reader used to flatten every event's
  // data lines and JSON.parse the FIRST line starting
  // with "{" raw - so a garbled payload (or an HTML
  // gateway page on the plain branch below) died on a
  // raw SyntaxError whose message echoes body bytes into
  // the vault-use ledger line and the chat tool result,
  // a response split across one event's multiple data:
  // lines (legal SSE framing; the spec joins them with
  // newlines) died the same way, and a notification
  // event sent before the response (a progress ping) was
  // taken AS the response and died on a misleading ID
  // mismatch while the real response sat unread in the
  // stream. Now each event's data lines join with "\n",
  // each "{" payload is tried in order, and the first
  // that parses to a RESPONSE-shaped envelope (carrying
  // a result, error, or id field) is the response; the
  // first payload that parses to any object is the
  // fallback, so exchange's standing jsonrpc / id checks
  // still judge a stream that carried no response (a
  // notification-only stream still dies on the ID
  // mismatch, as before). A payload that does not parse
  // is passed over only while a later one parses; when
  // "{" payloads existed but none parsed, the named
  // not-valid-JSON error below throws - never the
  // parser's own message, never any body bytes.
  const payloads:string[]=[];
  for(const event of raw.split(/\r?\n\r?\n/)){
   const data=event.split(/\r?\n/).filter(l=>l.startsWith("data:")).map(l=>l.slice(5).trim()).join("\n");
   if(data)payloads.push(data);
  }
  const candidates=payloads.filter(v=>v.startsWith("{"));
  if(!candidates.length)throw Error("MCP server returned no JSON-RPC event");
  let firstParsed:unknown;
  let chosen:unknown;
  for(const candidate of candidates){
   let value:unknown;
   try{value=JSON.parse(candidate);}catch{continue;}
   if(!value||typeof value!=="object"||Array.isArray(value))continue;
   if(firstParsed===undefined)firstParsed=value;
   const env=value as RpcEnvelope&{result?:unknown};
   if("result" in env||"error" in env||"id" in env){chosen=value;break;}
  }
  parsed=chosen??firstParsed;
  if(parsed===undefined)throw Error("MCP server returned a response that was not valid JSON");
 }else{
  try{parsed=JSON.parse(raw);}catch{throw Error("MCP server returned a response that was not valid JSON");}
 }
 if(!parsed||typeof parsed!=="object"||Array.isArray(parsed))throw Error("Invalid MCP response");
 return parsed as RpcEnvelope;
}
async function exchange(root:string|undefined,c:Connector,session:Session,method:string,params:Record<string,unknown>,notification=false):Promise<unknown>{
 const key=resolveConnectorCredential(root,c);
 if(!key)throw Error(c.vaultKey?"Connector credential missing from vault":"Connector credential missing from environment");
 const ctrl=new AbortController(),timer=setTimeout(()=>ctrl.abort(),12000);
 const id=randomUUID();
 try{
  const payload=notification?{jsonrpc:"2.0",method,params}:{jsonrpc:"2.0",id,method,params};
  const headers:Record<string,string>={"Authorization":"Bearer "+key,"Content-Type":"application/json","Accept":"application/json, text/event-stream","MCP-Protocol-Version":session.version};
  if(session.id)headers["Mcp-Session-Id"]=session.id;
  const response=await fetch(c.url,{method:"POST",redirect:"error",signal:ctrl.signal,headers,body:JSON.stringify(payload)});
  if(!response.ok)throw Error(response.status===401||response.status===403?"MCP authorization failed":"MCP request failed (HTTP "+response.status+")");
  const sessionId=response.headers.get("mcp-session-id");
  if(sessionId){
   if(sessionId.length>256||/[\r\n]/.test(sessionId))throw Error("Invalid MCP session ID");
   session.id=sessionId;
  }
  if(notification&&response.status===202)return undefined;
  const reader=response.body?.getReader();
  if(!reader)throw Error("Empty MCP response");
  const chunks:Uint8Array[]=[];let length=0;
  try{for(;;){const {done,value}=await reader.read();if(done)break;length+=value.byteLength;if(length>131072)throw Error("MCP response too large");chunks.push(value);}}finally{reader.releaseLock();}
  const raw=Buffer.concat(chunks).toString("utf8");
  if(notification&&!raw.trim())return undefined;
  const rpc=parseResponse(raw,response.headers.get("content-type")??"");
  if(rpc.jsonrpc!=="2.0"||(!notification&&rpc.id!==id))throw Error("MCP response ID mismatch");
  if(rpc.error)throw Error("MCP server reported an error");
  return rpc.result;
 }catch(error){
  if(error instanceof Error&&error.name==="AbortError")throw Error("MCP request timed out");
  throw error;
 }finally{clearTimeout(timer);}
}
async function openSession(root:string|undefined,c:Connector):Promise<Session>{
 const session:Session={version:"2025-06-18"};
 const init=await exchange(root,c,session,"initialize",{protocolVersion:session.version,capabilities:{},clientInfo:{name:"sam",version:"0.1.0"}});
 const result=init as {protocolVersion?:unknown}|undefined;
 if(!result||typeof result.protocolVersion!=="string")throw Error("Invalid MCP initialization");
 session.version=result.protocolVersion;
 await exchange(root,c,session,"notifications/initialized",{},true);
 return session;
}
// The root argument is what lets a vault-backed connector resolve
// its credential: callers that hold the workspace root pass it, and
// a vault-backed connector called without one fails closed with
// "credential missing from vault" instead of ever falling back to
// the environment. Env-backed connectors behave exactly as before
// with or without it. Every vault-backed public call ledgers ONE
// vault-use line (name + connector + outcome) per operation.
// The tools/list grading is ONE source (2026-12-03, hourly
// run 16:04 EST): testConnector graded its listing at the
// 14:04 run, but mcpCall's own tools/list branch returned
// its result ungraded - the same seven misshapen shapes
// (null / array / string result, no tools field, non-array
// tools, null entry, non-string name) resolved untouched
// through the generic door. Both doors now ride this
// helper so they cannot drift: the result must be a plain
// object, its tools field an array of plain objects, and
// every entry's name a non-empty string, else the one
// named error. Returns the entry names in order.
function gradeToolsListResult(listing:unknown):string[]{
 if(!listing||typeof listing!=="object"||Array.isArray(listing))throw Error("MCP server returned an invalid tools/list response");
 const rawTools=(listing as {tools?:unknown}).tools;
 if(!Array.isArray(rawTools))throw Error("MCP server returned an invalid tools/list response");
 const tools:string[]=[];
 for(const entry of rawTools){
  if(!entry||typeof entry!=="object"||Array.isArray(entry))throw Error("MCP server returned an invalid tools/list response");
  const name=(entry as {name?:unknown}).name;
  if(typeof name!=="string"||!name)throw Error("MCP server returned an invalid tools/list response");
  tools.push(name);
 }
 return tools;
}
export async function mcpCall(c:Connector,method:string,params:Record<string,unknown>={},tool?:string,root?:string):Promise<unknown>{
 allowedUrl(c.url,root);
 if(!c.enabled)throw Error("Connector disabled");
 if(method==="tools/call"&&(!tool||!readOnlyTools.has(tool)||!c.allowedTools.includes(tool)))throw Error("MCP tool not authorized");
 if(!["initialize","tools/list","tools/call"].includes(method))throw Error("MCP method not authorized");
 try{
  const session=await openSession(root,c);
  const out=method==="initialize"?{protocolVersion:session.version}:await exchange(root,c,session,method,method==="tools/call"?{name:tool,arguments:params}:params);
  // The tools/call RESULT inside the envelope is graded too
  // (2026-12-03, hourly run 15:04 EST): the reader used to
  // return the result exactly as carried, so a tool's own
  // failure flag (isError:true, the spec's tool-level error
  // channel) resolved as a successful result - connector
  // chat handed a failed tool's error text to the model as
  // data it gathered - and a null, array, or bare-string
  // result, a null content entry, and a text block whose
  // text is not a string all resolved untouched for every
  // consumer but stack-watch (which grades its own two
  // tools). The result is the endpoint payload, not an
  // optional field: a plain object, a present isError a
  // boolean, a present content an array of plain objects
  // whose text blocks carry string text, else the one
  // named shape error below; isError:true is a tool
  // failure, reported under its own name. No tool text
  // enters either message. A good content envelope, a
  // structured result object, and an isError:false result
  // all return exactly as before.
  if(method==="tools/call"){
   if(!out||typeof out!=="object"||Array.isArray(out))throw Error("MCP server returned an invalid tools/call response");
   const result=out as {isError?:unknown;content?:unknown};
   if(result.isError!==undefined&&typeof result.isError!=="boolean")throw Error("MCP server returned an invalid tools/call response");
   if(result.content!==undefined){
    if(!Array.isArray(result.content))throw Error("MCP server returned an invalid tools/call response");
    for(const entry of result.content){
     if(!entry||typeof entry!=="object"||Array.isArray(entry))throw Error("MCP server returned an invalid tools/call response");
     const block=entry as {type?:unknown;text?:unknown};
     if(block.type==="text"&&typeof block.text!=="string")throw Error("MCP server returned an invalid tools/call response");
    }
   }
   if(result.isError===true)throw Error("MCP tool returned an error result");
  }
  // The tools/list RESULT inside the envelope is graded on
  // this door too (2026-12-03, hourly run 16:04 EST): the
  // 14:04 grading lived only in testConnector's own
  // exchange, so a caller riding mcpCall - the generic
  // door - received a misshapen listing untouched (a null
  // result, a non-array tools field, a null entry, a
  // numeric name all resolved). The branch rides the ONE
  // grading source (gradeToolsListResult) and returns a
  // well-formed listing exactly as carried.
  if(method==="tools/list"){
   gradeToolsListResult(out);
  }
  if(root)ledgerConnectorVaultUse(root,c,method==="tools/call"?"tool call "+String(tool):method,"ok");
  return out;
 }catch(e){
  if(root)ledgerConnectorVaultUse(root,c,method==="tools/call"?"tool call "+String(tool):method,"failed: "+(e instanceof Error?errorReason(e):"unknown error"));
  throw e;
 }
}
export async function testConnector(c:Connector,root?:string){
 allowedUrl(c.url,root);
 try{
  const session=await openSession(root,c);
  const listing=await exchange(root,c,session,"tools/list",{});
  // The tools/list RESULT inside the envelope is graded too
  // (2026-12-03, hourly run 14:04 EST): the reader used to ride
  // optional chaining plus an Array.isArray guard, so a null,
  // array, or string result, a non-array tools field, and a
  // result with no tools field all resolved as a healthy
  // server offering no tools - downstream, connector chat's
  // "No approved MCP read tools discovered" and the dashboard
  // read door's "Required read tools unavailable" blamed the
  // server's tool set for a payload SAM never graded - a null
  // entry died on a raw TypeError reading 'name', and an entry
  // with a numeric name silently vanished into the empty
  // list. The 07:04 grading covered the envelope
  // (parseResponse); this grades what the envelope carried.
  // The listing is the endpoint payload, not an optional
  // field: the result must be a plain object, its tools field
  // an array of plain objects, and every entry's name a
  // non-empty string, else the one named error below (the
  // dashboard's MCP-prefixed error mapping passes it
  // through). An empty tools array still reads as a server
  // with no tools, now provably about a well-formed listing.
  const tools=gradeToolsListResult(listing);
  if(root)ledgerConnectorVaultUse(root,c,"connector test","ok");
  return {initialized:true,protocolVersion:session.version,tools,approved:tools.filter(x=>readOnlyTools.has(x)&&c.allowedTools.includes(x))};
 }catch(e){
  if(root)ledgerConnectorVaultUse(root,c,"connector test","failed: "+(e instanceof Error?errorReason(e):"unknown error"));
  throw e;
 }
}
export async function readConnectorTool(c:Connector,tool:string,args:Record<string,unknown>={},root?:string){
 if(!readOnlyTools.has(tool)||!c.allowedTools.includes(tool))throw Error("Tool not authorized for this connector");
 return mcpCall(c,"tools/call",args,tool,root);
}
