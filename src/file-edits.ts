import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync, renameSync, unlinkSync, openSync, closeSync, mkdirSync } from "node:fs";
import { recordChange } from "./verification.js";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const LIMIT = 32_000;
const hash = (s: Buffer | string) => createHash("sha256").update(s).digest("hex");
const PROTECTED = /^(?:\.env(?:\..*)?|\.git|\.sam|node_modules|id_(?:rsa|ed25519)|.*\.(?:pem|key|p12|pfx))$/i;
type Proposal = { version:1; path:string; originalHash:string; replacement:string; replacementHash:string; digest:string };

function targetPath(root:string, path:string):string {
  if (!path || path.includes("\0") || isAbsolute(path) || /^[a-zA-Z]:/.test(path) || path.startsWith("\\\\")) throw new Error("Invalid relative file path");
  const base=realpathSync(resolve(root));
  const target=resolve(base,path), rel=relative(base,target);
  if (!rel || rel===".." || rel.startsWith(".."+sep)) throw new Error("File outside workspace");
  let current=base;
  for(const part of rel.split(sep)) {
    if(part.startsWith(".") || PROTECTED.test(part)) throw new Error("Protected path");
    current=join(current,part);
    if(lstatSync(current).isSymbolicLink()) throw new Error("Symlink denied");
  }
  const stat=lstatSync(target);
  if(!stat.isFile() || stat.size>LIMIT || stat.nlink!==1) throw new Error("File is not a safe regular file");
  return target;
}
function proposalDir(root:string):string {
  const base=realpathSync(resolve(root));
  const dir=join(base,".sam");
  mkdirSync(dir,{recursive:true,mode:0o700});
  if(lstatSync(dir).isSymbolicLink()) throw new Error("Unsafe proposal directory");
  return dir;
}
function payload(path:string,originalHash:string,replacement:string):Proposal {
  const replacementHash=hash(replacement);
  const digest=hash(JSON.stringify([1,path,originalHash,replacementHash]));
  return {version:1,path,originalHash,replacement,replacementHash,digest};
}
/** Only expose files that pass the same protection checks as edit proposals. */
export function readEditableFile(root:string,path:string):string {
  const content=readFileSync(targetPath(root,path));
  if(content.includes(0)) throw new Error("Binary file denied");
  return content.toString("utf8");
}
export function inspectProposal(root:string,id:string) {
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) throw new Error("Invalid proposal ID");
  const file=join(proposalDir(root),"edit-"+id+".json");
  const stat=lstatSync(file);
  if(!stat.isFile() || stat.isSymbolicLink() || stat.nlink!==1 || stat.size>LIMIT+2048) throw new Error("Unsafe proposal");
  const proposal=JSON.parse(readFileSync(file,"utf8")) as Proposal;
  if(proposal.version!==1 || typeof proposal.path!=="string" || typeof proposal.originalHash!=="string" ||
    typeof proposal.replacement!=="string" || typeof proposal.replacementHash!=="string" ||
    typeof proposal.digest!=="string" || Buffer.byteLength(proposal.replacement)>LIMIT ||
    proposal.replacement.includes("\0")) throw new Error("Malformed proposal");
  const expected=payload(proposal.path,proposal.originalHash,proposal.replacement);
  if(expected.digest!==proposal.digest || expected.replacementHash!==proposal.replacementHash)
    throw new Error("Proposal integrity check failed");
  const original=readEditableFile(root,proposal.path);
  const stale=hash(Buffer.from(original))!==proposal.originalHash;
  return {file,proposal,original,stale};
}
export type EditProposalSummary = { id:string; path?:string };
/** The edit proposal registry: the .sam/edit-<id>.json files
 *  proposeEdit writes. Only the id (from the file name) and the
 *  target path (parsed defensively) are ever surfaced; a
 *  proposal's replacement content and digest never leave the
 *  store through this list. Unreadable or malformed files are
 *  described by id alone rather than failing the listing. */
