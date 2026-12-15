import { expect, test } from "bun:test";
import { planFocus } from "../src/focus";
import { isOk } from "../src/result";

const TARGET = {
  sessionId: "session:1",
  sessionLabel: "widgets/bug-fix",
  windowId: "window:2",
  blockId: "block:3",
};

test("planFocus selects the Rex session and tab, then focuses the pane", () => {
  const r = planFocus({ target: TARGET, name: "bug-fix-af" });
  expect(isOk(r)).toBe(true);
  if (!isOk(r)) return;
  expect(r.value.commands).toEqual([
    ["rex", "do", "session.select", "session_id=session:1", "window_id=window:2"],
    ["rex", "focus", "-s", "session:1", "block:3"],
  ]);
  expect(r.value.hint).toBe(null);
});

test("planFocus refuses a session that is not in a Rex pane", () => {
  const r = planFocus({ target: null, name: "bg-1" });
  expect(isOk(r)).toBe(false);
  if (!isOk(r)) expect(r.reason).toBe("session is not in a Rex pane");
});
