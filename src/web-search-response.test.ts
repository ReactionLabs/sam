import test from "node:test";
import assert from "node:assert/strict";
import { searchWeb } from "./web-search.js";

// The Brave reader's failure shapes (2026-12-03, hourly run
// 08:04 EST): a body that does not parse dies on the named
// not-valid-JSON error (never a raw SyntaxError, never any
// body bytes), and a parsed body that is misshapen dies on
// the invalid-response error instead of resolving as a
// false "no results". The legitimate shapes are pinned
// unmoved below.
const fake = (body: string) => (async () => new Response(body, { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

test("an HTML gateway body throws the named error with no body bytes and no parser message", async () => {
  await assert.rejects(
    () => searchWeb("query", "k", fake("<html><head><title>Bad Gateway</title></head><body>marker-123</body></html>")),
    (e: unknown) => {
      assert.ok(e instanceof Error);
      assert.ok(!(e instanceof SyntaxError));
      assert.equal(e.message, "Web search returned a response that was not valid JSON");
      assert.ok(!e.message.includes("marker-123"));
      return true;
    },
  );
});

test("a garbled body throws the same named error", async () => {
  await assert.rejects(
    () => searchWeb("query", "k", fake("{not json at all marker-456")),
    (e: unknown) => {
      assert.ok(e instanceof Error);
      assert.equal(e.message, "Web search returned a response that was not valid JSON");
      assert.ok(!e.message.includes("marker-456"));
      return true;
    },
  );
});

test("a Brave error payload on HTTP 200 throws the invalid-response error instead of resolving empty", async () => {
  await assert.rejects(
    () => searchWeb("query", "k", fake(JSON.stringify({ type: "ErrorResponse", error: { code: "VALIDATION", detail: "bad" } }))),
    /Web search returned an invalid response/,
  );
});

test("a results field that is not an array throws the invalid-response error", async () => {
  await assert.rejects(
    () => searchWeb("query", "k", fake(JSON.stringify({ web: { results: "nope" } }))),
    /Web search returned an invalid response/,
  );
});

test("a web field that is not an object throws the invalid-response error", async () => {
  await assert.rejects(
    () => searchWeb("query", "k", fake(JSON.stringify({ web: "nope" }))),
    /Web search returned an invalid response/,
  );
});

test("null and array bodies throw the invalid-response error", async () => {
  await assert.rejects(() => searchWeb("query", "k", fake("null")), /Web search returned an invalid response/);
  await assert.rejects(() => searchWeb("query", "k", fake("[]")), /Web search returned an invalid response/);
});

test("the legitimate shapes stay legitimate: results read back, empty results and a web-less payload read as no results", async () => {
  const good = await searchWeb("query", "k", fake(JSON.stringify({ web: { results: [
    { title: "Official", url: "https://example.com/docs", description: "Relevant" },
    { title: "Unsafe", url: "http://example.com", description: "Discard" },
  ] } })));
  assert.deepEqual(good.map((x) => x.title), ["Official"]);
  assert.deepEqual(await searchWeb("query", "k", fake(JSON.stringify({ web: { results: [] } }))), []);
  assert.deepEqual(await searchWeb("query", "k", fake(JSON.stringify({ query: { original: "query" } }))), []);
});

// The item FIELDS this reader keys on (2026-12-04, hourly run
// 11:04 EST): the envelope grading above never looked inside
// an item, so a title, url, or description carried as a number,
// object, or boolean silently dropped that item, and a page of
// only misshapen items resolved [] exactly like a search that
// found nothing - the research exchange puts the returned
// evidence straight into the researcher's prompt, so a dropped
// item is evidence the researcher never sees. A present,
// non-null field of the wrong type now dies on the standing
// named error. Absent or null fields keep their standing drop,
// and a string url that fails the https filter keeps its
// standing drop.
test("a result item with a present non-string title, url, or description throws the invalid-response error", async () => {
  const bad = (item: unknown) => fake(JSON.stringify({ web: { results: [item] } }));
  await assert.rejects(
    () => searchWeb("query", "k", bad({ title: 42, url: "https://example.com/a", description: "d" })),
    /Web search returned an invalid response/,
  );
  await assert.rejects(
    () => searchWeb("query", "k", bad({ title: "t", url: { href: "https://example.com/a" }, description: "d" })),
    /Web search returned an invalid response/,
  );
  await assert.rejects(
    () => searchWeb("query", "k", bad({ title: "t", url: "https://example.com/a", description: 7 })),
    /Web search returned an invalid response/,
  );
  await assert.rejects(
    () => searchWeb("query", "k", bad({ title: true, url: "https://example.com/a", description: "d" })),
    /Web search returned an invalid response/,
  );
});

test("a results array of only misshapen items throws instead of resolving as no results", async () => {
  await assert.rejects(
    () => searchWeb("query", "k", fake(JSON.stringify({ web: { results: [
      { title: 42, url: "https://example.com/a", description: "d" },
      { title: "t", url: 9, description: "d" },
    ] } }))),
    /Web search returned an invalid response/,
  );
});

test("a non-object results entry throws the invalid-response error", async () => {
  await assert.rejects(
    () => searchWeb("query", "k", fake(JSON.stringify({ web: { results: ["nope"] } }))),
    /Web search returned an invalid response/,
  );
  await assert.rejects(
    () => searchWeb("query", "k", fake(JSON.stringify({ web: { results: [null] } }))),
    /Web search returned an invalid response/,
  );
});

test("sparse items keep their standing drop and a string url still rides the https filter", async () => {
  const sparse = await searchWeb("query", "k", fake(JSON.stringify({ web: { results: [
    { title: "No desc", url: "https://example.com/a" },
    { title: "Null desc", url: "https://example.com/b", description: null },
    { title: "Good", url: "https://example.com/c", description: "d" },
  ] } })));
  assert.deepEqual(sparse.map((x) => x.title), ["Good"]);
  const http = await searchWeb("query", "k", fake(JSON.stringify({ web: { results: [
    { title: "Unsafe", url: "http://example.com", description: "d" },
  ] } })));
  assert.deepEqual(http, []);
});

