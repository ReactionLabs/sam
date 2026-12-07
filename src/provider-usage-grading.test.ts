import test from "node:test";
import assert from "node:assert/strict";
import { parseTokenUsage, assembleSse } from "./openai-compatible.js";

// Provider usage grading (2026-12-03, hourly run 23:04 EST):
// parseTokenUsage is the ONE usage reader under all three
// provider paths (the SSE fold reads it per event, and
// reportUsage reads it on the tool, connector, and plain
// paths), and its pick() skipped any count that was not a
// non-negative safe integer, falling through to the next
// alias key, while the total fell back to a computed sum.
// Scratch proof pre-build against the built dist: a
// prompt_tokens carried as the string "5000" beside a real
// completion_tokens 10 read promptTokens 0 / totalTokens
// 10, a negative and a fractional prompt read the same, a
// total_tokens carried as the string "999" was silently
// replaced by the computed sum, a misshapen prompt_tokens
// beside a valid input_tokens silently substituted the
// alias, and a boolean completion_tokens read 0 - the
// accounting sink recorded figures the provider never
// stated. These tests pin the fix: every recognized count
// key the reader keys on is graded, and a present,
// non-null value that is not a non-negative safe integer
// makes the whole usage unreadable (null, the standing
// "no usage" read), so a misshapen usage records NO
// accounting line instead of a false one. Absent and null
// counts keep reading as absent; unrecognized keys are not
// this reader's fields.

test("a full good usage reads back exactly", () => {
  assert.deepEqual(
    parseTokenUsage({ usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } }),
    { promptTokens: 100, completionTokens: 50, totalTokens: 150 });
});

test("an alias-only usage reads back exactly", () => {
  assert.deepEqual(
    parseTokenUsage({ usage: { inputTokens: 700, outputTokens: 10, totalTokens: 710 } }),
    { promptTokens: 700, completionTokens: 10, totalTokens: 710 });
});

test("a prompt-only usage computes its total as before", () => {
  assert.deepEqual(
    parseTokenUsage({ usage: { prompt_tokens: 42 } }),
    { promptTokens: 42, completionTokens: 0, totalTokens: 42 });
});

test("a string prompt count makes the usage unreadable instead of reading 0", () => {
  assert.equal(parseTokenUsage({ usage: { prompt_tokens: "5000", completion_tokens: 10 } }), null);
});

test("a negative prompt count makes the usage unreadable", () => {
  assert.equal(parseTokenUsage({ usage: { prompt_tokens: -5, completion_tokens: 10 } }), null);
});

test("a fractional completion count makes the usage unreadable", () => {
  assert.equal(parseTokenUsage({ usage: { prompt_tokens: 100, completion_tokens: 1.5 } }), null);
});

test("a string total makes the usage unreadable instead of being replaced by the sum", () => {
  assert.equal(parseTokenUsage({ usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: "999" } }), null);
});

test("a misshapen prompt count is not silently substituted by a valid alias", () => {
  assert.equal(parseTokenUsage({ usage: { prompt_tokens: "x", input_tokens: 700, completion_tokens: 10 } }), null);
});

test("a boolean completion count makes the usage unreadable", () => {
  assert.equal(parseTokenUsage({ usage: { prompt_tokens: 100, completion_tokens: true } }), null);
});

test("an unsafe-integer count makes the usage unreadable", () => {
  assert.equal(parseTokenUsage({ usage: { prompt_tokens: 9007199254740993, completion_tokens: 10 } }), null);
});

test("null counts keep reading as absent", () => {
  assert.deepEqual(
    parseTokenUsage({ usage: { prompt_tokens: null, completion_tokens: 10 } }),
    { promptTokens: 0, completionTokens: 10, totalTokens: 10 });
});

test("no usage field and a non-object usage still read as no usage", () => {
  assert.equal(parseTokenUsage({}), null);
  assert.equal(parseTokenUsage({ usage: "lots" }), null);
  assert.equal(parseTokenUsage({ usage: [100, 50] }), null);
  assert.equal(parseTokenUsage(null), null);
});

test("an unrecognized key with a misshapen value does not void the usage", () => {
  assert.deepEqual(
    parseTokenUsage({ usage: { prompt_tokens: 100, completion_tokens: 50, cached_tokens: "x" } }),
    { promptTokens: 100, completionTokens: 50, totalTokens: 150 });
});

test("a streamed usage event with misshapen counts assembles no usage, content intact", () => {
  const raw =
    "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n" +
    "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":\"5000\",\"completion_tokens\":10}}\n\n" +
    "data: [DONE]\n\n";
  const assembled = assembleSse(raw);
  assert.equal(assembled.content, "hi");
  assert.equal(assembled.usage, null);
  assert.equal(assembled.streamError, null);
  assert.equal(assembled.parseError, null);
});

test("a streamed usage event with good counts assembles its usage exactly", () => {
  const raw =
    "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n" +
    "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":100,\"completion_tokens\":50,\"total_tokens\":150}}\n\n" +
    "data: [DONE]\n\n";
  const assembled = assembleSse(raw);
  assert.equal(assembled.content, "hi");
  assert.deepEqual(assembled.usage, { promptTokens: 100, completionTokens: 50, totalTokens: 150 });
});
