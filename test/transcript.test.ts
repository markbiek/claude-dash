import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { findTranscript, parseTranscript, projectDirName, readDetail } from "../src/transcript";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

const FIXTURE = readFileSync(
  join(import.meta.dir, "fixtures", "transcript.jsonl"),
  "utf8",
);

test("projectDirName matches the real directory names on disk", () => {
  expect(projectDirName("/Users/example/notes")).toBe("-Users-example-notes");
  expect(projectDirName("/Users/example/.claude")).toBe("-Users-example--claude");
  expect(
    projectDirName(
      "/Users/example/.cache/repos/github.example.com__Acme_widgets__repo",
    ),
  ).toBe(
    "-Users-example--cache-repos-github-example-com--Acme-widgets--repo",
  );
  expect(projectDirName("/Users/example/dev/acme/widgets-wt/bug-fix")).toBe(
    "-Users-example-dev-acme-widgets-wt-bug-fix",
  );
});

test("parseTranscript fills every field from a full-shape fixture", () => {
  const d = parseTranscript(FIXTURE);
  expect(d.model).toBe("claude-opus-5");
  expect(d.effort).toBe("high");
  expect(d.branch).toBe("add/widget-export");
  expect(d.lastUserMessage).toBe("Also add a JSON export while you are in there.");
  expect(d.lastTool).toBe("Bash(bun test test/widgets)");
});

test("parseTranscript takes the most recent user message", () => {
  const text = [
    JSON.stringify({ type: "user", message: { content: "first thing" } }),
    JSON.stringify({ type: "user", message: { content: "second thing" } }),
  ].join("\n");
  expect(parseTranscript(text).lastUserMessage).toBe("second thing");
});

test("parseTranscript skips tool results and reminder blocks", () => {
  const text = [
    JSON.stringify({ type: "user", message: { content: "the real question" } }),
    JSON.stringify({
      type: "user",
      message: { content: [{ type: "tool_result", content: "ok" }] },
    }),
    JSON.stringify({
      type: "user",
      message: { content: [{ type: "text", text: "<system-reminder>noise</system-reminder>" }] },
    }),
  ].join("\n");
  expect(parseTranscript(text).lastUserMessage).toBe("the real question");
});

test("parseTranscript skips a harness turn that opens with prose", () => {
  const text = [
    JSON.stringify({ type: "user", message: { content: "deploy the thing" } }),
    JSON.stringify({
      type: "user",
      message: {
        content:
          'Another Claude session sent a message: <teammate-message id="x">done</teammate-message>',
      },
    }),
  ].join("\n");
  expect(parseTranscript(text).lastUserMessage).toBe("deploy the thing");
});

test("parseTranscript labels a tool with its first useful argument", () => {
  const text = JSON.stringify({
    type: "assistant",
    message: {
      model: "claude-opus-5",
      content: [{ type: "tool_use", name: "Bash", input: { command: "npm test" } }],
    },
    effort: "high",
  });
  const d = parseTranscript(text);
  expect(d.lastTool).toBe("Bash(npm test)");
  expect(d.model).toBe("claude-opus-5");
  expect(d.effort).toBe("high");
});

test("parseTranscript falls back to the bare tool name", () => {
  const text = JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "tool_use", name: "TodoWrite", input: { todos: [] } }] },
  });
  expect(parseTranscript(text).lastTool).toBe("TodoWrite");
});

test("parseTranscript ignores subagent turns", () => {
  const text = [
    JSON.stringify({
      type: "assistant",
      message: { model: "claude-opus-5", content: [] },
    }),
    JSON.stringify({
      isSidechain: true,
      type: "assistant",
      message: { model: "claude-haiku-4-5-20251001", content: [] },
    }),
  ].join("\n");
  expect(parseTranscript(text).model).toBe("claude-opus-5");
});

test("parseTranscript survives a truncated first line", () => {
  const text = [
    '{"type":"assis',
    JSON.stringify({ type: "user", message: { content: "still readable" } }),
  ].join("\n");
  expect(parseTranscript(text).lastUserMessage).toBe("still readable");
});

test("parseTranscript returns nulls for an empty file", () => {
  const d = parseTranscript("");
  expect(d.model).toBe(null);
  expect(d.branch).toBe(null);
  expect(d.lastUserMessage).toBe(null);
  expect(d.lastTool).toBe(null);
});

test("findTranscript stops caching a miss once the transcript appears", async () => {
  const dir = mkdtempSync(join(tmpdir(), "claude-dash-tr-"));
  const projects = join(dir, "projects");
  mkdirSync(join(projects, "-tmp-n"), { recursive: true });
  const at = 1_000_000;

  expect(await findTranscript(projects, "/tmp/n", "sid", at)).toBe(null);

  writeFileSync(
    join(projects, "-tmp-n", "sid.jsonl"),
    JSON.stringify({ type: "user", message: { content: "the real question" } }) + "\n",
  );

  expect(await findTranscript(projects, "/tmp/n", "sid", at + 5_000)).toBe(null);
  expect(await findTranscript(projects, "/tmp/n", "sid", at + 20_000)).not.toBe(null);

  const detail = await readDetail(projects, "/tmp/n", "sid", at + 20_000);
  expect(detail.lastUserMessage).toBe("the real question");
});
