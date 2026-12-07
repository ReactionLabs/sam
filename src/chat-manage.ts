import { ChatStore, type ChatRecord } from "./chats.js";
import { readDashboardConfig } from "./dashboard-config.js";

/**
 * Chat management (Dip ask 2026-11-09 22:13: "I want him to be
 * able to manage its chats"). SAM tidies its own conversation
 * space from chat or CLI instead of the owner doing it in the
 * dashboard: list, create, rename, pin, branch, archive, and
 * search across a profile's chats. CLI parity first - every
 * function here is one shared core used by the CLI verbs and
 * the sam_manage_chats own tool alike.
 *
 * The fence, enforced here and nowhere else:
 * - A profile manages chats bound to itself. Chats with no
 *   binding belong to the workspace's default agent (the same
 *   resolution runChatTurn uses), so the core SAM manages the
 *   unbound chats and a scoped SAM never sees them.
 * - Visitor chats are NEVER managed through this surface, by
 *   anyone: they belong to the door, and the dashboard is
 *   their surface.
 * - There is no delete. Archive retires a chat (it leaves the
 *   dashboard rail and this list); the record stays.
 */

/** The sam_manage_chats tool's action registry: the ten
 *  actions the dispatch in own-tools.ts can run (list,
 *  create, rename, pin, unpin, branch, archive, unarchive,
 *  organize, search). The tool definition's enum names the
 *  same ten; this constant is the runtime source the
 *  refusal reads, because a type-level enum is invisible
 *  to a caller whose action arrives as a plain string. */
export const chatActions = ["list", "create", "rename", "pin", "unpin", "branch", "archive", "unarchive", "organize", "search"] as const;
export type ChatAction = (typeof chatActions)[number];

