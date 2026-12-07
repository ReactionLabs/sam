import type { ConversationRequest, ConversationResponse, ModelProvider } from "./model-conversation.js";
import { validateConversation } from "./model-conversation.js";
import { isTransientHttpStatus, providerHttpStatus, TRANSIENT_RETRY_DELAYS_MS, TRANSIENT_RETRY_LIMIT } from "./provider-retry.js";
import { WORKSPACE_TOOLS } from "./workspace-tools.js";
import { MEMORY_SEARCH_TOOL, MalformedToolTurnError, validateToolTurn, type ToolMessage, type ToolTurn } from "./memory-tool.js";

/** One tool call's arguments string, in characters. The bound is
 * the whole-response bound (1,000,000 bytes, enforced on the
 * stream below): arguments ride inside the response, so no single
 * call can legitimately outgrow it, and the artifact tool's own
 * content cap (ARTIFACT_CONTENT_MAX_BYTES, the same 1,000,000)
 * refuses an oversized deliverable downstream. The old 4,000-char
 * cap contradicted that contract outright - a tool whose whole
 * purpose is delivering a complete page or document could never
 * carry one, so a routine "make me a calculator" turn died on
 * this validator (Dip live defect, 2026-11-15: two turns in a
 * row, "Invalid tool call", no retry, no word to the owner). */
export const TOOL_CALL_ARGUMENTS_MAX_CHARS = 1_000_000;
/** Total attempts for a completion whose tool calls fail
 * validation - the same three-attempt shape as the empty/unsafe
 * budget. Nothing has executed for a malformed completion, so a
 * fresh attempt is safe; models usually self-correct. */
export const MALFORMED_COMPLETION_ATTEMPTS = 3;
/** A completion arrived but its tool calls failed validation.
 * The message stays the historical plain text; `detail` names
 * WHICH check failed and the sizes involved - never any argument
 * content - so the rejection is ledgerable and the next
 * occurrence is pinnable instead of a bare "Invalid tool call"
 * in a turn-failed line. */
export class MalformedToolCallError extends Error {
  readonly detail: string;
  constructor(message: string, detail: string) {
    super(message);
    this.name = "MalformedToolCallError";
    this.detail = detail;
  }
}
/** A plain (non-tool) completion arrived but its payload
 * failed validation (2026-12-02, hourly run 19:04 EST):
 * the same discipline as MalformedToolCallError, for
 * completeOnce's two payload-shape rejections - the body
 * that is not JSON, and the content field that is not a
 * string. The message stays the historical plain text;
 * `detail` names WHICH check failed and the sizes
 * involved - never any content - so the rejection is
 * ledgerable through onMalformedCompletion instead of
 * dying as a bare line in a probe or a title call. The
 * empty shapes stay plain Errors on purpose: they are
 * the empty class, not this one. */
export class MalformedCompletionError extends Error {
  readonly detail: string;
  constructor(message: string, detail: string) {
    super(message);
    this.name = "MalformedCompletionError";
    this.detail = detail;
  }
}

/** The sanitized cause a converted transport error may carry
 * (gap found 2026-11-16, hourly run 09:04 EST). The provider's
 * TypeError conversions below deliberately discard the original
 * error - "never echo network errors or response bodies: they
 * can contain secrets" - but discarding it whole also discarded
 * the one diagnosable fact it held, so a turn dying on a dead
 * endpoint ledgered the plain conversion and named nothing.
 * This extracts ONLY the errno-style codes from the original
 * cause chain (ENOTFOUND, ECONNREFUSED, ECONNRESET,
 * UND_ERR_SOCKET and kin): a code is not a secret, carries no
 * message, no URL, and no body. No code in the chain, no cause
 * attached, and the converted error reads exactly as before. */
export function transportCause(error: unknown): Error | undefined {
  const codes: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== null && current !== undefined; depth++) {
    const code = (current as { code?: unknown })?.code;
    if (typeof code === "string" && code && !codes.includes(code)) codes.push(code);
    current = (current as { cause?: unknown })?.cause;
  }
  return codes.length ? new Error(codes.join(", ")) : undefined;
}

function networkError(message: string, error: unknown): Error {
  const cause = transportCause(error);
  return cause ? new Error(message, { cause }) : new Error(message);
}

/** MiniMax-class models sometimes leak their tool-call machinery into
 * the visible content as markup (<tool_call> spans, <invoke> spans,
 * <|tool_call|> tokens, stray think tags, the ]<]minimax token). The
 * prose around a leak is a real answer; failing the whole turn over
 * the leak killed owner turns in the wild (2026-11-10, twice in one
 * conversation). Strip the machinery, keep the prose. Callers still
 * fail when nothing usable remains. */
export function stripModelMarkup(text: string): string {
  const out = text
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, "")
    .replace(/<invoke\b[\s\S]*?<\/invoke>/gi, "")
    .replace(/<tool_call>[\s\S]*$/i, "")
    .replace(/<invoke\b[\s\S]*$/i, "")
    .replace(/<\/?think>|<\|tool_call\|>|<\/?tool_call>/gi, "")
    .replace(/\]\s*<\]\s*minimax/gi, "")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
  // Debris is not prose: a residue with no letter, digit, or emoji in
  // it ("[>" - the fragment of a leak that survived its own span) is
  // machinery remains, and returning it as an answer is worse than
  // the retry an empty result gets. (Live proof, 2026-11-10: the
  // first post-fix turn answered "[>".)
  if (out && !/[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(out)) return "";
  return out;
}
export interface TokenUsage { promptTokens: number; completionTokens: number; totalTokens: number }
/** Extract a provider usage object (OpenAI-shaped) from a response payload. */
export function parseTokenUsage(payload: unknown): TokenUsage | null {
  if (!payload || typeof payload !== "object") return null;
  const usage = (payload as { usage?: unknown }).usage;
  if (!usage || typeof usage !== "object") return null;
  const u = usage as Record<string, unknown>;
  // Every recognized count key this reader keys on is
  // graded (2026-12-03, hourly run 23:04 EST): pick() used
  // to skip any count that was not a non-negative safe
  // integer and fall through to the next alias, and the
  // total fell back to a computed sum, so a prompt_tokens
  // carried as the string "5000" beside a real completion
  // count recorded prompt 0 and an invented total, a
  // misshapen prompt_tokens beside a valid input_tokens
  // silently substituted the alias, and a string
  // total_tokens was silently replaced by the sum - the
  // accounting sink recorded figures the provider never
  // stated. A present, non-null recognized count that is
  // not a non-negative safe integer now makes the whole
  // usage unreadable: the reader returns null (its
  // standing "no usage" read), so a misshapen usage
  // records NO accounting line instead of a false one.
  // The disposition is absence, never a throw - usage is
  // best-effort accounting on every path and never breaks
  // a turn. Absent and null counts keep reading as absent,
  // and unrecognized keys are not this reader's fields.
  for (const key of ["prompt_tokens", "promptTokens", "input_tokens", "inputTokens", "completion_tokens", "completionTokens", "output_tokens", "outputTokens", "total_tokens", "totalTokens"]) {
    const value = u[key];
    if (value !== undefined && value !== null && !(typeof value === "number" && Number.isSafeInteger(value) && value >= 0)) return null;
  }
  const pick = (...keys: string[]): number | null => {
    for (const key of keys) {
      const value = u[key];
      if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
    }
    return null;
  };
  const promptTokens = pick("prompt_tokens", "promptTokens", "input_tokens", "inputTokens");
  const completionTokens = pick("completion_tokens", "completionTokens", "output_tokens", "outputTokens");
  if (promptTokens === null && completionTokens === null) return null;
  const totalTokens = pick("total_tokens", "totalTokens") ?? (promptTokens ?? 0) + (completionTokens ?? 0);
  return { promptTokens: promptTokens ?? 0, completionTokens: completionTokens ?? 0, totalTokens };
}

