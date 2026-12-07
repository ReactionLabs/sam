import { ChatStore, chatActionsListBlocker, findChatForActionsList, findChatForRead } from "./chats.js";
import { actionProfileBlocker, listActions, type ActionProposal } from "./actions.js";
import { readActivity, type ActivityLine } from "./activity.js";
import { buildStatusPayload } from "./status.js";

// CLI-first (Dip's rule): every capability lands on the CLI as a complete,
// scriptable operation before any surface rides on it. These views are the
// read models behind the CLI commands - the same shapes the dashboard shows,
// so the terminal, the dashboard, and a script all read one truth.
function normalizeActivityActorName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/** The fixed non-profile actors the ledger's own seams write
 *  under: "owner" (owner acts: approvals, contacts, setup,
 *  restores) and "operator" (operator acts: code roots, skill
 *  installs, vault). They are code literals, never profiles,
 *  and a gate that named only the profile registry would
 *  phantom them out of the owner's own ledger view. */
export const ACTIVITY_SYSTEM_ACTORS = ["owner", "operator"];

/** The ONE source for why an activity view cannot be filtered
 *  to this actor: the name is neither in the profile registry
 *  ("sam", the implicit core profile, plus every registered
 *  agent) nor one of the ledger's fixed system actors (owner,
 *  operator), so no line was ever written under it - yet the
 *  raw filter's honest answer for a name with no lines is an
 *  EMPTY list, byte-identical to a real actor that genuinely
 *  did nothing in the window: a folded typo ("DIP" for "dip",
 *  "Second Shift" for "second-shift") silently reports that
 *  the profile did nothing, ever, at the door the owner uses
 *  to answer "what did you do today" (live proof 2026-11-30:
 *  --actor DIP, nosuchprofile, and "Second Shift" all printed
 *  [] exit 0 while exact dip holds 437 lines, owner 19, and
 *  operator 7). When exactly one valid actor matches the bad
 *  name folded for case and separators, the refusal names it.
 *  Null means the actor can be named. readActivity itself
 *  stays permissive by design: the scorecards and folds name
 *  their actor by construction (or not at all), and a profile
 *  removed after lines were written under it leaves those
 *  lines readable at the store seam - it is NOT gated here. */
export function activityActorBlocker(root: string, actor: string): string | null {
  const db = new ChatStore(root);
  let names: string[];
  try { names = ["sam", ...db.agents().map(a => a.name).filter(n => n !== "sam"), ...ACTIVITY_SYSTEM_ACTORS]; } finally { db.close(); }
  if (names.includes(actor)) return null;
  const target = normalizeActivityActorName(actor ?? "");
  const matches = target ? names.filter(n => normalizeActivityActorName(n) === target) : [];
  const fix = matches.length === 1 ? matches[0] : null;
  return "Unknown actor \"" + actor + "\" in activity filter. Valid actors: " + names.join(", ") + (fix ? ". Did you mean \"" + fix + "\"?" : "");
}

/** The CLI activity door's gated read: a GIVEN --actor
 *  resolves through activityActorBlocker FIRST and only a
 *  resolved name is read, so its empty list then truly means
 *  that actor did nothing in the window; no --actor still
 *  reads every actor, unchanged, and --kind rides raw as
 *  before (it names a ledger kind, not a registry entry).
 *  A refused view reads nothing and writes nothing. */
export function findActivityForView(root: string, opts: { limit?: number; actor?: string; kind?: string } = {}): ActivityLine[] {
  if (opts.actor !== undefined) {
    const blocker = activityActorBlocker(root, opts.actor);
    if (blocker) throw new Error(blocker);
  }
  return readActivity(root, opts.limit ?? 20, { actor: opts.actor, kind: opts.kind });
}