export function listEditProposals(root:string):EditProposalSummary[] {
  const dir=proposalDir(root);
  const summaries:EditProposalSummary[]=[];
  for(const name of readdirSync(dir)) {
    const match=/^edit-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/.exec(name);
    if(!match) continue;
    let path:string|undefined;
    try {
      const parsed=JSON.parse(readFileSync(join(dir,name),"utf8")) as {path?:unknown};
      if(typeof parsed.path==="string") path=parsed.path;
    } catch { /* described by id alone */ }
    summaries.push(path?{id:match[1],path}:{id:match[1]});
  }
  return summaries.sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
}
function normalizeEditProposalId(id:string):string {
  return id.toLowerCase().replace(/[^a-z0-9]+/g,"");
}
function describeEditProposal(p:EditProposalSummary):string {
  return p.path?p.id+" (path \""+p.path+"\")":p.id;
}
/** The edit proposal gate for the edit review door
 *  (refusal-class sweep, 2026-11-29): CLI `edit review <id>`
 *  rode reviewEdit -> inspectProposal with a raw id, so an
 *  unknown well-formed UUID died on a raw filesystem ENOENT
 *  leaking the workspace path, and a real proposal id typed
 *  folded (upper-case) died on the bare "Invalid proposal ID"
 *  (inspectProposal's regex is lower-case only), naming no
 *  registry and offering no fold correction, at the door the
 *  owner uses to review a proposed replacement before
 *  deciding on it. editReviewBlocker is the ONE source over
 *  the edit proposal registry for this door: an exact id
 *  reads no blocker (review is a pure read; it never writes
 *  the target); anything else refuses with the value echoed
 *  and the edit proposals named as the registry, each
 *  described ONLY by id and target path via
 *  describeEditProposal - a proposal's replacement content
 *  and digest are the owner's pending work and never enter a
 *  refusal - plus a fold correction when exactly one proposal
 *  id matches folded for case and separators via
 *  normalizeEditProposalId. findEditProposalForReview resolves
 *  an exact id or throws the blocker, and the CLI door rides
 *  the resolved canonical id into reviewEdit. inspectProposal
 *  keeps its bare contracts for internal callers (review-ai's
 *  deterministic pass and reject ride it directly once their
 *  doors have resolved; apply resolves through its own gate) -
 *  the seam stays as it is by design. */
function editProposalRegistryBlocker(root:string,value:unknown):string|null {
  const items=listEditProposals(root);
  if(typeof value==="string" && items.some(p=>p.id===value)) return null;
  const registry=items.length?items.map(describeEditProposal).join(", "):"none";
  const target=typeof value==="string"?normalizeEditProposalId(value):"";
  const matches=target?items.filter(p=>normalizeEditProposalId(p.id)===target):[];
  const fix=matches.length===1?matches[0]:null;
  return "Unknown edit proposal \""+String(value)+"\". Edit proposals: "+registry+(fix?". Did you mean \""+fix.id+"\"?":"");
}
function findEditProposalInRegistry(root:string,id:string,blocker:(root:string,value:unknown)=>string|null):EditProposalSummary {
  const found=listEditProposals(root).find(p=>p.id===id);
  if(found) return found;
  throw new Error(blocker(root,id)??"Unknown edit proposal \""+id+"\"");
}
export function editReviewBlocker(root:string,value:unknown):string|null {
  return editProposalRegistryBlocker(root,value);
}
export function findEditProposalForReview(root:string,id:string):EditProposalSummary {
  return findEditProposalInRegistry(root,id,editReviewBlocker);
}
/** The edit proposal gate for the edit review-ai door
 *  (refusal-class sweep, 2026-11-29): CLI `edit review-ai
 *  <id>` rode reviewEditWithAi -> reviewEdit ->
 *  inspectProposal with a raw id, so an unknown well-formed
 *  UUID died on a raw filesystem ENOENT leaking the
 *  workspace path, and a real proposal id typed folded
 *  (upper-case) died on the bare "Invalid proposal ID",
 *  naming no registry and offering no fold correction, at
 *  the door the owner uses to get an independent advisory
 *  AI review of a proposed replacement. Worse than the
 *  review door's shape: the CLI checked model configuration
 *  BEFORE the id was ever resolved, so on an unconfigured
 *  install a wrong id died on a configuration error instead,
 *  and the resolution now happens before any provider is
 *  constructed, so a wrong id never spends a model call.
 *  editReviewAiBlocker is the ONE source over the edit
 *  proposal registry for this door; it shares the review
 *  door's registry logic through
 *  editProposalRegistryBlocker so the two review doors can
 *  never drift: an exact id reads no blocker (review-ai is
 *  advisory only and never applies or writes the target);
 *  anything else refuses with the value echoed and the edit
 *  proposals named as the registry, each described ONLY by
 *  id and target path via describeEditProposal - a
 *  proposal's replacement content and digest never enter a
 *  refusal - plus a fold correction when exactly one
 *  proposal id matches folded for case and separators via
 *  normalizeEditProposalId. findEditProposalForReviewAi
 *  resolves an exact id or throws the blocker, and the CLI
 *  door rides the resolved canonical id into
 *  reviewEditWithAi. inspectProposal keeps its bare
 *  contracts for internal callers (reviewEditWithAi's own
 *  deterministic pass and stale re-checks, and reject, ride
 *  it directly once their doors have resolved; apply
 *  resolves through its own gate) - the seam stays as it
 *  is by design. */