export interface AssembledSse {
  content: string;
  toolCalls: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
  usage: TokenUsage | null;
  // The first provider error event the stream carried, as a
  // validated type/code token only ("untyped" when the event
  // names nothing readable) - never the error's message text,
  // which is body content and never echoes (this module's
  // discipline). Null when the stream carried no error event.
  streamError: string | null;
  // The first tool-call delta whose PRESENT index was not a
  // usable join key, as a content-free phrase naming what the
  // index WAS (a string, negative, fractional, over the fold
  // bound) - never its value. Null when every present index
  // was usable. An absent index is not a defect: it keeps the
  // fold's append fallback.
  indexError: string | null;
  // The first delta field that was PRESENT but wrong-typed
  // (a content field that was a number, a tool call entry
  // that was not an object, an arguments field that was not
  // a string), as a content-free phrase naming what the
  // field WAS - never its value. The fold's typeof guards
  // used to skip such fields silently, so the completion
  // the fold produced was missing text or fragments, or -
  // worst - carried a call whose object arguments had been
  // dropped and replaced by the "{}" default at the close.
  // Null when every present field was its expected type.
  // Null and absent fields are not defects: they are how
  // legitimate deltas omit a fragment.
  shapeError: string | null;
  // The first COMPLETE (blank-line terminated) stream
  // event that could not be read as a JSON object at
  // all - "a stream event that was not valid JSON", or
  // a content-free phrase naming what it parsed to ("a
  // stream event that was a number") - never any of the
  // event's bytes (a parse error's own message echoes
  // body fragments and never enters a surface). The
  // fold's parse step used to skip such events silently,
  // so whatever they carried (the rest of an answer, a
  // tool call) vanished and the remainder folded as if
  // whole. Null when every complete event parsed to an
  // object. The unterminated trailing segment is never
  // a defect: it may be a killed stream's incomplete
  // tail, which the salvage contract depends on.
  parseError: string | null;
  // The first stream event whose CONTAINER was present
  // but wrong-typed - the choices field, the choice
  // entry, or the delta/message the choice carries -
  // as a content-free phrase naming what the container
  // WAS ("a choices field that was not an array", "a
  // delta field that was a string"), never any value.
  // The fold read the container behind optional
  // chaining and skipped such events with the same
  // continue a choiceless usage event legitimately
  // takes, so whatever they carried (the rest of an
  // answer, a tool call) vanished and the remainder
  // folded as if whole. Null when every present
  // container was its expected shape. Absent containers
  // are not defects: a usage-only event carries no
  // choices (or an empty choices array), and a null
  // delta beside a real message is a legitimate shape.
  choiceError: string | null;
  // The first accumulated tool call the fold's closing
  // filter discarded for carrying argument fragments but
  // neither an id nor a name - the call existed (its
  // arguments arrived) but no identity ever did, so it
  // could not execute, and the filter dropped it with no
  // record: an arguments-only stream folded to a false
  // empty, and one beside a valid call vanished while its
  // sibling executed. The record is a content-free phrase
  // naming the shape only, never any fragment. Null when
  // every accumulated call carried an id or a name, or
  // carried nothing at all: a slot with no id, no name,
  // and no arguments is an empty delta's phantom and its
  // silent drop loses nothing. An id-only call is NOT
  // this defect - it passes the filter and the downstream
  // validator grades its missing name, as it always has.
  droppedCallError: string | null;
}

// A present-but-wrong-typed delta field is named by kind
// only: the phrase says what the field WAS, never its value.
function shapeKind(value: unknown): string {
  if (Array.isArray(value)) return "an array";
  switch (typeof value) {
    case "number": return "a number";
    case "boolean": return "a boolean";
    case "object": return "an object";
    case "string": return "a string";
    default: return "a " + typeof value;
  }
}

// The fold bound for a tool-call delta's index: the connector
// path caps a completion at 12 calls, so no legitimate stream
// ever folds an index anywhere near this. The bound exists so
// one small event carrying a huge index cannot make the calls
// array (and the closing filter's walk over it) that long.
export const SSE_TOOL_CALL_INDEX_MAX = 64;

// A present index is a usable join key only as a non-negative
// safe integer within the fold bound. Anything else (a string,
// a negative, a fraction, an unsafe or oversized number) is a
// payload-shape defect, named here by kind only.
function toolCallIndexDefect(index: unknown): string | null {
  if (typeof index !== "number") return "an index that was " + (Array.isArray(index) ? "an array" : typeof index === "string" ? "a string" : typeof index === "boolean" ? "a boolean" : typeof index);
  if (!Number.isSafeInteger(index)) return "an index that was not an integer";
  if (index < 0) return "a negative index";
  if (index > SSE_TOOL_CALL_INDEX_MAX) return "an index over the fold bound of " + SSE_TOOL_CALL_INDEX_MAX;
  return null;
}

// An SSE error event is the provider's own failure verdict on
// the stream (data: {"error": {...}}), sent when a streamed
// completion fails mid-flight after the HTTP 200 is already
// out. Only its type/code identifier may leave this function,
// and only when it is a short plain token; anything else (a
// sentence in a string error, a nested shape) records as
// "untyped" - the event's presence is the fact, its text is not.
function streamErrorToken(json: unknown): string | null {
  if (!json || typeof json !== "object") return null;
  const err = (json as { error?: unknown }).error;
  if (!err) return null;
  let raw: unknown;
  if (typeof err === "string") raw = err;
  else if (typeof err === "object") {
    const fields = err as { type?: unknown; code?: unknown };
    raw = typeof fields.type === "string" ? fields.type : fields.code;
  }
  if (typeof raw === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(raw)) return raw;
  return "untyped";
}

