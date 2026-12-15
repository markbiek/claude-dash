import { expect, test } from "bun:test";
import { buildRexMap, parseRexBlocks, parseRexPids, parseRexSessions } from "../src/rexmap";

test("parseRexSessions reads ID and label, and falls back to the ID", () => {
  const json = JSON.stringify({
    sessions: [
      { session_id: "session:1", label: "widgets/bug-fix" },
      { session_id: "session:2" },
    ],
  });
  expect(parseRexSessions(json)).toEqual([
    { id: "session:1", label: "widgets/bug-fix" },
    { id: "session:2", label: "session:2" },
  ]);
});

test("parseRexBlocks skips a block that is in no window", () => {
  const json = JSON.stringify({
    blocks: [
      { block_id: "block:1", window_id: "window:1", placement: "placed" },
      { block_id: "block:2", placement: "detached" },
    ],
  });
  expect(parseRexBlocks(json)).toEqual([{ blockId: "block:1", windowId: "window:1" }]);
});

test("parseRexPids returns the foreground pid, then every ancestor", () => {
  const json = JSON.stringify({
    foreground: { pid: 300, name: "bash" },
    ancestors: [{ pid: 200, name: "claude" }, { pid: 100, name: "zsh" }],
  });
  expect(parseRexPids(json)).toEqual([300, 200, 100]);
});

test("the parsers return nothing for empty or broken input", () => {
  expect(parseRexSessions("")).toEqual([]);
  expect(parseRexBlocks("{")).toEqual([]);
  expect(parseRexPids("null")).toEqual([]);
});

test("buildRexMap finds Claude while one of its tools holds the foreground", () => {
  const session = { id: "session:1", label: "widgets/bug-fix" };
  const map = buildRexMap([
    { session, block: { blockId: "block:1", windowId: "window:1" }, pids: [300, 200, 100] },
  ]);
  expect(map.get(200)?.blockId).toBe("block:1");
  expect(map.get(200)?.sessionLabel).toBe("widgets/bug-fix");
});