function foldChatAction(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/** The ONE source for why the sam_manage_chats tool cannot
 *  run this action: the action is not in the chatActions
 *  registry, so the dispatch would have to guess which
 *  chat operation the caller meant. The dispatch refused
 *  an unknown action with the bare "Unknown chat action:
 *  X" - echoing the value but naming none of the ten
 *  actions and offering no fold correction, so the model's
 *  "List", "Re-name", or "un_archive" dead-ended even
 *  though the intended action is unambiguous (the
 *  sam_senses dispatch got its ONE source in the previous
 *  sweep run; this dispatch was the remaining bare one on
 *  the chat-management door). The dispatch now returns
 *  this source as the tool's error before any chat is
 *  touched. The standing "Unknown chat action" prefix is
 *  kept. When exactly one action matches the bad name
 *  folded for case and separators, the refusal names it.
 *  Null means the action can be named. */
export function chatActionBlocker(value: unknown): string | null {
  if (typeof value === "string" && (chatActions as readonly string[]).includes(value)) return null;
  const target = typeof value === "string" ? foldChatAction(value) : "";
  const matches = target ? chatActions.filter(a => foldChatAction(a) === target) : [];
  const fix = matches.length === 1 ? matches[0] : null;
  return "Unknown chat action \"" + String(value) + "\". Actions: " + chatActions.join(", ") + (fix ? ". Did you mean \"" + fix + "\"?" : "");
}

export function coreActor(root: string): string {
  // The dashboard config's one read door (dashboard-config.ts):
  // this surface used to read the raw JSON file itself, with its
  // own sanitization that already disagreed with the dashboard
  // reader at the edges. A broken config reads as the default
  // through the store, which is what this fallback always
  // claimed to mirror. The resolve phase names this caller's
  // shape in the store's failure line: a dead store ledgers
  // ONE dashboard-config-failed:resolve line in the reader
  // (tagged, so this catch records nothing more) and this
  // fallback to "sam" - the designed answer for no config -
  // is now countable instead of indistinguishable from it.
  try { return readDashboardConfig(root, "resolve").defaultAgent || "sam"; } catch { return "sam"; }
}

function boundProfile(root: string, chat: ChatRecord): string {
  return chat.agent_name ?? coreActor(root);
}

export function isManagedChat(root: string, actor: string, chat: ChatRecord): boolean {
  if (chat.visitor) return false;
  return boundProfile(root, chat) === actor;
}

function withStore<T>(root: string, fn: (store: ChatStore) => T): T {
  const store = new ChatStore(root);
  try { return fn(store); } finally { store.close(); }
}

function requireManaged(root: string, actor: string, store: ChatStore, chatId: string): ChatRecord {
  const chat = store.get(chatId);
  if (!chat) throw new Error("Chat not found: " + chatId);
  if (chat.visitor) throw new Error("Visitor chats are not managed here; they belong to the door and its dashboard");
  if (!isManagedChat(root, actor, chat)) throw new Error("That chat belongs to profile '" + boundProfile(root, chat) + "', not '" + actor + "' - a SAM manages only its own chats");
  return chat;
}

export function listManagedChats(root: string, actor: string, opts?: { includeArchived?: boolean }): ChatRecord[] {
  return withStore(root, store => store.list({ includeArchived: true })
    .filter(c => isManagedChat(root, actor, c) && (opts?.includeArchived || !c.archived)));
}

function normalizeManagedProfileName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/** The ONE source for why a chats managed list cannot be
 *  read for this acting profile: the name is not in the
 *  profile registry ("sam", the implicit core profile, plus
 *  every registered agent), so no chat was ever bound to it
 *  and it manages nothing - yet the raw filter's honest
 *  answer for a name that manages no chats is an EMPTY list,
 *  byte-identical to a registered profile that genuinely
 *  manages none, and a folded name ("SAM" for "sam",
 *  "Second Shift" for "second-shift") read the same empty
 *  bytes instead of refusing, at the door the owner uses to
 *  see one profile's conversation space (live proof
 *  2026-12-01: --profile nosuchprofile, SAM, and
 *  "Second Shift" all printed [] exit 0, and so did the
 *  exact registered second-shift, while exact sam listed
 *  its real chats). The writer set graded: every stored
 *  chat's binding was registry-validated at creation (CLI
 *  chats new rides chatProfileBlocker, the dashboard chat
 *  door checks the agent against the registry, mini spawn
 *  and team leads name registered profiles, the chat tool
 *  names its actor by construction), unbound chats resolve
 *  to coreActor - "sam" by default, or a dashboard-saved
 *  defaultAgent that dashboardAgentBlocker validated
 *  against the same registry at save time - and profiles
 *  are never deleted (no agent-removal path exists), so
 *  no stored chat's profile is phantomed out by gating
 *  this door. When exactly one valid profile matches the
 *  bad name folded for case and separators, the refusal
 *  names it. Null means the profile can be named.
 *  listManagedChats itself keeps its permissive contract
 *  for internal callers (the sam_manage_chats own tool
 *  names its actor by construction) - it is NOT gated
 *  here. */
export function chatManagedProfileBlocker(root: string, profile: string): string | null {
  return chatProfileRefusal(root, profile, "chats managed filter");
}

/** The shared registry refusal the chats doors ride:
 *  chatManagedProfileBlocker above is this source with the
 *  managed door's name, and the chats organize door's
 *  blocker (chat-organize.ts) is this source with its own
 *  name - one registry, one fold rule, one refusal shape,
 *  only the door named in the text differs. */
export function chatProfileRefusal(root: string, profile: string, where: string): string | null {
  const db = new ChatStore(root);
  let names: string[];
  try { names = ["sam", ...db.agents().map(a => a.name).filter(n => n !== "sam")]; } finally { db.close(); }
  if (names.includes(profile)) return null;
  const target = normalizeManagedProfileName(profile ?? "");
  const matches = target ? names.filter(n => normalizeManagedProfileName(n) === target) : [];
  const fix = matches.length === 1 ? matches[0] : null;
  return "Unknown profile \"" + profile + "\" in " + where + ". Valid profiles: " + names.join(", ") + (fix ? ". Did you mean \"" + fix + "\"?" : "");
}

/** The CLI chats managed door's gated read: a GIVEN
 *  --profile resolves through chatManagedProfileBlocker
 *  FIRST and only a resolved name is read, so its empty
 *  list then truly means that profile manages no chats;
 *  no --profile still reads the CLI's standing sam
 *  default, unchanged. A refused list reads no chat and
 *  creates, retitles, and archives nothing. */
export function findManagedChatsForList(root: string, profile?: string, opts?: { includeArchived?: boolean }): ChatRecord[] {
  const actor = profile ?? "sam";
  const blocker = chatManagedProfileBlocker(root, actor);
  if (blocker) throw new Error(blocker);
  return listManagedChats(root, actor, opts);
}

export function createManagedChat(root: string, actor: string, title: string): ChatRecord {
  return withStore(root, store => store.create(title, actor === coreActor(root) ? null : actor));
}

export function renameManagedChat(root: string, actor: string, chatId: string, title: string): ChatRecord {
  return withStore(root, store => { requireManaged(root, actor, store, chatId); store.rename(chatId, title); return store.get(chatId) as ChatRecord; });
}

/** The ONE source for why a chats rename cannot run for
 *  this acting profile: the name is not in the profile
 *  registry ("sam", the implicit core profile, plus every
 *  registered agent), so it owns no chats and can rename
 *  none - yet the CLI door passed the raw name into
 *  renameManagedChat, where requireManaged's belongs-to
 *  refusal answered "That chat belongs to profile 'sam',
 *  not 'nosuchprofile'": a louder failure than the
 *  silent-empty class, but a misleading one - it blames
 *  the chat's ownership for an actor that does not exist,
 *  names no registry, and offers no fold correction, so
 *  "SAM" and "Second Shift" dead-ended on the same line
 *  even though the intended profiles are unambiguous
 *  (live proof 2026-12-01: rename of a real sam chat
 *  under --profile nosuchprofile, SAM, and "Second
 *  Shift" all died on that belongs-to line; nothing was
 *  retitled). The writer set graded: every stored chat's
 *  binding was registry-validated at creation (CLI chats
 *  new rides chatProfileBlocker, the dashboard chat door
 *  checks the agent against the registry, mini spawn and
 *  team leads name registered profiles, the chat tool
 *  names its actor by construction), unbound chats
 *  resolve to coreActor - "sam" by default, or a
 *  dashboard-saved defaultAgent that
 *  dashboardAgentBlocker validated against the same
 *  registry at save time - and profiles are never
 *  deleted (no agent-removal path exists), so no stored
 *  chat's profile is phantomed out by gating this door.
 *  When exactly one valid profile matches the bad name
 *  folded for case and separators, the refusal names it.
 *  Null means the profile can be named.
 *  renameManagedChat itself keeps its permissive
 *  contract for internal callers (the sam_manage_chats
 *  own tool names its actor by construction) - it is
 *  NOT gated here. */
export function chatRenameProfileBlocker(root: string, profile: string): string | null {
  return chatProfileRefusal(root, profile, "chats rename acting profile");
}

/** The CLI chats rename door's gated act: the acting
 *  profile resolves through chatRenameProfileBlocker
 *  FIRST and only a resolved name renames, so the
 *  belongs-to refusal that follows is then the true
 *  answer for a real actor; the CLI door resolves the
 *  chat id through its own registry gate after this
 *  one. A refused rename retitles nothing. */
export function renameManagedChatForProfile(root: string, profile: string, chatId: string, title: string): ChatRecord {
  const blocker = chatRenameProfileBlocker(root, profile);
  if (blocker) throw new Error(blocker);
  return renameManagedChat(root, profile, chatId, title);
}

/** The ONE source for why a chats pin or unpin cannot
 *  run for this acting profile: the name is not in the
 *  profile registry ("sam", the implicit core profile,
 *  plus every registered agent), so it owns no chats
 *  and can pin none - yet the CLI doors passed the raw
 *  name into pinManagedChat, where requireManaged's
 *  belongs-to refusal answered "That chat belongs to
 *  profile 'sam', not 'nosuchprofile'": the same
 *  misleading failure the rename door carried until
 *  the 03:04 gate - it blames the chat's ownership for
 *  an actor that does not exist, names no registry,
 *  and offers no fold correction, so "SAM" and
 *  "Second Shift" dead-ended on the same line even
 *  though the intended profiles are unambiguous (live
 *  proof 2026-12-01: pin and unpin of a real sam chat
 *  under --profile nosuchprofile, SAM, and "Second
 *  Shift" all died on that belongs-to line, six probes;
 *  no pin state changed). Pin and unpin are one seam
 *  with a boolean, so they share this one gate. The
 *  writer set graded: every stored chat's binding was
 *  registry-validated at creation (CLI chats new rides
 *  chatProfileBlocker, the dashboard chat door checks
 *  the agent against the registry, mini spawn and team
 *  leads name registered profiles, the chat tool names
 *  its actor by construction), unbound chats resolve
 *  to coreActor - "sam" by default, or a dashboard-saved
 *  defaultAgent that dashboardAgentBlocker validated
 *  against the same registry at save time - and
 *  profiles are never deleted (no agent-removal path
 *  exists), so no stored chat's profile is phantomed
 *  out by gating this door. When exactly one valid
 *  profile matches the bad name folded for case and
 *  separators, the refusal names it. Null means the
 *  profile can be named. pinManagedChat itself keeps
 *  its permissive contract for internal callers (the
 *  sam_manage_chats own tool names its actor by
 *  construction) - it is NOT gated here. */
export function chatPinProfileBlocker(root: string, profile: string): string | null {
  return chatProfileRefusal(root, profile, "chats pin acting profile");
}

/** The CLI chats pin/unpin doors' gated act: the
 *  acting profile resolves through
 *  chatPinProfileBlocker FIRST and only a resolved
 *  name pins or unpins, so the belongs-to refusal
 *  that follows is then the true answer for a real
 *  actor; the CLI door resolves the chat id through
 *  its own registry gate after this one. A refused
 *  pin or unpin changes no pin state. */
export function pinManagedChatForProfile(root: string, profile: string, chatId: string, pinned: boolean): ChatRecord {
  const blocker = chatPinProfileBlocker(root, profile);
  if (blocker) throw new Error(blocker);
  return pinManagedChat(root, profile, chatId, pinned);
}

/** The ONE source for why a chats branch cannot run
 *  for this acting profile: the name is not in the
 *  profile registry ("sam", the implicit core profile,
 *  plus every registered agent), so it owns no chats
 *  and can branch none - yet the CLI door passed the
 *  raw name into branchManagedChat, where
 *  requireManaged's belongs-to refusal answered "That
 *  chat belongs to profile 'sam', not
 *  'nosuchprofile'": the same misleading failure the
 *  rename and pin doors carried until their gates - it
 *  blames the chat's ownership for an actor that does
 *  not exist, names no registry, and offers no fold
 *  correction, so "SAM" and "Second Shift" dead-ended
 *  on the same line even though the intended profiles
 *  are unambiguous (live proof 2026-12-01: branch of a
 *  real sam chat under --profile nosuchprofile, SAM,
 *  and "Second Shift" all died on that belongs-to
 *  line, three probes; no chat was branched). The
 *  writer set graded: every stored chat's binding was
 *  registry-validated at creation (CLI chats new rides
 *  chatProfileBlocker, the dashboard chat door checks
 *  the agent against the registry, mini spawn and
 *  team leads name registered profiles, the chat tool
 *  names its actor by construction), unbound chats
 *  resolve to coreActor - "sam" by default, or a
 *  dashboard-saved defaultAgent that
 *  dashboardAgentBlocker validated against the same
 *  registry at save time - and profiles are never
 *  deleted (no agent-removal path exists), so no
 *  stored chat's profile is phantomed out by gating
 *  this door. When exactly one valid profile matches
 *  the bad name folded for case and separators, the
 *  refusal names it. Null means the profile can be
 *  named. branchManagedChat itself keeps its
 *  permissive contract for internal callers (the
 *  sam_manage_chats own tool names its actor by
 *  construction) - it is NOT gated here. */
export function chatBranchProfileBlocker(root: string, profile: string): string | null {
  return chatProfileRefusal(root, profile, "chats branch acting profile");
}

/** The CLI chats branch door's gated act: the acting
 *  profile resolves through chatBranchProfileBlocker
 *  FIRST and only a resolved name branches, so the
 *  belongs-to refusal that follows is then the true
 *  answer for a real actor; the CLI door resolves the
 *  chat id through its own registry gate after this
 *  one. A refused branch creates no chat. */
export function branchManagedChatForProfile(root: string, profile: string, chatId: string, title: string): ChatRecord {
  const blocker = chatBranchProfileBlocker(root, profile);
  if (blocker) throw new Error(blocker);
  return branchManagedChat(root, profile, chatId, title);
}

export function pinManagedChat(root: string, actor: string, chatId: string, pinned: boolean): ChatRecord {
  return withStore(root, store => { requireManaged(root, actor, store, chatId); store.pin(chatId, pinned); return store.get(chatId) as ChatRecord; });
}

export function branchManagedChat(root: string, actor: string, chatId: string, title: string): ChatRecord {
  return withStore(root, store => { requireManaged(root, actor, store, chatId); const branch = store.branch(chatId, title); if (boundProfile(root, branch) !== actor) store.setAgent(branch.id, actor === coreActor(root) ? null : actor); return store.get(branch.id) as ChatRecord; });
}

/** The ONE source for why a chats archive or
 *  unarchive cannot run for this acting profile: the
 *  name is not in the profile registry ("sam", the
 *  implicit core profile, plus every registered
 *  agent), so it owns no chats and can archive none -
 *  yet the CLI doors passed the raw name into
 *  archiveManagedChat / unarchiveManagedChat, where
 *  requireManaged's belongs-to refusal answered "That
 *  chat belongs to profile 'sam', not
 *  'nosuchprofile'": the same misleading failure the
 *  rename, pin, and branch doors carried until their
 *  gates - it blames the chat's ownership for an
 *  actor that does not exist, names no registry, and
 *  offers no fold correction, so "SAM" and "Second
 *  Shift" dead-ended on the same line even though the
 *  intended profiles are unambiguous (live proof
 *  2026-12-01: archive and unarchive of a real sam
 *  chat under --profile nosuchprofile, SAM, and
 *  "Second Shift" all died on that belongs-to line,
 *  six probes; no archive state changed). Archive and
 *  unarchive are one seam with a boolean, so they
 *  share one gate. The writer set graded: every
 *  stored chat's binding was registry-validated at
 *  creation (CLI chats new rides chatProfileBlocker,
 *  the dashboard chat door checks the agent against
 *  the registry, mini spawn and team leads name
 *  registered profiles, the chat tool names its actor
 *  by construction), unbound chats resolve to
 *  coreActor - "sam" by default, or a dashboard-saved
 *  defaultAgent that dashboardAgentBlocker validated
 *  against the same registry at save time - and
 *  profiles are never deleted (no agent-removal path
 *  exists), so no stored chat's profile is phantomed
 *  out by gating this door. When exactly one valid
 *  profile matches the bad name folded for case and
 *  separators, the refusal names it. Null means the
 *  profile can be named. archiveManagedChat and
 *  unarchiveManagedChat themselves keep their
 *  permissive contract for internal callers (the
 *  sam_manage_chats own tool names its actor by
 *  construction) - they are NOT gated here. */
export function chatArchiveProfileBlocker(root: string, profile: string): string | null {
  return chatProfileRefusal(root, profile, "chats archive acting profile");
}

/** The CLI chats archive / unarchive doors' gated
 *  act: the acting profile resolves through
 *  chatArchiveProfileBlocker FIRST and only a resolved
 *  name archives or unarchives, so the belongs-to
 *  refusal that follows is then the true answer for a
 *  real actor; the CLI doors resolve the chat id
 *  through their own registry gate after this one. A
 *  refused archive or unarchive changes no archive
 *  state. */
export function archiveManagedChatForProfile(root: string, profile: string, chatId: string, archived: boolean): ChatRecord {
  const blocker = chatArchiveProfileBlocker(root, profile);
  if (blocker) throw new Error(blocker);
  return archived ? archiveManagedChat(root, profile, chatId) : unarchiveManagedChat(root, profile, chatId);
}

export function archiveManagedChat(root: string, actor: string, chatId: string): ChatRecord {
  return withStore(root, store => { requireManaged(root, actor, store, chatId); store.archive(chatId, true); return store.get(chatId) as ChatRecord; });
}

export function unarchiveManagedChat(root: string, actor: string, chatId: string): ChatRecord {
  return withStore(root, store => { requireManaged(root, actor, store, chatId); store.archive(chatId, false); return store.get(chatId) as ChatRecord; });
}

export interface ChatSearchHit { chatId: string; messageId: string; title: string; role: string; snippet: string; created_at: string; rank: number }

export function searchManagedChats(root: string, actor: string, query: string, limit = 20): ChatSearchHit[] {
  return withStore(root, store => {
    const mine = store.list({ includeArchived: false }).filter(c => isManagedChat(root, actor, c));
    const titles = new Map(mine.map(c => [c.id, c.title] as const));
    // FTS (Phase B item 4): relevance-ranked multi-term prefix search
    // over the whole message store, with the snippet cut by FTS around
    // the match. The fence is unchanged - only the actor's own
    // non-visitor, non-archived chats are ever in the id list.
    return store.searchMessagesFts(query, mine.map(c => c.id), limit).map(h => ({
      chatId: h.chat_id, messageId: h.message_id, title: titles.get(h.chat_id) ?? "", role: h.role,
      snippet: h.snippet || h.content.slice(0, 200), created_at: h.created_at, rank: h.rank,
    }));
  });
}

/** The ONE source for why a chats search cannot be read
 *  for this acting profile: the name is not in the
 *  profile registry ("sam", the implicit core profile,
 *  plus every registered agent), so no chat was ever
 *  bound to it and it holds nothing to search - yet the
 *  raw filter's honest answer for a name that holds no
 *  chats is an EMPTY hit list, byte-identical to a
 *  registered profile whose chats genuinely contain no
 *  match, and a folded name ("SAM" for "sam",
 *  "Second Shift" for "second-shift") read the same
 *  empty bytes instead of refusing, at the door the
 *  owner uses to ask what was said in one profile's
 *  conversations (live proof 2026-12-01: --profile
 *  nosuchprofile and SAM both printed [] exit 0 for a
 *  no-hit query, exactly the registered profiles'
 *  answer). The writer set graded: every stored chat's
 *  binding was registry-validated at creation (CLI
 *  chats new rides chatProfileBlocker, the dashboard
 *  chat door checks the agent against the registry,
 *  mini spawn and team leads name registered profiles,
 *  the chat tool names its actor by construction),
 *  unbound chats resolve to coreActor - "sam" by
 *  default, or a dashboard-saved defaultAgent that
 *  dashboardAgentBlocker validated against the same
 *  registry at save time - and profiles are never
 *  deleted (no agent-removal path exists), so no
 *  stored chat's profile is phantomed out by gating
 *  this door. When exactly one valid profile matches
 *  the bad name folded for case and separators, the
 *  refusal names it. Null means the profile can be
 *  named. searchManagedChats itself keeps its
 *  permissive contract for internal callers (the
 *  sam_search_chats and sam_manage_chats own tools
 *  name their actor by construction) - it is NOT
 *  gated here. */
export function chatSearchProfileBlocker(root: string, profile: string): string | null {
  return chatProfileRefusal(root, profile, "chats search filter");
}

/** The CLI chats search door's gated read: a GIVEN
 *  --profile resolves through chatSearchProfileBlocker
 *  FIRST and only a resolved name is searched, so its
 *  empty hit list then truly means that profile's
 *  chats contain no match; no --profile still reads
 *  the CLI's standing sam default, unchanged. The
 *  resolution runs BEFORE searchManagedChats: a
 *  refused search reads no message and creates,
 *  retitles, and archives nothing. */
export function findManagedChatsForSearch(root: string, profile: string | undefined, query: string, limit = 20): ChatSearchHit[] {
  const actor = profile ?? "sam";
  const blocker = chatSearchProfileBlocker(root, actor);
  if (blocker) throw new Error(blocker);
  return searchManagedChats(root, actor, query, limit);
}