// Fold an OpenAI-compatible SSE body into one completion. Incomplete
// trailing events are ignored so a killed stream still yields the text
// that already arrived. Tool-call deltas are joined by index.
export function assembleSse(raw: string): AssembledSse {
  let content = "";
  const calls: Array<{ id: string; name: string; arguments: string }> = [];
  let usage: TokenUsage | null = null;
  let streamError: string | null = null;
  let indexError: string | null = null;
  let shapeError: string | null = null;
  let parseError: string | null = null;
  let choiceError: string | null = null;
  let droppedCallError: string | null = null;
  const noteShape = (phrase: string): void => { if (shapeError === null) shapeError = phrase; };
  const noteChoice = (phrase: string): void => { if (choiceError === null) choiceError = phrase; };
  // Events and lines split CRLF-aware (2026-12-03,
  // hourly run 05:04 EST): some providers and gateways
  // terminate SSE lines with CRLF, and the codebase's
  // other SSE reader (connectors.ts) already splits on
  // /\r?\n\r?\n/. The LF-only split used to collapse a
  // multi-event CRLF body into ONE unterminated
  // segment whose data lines concatenated into a single
  // unparseable blob - and the parse failure was not
  // even recorded, because the segment counted as the
  // incomplete tail - so a CRLF content stream folded
  // to a false empty, a CRLF tool-call stream lost
  // every call, and a killed CRLF stream salvaged
  // nothing, all with every defect field null. CRLF is
  // legitimate framing, not a defect: a well-formed
  // CRLF stream now folds exactly like its LF twin,
  // and a defect inside CRLF framing records and
  // throws like its LF twin too.
  const segments = raw.split(/\r?\n\r?\n/);
  for (let seg = 0; seg < segments.length; seg++) {
    const event = segments[seg];
    // Only a blank-line terminated segment is a complete
    // event the provider finished sending. The final
    // segment is unterminated: it may be a killed
    // stream's incomplete tail, and the standing rule
    // (incomplete trailing events are ignored, so
    // salvage can yield what already arrived) covers it.
    const terminated = seg < segments.length - 1;
    const dataLine = event.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trim()).join("");
    if (!dataLine || dataLine === "[DONE]") continue;
    let json: unknown;
    // A complete event that does not parse, or parses
    // to a non-object, is a payload defect, recorded by
    // kind (2026-12-03, hourly run 03:04 EST): the bare
    // catch used to skip such events silently, so a
    // garbled-only stream folded to a false empty, a
    // garbled event after content let truncated text
    // resolve as the complete answer, and a garbled
    // event before a tool call let that call execute
    // from a stream the fold could not fully read. The
    // record is the change: the fold's output for such
    // a stream is never used (the SSE branch throws on
    // parseError, and salvage refuses remains carrying
    // one). The parse error's own message never enters
    // the record - it echoes body fragments, against
    // this module's never-echo-bodies discipline.
    try { json = JSON.parse(dataLine); } catch { if (terminated && parseError === null) parseError = "a stream event that was not valid JSON"; continue; }
    if (json === null || typeof json !== "object" || Array.isArray(json)) { if (terminated && parseError === null) parseError = "a stream event that was " + (json === null ? "null" : shapeKind(json)); continue; }
    if (streamError === null) streamError = streamErrorToken(json);
    const parsed = parseTokenUsage(json);
    if (parsed) usage = parsed;
    // A PRESENT container of the wrong type is a
    // payload-shape defect, recorded by kind (2026-12-03,
    // hourly run 04:04 EST): the fold graded the delta's
    // FIELDS (01:04 / 02:04) and its own parse step
    // (03:04) but read the CONTAINER - choices, the
    // choice entry, the delta/message it carries -
    // behind optional chaining, so a misshapen container
    // was skipped with the same continue a choiceless
    // usage event legitimately takes: a delta sent as a
    // string folded to a false empty, a misshapen delta
    // after content let truncated text resolve as the
    // complete answer, and one before a tool call let
    // that call execute from a stream the fold could not
    // fully read. The record is the change: the fold's
    // output for such a stream is never used (the SSE
    // branch throws on choiceError, and salvage refuses
    // remains carrying one). The legitimate containers
    // stay legitimate: no choices key, an empty choices
    // array (the usage-only final event), a null delta
    // beside a real message, and a choice carrying
    // neither delta nor message all fold exactly as
    // before - absence is how events omit a container,
    // exactly as null fields omit a fragment.
    const choicesRaw = (json as { choices?: unknown }).choices;
    if (choicesRaw !== undefined && choicesRaw !== null && !Array.isArray(choicesRaw)) noteChoice("a choices field that was " + shapeKind(choicesRaw));
    const choiceRaw = Array.isArray(choicesRaw) ? choicesRaw[0] : undefined;
    if (choiceRaw !== undefined && (choiceRaw === null || typeof choiceRaw !== "object" || Array.isArray(choiceRaw))) noteChoice("a choice entry that was " + (choiceRaw === null ? "null" : shapeKind(choiceRaw)));
    const choice = choiceRaw && typeof choiceRaw === "object" && !Array.isArray(choiceRaw) ? choiceRaw as { delta?: unknown; message?: unknown } : undefined;
    const deltaField = choice && choice.delta !== undefined && choice.delta !== null ? "delta" : "message";
    const deltaRaw = choice?.delta ?? choice?.message;
    if (deltaRaw !== undefined && deltaRaw !== null && (typeof deltaRaw !== "object" || Array.isArray(deltaRaw))) noteChoice("a " + deltaField + " field that was " + shapeKind(deltaRaw));
    const delta = deltaRaw && typeof deltaRaw === "object" && !Array.isArray(deltaRaw) ? deltaRaw as Record<string, unknown> : undefined;
    if (!delta) continue;
    // A PRESENT field of the wrong type is a payload-shape
    // defect, recorded by kind (2026-12-03, hourly run
    // 02:04 EST): the typeof guards below used to skip such
    // fields silently, so a non-string content folded to a
    // false empty, a non-array tool_calls vanished, a null
    // entry was skipped unreported, and an arguments field
    // sent as an object lost every fragment and the call
    // closed on the "{}" default - returning for execution
    // with arguments the model never sent. The record is
    // the change: the fold's output for such a stream is
    // never used (the SSE branch throws on shapeError, and
    // salvage refuses remains carrying one). Null and
    // absent fields stay legitimate: they are how deltas
    // omit a fragment, exactly as the non-streamed guards
    // treat a null content.
    if (delta.content !== undefined && delta.content !== null && typeof delta.content !== "string") noteShape("a content field that was " + shapeKind(delta.content));
    if (typeof delta.content === "string") content += delta.content;
    const toolCalls = delta.tool_calls;
    if (toolCalls !== undefined && toolCalls !== null && !Array.isArray(toolCalls)) noteShape("a tool_calls field that was not an array");
    if (!Array.isArray(toolCalls)) continue;
    for (const call of toolCalls) {
      if (!call || typeof call !== "object" || Array.isArray(call)) { noteShape("a tool call entry that was not an object"); continue; }
      const row = call as { index?: unknown; id?: unknown; function?: unknown };
      // A present index is the join key, and it is validated
      // before it touches the array (2026-12-03, hourly run
      // 01:04 EST): unvalidated, a negative or fractional
      // index became an array property the closing filter
      // never sees (the call silently dropped), a string
      // index fell through to the append fallback on EVERY
      // delta (one call's fragments split into separate
      // calls), and a huge index made the array that long
      // (the filter walked a sparse 200M array for 7.5s in
      // the pre-build proof, from a body of a few hundred
      // bytes). The first defect is recorded by kind and
      // the entry skipped; an absent index keeps the
      // append fallback, which single-call streams that
      // omit the index legitimately ride.
      if (row.index !== undefined) {
        const defect = toolCallIndexDefect(row.index);
        if (defect) { if (indexError === null) indexError = defect; continue; }
      }
      const index = typeof row.index === "number" ? row.index : calls.length;
      if (!calls[index]) calls[index] = { id: "", name: "", arguments: "" };
      if (row.id !== undefined && row.id !== null && typeof row.id !== "string") noteShape("a tool call id that was not a string");
      if (typeof row.id === "string") calls[index].id = row.id;
      const fn = row.function;
      if (fn !== undefined && fn !== null && (typeof fn !== "object" || Array.isArray(fn))) noteShape("a tool call function that was not an object");
      const fnRow = fn && typeof fn === "object" && !Array.isArray(fn) ? fn as { name?: unknown; arguments?: unknown } : undefined;
      if (fnRow) {
        if (fnRow.name !== undefined && fnRow.name !== null && typeof fnRow.name !== "string") noteShape("a tool call name that was not a string");
        if (typeof fnRow.name === "string") calls[index].name += fnRow.name;
        if (fnRow.arguments !== undefined && fnRow.arguments !== null && typeof fnRow.arguments !== "string") noteShape("a tool call arguments field that was not a string");
        if (typeof fnRow.arguments === "string") calls[index].arguments += fnRow.arguments;
      }
    }
  }
  // The closing filter's discards are graded before it
  // runs (2026-12-03, hourly run 06:04 EST): a slot that
  // accumulated argument fragments but neither an id nor
  // a name is a call the model sent and the fold cannot
  // return - it has no identity to execute under - and
  // the filter used to drop it silently, so an
  // arguments-only stream folded to a false empty and an
  // arguments-only call beside a valid one vanished while
  // its sibling executed. The record is the change: the
  // fold's output for such a stream is never used (the
  // SSE branch throws on droppedCallError, and salvage
  // refuses remains carrying one). A slot carrying
  // nothing at all drops silently, as before - an empty
  // delta's phantom slot loses nothing by vanishing.
  for (const call of calls) {
    if (call && !call.id && !call.name && call.arguments) { droppedCallError = "a tool call that carried arguments but no name or id"; break; }
  }
  return {
    content,
    toolCalls: calls.filter(call => call && (call.id || call.name)).map(call => ({
      id: call.id || "call",
      type: "function" as const,
      function: { name: call.name, arguments: call.arguments || "{}" },
    })),
    usage,
    streamError,
    indexError,
    shapeError,
    parseError,
    choiceError,
    droppedCallError,
  };
}

function payloadFromSse(assembled: AssembledSse): unknown {
  return {
    choices: [{
      message: {
        role: "assistant",
        content: assembled.content || null,
        ...(assembled.toolCalls.length ? { tool_calls: assembled.toolCalls } : {}),
      },
    }],
    ...(assembled.usage ? { usage: { prompt_tokens: assembled.usage.promptTokens, completion_tokens: assembled.usage.completionTokens, total_tokens: assembled.usage.totalTokens } } : {}),
  };
}