export function editReviewAiBlocker(root:string,value:unknown):string|null {
  return editProposalRegistryBlocker(root,value);
}
export function findEditProposalForReviewAi(root:string,id:string):EditProposalSummary {
  return findEditProposalInRegistry(root,id,editReviewAiBlocker);
}
/** The edit proposal gate for the edit reject door
 *  (refusal-class sweep, 2026-11-29): CLI `edit reject
 *  <id>` rode rejectEdit -> inspectProposal with a raw id,
 *  so an unknown well-formed UUID died on a raw filesystem
 *  ENOENT leaking the workspace path, and a real proposal
 *  id typed folded (upper-case) died on the bare "Invalid
 *  proposal ID", naming no registry and offering no fold
 *  correction, at the door the owner uses to discard a
 *  proposed replacement without modifying its target.
 *  editRejectBlocker is the ONE source over the edit
 *  proposal registry for this door; it shares the review
 *  doors' registry logic through
 *  editProposalRegistryBlocker so all three edit doors can
 *  never drift: an exact id reads no blocker (the gate is
 *  resolution only - rejectEdit's own act of discarding
 *  the proposal stays the ONE source for the reject
 *  itself, and the target file is never touched by either
 *  the gate or the reject); anything else refuses with the
 *  value echoed and the edit proposals named as the
 *  registry, each described ONLY by id and target path via
 *  describeEditProposal - a proposal's replacement content
 *  and digest never enter a refusal - plus a fold
 *  correction when exactly one proposal id matches folded
 *  for case and separators via normalizeEditProposalId.
 *  findEditProposalForReject resolves an exact id or throws
 *  the blocker, and the CLI door rides the resolved
 *  canonical id into rejectEdit. inspectProposal and
 *  rejectEdit keep their bare contracts for internal
 *  callers (apply resolves through its own gate below) -
 *  the seam stays as it is by design. */
export function editRejectBlocker(root:string,value:unknown):string|null {
  return editProposalRegistryBlocker(root,value);
}
export function findEditProposalForReject(root:string,id:string):EditProposalSummary {
  return findEditProposalInRegistry(root,id,editRejectBlocker);
}
/** The edit proposal gate for the edit apply door
 *  (refusal-class sweep, 2026-11-29): CLI `edit apply
 *  --id <uuid> --confirm <sha256>` rode applyEdit with a
 *  raw id, so an unknown well-formed UUID died on a raw
 *  filesystem ENOENT leaking the workspace path, and a
 *  real proposal id typed folded (upper-case) died on
 *  the bare "Invalid proposal ID or digest" (applyEdit's
 *  id regex is lower-case only and folds the id and
 *  digest verdicts into one line), naming no registry
 *  and offering no fold correction, at the door the
 *  owner uses to land a reviewed replacement onto its
 *  target - the one WRITING door in the edit family.
 *  editApplyBlocker is the ONE source over the edit
 *  proposal registry for this door; it shares the
 *  sibling doors' registry logic through
 *  editProposalRegistryBlocker so all four edit doors
 *  can never drift: an exact id reads no blocker (the
 *  gate is resolution only - applyEdit's own digest,
 *  integrity, and staleness checks stay the ONE source
 *  for whether a resolved proposal can be applied);
 *  anything else refuses with the value echoed and the
 *  edit proposals named as the registry, each described
 *  ONLY by id and target path via describeEditProposal
 *  - a proposal's replacement content and digest never
 *  enter a refusal - plus a fold correction when exactly
 *  one proposal id matches folded for case and
 *  separators via normalizeEditProposalId.
 *  findEditProposalForApply resolves an exact id or
 *  throws the blocker, and the CLI door rides the
 *  resolved canonical id into applyEdit. A refused
 *  apply writes nothing and consumes nothing: the
 *  target stays byte-identical and the proposal stays
 *  pending. applyEdit keeps its bare contracts for
 *  internal callers - the seam stays as it is by
 *  design. */
