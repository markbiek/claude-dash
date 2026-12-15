import { expect, test } from "bun:test";
import { commit, diffWatch, emptyWatchState, notifyArgv, THRESHOLDS } from "../src/watch";
import type { SessionRow, Snapshot } from "../src/collect";
import { ok } from "../src/result";

const NOW = 1_788_978_000_000;

function row(over: Partial<SessionRow>): SessionRow {
  return {
    pid: 7,
    sessionId: "s1",
    cwd: "/Users/example/dev/acme/widgets-wt/bug-fix",
    name: "bug-fix-af",
    status: "idle",
    updatedAt: NOW,
    statusUpdatedAt: NOW,
    tmux: null,
    kind: "interactive",
    model: "claude-opus-5",
    effort: "high",
    lastUserMessage: "run the tests",
    lastTool: null,
    lastResponse: null,
    branch: "trunk",
    target: null,
    summary: null,
    pr: null,
    ...over,
  };
}

function snapshot(sessions: SessionRow[], usage: Snapshot["usage"] = ok([])): Snapshot {
  return { generatedAt: NOW, usageAt: NOW, usage, sessions, malformed: 0, dead: 0 };
}

test("a session entering waiting produces no alert, because Rex raises it", () => {
  const { actions } = diffWatch(
    emptyWatchState(),
    snapshot([row({ status: "waiting" })]),
    THRESHOLDS,
  );
  expect(actions).toEqual([]);
});

test("a usage bucket fires once at its highest crossed threshold", () => {
  const usage = ok([
    { kind: "weekly_all" as const, label: "WEEK", percent: 83, severity: "warning", resetsAt: "2026-09-13T01:59:59Z" },
  ]);
  const first = diffWatch(emptyWatchState(), snapshot([], usage), THRESHOLDS);
  expect(first.actions).toHaveLength(1);
  expect(first.actions[0]?.text).toContain("Claude WEEK at 83%");
  expect(first.actions[0]?.key).toBe("weekly_all:2026-09-13T01:59:59Z");
  expect(first.next.firedUsage["weekly_all:2026-09-13T01:59:59Z"]).toBe(80);

  const second = diffWatch(first.next, snapshot([], usage), THRESHOLDS);
  expect(second.actions).toEqual([]);
});

test("a usage bucket fires again at the next threshold", () => {
  const prev = { firedUsage: { "weekly_all:2026-09-13T01:59:59Z": 80 } };
  const usage = ok([
    { kind: "weekly_all" as const, label: "WEEK", percent: 96, severity: "critical", resetsAt: "2026-09-13T01:59:59Z" },
  ]);
  const { actions, next } = diffWatch(prev, snapshot([], usage), THRESHOLDS);
  expect(actions).toHaveLength(1);
  expect(next.firedUsage["weekly_all:2026-09-13T01:59:59Z"]).toBe(95);
});

test("a new reset window starts with a clean fired set", () => {
  const prev = { firedUsage: { "weekly_all:2026-09-13T01:59:59Z": 95 } };
  const usage = ok([
    { kind: "weekly_all" as const, label: "WEEK", percent: 55, severity: "normal", resetsAt: "2026-09-20T01:59:59Z" },
  ]);
  const { actions, next } = diffWatch(prev, snapshot([], usage), THRESHOLDS);
  expect(actions).toHaveLength(1);
  expect(next.firedUsage["weekly_all:2026-09-20T01:59:59Z"]).toBe(50);
  expect(next.firedUsage["weekly_all:2026-09-13T01:59:59Z"]).toBeUndefined();
});

test("commit keeps everything when no alert failed", () => {
  const prev = { firedUsage: { a: 50 } };
  const next = { firedUsage: { a: 80 } };
  expect(commit(prev, next, new Set())).toEqual(next);
});

test("commit rolls back only the usage bucket that failed", () => {
  const prev = { firedUsage: { a: 50, b: 50 } };
  const next = { firedUsage: { a: 80, b: 80 } };
  expect(commit(prev, next, new Set(["a"])).firedUsage).toEqual({ a: 50, b: 80 });
});

test("commit drops a failed bucket that had no previous entry", () => {
  const prev = { firedUsage: {} };
  const next = { firedUsage: { a: 50 } };
  expect(commit(prev, next, new Set(["a"])).firedUsage).toEqual({});
});

test("a failed usage fetch changes nothing", () => {
  const prev = { firedUsage: { "weekly_all:x": 50 } };
  const { actions, next } = diffWatch(
    prev,
    { generatedAt: NOW, usageAt: null, usage: { ok: false, reason: "reauth" }, sessions: [], malformed: 0, dead: 0 },
    THRESHOLDS,
  );
  expect(actions).toEqual([]);
  expect(next.firedUsage["weekly_all:x"]).toBe(50);
});

test("the alert command gets the text as $1, never spliced into the command", () => {
  const argv = notifyArgv('send "$1"', "Claude WEEK at 83%; rm -rf ~");
  expect(argv).toEqual(["bash", "-c", 'send "$1"', "claude-dash", "Claude WEEK at 83%; rm -rf ~"]);
});