/** Opt-in OpenAI-compatible chat completions transport. No tools or automatic calls. */
export class OpenAICompatibleProvider implements ModelProvider {
  readonly id = "openai-compatible";
  // Token spend accounting (P11): when set, every response that carries a
  // provider usage object is reported here. Best-effort - a failing sink
  // never breaks a model call.
  onUsage?: (usage: TokenUsage, model: string) => void;
  // Set by a chat turn that persists partial output as it arrives.
  // When set, connector completions request a stream and report the
  // visible text so far. JSON responses (tests, non-streaming hosts)
  // still parse, and report once.
  //
  // Reasoning channel separation (Dip, live, twice on 2026-11-14):
  // this callback is the ANSWER channel, and it only ever carries
  // the text of a completion that ended the turn (no tool calls),
  // reported once, at that completion's end, markup-stripped. It is
  // never called while a healthy stream is still arriving and never
  // for a tool-call completion: mid-stream, nobody can know whether
  // the text so far is the answer or the reasoning in front of a
  // tool call - and the mid-stream snapshot is exactly how raw
  // reasoning reached the owner's screen, rendered as a bubble
  // while the turn worked underneath it. The one exception is
  // stream DEATH (salvageKilledStream): what already arrived is
  // reported once, at the death, routed by the disposition known
  // at that moment, so a killed answer stays resumable instead of
  // vanishing - the turn layer's strip and reply guard still judge
  // it before it persists.
  onPartial?: (accumulated: string) => void;
  // The narration channel, the answer channel's counterpart: when a
  // completion carries tool calls AND text, that text is
  // turn-internal narration (the model's process talk in front of
  // its calls), and it is reported here instead of onPartial. The
  // turn layer ledgers its size and drops it; it must never be
  // persisted as message content or rendered on any surface.
  onNarration?: (text: string) => void;
  // Provider overload resilience (provider-retry.ts): when a
  // chat turn sets this sink, every transient retry scheduled
  // by completeConnectorTurn is reported here as it is
  // scheduled, so the turn layer can ledger the hiccup (the
  // recovery is the turn's own success line). Best-effort - a
  // failing sink never breaks a model call.
  onProviderRetry?: (info: { status: number; retry: number; limit: number; delayMs: number }) => void;
  // Malformed completions (Dip live defect, 2026-11-15): when a
  // completion's tool calls fail validation and a turn path
  // (completeConnectorTurn, or completeToolTurn since the
  // 2026-12-02 validator class) schedules a fresh attempt, the
  // rejection is reported here - which check failed and the
  // sizes, never the content - so the turn layer can ledger the
  // class. Best-effort, like every sink on this class. The plain
  // complete() path reports its payload-shape rejections here
  // too since the 2026-12-02 19:04 run (MalformedCompletionError).
  onMalformedCompletion?: (info: { detail: string; attempt: number; limit: number }) => void;
  // Turn control (turn-control.ts): a turn that must be stoppable
  // from outside - the interactive deadline, or the owner's Reset -
  // sets this signal, and every request below links its own abort
  // controller to it, so stopping the turn aborts the in-flight
  // request immediately instead of at the next round boundary.
  // The per-request timeout still applies on top.
  abortSignal?: AbortSignal;
  private linkAbort(controller: AbortController): () => void {
    const sig = this.abortSignal;
    if (!sig) return () => {};
    if (sig.aborted) { controller.abort(); return () => {}; }
    const onAbort = () => controller.abort();
    sig.addEventListener("abort", onAbort, { once: true });
    return () => sig.removeEventListener("abort", onAbort);
  }
  private reportUsage(payload: unknown, model: string): void {
    try {
      const usage = parseTokenUsage(payload);
      if (usage) this.onUsage?.(usage, model);
    } catch { /* accounting never breaks a turn */ }
  }
  private reportProviderRetry(status: number, retry: number, delayMs: number): void {
    try { this.onProviderRetry?.({ status, retry, limit: TRANSIENT_RETRY_LIMIT, delayMs }); } catch { /* accounting never breaks a turn */ }
  }
  private reportMalformedCompletion(detail: string, attempt: number): void {
    try { this.onMalformedCompletion?.({ detail, attempt, limit: MALFORMED_COMPLETION_ATTEMPTS }); } catch { /* accounting never breaks a turn */ }
  }
  // The transient-retry backoff, riding the turn's abort
  // signal: resolves true when the wait elapsed, false when
  // the signal aborted first - a Reset or the turn deadline
  // cancels a pending retry immediately instead of letting
  // it fire into a turn that is already closing.
  private async waitForRetry(delayMs: number): Promise<boolean> {
    const sig = this.abortSignal;
    if (!sig) { await new Promise<void>(resolvePromise => setTimeout(resolvePromise, delayMs)); return true; }
    if (sig.aborted) return false;
    return new Promise<boolean>((resolvePromise) => {
      const onAbort = () => { clearTimeout(timer); resolvePromise(false); };
      const timer = setTimeout(() => { sig.removeEventListener("abort", onAbort); resolvePromise(true); }, delayMs);
      sig.addEventListener("abort", onAbort, { once: true });
    });
  }
  private readonly endpoint: string;
  constructor(endpoint: string, private readonly apiKey: string, private readonly timeoutMs = 30_000) {
    const url = new URL(endpoint);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if ((url.protocol !== "https:" && !(loopback && url.protocol === "http:")) ||
        url.username || url.password || url.hash || url.search ||
        !url.pathname.endsWith("/chat/completions"))
      throw new Error("Model endpoint must be HTTPS (HTTP allowed on loopback), without credentials, query or fragment, ending in /chat/completions");
    if (url.hostname === "0.0.0.0") throw new Error("Wildcard model endpoint forbidden");
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120_000)
      throw new Error("Invalid model timeout");
    this.endpoint = url.toString();
  }
  async completeToolTurn(model: string, messages: ToolMessage[], toolsEnabled: boolean, workspaceEnabled = false): Promise<ToolTurn> {
    // Same empty-completion retry as the connector path: an
    // empty or reasoning-only reply executes nothing, so one
    // fresh attempt is safe before the failure surfaces.
    // Transient provider failures ride the connector path's
    // schedule too (2026-12-02, hourly run 16:04 EST): this
    // path used to throw on the first 429 / 5xx while the
    // chat loops retried in place, so a seconds-long
    // overload window (the 2026-11-15 MiniMax 529 class,
    // whose provider-retry module names "Model tool request
    // failed" as one of its three shapes) killed a team
    // run or a memory-tool turn instantly. Nothing has
    // executed for a failed request, so every retry is
    // safe; the backoff rides the turn's abort signal
    // exactly as the connector path's does, and each
    // scheduled retry is reported through onProviderRetry.
    // A non-transient status surfaces immediately, and the
    // empty-completion contract above is unchanged.
    // Malformed completions ride the connector path's
    // malformed class too (2026-12-02, hourly run 18:04
    // EST): validateToolTurn's rejections used to be plain
    // Errors, so this path's malformed class could not see
    // them - an unsupported tool name, a fourth call, a
    // duplicate id killed a team run or a memory-tool turn
    // on the first attempt while the connector path
    // redrew. They are now MalformedToolTurnError with a
    // detail naming the check and the sizes, reported
    // through onMalformedCompletion and retried on the
    // MALFORMED_COMPLETION_ATTEMPTS budget on their own
    // counter; nothing has executed for a malformed
    // completion, so every fresh attempt is safe. The
    // validator's own "Empty model response" joins the
    // empty class below beside the two standing messages:
    // it IS an empty completion (the connector path keys
    // its empty class on that exact message), and it used
    // to bypass the empty retry for the same plain-Error
    // reason.
    // The unterminated-reasoning rejection joins the empty
    // class too (2026-12-02, hourly run 20:04 EST):
    // toolTurnOnce throws "Model returned unterminated
    // reasoning content" plain when a completion is all
    // reasoning with its closing tag missing, and this
    // path classified it nowhere, so it died on the first
    // attempt while the plain complete() path keys its
    // empty class on that exact message and the connector
    // path maps the same condition to "Unsafe model
    // output" inside its empty class. It IS a
    // reasoning-only completion - nothing visible, nothing
    // executed - so it takes this path's standing empty
    // budget (one fresh attempt), not the malformed class:
    // the payload shape was valid, only the reasoning
    // never closed.
    // The unparseable-body rejection joins the malformed
    // class too (2026-12-02, hourly run 21:04 EST):
    // toolTurnOnce threw "Invalid model tool JSON response"
    // plain on a body that is not JSON, so this path
    // classified it nowhere and it died on the first
    // attempt - a payload-shape failure of exactly the
    // class the plain path typed as MalformedCompletionError
    // at 19:04 and the validator's rejections joined here
    // at 18:04. It is now MalformedToolTurnError with a
    // detail carrying the body size only (never any body
    // content), so it rides the malformed budget and the
    // report above with the historical message unchanged.
    // Nothing has executed for such a completion, so
    // every fresh attempt is safe. With this landing the
    // provider-resilience enumeration closes by throw
    // sites on this path: every rejection toolTurnOnce
    // and validateToolTurn can throw is in a class.
    let lastError: unknown;
    let emptyRetried = false;
    let transientRetries = 0;
    let malformedAttempts = 0;
    for (;;) {
      try { return await this.toolTurnOnce(model, messages, toolsEnabled, workspaceEnabled); }
      catch (e) {
        if (e instanceof MalformedToolTurnError) {
          lastError = e;
          malformedAttempts++;
          this.reportMalformedCompletion(e.detail, malformedAttempts);
          if (malformedAttempts < MALFORMED_COMPLETION_ATTEMPTS) continue;
          throw lastError;
        }
        if (e instanceof Error && (e.message === "Empty model tool response" || e.message === "Model returned no safe visible content" || e.message === "Empty model response" || e.message === "Model returned unterminated reasoning content")) {
          lastError = e;
          if (!emptyRetried) { emptyRetried = true; continue; }
          throw lastError;
        }
        const status = providerHttpStatus(e);
        if (status !== null && isTransientHttpStatus(status) && transientRetries < TRANSIENT_RETRY_LIMIT) {
          transientRetries++;
          const delayMs = TRANSIENT_RETRY_DELAYS_MS[Math.min(transientRetries - 1, TRANSIENT_RETRY_DELAYS_MS.length - 1)];
          this.reportProviderRetry(status, transientRetries, delayMs);
          if (!await this.waitForRetry(delayMs)) throw e;
          continue;
        }
        throw e;
      }
    }
  }
  private async toolTurnOnce(model: string, messages: ToolMessage[], toolsEnabled: boolean, workspaceEnabled = false): Promise<ToolTurn> {
    if (!model.trim() || messages.length < 1 || messages.length > 100)
      throw new Error("Invalid model tool request");
    if (!this.apiKey.trim() && !new URL(this.endpoint).hostname.match(/^(localhost|127\\.0\\.0\\.1|\\[::1\\])$/))
      throw new Error("Remote model requires an API key");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const unlinkAbort = this.linkAbort(controller);
    try {
      const response = await fetch(this.endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(this.apiKey ? { Authorization: "Bearer " + this.apiKey } : {}) },
        body: JSON.stringify({
          model, messages, stream: false,
          ...(toolsEnabled ? { tools: workspaceEnabled ? [MEMORY_SEARCH_TOOL,...WORKSPACE_TOOLS] : [MEMORY_SEARCH_TOOL], tool_choice: "auto" } : { tool_choice: "none" })
        }),
        signal: controller.signal,
        redirect: "error"
      });
      if (!response.ok) throw new Error("Model tool request failed (HTTP " + response.status + ")");
      const reader = response.body?.getReader();
      if (!reader) throw new Error("Empty model tool response");
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 1_000_000) { await reader.cancel(); throw new Error("Model tool response too large"); }
        chunks.push(value);
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
      let payload: unknown;
      try { payload = JSON.parse(new TextDecoder().decode(bytes)); }
      catch { throw new MalformedToolTurnError("Invalid model tool JSON response", "the response body was not valid JSON (" + size + " bytes)"); }
      const obj = payload as { choices?: Array<{ message?: unknown }> };
      this.reportUsage(payload, model);
      const turn = validateToolTurn(obj?.choices?.[0]?.message, workspaceEnabled);
      if (typeof turn.content === "string") {
        if (/<think>/i.test(turn.content) && !/<\/think>/i.test(turn.content))
          throw new Error("Model returned unterminated reasoning content");
        const visible = stripModelMarkup(turn.content);
        if (!visible && !turn.tool_calls?.length) throw new Error("Model returned no safe visible content");
        turn.content = visible || null;
      }
      return turn;
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw new Error("Model tool request timed out");
      if (error instanceof TypeError) throw networkError("Model tool network request failed", error);
      throw error;
    } finally { clearTimeout(timer); unlinkAbort(); }
  }
  // Stream-death salvage (the resume contract, pre-dating the
  // channel separation): when a streamed completion's transport
  // dies mid-flight - socket hang up, provider cut - the text that
  // already arrived is the turn's partial, and the next turn
  // resumes from it instead of losing the answer's first half.
  // Routing follows the same disposition rule as a completed
  // completion, judged on what the death left behind: tool calls
  // already assembled make the text narration (narration channel,
  // counted and dropped); no calls yet make it answer-so-far,
  // reported on the answer channel, where the turn layer applies
  // its markup strip and the reply guard before anything persists.
  // Only SSE bodies salvage - a JSON body cut mid-flight is
  // unparseable and contributes nothing. Best-effort throughout:
  // salvage never masks the error that killed the stream.
  private salvageKilledStream(chunks:Uint8Array[]):void{
    if(!this.onPartial&&!this.onNarration)return;
    try{
      const raw=Buffer.concat(chunks).toString("utf8");
      if(!raw.trim()||raw.trimStart().startsWith("{"))return;
      const assembled=assembleSse(raw);
      // Salvage answers a stream that died with no verdict
      // from the provider. Remains carrying an error event
      // carry the provider's failure verdict, so their text
      // is not a turn partial and salvages nothing.
      if(assembled.streamError)return;
      // Remains carrying an index defect are likewise
      // unusable: salvage routes on toolCalls.length, and
      // a misjoined fold makes that count unreliable, so
      // narration could be misrouted as an answer.
      if(assembled.indexError)return;
      // Remains carrying a shape defect are likewise
      // unusable: the fold swallowed a present field, so
      // the content and calls it produced are missing
      // pieces - a partial built from them could present
      // a truncated answer as the turn's text.
      if(assembled.shapeError)return;
      // Remains carrying a parse defect are likewise
      // unusable: the fold could not read one complete
      // event at all, so the content and calls it
      // produced are missing whatever that event
      // carried - a partial built from them could
      // present a truncated answer as the turn's text.
      if(assembled.parseError)return;
      // Remains carrying a container defect are likewise
      // unusable: the fold skipped a misshapen choices /
      // choice / delta container, so the content and
      // calls it produced are missing whatever that
      // event carried.
      if(assembled.choiceError)return;
      // Remains carrying a dropped call are likewise
      // unusable: the fold lost a call that carried
      // arguments, so the toolCalls.length salvage routes
      // on is unreliable - text that was narration in
      // front of the lost call could be misrouted as an
      // answer.
      if(assembled.droppedCallError)return;
      const visible=stripModelMarkup(assembled.content);
      if(!visible)return;
      if(assembled.toolCalls.length){try{this.onNarration?.(visible);}catch{/* the narration sink never breaks a turn */}}
      else{try{this.onPartial?.(visible);}catch{/* persistence never breaks the read */}}
    }catch{/* salvage never masks the real error */}
  }
  /** Bounded dashboard connector tool turn. Only host-supplied tool definitions are advertised. */
  async completeConnectorTurn(model:string,messages:Array<Record<string,unknown>>,tools:Array<Record<string,unknown>>):Promise<{content:string|null;calls:Array<{id:string;name:string;args:Record<string,unknown>}>}>{
    // An empty completion (no content, no tool calls) is a known
    // provider hiccup - most often a reasoning model spending its
    // whole reply out of sight. No tool has executed for this
    // call, so one fresh attempt is safe; a second empty is a
    // real failure and surfaces as before (owner defect
    // 2026-11-10: a bare "Empty model response" killed the turn).
    // Leaks and empties arrive in streaks (2026-11-10: one retry was
    // not enough and the raw error reached the owner), so the fresh
    // attempt budget is three total. Nothing has executed for any of
    // these calls, so every retry is safe.
    // Malformed completions (Dip live defect, 2026-11-15: two
    // turns died on "Invalid tool call" with no retry and no word
    // to the owner) ride the fresh-attempt class too, on their
    // own counter: nothing executed, the model redraws.
    // The payload shapes above those checks join the same class
    // (2026-12-02, hourly run 22:04 EST): an unparseable body
    // (which threw a raw, body-echoing SyntaxError) and a body
    // carrying no message (plain, and for a JSON null body
    // misnamed a network error) are now MalformedToolCallError
    // rejections in connectorTurnOnce, reported and redrawn on
    // the same budget - see the seam there.
    // A streamed body carrying a provider error event joins it
    // too (2026-12-03, hourly run 00:04 EST): the SSE fold used
    // to skip the event, so a failed stream's text or tool
    // calls were used as if the completion had succeeded -
    // see the seam at the fold.
    // A streamed delta field of the wrong type joins it too
    // (2026-12-03, hourly run 02:04 EST): the fold's typeof
    // guards used to skip such fields silently, up to a call
    // returning for execution on "{}" arguments the model
    // never sent - see the seam at the fold.
    // A streamed event whose container is the wrong type
    // joins it too (2026-12-03, hourly run 04:04 EST): the
    // fold read choices / the choice / its delta behind
    // optional chaining and skipped a misshapen container
    // silently, so truncated text resolved as the answer
    // and a call after one executed - see the seam at the
    // fold.
    // A streamed call carrying arguments but no name or
    // id joins it too (2026-12-03, hourly run 06:04 EST):
    // the fold's closing filter used to discard such a
    // call silently, so an arguments-only stream surfaced
    // as a false empty and one beside a valid call
    // vanished while its sibling executed - see the seam
    // at the fold.
    // Transient provider failures (provider-retry.ts, Dip live
    // defect 2026-11-15: a MiniMax 529 ate the owner's turn on the
    // spot) ride a SEPARATE bounded budget: an HTTP 429 or 5xx is
    // the provider blinking, so the same call retries in place on
    // the backoff schedule - 3.5s of added wait at most, far inside
    // the interactive deadline. A non-transient status surfaces
    // immediately, exactly as before. The backoff rides the turn's
    // abort signal: when it fires mid-wait (Reset, deadline), the
    // original error surfaces instead, so the turn layer's control
    // checks close the turn as they always have.
    let lastError: unknown;
    let emptyAttempts = 0;
    let transientRetries = 0;
    let malformedAttempts = 0;
    for (;;) {
      try { return await this.connectorTurnOnce(model, messages, tools); }
      catch (e) {
        if (e instanceof Error && (e.message === "Empty model response" || e.message === "Unsafe model output")) {
          lastError = e;
          emptyAttempts++;
          if (emptyAttempts < 3) continue;
          throw lastError;
        }
        // A malformed completion (Dip live defect, 2026-11-15):
        // the provider answered, but its tool calls failed
        // validation - a call shaped wrong, arguments that are
        // not a JSON object. Nothing has executed for it, so it
        // belongs to the same fresh-attempt class as an empty:
        // the model usually self-corrects on a second draw. The
        // rejection is reported through onMalformedCompletion
        // with its check and sizes, so the class is countable
        // even when the retry saves the turn.
        if (e instanceof MalformedToolCallError) {
          lastError = e;
          malformedAttempts++;
          this.reportMalformedCompletion(e.detail, malformedAttempts);
          if (malformedAttempts < MALFORMED_COMPLETION_ATTEMPTS) continue;
          throw lastError;
        }
        const status = providerHttpStatus(e);
        if (status !== null && isTransientHttpStatus(status) && transientRetries < TRANSIENT_RETRY_LIMIT) {
          transientRetries++;
          const delayMs = TRANSIENT_RETRY_DELAYS_MS[Math.min(transientRetries - 1, TRANSIENT_RETRY_DELAYS_MS.length - 1)];
          this.reportProviderRetry(status, transientRetries, delayMs);
          if (!await this.waitForRetry(delayMs)) throw e;
          continue;
        }
        throw e;
      }
    }
  }
  private async connectorTurnOnce(model:string,messages:Array<Record<string,unknown>>,tools:Array<Record<string,unknown>>):Promise<{content:string|null;calls:Array<{id:string;name:string;args:Record<string,unknown>}>}>{
    if(!model.trim()||messages.length<1||messages.length>50||tools.length>20)throw Error("Invalid connector model request");
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),this.timeoutMs);
    const unlinkAbort=this.linkAbort(controller);
    try{
      const stream=!!this.onPartial;
      // Streamed turns must ASK for usage: providers only emit a usage
      // event in SSE when include_usage is set. Without it every chat
      // turn (all of them stream since partial persistence landed)
      // metered nothing and the spend surfaces read zero (smoke F2,
      // 2026-11-10).
      const response=await fetch(this.endpoint,{method:"POST",redirect:"error",signal:controller.signal,
        headers:{"Content-Type":"application/json",...(this.apiKey?{Authorization:"Bearer "+this.apiKey}:{})},
        body:JSON.stringify({model,messages,...(tools.length?{tools,tool_choice:"auto"}:{tool_choice:"none"}),stream,...(stream?{stream_options:{include_usage:true}}:{})})});
      if(!response.ok)throw Error("Model connector request failed (HTTP "+response.status+")");
      const reader=response.body?.getReader();if(!reader)throw Error("Empty model response");
      const chunks:Uint8Array[]=[];let length=0;
      // No reporting while a healthy stream is still arriving (see
      // onPartial): the stream is buffered whole, and channel
      // routing happens once the completion's disposition - answer
      // or narration - is known at its end. A read that FAILS is
      // the stream's death, not its middle: the remains are
      // salvaged once (salvageKilledStream) and the error rethrows
      // exactly as before. A deliberate stop salvages nothing -
      // when the turn control's signal has aborted (the owner's
      // Reset, the turn deadline), that turn has its own closing
      // behavior and a salvaged partial would fight it.
      try{for(;;){
        const step=await reader.read().catch((readError:unknown)=>{if(!this.abortSignal?.aborted)this.salvageKilledStream(chunks);throw readError;});
        if(step.done)break;length+=step.value.byteLength;if(length>1000000)throw Error("Model response too large");chunks.push(step.value);
      }}finally{reader.releaseLock();}
      const rawText=Buffer.concat(chunks).toString("utf8");
      // The two payload shapes above the tool-call checks join
      // this path's malformed class too (2026-12-02, hourly run
      // 22:04 EST): the bare JSON.parse threw a raw SyntaxError
      // whose message echoes a fragment of the response body
      // (against this module's never-echo-bodies discipline),
      // a body with no message threw plain "Invalid model
      // response", and a JSON null body died as a TypeError
      // the catch below misnamed a network error - all after
      // exactly 1 request, none reported, while both sibling
      // paths typed the same class (plain at 19:04, tool at
      // 21:04) and this function's own tool-call rejections
      // a few lines below already ride MalformedToolCallError.
      // Both are now that typed class: the parse rejection's
      // detail carries the body size only (never any content),
      // the no-message rejection's detail names what was
      // missing, and the payload read rides optional chaining
      // off the payload itself so a null body reaches the
      // rejection instead of the TypeError conversion. The
      // messages stay: "Invalid model JSON response" is the
      // plain path's (already on the dashboard's known list),
      // "Invalid model response" is byte-identical.
      let parsed:unknown;
      if(stream&&!rawText.trimStart().startsWith("{")){
        const assembled=assembleSse(rawText);
        // A stream carrying a provider error event is a
        // failed completion, whatever arrived before the
        // event (2026-12-03, hourly run 00:04 EST): the
        // fold used to skip the event as choiceless, so an
        // error-only stream rode the empty class and
        // surfaced as a false "Empty model response",
        // content before the event resolved as the turn's
        // complete answer, and tool calls before the event
        // returned for execution - calls from a stream the
        // provider itself declared failed. The rejection is
        // the malformed class (nothing has executed, the
        // redraw is safe, the class is reported and
        // countable), and its detail names only the
        // event's validated type/code token, never its
        // message text.
        if(assembled.streamError)throw new MalformedToolCallError("Invalid model stream response","the stream carried a provider error event (type "+assembled.streamError+")");
        // A tool-call delta whose present index was not a
        // usable join key is a failed completion too
        // (2026-12-03, hourly run 01:04 EST): unvalidated,
        // the fold silently dropped the call (negative or
        // fractional index), split it into fragments
        // (string index), or stalled on it (huge index).
        // The rejection is the malformed class, on the
        // same counter discipline as the error event
        // above, and its detail names only what the index
        // WAS - so no fragment of a misjoined call ever
        // executes and the redraw is safe.
        if(assembled.indexError)throw new MalformedToolCallError("Invalid model stream response","the stream carried a tool call delta with "+assembled.indexError);
        // A delta field that was present but wrong-typed
        // is a failed completion too (2026-12-03, hourly
        // run 02:04 EST): the fold used to skip such
        // fields silently, so a non-string content read
        // as a false empty, a null call entry vanished
        // unreported, and an object arguments field lost
        // every fragment and the call closed on "{}" -
        // returning for execution with arguments the
        // model never sent. The rejection is the
        // malformed class, on the same counter
        // discipline as the two defects above, and its
        // detail names only what the field WAS.
        if(assembled.shapeError)throw new MalformedToolCallError("Invalid model stream response","the stream carried "+assembled.shapeError);
        // A complete stream event that was not valid
        // JSON, or not an object at all, is a failed
        // completion too (2026-12-03, hourly run
        // 03:04 EST): the fold's parse step used to
        // skip such events silently, so a garbled-only
        // stream rode the empty class and surfaced as
        // a false "Empty model response", a garbled
        // event after content let truncated text
        // resolve as the turn's complete answer, and a
        // garbled event before a tool call let that
        // call execute from a stream the fold could
        // not fully read. The rejection is the
        // malformed class, on the same counter
        // discipline as the defects above, and its
        // detail names only what the event WAS - never
        // any of its bytes.
        if(assembled.parseError)throw new MalformedToolCallError("Invalid model stream response","the stream carried "+assembled.parseError);
        // A stream event whose container was present but
        // wrong-typed is a failed completion too
        // (2026-12-03, hourly run 04:04 EST): the fold
        // read choices, the choice entry, and its delta
        // behind optional chaining, so a misshapen
        // container was skipped exactly like a choiceless
        // usage event - a delta sent as a string rode the
        // empty class and surfaced as a false "Empty
        // model response", a misshapen delta after
        // content let truncated text resolve as the
        // turn's complete answer, and one before a tool
        // call let that call execute from a stream the
        // fold could not fully read. The rejection is the
        // malformed class, on the same counter discipline
        // as the defects above, and its detail names only
        // what the container WAS.
        if(assembled.choiceError)throw new MalformedToolCallError("Invalid model stream response","the stream carried "+assembled.choiceError);
        // A stream carrying a call with arguments but no
        // name or id is a failed completion too
        // (2026-12-03, hourly run 06:04 EST): the fold's
        // closing filter used to discard such a call
        // silently, so an arguments-only stream rode the
        // empty class and surfaced as a false "Empty model
        // response", and an arguments-only call beside a
        // valid one vanished while its sibling executed -
        // while an id-only call, which passes the filter,
        // was graded malformed by the validator below all
        // along. The rejection is the malformed class, on
        // the same counter discipline as the defects
        // above, and its detail names only the shape -
        // never any argument fragment.
        if(assembled.droppedCallError)throw new MalformedToolCallError("Invalid model stream response","the stream carried "+assembled.droppedCallError);
        parsed=payloadFromSse(assembled);
      }
      else{try{parsed=JSON.parse(rawText);}catch{throw new MalformedToolCallError("Invalid model JSON response","the response body was not valid JSON ("+Buffer.byteLength(rawText)+" bytes)");}}
      const data=parsed as {choices?:Array<{message?:{content?:unknown;tool_calls?:unknown}}>} | null;
      this.reportUsage(data, model);
      const msg=data?.choices?.[0]?.message;
      if(!msg)throw new MalformedToolCallError("Invalid model response","the response body carried no choices[0].message");
      // The shapes beside the no-message check join the same
      // class (2026-12-02, hourly run 23:04 EST): a message
      // that is present but not an object (a JSON string or
      // array where the message belongs) and a content field
      // that is present, not null, and not a string (a
      // number, an array of content parts, an object) both
      // used to coerce through the typeof read below to a
      // null content, so they rode the EMPTY class with no
      // malformed report and a persistent shape surfaced as
      // "Empty model response" - a false statement (the
      // response was not empty, it was misshapen). Both
      // sibling paths type this class (the plain path's
      // non-string content is MalformedCompletionError; the
      // tool validator's non-object message and non-string
      // content are MalformedToolTurnError). The details
      // name what the field WAS, never any content. The
      // legitimate shapes do not move: content null or
      // absent is the normal tool-call completion and
      // stays readable (with no calls it still lands in
      // the empty class below, as the tool path treats it).
      if(typeof msg!=="object"||Array.isArray(msg))throw new MalformedToolCallError("Invalid model response","the choices[0].message was "+(Array.isArray(msg)?"an array":typeof msg)+", not an object");
      if(msg.content!==null&&msg.content!==undefined&&typeof msg.content!=="string")throw new MalformedToolCallError("Invalid model response content","the response content was "+(Array.isArray(msg.content)?"an array":typeof msg.content)+", not a string");
      const rawContent=typeof msg.content==="string"?msg.content:null;
      // An unterminated think span means the completion is all
      // reasoning with its closing tag missing: stripModelMarkup
      // would keep the prose and call it content. The tool-turn
      // path already refuses this shape; the connector path now
      // refuses it too, into the retry class above - a
      // reasoning-only completion is a provider hiccup to retry,
      // never text to show the owner.
      if(rawContent&&/<think>/i.test(rawContent)&&!/<\/think>/i.test(rawContent))throw Error("Unsafe model output");
      const content=rawContent===null?null:stripModelMarkup(rawContent);
      if(rawContent&&!content&&!(Array.isArray(msg.tool_calls)&&msg.tool_calls.length))throw Error("Unsafe model output");
      const raw=msg.tool_calls;
      if(raw!==undefined&&!Array.isArray(raw))throw new MalformedToolCallError("Invalid tool calls","tool_calls was not an array");
      // The cap is a sanity bound, not a workflow limit: SAM's own
      // guidance tells the model to batch independent calls in one
      // step, and a batch ask ("archive the other chats") legitimately
      // emits more than four. The old cap of 4 killed exactly that
      // turn with a raw error (owner defect 2026-11-10). The loops'
      // call budgets stub whatever overflows, gracefully.
      if(Array.isArray(raw)&&raw.length>12)throw new MalformedToolCallError("Too many tool calls",raw.length+" tool calls in one completion, over the cap of 12");
      const calls:Array<{id:string;name:string;args:Record<string,unknown>}>=[];
      for(const call of (raw??[]) as Array<{id?:unknown;type?:unknown;function?:{name?:unknown;arguments?:unknown}}>){
        // Every rejection names its check and the sizes involved
        // (never the content) on the error's detail, so the class
        // is ledgerable instead of a bare "Invalid tool call".
        // The entry guard comes first (2026-12-02, hourly run
        // 23:04 EST): an entry that is not an object (a null
        // in the array is the shape a provider actually
        // sends) made the id read below throw a TypeError,
        // which this function's catch converts to "Model
        // connector network error" - a payload-shape failure
        // misnamed a transport failure, after exactly 1
        // request with no report. The tool validator guards
        // its entries the same way.
        if(!call||typeof call!=="object"||Array.isArray(call))throw new MalformedToolCallError("Invalid tool call","a tool call was not an object");
        if(typeof call.id!=="string")throw new MalformedToolCallError("Invalid tool call","a tool call id was not a string");
        if(call.id.length>128)throw new MalformedToolCallError("Invalid tool call","a tool call id ran "+call.id.length+" chars, over the cap of 128");
        if(call.type!=="function")throw new MalformedToolCallError("Invalid tool call","a tool call type was not \"function\"");
        if(typeof call.function?.name!=="string")throw new MalformedToolCallError("Invalid tool call","a tool call carried no function name");
        if(typeof call.function.arguments!=="string")throw new MalformedToolCallError("Invalid tool call","tool call "+call.function.name+" arguments were not a string");
        if(call.function.arguments.length>TOOL_CALL_ARGUMENTS_MAX_CHARS)throw new MalformedToolCallError("Invalid tool call","tool call "+call.function.name+" arguments ran "+call.function.arguments.length+" chars, over the cap of "+TOOL_CALL_ARGUMENTS_MAX_CHARS);
        let args:unknown;
        try{args=JSON.parse(call.function.arguments);}catch{throw new MalformedToolCallError("Invalid tool arguments","tool call "+call.function.name+" arguments were not valid JSON");}
        if(!args||typeof args!=="object"||Array.isArray(args))throw new MalformedToolCallError("Invalid tool arguments","tool call "+call.function.name+" arguments were not a JSON object");
        calls.push({id:call.id,name:call.function.name,args:args as Record<string,unknown>});
      }
      if(!content&&!calls.length)throw Error("Empty model response");
      // Channel routing, the structural rule: a completion that
      // carries tool calls is a working round, and any text riding
      // it is turn-internal narration - it goes to the narration
      // channel (ledgered by size upstream, then dropped) and can
      // never reach the partial/message path. Only a completion
      // that ends the turn (no calls) produces reply text, and
      // only its text is reported on the answer channel, once,
      // here at the completion's end.
      if(calls.length&&content){try{this.onNarration?.(content);}catch{/* the narration sink never breaks a turn */}}
      else if(content){try{this.onPartial?.(content);}catch{/* persistence never breaks the read */}}
      return {content:content||null,calls};
    }catch(e){if(e instanceof Error&&e.name==="AbortError")throw Error("Model connector request timed out");if(e instanceof TypeError)throw networkError("Model connector network error", e);throw e;}finally{clearTimeout(timer);unlinkAbort();}
  }
  async complete(request: ConversationRequest): Promise<ConversationResponse> {
    // Transient provider failures ride the connector path's
    // schedule too (2026-12-02, hourly run 17:04 EST): this
    // plain path - the auth probe, the config verify, chat
    // titles, the answer judge, the relay, the goldfish
    // checks, the edit review - used to throw on the first
    // 429 / 5xx while both turn paths retried in place, so a
    // seconds-long overload window (the 2026-11-15 MiniMax
    // 529 class, whose provider-retry module names "Model
    // request failed" as one of its three shapes) failed a
    // probe instantly, where it reads as "provider broken",
    // and killed calls a 500ms wait would have saved. Every
    // caller is a read-only completion: nothing has executed
    // for a failed request, so every retry is safe; the
    // backoff rides the abort signal exactly as the turn
    // paths' does, and each scheduled retry is reported
    // through onProviderRetry. A non-transient status
    // surfaces immediately, and bad content carries no
    // status and never enters this class.
    // Empty and malformed completions ride their classes
    // too (2026-12-02, hourly run 19:04 EST): the 17:04
    // transient half left completeOnce's content failures
    // plain, so an empty or reasoning-only reply, a body
    // that is not JSON, or a content field of the wrong
    // type killed a probe, a title, a judgment, or a
    // check on the first attempt while both turn paths
    // redrew (scratch proof: five shapes, each threw
    // after exactly 1 request, zero malformed reports).
    // The malformed half is the connector path's exactly:
    // MalformedCompletionError rejections are reported
    // through onMalformedCompletion and retried on the
    // MALFORMED_COMPLETION_ATTEMPTS budget on their own
    // counter. The empty half is the tool path's: one
    // fresh attempt, keyed on the plain messages both
    // siblings already treat as empty-class shapes -
    // "Empty model response" (the connector path keys
    // its empty class on it), "Model returned no safe
    // visible content" (the tool path keys its empty
    // class on it), "Model returned unterminated
    // reasoning content" (the connector path's analogue
    // shape, "Unsafe model output", sits in its empty
    // class), and "Invalid model response content" in
    // its remaining plain form, a string that trims
    // empty - the typed form is checked first, so the
    // two never collide. Nothing has executed for any
    // of these completions, so every retry is safe.
    let lastError: unknown;
    let emptyRetried = false;
    let transientRetries = 0;
    let malformedAttempts = 0;
    for (;;) {
      try { return await this.completeOnce(request); }
      catch (e) {
        if (e instanceof MalformedCompletionError) {
          lastError = e;
          malformedAttempts++;
          this.reportMalformedCompletion(e.detail, malformedAttempts);
          if (malformedAttempts < MALFORMED_COMPLETION_ATTEMPTS) continue;
          throw lastError;
        }
        if (e instanceof Error && (e.message === "Empty model response" || e.message === "Invalid model response content" || e.message === "Model returned unterminated reasoning content" || e.message === "Model returned no safe visible content")) {
          lastError = e;
          if (!emptyRetried) { emptyRetried = true; continue; }
          throw lastError;
        }
        const status = providerHttpStatus(e);
        if (status !== null && isTransientHttpStatus(status) && transientRetries < TRANSIENT_RETRY_LIMIT) {
          transientRetries++;
          const delayMs = TRANSIENT_RETRY_DELAYS_MS[Math.min(transientRetries - 1, TRANSIENT_RETRY_DELAYS_MS.length - 1)];
          this.reportProviderRetry(status, transientRetries, delayMs);
          if (!await this.waitForRetry(delayMs)) throw e;
          continue;
        }
        throw e;
      }
    }
  }
  private async completeOnce(request: ConversationRequest): Promise<ConversationResponse> {
    validateConversation(request);
    if (!this.apiKey.trim() && !new URL(this.endpoint).hostname.match(/^(localhost|127\.0\.0\.1|\[::1\])$/))
      throw new Error("Remote model requires an API key");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const unlinkAbort = this.linkAbort(controller);
    try {
      const response = await fetch(this.endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(this.apiKey ? { Authorization: "Bearer " + this.apiKey } : {}) },
        body: JSON.stringify({ model: request.model, messages: request.messages, stream: false }),
        signal: controller.signal,
        redirect: "error"
      });
      if (!response.ok) throw new Error("Model request failed (HTTP " + response.status + ")");
      const length = Number(response.headers.get("content-length") ?? 0);
      if (length > 1_000_000) throw new Error("Model response too large");
      const reader = response.body?.getReader();
      if (!reader) throw new Error("Empty model response");
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 1_000_000) { await reader.cancel(); throw new Error("Model response too large"); }
        chunks.push(value);
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
      let payload: unknown;
      try { payload = JSON.parse(new TextDecoder().decode(bytes)); }
      catch { throw new MalformedCompletionError("Invalid model JSON response", "the response body was not valid JSON (" + size + " bytes)"); }
      const obj = payload as { choices?: Array<{ message?: { role?: string; content?: unknown } }> };
      this.reportUsage(payload, request.model);
      const content = obj?.choices?.[0]?.message?.content;
      // The two causes of the historical line split here
      // (2026-12-02, hourly run 19:04 EST): a content field
      // that is not a string is a payload-shape failure -
      // the malformed class, typed, with the actual type
      // named on the detail - while a string that trims
      // empty is an empty completion and stays the plain
      // Error the empty class in complete() keys on. The
      // message is byte-identical either way, so every
      // caller that reads it (the dashboard's known-message
      // list included) is unchanged.
      if (typeof content !== "string") throw new MalformedCompletionError("Invalid model response content", "the response content was " + (content === null ? "null" : Array.isArray(content) ? "an array" : typeof content) + ", not a string");
      if (!content.trim()) throw new Error("Invalid model response content");
      // Some compatible providers embed private reasoning in text instead of a separate field.
      // Never display it or retain it in the next conversation turn.
      if (/<think>/i.test(content) && !/<\/think>/i.test(content))
        throw new Error("Model returned unterminated reasoning content");
      const visible = content.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
      if (!visible || /<\/?think>/i.test(visible))
        throw new Error("Model returned no safe visible content");
      return { provider: this.id, model: request.model, message: { role: "assistant", content: visible } };
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw new Error("Model request timed out");
      // Never echo network errors or response bodies: they can contain secrets.
      // The converted error carries only the sanitized code-only
      // cause (transportCause above), never the original message.
      if (error instanceof TypeError) throw networkError("Model network request failed", error);
      throw error;
    } finally { clearTimeout(timer); unlinkAbort(); }
  }
}
