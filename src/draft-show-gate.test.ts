import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDraft, draftShowBlocker, findDraftForShow, getDraft, listDrafts, type Draft } from "./drafts.js";

// The draft gate for the drafts show door: drafts are
// listed by their UUID id, but `sam drafts show <id>`
// rode getDraft raw, so an unknown id - or a real id
// typed folded (upper-case, or without its hyphens, the
// two ways a UUID gets copied out of a listing) - printed
// a bare null and exited 0, naming nothing, at the door
// the owner uses to read back one draft before copying
// it out and sending it with their own hand (P12: the
// read is the owner's last step before their own send).
// A bare null cannot tell a wrong id from a discarded
// draft from an empty store. Drafts carry no human name:
// the id IS the key, so the registry the blocker names
// is the drafts themselves, each described ONLY by id,
// channel, actor, and created stamp - a draft's
// recipient, subject, and body are the owner's outbound
// words and never enter a refusal (the show itself, on
// an exact id, is the one place the full draft - body
// included - is the point). The CLI show door now
// resolves through findDraftForShow (throwing
// draftShowBlocker, the ONE source over the drafts
// registry, shared with the remove door through
// draftRegistryBlocker so the two doors can never
// drift); getDraft keeps its null contract (null on a
// miss) for internal callers - the store seam stays
// permissive by design.

function fresh(): { root: string; first: Draft; second: Draft } {
  const root = mkdtempSync(join(tmpdir(), "sam-draft-show-gate-"));
  const first = createDraft(root, { actor: "sam", to: "Johnny Davis", channel: "email", subject: "Pickup Thursday", body: "Hey Johnny, confirming Thursday." });
  const second = createDraft(root, { actor: "sam", to: "Rick Ruiz", channel: "text", body: "Thanks for the referral, Rick." });
  return { root, first, second };
}

function describe(d: Draft): string {
  return d.id + " (channel " + d.channel + ", actor " + d.actor + ", created " + d.createdAt + ")";
}

test("draft show gate: an exact id reads no blocker and shows the full draft", () => {
  const { root, first } = fresh();
  try {
    assert.equal(draftShowBlocker(root, first.id), null);
    const shown = findDraftForShow(root, first.id);
    assert.deepEqual(shown, first);
    assert.equal(shown.body, "Hey Johnny, confirming Thursday.");
    assert.equal(listDrafts(root).length, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("draft show gate: an upper-case folded id is refused with the correction, reads nothing back, and leaks no draft content", () => {
  const { root, first, second } = fresh();
  try {
    const folded = first.id.toUpperCase();
    const blocker = draftShowBlocker(root, folded)!;
    assert.equal(
      blocker,
      "Draft not found: \"" + folded + "\". Drafts: "
        + describe(first) + ", " + describe(second)
        + ". Did you mean \"" + first.id + "\"?",
    );
    assert.doesNotMatch(blocker, /Johnny|Rick|Pickup|referral|confirming/);
    assert.throws(() => findDraftForShow(root, folded), (e: unknown) => e instanceof Error && e.message === blocker);
    assert.equal(listDrafts(root).length, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("draft show gate: a hyphenless folded id corrects the same way", () => {
  const { root, second } = fresh();
  try {
    const folded = second.id.replace(/-/g, "");
    const blocker = draftShowBlocker(root, folded)!;
    assert.match(blocker, new RegExp("\\. Did you mean \"" + second.id + "\"\\?$"));
    assert.equal(listDrafts(root).length, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("draft show gate: an unknown id names the registry with no correction", () => {
  const { root, first, second } = fresh();
  try {
    const blocker = draftShowBlocker(root, "ghost")!;
    assert.equal(
      blocker,
      "Draft not found: \"ghost\". Drafts: " + describe(first) + ", " + describe(second),
    );
    assert.throws(() => findDraftForShow(root, "ghost"));
    assert.equal(listDrafts(root).length, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("draft show gate: an empty registry names none registered", () => {
  const root = mkdtempSync(join(tmpdir(), "sam-draft-show-gate-"));
  try {
    assert.equal(draftShowBlocker(root, "ghost"), "Draft not found: \"ghost\". Drafts: none registered");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("draft show gate: the store seam keeps its null contract", () => {
  const { root, first } = fresh();
  try {
    assert.equal(getDraft(root, "nope"), null);
    assert.equal(getDraft(root, first.id.toUpperCase()), null);
    assert.deepEqual(getDraft(root, first.id), first);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
