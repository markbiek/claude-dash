import { expect, test } from "bun:test";
import { assemble } from "../src/collect";
import { emptyDetail } from "../src/transcript";
import type { RexMap } from "../src/rexmap";
import { ok } from "../src/result";
import type { RawSession } from "../src/sessions";

const MAP: RexMap = new Map([
  [7, { sessionId: "session:1", sessionLabel: "widgets/bug-fix", windowId: "window:2", blockId: "block:3" }],
]);

function session(over: Partial<RawSession>): RawSession {
  return {
    pid: 1,
    sessionId: "s1",
    cwd: "/Users/example/notes",
    name: "notes-aa",
    status: "idle",
    updatedAt: 1000,
    statusUpdatedAt: 1000,
    tmux: null,
    kind: "interactive",
    ...over,
  };
}

test("assemble attaches the Rex target found for the session's pid", () => {
  const snap = assemble({
    now: 5000,
    scan: {
      sessions: [session({ pid: 7 })],
      malformed: 0,
      dead: 0,
    },
    details: new Map(),
    usage: ok({ fetchedAt: 4000, rows: [] }),
    map: MAP,
  });
  expect(snap.sessions[0]?.target?.blockId).toBe("block:3");
});

test("assemble leaves the target null when no Rex pane holds the pid", () => {
  const snap = assemble({
    now: 5000,
    scan: {
      sessions: [session({ pid: 8 })],
      malformed: 0,
      dead: 0,
    },
    details: new Map(),
    usage: ok({ fetchedAt: 4000, rows: [] }),
    map: MAP,
  });
  expect(snap.sessions[0]?.target).toBe(null);
});

test("assemble merges detail by pid and falls back to an empty detail", () => {
  const details = new Map([
    [7, { ...emptyDetail(), model: "claude-opus-5", branch: "trunk" }],
  ]);
  const snap = assemble({
    now: 5000,
    scan: {
      sessions: [session({ pid: 7 }), session({ pid: 8 })],
      malformed: 2,
      dead: 1,
    },
    details,
    usage: ok({ fetchedAt: 4000, rows: [] }),
    map: MAP,
  });
  expect(snap.sessions[0]?.model).toBe("claude-opus-5");
  expect(snap.sessions[1]?.model).toBe(null);
  expect(snap.malformed).toBe(2);
  expect(snap.dead).toBe(1);
  expect(snap.generatedAt).toBe(5000);
});