export function editApplyBlocker(root:string,value:unknown):string|null {
  return editProposalRegistryBlocker(root,value);
}
export function findEditProposalForApply(root:string,id:string):EditProposalSummary {
  return findEditProposalInRegistry(root,id,editApplyBlocker);
}
export function rejectEdit(root:string,id:string) {
  const inspected=inspectProposal(root,id);
  unlinkSync(inspected.file);
  return {rejected:true,id,path:inspected.proposal.path};
}
/** CLI-controlled proposal. This does not authorize model writes. */
export function proposeEdit(root:string,path:string,replacement:string) {
  if(Buffer.byteLength(replacement)>LIMIT || replacement.includes("\0")) throw new Error("Replacement too large or binary");
  const target=targetPath(root,path), old=readFileSync(target);
  if(old.includes(0)) throw new Error("Binary file denied");
  const rel=relative(realpathSync(resolve(root)),target).split(sep).join("/");
  const proposal=payload(rel,hash(old),replacement);
  const id=randomUUID();
  const file=join(proposalDir(root),"edit-"+id+".json");
  const fd=openSync(file,"wx",0o600);
  try { writeFileSync(fd,JSON.stringify(proposal),"utf8"); } finally { closeSync(fd); }
  return {id,path:rel,originalHash:proposal.originalHash,replacementHash:proposal.replacementHash,digest:proposal.digest,
    original:old.toString("utf8"),replacement};
}
/** Explicit digest confirmation, single-use proposal, and optimistic concurrency guard. */
export function applyEdit(root:string,id:string,confirmedDigest:string) {
  if(!/^[0-9a-f-]{36}$/.test(id) || !/^[0-9a-f]{64}$/.test(confirmedDigest)) throw new Error("Invalid proposal ID or digest");
  const file=join(proposalDir(root),"edit-"+id+".json");
  if(lstatSync(file).isSymbolicLink() || lstatSync(file).size>LIMIT+2048) throw new Error("Unsafe proposal");
  const proposal=JSON.parse(readFileSync(file,"utf8")) as Proposal;
  if(proposal.version!==1 || typeof proposal.path!=="string" || typeof proposal.replacement!=="string" ||
     typeof proposal.originalHash!=="string" || typeof proposal.replacementHash!=="string" ||
     proposal.digest!==confirmedDigest) throw new Error("Proposal not approved");
  const expected=payload(proposal.path,proposal.originalHash,proposal.replacement);
  if(expected.digest!==confirmedDigest || expected.replacementHash!==proposal.replacementHash || Buffer.byteLength(proposal.replacement)>LIMIT)
    throw new Error("Proposal integrity check failed");
  const target=targetPath(root,proposal.path);
  const beforeBytes=readFileSync(target);
  if(hash(beforeBytes)!==proposal.originalHash) throw new Error("Target changed since proposal");
  const temp=join(dirname(target),".sam-edit-"+randomUUID()+".tmp");
  const fd=openSync(temp,"wx",0o600);
  try {
    writeFileSync(fd,proposal.replacement,"utf8");
    closeSync(fd);
    // Recheck immediately before replace; concurrent external writers remain outside this CLI's control.
    if(hash(readFileSync(target))!==proposal.originalHash || targetPath(root,proposal.path)!==target)
      throw new Error("Target changed during edit");
    renameSync(temp,target);
    unlinkSync(file);
  } catch(error) {
    try { closeSync(fd); } catch {}
    try { unlinkSync(temp); } catch {}
    throw error;
  }
  // Change artifact for the goldfish verifier: the before/after pair,
  // keyed by the replacement hash, so a fresh-context reviewer can
  // reconstruct exactly what this apply did without any conversation.
  const changesDir=join(proposalDir(root),"changes");
  mkdirSync(changesDir,{recursive:true,mode:0o700});
  const artifact=join(changesDir,proposal.replacementHash+".json");
  if(!existsSync(artifact)) {
    const fd=openSync(artifact,"wx",0o600);
    try { writeFileSync(fd,JSON.stringify({path:proposal.path,before:beforeBytes.toString("utf8"),after:proposal.replacement,at:new Date().toISOString()}),"utf8"); }
    finally { closeSync(fd); }
  }
  // Verify-on-stop: an applied change is recorded as unverified the
  // moment it lands. It is not done until a fresh build and test pass
  // after it (src/verification.ts); the apply result says so.
  recordChange(root,{path:proposal.path,replacementHash:proposal.replacementHash,source:"edit-apply"});
  return {applied:true,path:proposal.path,replacementHash:proposal.replacementHash,verification:"pending"};
}