export function activityView(root: string, opts: { limit?: number; actor?: string; kind?: string } = {}): ActivityLine[] {
  return findActivityForView(root, opts);
}
/** The actions list door's name over the profile registry's
 *  ONE source for action actors: `actions list --actor
 *  <name>` rode actionsView with the raw name, so an unknown
 *  or folded actor read as a silent empty list with exit 0 -
 *  byte-identical to a real profile that genuinely proposed
 *  nothing - beside its gated propose sibling (actionProfile
 *  Blocker), at the door the owner uses to audit what a
 *  profile has put up on the ONE gate. Live proof
 *  2026-11-30: --actor DIP, nosuchprofile, and "Second
 *  Shift" all printed [] exit 0 while exact dip holds 11 of
 *  the 25 stored actions. actionsListActorBlocker is this
 *  door's name over actionProfileBlocker (the ONE source the
 *  actions propose door rides, so the actions doors can
 *  never drift): the CLI door resolves a GIVEN --actor FIRST
 *  and reads only a resolved name. Unlike the activity
 *  ledger, the actions store's writer set IS the profile
 *  registry alone - proposeAction validates the actor as a
 *  profile name and every stored card's actor is a profile -
 *  so no system actors join the valid set here. An exact
 *  actor reads no blocker, and its empty list then truly
 *  means that profile proposed nothing. */
export function actionsListActorBlocker(root: string, actor: string): string | null {
  return actionProfileBlocker(root, actor);
}

/** The actions list door's name over the chat registry's
 *  ONE source for its --chat filter: `actions list --chat
 *  <id>` rode actionsView with the raw id, so an unknown
 *  or folded chat id read as a silent empty list with
 *  exit 0 - byte-identical to a registered chat that
 *  genuinely proposed nothing on the ONE gate (live proof
 *  2026-11-30: --chat deadbeef-0000... and the upper-case
 *  form of live chat 447baf8d both printed [] exit 0,
 *  while exact chat 5d363679 read back its 4 cards).
 *  actionsListChatBlocker is this door's name over
 *  chatActionsListBlocker in chats.ts (the chat registry
 *  ONE source the chats doors ride, so the doors can
 *  never drift): the CLI door resolves a GIVEN --chat
 *  FIRST and reads only the resolved canonical id. The
 *  registry covers every chat a card can name - chats
 *  are never hard-deleted, only archived, and the
 *  registry reads includeArchived - so no stored chatId
 *  is phantomed out. An exact chat reads no blocker, and
 *  its empty list then truly means that chat proposed
 *  nothing. */
export function actionsListChatBlocker(root: string, chat: string): string | null {
  return chatActionsListBlocker(root, chat);
}

/** The CLI actions list door's gated read: a GIVEN --actor
 *  resolves through actionsListActorBlocker FIRST and a
 *  GIVEN --chat resolves through findChatForActionsList,
 *  and only resolved values are read; no --actor and no
 *  --chat still list every action, unchanged, and
 *  --pending rides raw as before (a status, not a
 *  registry entry). A refused list reads nothing and
 *  creates no store. */
export function findActionsForList(root: string, opts: { pending?: boolean; chat?: string; actor?: string } = {}): ActionProposal[] {
  if (opts.actor !== undefined) {
    const blocker = actionsListActorBlocker(root, opts.actor);
    if (blocker) throw new Error(blocker);
  }
  const chatId = opts.chat !== undefined ? findChatForActionsList(root, opts.chat).id : undefined;
  let items = listActions(root);
  if (opts.pending) items = items.filter(a => a.status === "pending");
  if (chatId) items = items.filter(a => a.chatId === chatId);
  if (opts.actor) items = items.filter(a => a.actor === opts.actor);
  return items;
}

export function actionsView(root: string, opts: { pending?: boolean; chat?: string; actor?: string } = {}): ActionProposal[] {
  return findActionsForList(root, opts);
}
export function chatView(root: string, chatId: string): { messages: unknown; actions: ActionProposal[] } {
  // The read door resolves through the chat registry's ONE
  // source (findChatForRead) before anything is read back:
  // an unknown or folded id refuses naming the registry
  // instead of dying on ChatStore.messages' bare contract,
  // which stays exactly as it is for internal callers.
  const resolved = findChatForRead(root, chatId);
  const db = new ChatStore(root);
  try { return { messages: db.messages(resolved.id), actions: listActions(root).filter(a => a.chatId === resolved.id) }; }
  finally { db.close(); }
}
export function turnActions(root: string, chatId: string, sinceISO: string): ActionProposal[] {
  return listActions(root).filter(a => a.chatId === chatId && a.createdAt >= sinceISO);
}
/** CLI overview. The same payload the dashboard route /api/status returns. */
export function statusSnapshot(root: string) {
  return buildStatusPayload(root);
}
