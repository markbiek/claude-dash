import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { findTranscript, parseTranscript, projectDirName, readDetail } from "../src/transcript";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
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

// findTranscript caches paths by session id for the life of the process, so
// each test needs an id of its own.
let nextId = 0;

function transcriptDir(): { projects: string; path: string; sid: string } {
  const dir = mkdtempSync(join(tmpdir(), "claude-dash-tr-"));
  const projects = join(dir, "projects");
  mkdirSync(join(projects, "-tmp-n"), { recursive: true });
  const sid = `grow-${nextId++}`;
  return { projects, path: join(projects, "-tmp-n", `${sid}.jsonl`), sid };
}

const line = (value: unknown) => JSON.stringify(value) + "\n";

function toolNoise(bytes: number): string {
  const result = line({
    type: "user",
    message: { content: [{ type: "tool_result", content: "x".repeat(4000) }] },
  });
  return result.repeat(Math.ceil(bytes / result.length));
}

test("parseTranscript reads a last-prompt record", () => {
  const text = line({ type: "last-prompt", lastPrompt: "ship it" });
  expect(parseTranscript(text).lastUserMessage).toBe("ship it");
});

test("readDetail finds a prompt that a long tool loop pushed far from the end", async () => {
  const { projects, path, sid } = transcriptDir();
  writeFileSync(
    path,
    line({ type: "user", message: { content: "fix the dashboard" } }) +
      line({ type: "assistant", message: { model: "claude-opus-5", content: [] } }) +
      toolNoise(300 * 1024),
  );

  const detail = await readDetail(projects, "/tmp/n", sid, 1_000_000);
  expect(detail.lastUserMessage).toBe("fix the dashboard");
  expect(detail.model).toBe("claude-opus-5");
});

test("readDetail keeps the prompt after more output is appended", async () => {
  const { projects, path, sid } = transcriptDir();
  writeFileSync(path, line({ type: "user", message: { content: "first ask" } }));
  expect((await readDetail(projects, "/tmp/n", sid, 1_000_000)).lastUserMessage).toBe(
    "first ask",
  );

  appendFileSync(path, toolNoise(300 * 1024));
  expect((await readDetail(projects, "/tmp/n", sid, 1_000_000)).lastUserMessage).toBe(
    "first ask",
  );

  appendFileSync(path, line({ type: "user", message: { content: "second ask" } }));
  expect((await readDetail(projects, "/tmp/n", sid, 1_000_000)).lastUserMessage).toBe(
    "second ask",
  );
});

test("readDetail parses a half-written line once it is complete", async () => {
  const { projects, path, sid } = transcriptDir();
  const whole = line({ type: "user", message: { content: "late arrival" } });
  writeFileSync(path, line({ type: "user", message: { content: "early" } }) + whole.slice(0, 20));
  expect((await readDetail(projects, "/tmp/n", sid, 1_000_000)).lastUserMessage).toBe("early");

  appendFileSync(path, whole.slice(20));
  expect((await readDetail(projects, "/tmp/n", sid, 1_000_000)).lastUserMessage).toBe(
    "late arrival",
  );
});

test("parseTranscript joins the text of the last reply across its lines", () => {
  const text = [
    line({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: "An older reply." }] } }),
    line({ type: "user", message: { content: "next question" } }),
    line({ type: "assistant", message: { id: "m2", content: [{ type: "text", text: "First part." }] } }),
    line({ type: "assistant", message: { id: "m2", content: [{ type: "tool_use", name: "Bash", input: { command: "ls" } }] } }),
    line({ type: "assistant", message: { id: "m2", content: [{ type: "text", text: "Second part." }] } }),
  ].join("");
  expect(parseTranscript(text).lastResponse).toBe("First part.\n\nSecond part.");
});

test("parseTranscript takes only the final reply of a turn with tool calls", () => {
  const text = [
    line({ type: "user", message: { content: "do it" } }),
    line({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: "Running the tests." }] } }),
    line({ type: "user", message: { content: [{ type: "tool_result", content: "ok" }] } }),
    line({ type: "assistant", message: { id: "m2", content: [{ type: "text", text: "All green." }] } }),
  ].join("");
  expect(parseTranscript(text).lastResponse).toBe("All green.");
});
