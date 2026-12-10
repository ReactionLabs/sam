import { test } from "node:test";
import assert from "node:assert/strict";
import { runResearchBattery } from "./research-battery.js";

test("the research battery passes every case with clean citation scores", async () => {
  const result = await runResearchBattery();
  assert.equal(result.total, 5);
  for (const c of result.cases) {
    assert.equal(c.fabricated, 0, c.name + " fabricated citations: " + c.notes.join("; "));
    assert.ok(c.passed, c.name + ": " + c.notes.join("; "));
  }
  assert.equal(result.passed, 5, result.text);
  assert.ok(result.text.includes("Research battery: 5 of 5 cases passed"));
});
