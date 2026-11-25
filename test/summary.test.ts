import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildExcerpt,
  isDue,
  parseModelReply,
  readSummary,
  summarizeDue,
  type RunModel,
  type SessionSummary,
} from "../src/summary";

const NOW = 1_788_978_000_000;
const line = (value: unknown) => JSON.stringify(value) + "\n";

function summary(over: Partial<SessionSummary>): SessionSummary {
  return {
    state: "parked",
    topic: "retry summary footer",
    next: null,
    needs: null,
    transcriptSize: 10_000,
    at: NOW - 10 * 60_000,
    ...over,
  };
}

test("parseModelReply reads a reply wrapped in prose or a code fence", () => {
  const reply =
    'Here it is:\n```json\n{"state":"needs-me","topic":"bundle exp","next":null,"needs":"Pick option A or B"}\n```';
  expect(parseModelReply(reply)).toEqual({
    state: "needs-me",
    topic: "bundle exp",
    next: null,
    needs: "Pick option A or B",
  });
});

test("parseModelReply drops needs unless the state is needs-me", () => {
  const parsed = parseModelReply('{"state":"done","topic":"t","next":"x","needs":"Review it"}');
  expect(parsed?.needs).toBe(null);
  expect(parsed?.next).toBe("x");
});

test("parseModelReply rejects an unknown state or a missing topic", () => {
  expect(parseModelReply('{"state":"busy","topic":"t"}')).toBe(null);
  expect(parseModelReply('{"state":"done"}')).toBe(null);
  expect(parseModelReply("no json here")).toBe(null);
});

test("buildExcerpt keeps the first request and the recent turns, not tool output", () => {
  const head =
    line({ type: "user", message: { content: "Fix the marketplace footer" } }) +
    line({ type: "user", message: { content: [{ type: "tool_result", content: "SECRET-ish noise" }] } });
  const tail =
    line({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "ls" } }] } }) +
    line({ type: "assistant", message: { content: [{ type: "text", text: "Should I push?" }] } });
  const excerpt = buildExcerpt(head, tail);
  expect(excerpt).toContain("FIRST REQUEST: Fix the marketplace footer");
  expect(excerpt).toContain("CLAUDE: Should I push?");
  expect(excerpt).not.toContain("noise");
  expect(excerpt).not.toContain("ls");
});

test("isDue waits for real growth and a minimum gap", () => {
  expect(isDue(null, 10, NOW)).toBe(true);
  expect(isDue(summary({}), 10_500, NOW)).toBe(false);
  expect(isDue(summary({}), 20_000, NOW)).toBe(true);
  expect(isDue(summary({ at: NOW - 10_000 }), 20_000, NOW)).toBe(false);
});

function setup(): { projects: string; summaryDir: string; cwd: string } {
  const dir = mkdtempSync(join(tmpdir(), "claude-dash-sum-"));
  const projects = join(dir, "projects");
  const cwd = join(dir, "work");
  mkdirSync(join(projects, cwd.replace(/[^a-zA-Z0-9-]/g, "-")), { recursive: true });
  return { projects, summaryDir: join(dir, "summaries"), cwd };
}

function writeTranscript(projects: string, cwd: string, sessionId: string): void {
  writeFileSync(
    join(projects, cwd.replace(/[^a-zA-Z0-9-]/g, "-"), `${sessionId}.jsonl`),
    line({ type: "user", message: { content: "Ship the footer fix" } }) +
      line({ type: "assistant", message: { content: [{ type: "text", text: "Done. Want me to open the PR?" }] } }),
  );
}

test("summarizeDue writes a summary for an idle session and skips busy ones", async () => {
  const { projects, summaryDir, cwd } = setup();
  writeTranscript(projects, cwd, "sum-idle");
  writeTranscript(projects, cwd, "sum-busy");
  const inputs: string[] = [];
  const run: RunModel = async (_prompt, input) => {
    inputs.push(input);
    return '{"state":"needs-me","topic":"footer fix","next":"open the PR","needs":"Approve opening the PR"}';
  };

  const made = await summarizeDue({
    projectsDir: projects,
    summaryDir,
    sessions: [
      { sessionId: "sum-idle", cwd, status: "idle" },
      { sessionId: "sum-busy", cwd, status: "busy" },
    ],
    now: () => NOW,
    run,
    limit: 5,
    failedAt: new Map(),
  });

  expect(made).toBe(1);
  expect(inputs[0]).toContain("Want me to open the PR?");
  const saved = await readSummary(summaryDir, "sum-idle");
  expect(saved?.state).toBe("needs-me");
  expect(saved?.needs).toBe("Approve opening the PR");
  expect(await readSummary(summaryDir, "sum-busy")).toBe(null);
});

test("summarizeDue does not retry a failed session on the next pass", async () => {
  const { projects, summaryDir, cwd } = setup();
  writeTranscript(projects, cwd, "sum-fail");
  let calls = 0;
  const run: RunModel = async () => {
    calls += 1;
    return null;
  };
  const failedAt = new Map<string, number>();
  const pass = () =>
    summarizeDue({
      projectsDir: projects,
      summaryDir,
      sessions: [{ sessionId: "sum-fail", cwd, status: "idle" }],
      now: () => NOW,
      run,
      limit: 5,
      failedAt,
    });

  await pass();
  await pass();
  expect(calls).toBe(1);
});

test("summarizeDue skips the model for a session with no conversation", async () => {
  const { projects, summaryDir, cwd } = setup();
  writeFileSync(
    join(projects, cwd.replace(/[^a-zA-Z0-9-]/g, "-"), "sum-empty.jsonl"),
    line({ type: "user", message: { content: "<command-name>/clear</command-name>" } }),
  );
  let calls = 0;
  await summarizeDue({
    projectsDir: projects,
    summaryDir,
    sessions: [{ sessionId: "sum-empty", cwd, status: "idle" }],
    now: () => NOW,
    run: async () => {
      calls += 1;
      return null;
    },
    limit: 5,
    failedAt: new Map(),
  });
  expect(calls).toBe(0);
  expect((await readSummary(summaryDir, "sum-empty"))?.topic).toBe("no conversation yet");
});
