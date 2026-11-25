import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { findTranscript, userText } from "./transcript";

// What an idle session is waiting on. "needs-me" means Claude asked Mark for
// something: an answer, a decision, a review, a manual test. "done" means the
// work Mark asked for is finished. "parked" is everything else.
export type SummaryState = "needs-me" | "done" | "parked";

export type SessionSummary = {
  state: SummaryState;
  // One line on what the session works on.
  topic: string;
  // One line on the next step, or null when there is none.
  next: string | null;
  // One line on what Mark must do, or null when nothing is pending on him.
  needs: string | null;
  // The transcript size the summary was made from. A larger transcript means
  // the session moved on since.
  transcriptSize: number;
  at: number;
};

const STATES: SummaryState[] = ["needs-me", "done", "parked"];

// The excerpt sent to the model: the prompt that started the session, then
// the most recent conversation. Tool calls and tool output are left out. They
// are most of the bytes and say little about what Mark has to do.
const HEAD_BYTES = 64 * 1024;
const TAIL_BYTES = 512 * 1024;
const FIRST_PROMPT_MAX = 1_500;
const TURN_MAX = 2_000;
const RECENT_MAX = 10_000;

// Claude Code appends small bookkeeping records to an idle transcript. Those
// must not cost a model call each, so a new summary needs real growth and a
// minimum gap. A failed attempt waits longer before it is retried.
const MIN_GROWTH_BYTES = 1024;
const MIN_RESUMMARY_MS = 60_000;
const RETRY_AFTER_FAILURE_MS = 5 * 60_000;
const SUMMARIZE_TIMEOUT_MS = 60_000;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null) return null;
  return value as Record<string, unknown>;
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : flat.slice(0, max - 1) + "…";
}

function assistantText(message: Record<string, unknown> | null): string | null {
  if (message === null || !Array.isArray(message.content)) return null;
  const parts: string[] = [];
  for (const block of message.content) {
    const b = asRecord(block);
    if (b?.type === "text" && typeof b.text === "string") parts.push(b.text);
  }
  const joined = parts.join(" ").trim();
  return joined.length > 0 ? joined : null;
}

type Turn = { who: "MARK" | "CLAUDE"; text: string };

export function conversationTurns(text: string): Turn[] {
  const turns: Turn[] = [];
  for (const line of text.split("\n")) {
    if (line.length === 0) continue;
    let d: Record<string, unknown> | null;
    try {
      d = asRecord(JSON.parse(line));
    } catch {
      continue;
    }
    if (d === null || d.isSidechain === true) continue;
    const message = asRecord(d.message);
    if (d.type === "user") {
      const said = userText(message);
      if (said !== null) turns.push({ who: "MARK", text: said });
    } else if (d.type === "assistant") {
      const said = assistantText(message);
      if (said !== null) turns.push({ who: "CLAUDE", text: said });
    }
  }
  return turns;
}

export function buildExcerpt(head: string, tail: string): string {
  const first = conversationTurns(head).find((t) => t.who === "MARK");
  const recent: string[] = [];
  let used = 0;
  const turns = conversationTurns(tail);
  for (let i = turns.length - 1; i >= 0 && used < RECENT_MAX; i--) {
    const turn = turns[i]!;
    const line = `${turn.who}: ${clip(turn.text, TURN_MAX)}`;
    recent.unshift(line);
    used += line.length;
  }

  const parts: string[] = [];
  if (first !== undefined) {
    parts.push(`FIRST REQUEST: ${clip(first.text, FIRST_PROMPT_MAX)}`);
  }
  parts.push("RECENT CONVERSATION:", ...recent);
  return parts.join("\n\n");
}

const PROMPT = `You read the end of a Claude Code session between Mark (the developer) and Claude.
The session is idle now. Classify it and summarise it for Mark's dashboard.

state:
- "needs-me": Claude's last turn asks Mark for something: an answer, a decision,
  approval to continue, a review, a manual test, or an action only Mark can take.
- "done": the work Mark asked for is finished and Claude asks for nothing.
- "parked": anything else, for example work that stopped part way with no question.

topic: what the session works on, at most 60 characters. Name the thing, not the process.
next: the next step for the work, at most 70 characters, or null.
needs: what Mark must do, at most 70 characters, starting with a verb, or null
when state is not "needs-me".

Reply with one JSON object only: {"state":..., "topic":..., "next":..., "needs":...}`;

function nullableLine(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/\s+/g, " ").trim();
  return trimmed.length === 0 || trimmed === "null" ? null : trimmed;
}

export function parseModelReply(
  reply: string,
): Omit<SessionSummary, "transcriptSize" | "at"> | null {
  const start = reply.indexOf("{");
  const end = reply.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  let d: Record<string, unknown> | null;
  try {
    d = asRecord(JSON.parse(reply.slice(start, end + 1)));
  } catch {
    return null;
  }
  if (d === null) return null;
  const state = d.state;
  if (typeof state !== "string" || !STATES.includes(state as SummaryState)) return null;
  const topic = nullableLine(d.topic);
  if (topic === null) return null;
  return {
    state: state as SummaryState,
    topic,
    next: nullableLine(d.next),
    needs: state === "needs-me" ? nullableLine(d.needs) : null,
  };
}

export type RunModel = (prompt: string, input: string) => Promise<string | null>;

// The summarizer runs as its own headless Claude Code. `--setting-sources ""`
// keeps Mark's hooks and plugins out of it, `--tools ""` gives it nothing to
// run, and `--no-session-persistence` keeps it out of the session history.
// It runs in the summaries directory so the dashboard can recognise and hide
// it while it is alive.
export function claudeRunner(cwd: string): RunModel {
  return async (prompt, input) => {
    try {
      const proc = Bun.spawn(
        [
          "claude",
          "-p",
          prompt,
          "--model",
          "haiku",
          "--tools",
          "",
          "--setting-sources",
          "",
          "--strict-mcp-config",
          "--no-session-persistence",
          "--output-format",
          "json",
        ],
        { cwd, stdin: new Blob([input]), stdout: "pipe", stderr: "ignore" },
      );
      const timer = setTimeout(() => proc.kill(), SUMMARIZE_TIMEOUT_MS);
      const out = await new Response(proc.stdout).text();
      clearTimeout(timer);
      if ((await proc.exited) !== 0) return null;
      const result = asRecord(JSON.parse(out))?.result;
      return typeof result === "string" ? result : null;
    } catch {
      return null;
    }
  };
}

export function summaryPath(dir: string, sessionId: string): string {
  return join(dir, `${sessionId}.json`);
}

export async function readSummary(
  dir: string,
  sessionId: string,
): Promise<SessionSummary | null> {
  try {
    const d = asRecord(JSON.parse(await readFile(summaryPath(dir, sessionId), "utf8")));
    if (d === null) return null;
    if (typeof d.state !== "string" || !STATES.includes(d.state as SummaryState)) return null;
    if (typeof d.topic !== "string") return null;
    return {
      state: d.state as SummaryState,
      topic: d.topic,
      next: typeof d.next === "string" ? d.next : null,
      needs: typeof d.needs === "string" ? d.needs : null,
      transcriptSize: Number(d.transcriptSize) || 0,
      at: Number(d.at) || 0,
    };
  } catch {
    return null;
  }
}

// An idle session needs a new summary when it has none, or when its transcript
// grew since the last one and that one is old enough to replace.
export function isDue(
  summary: SessionSummary | null,
  transcriptSize: number,
  now: number,
): boolean {
  if (summary === null) return true;
  if (transcriptSize - summary.transcriptSize < MIN_GROWTH_BYTES) return false;
  return now - summary.at >= MIN_RESUMMARY_MS;
}

export async function summarizeSession(opts: {
  projectsDir: string;
  summaryDir: string;
  cwd: string;
  sessionId: string;
  now: number;
  run: RunModel;
}): Promise<SessionSummary | null> {
  const path = await findTranscript(opts.projectsDir, opts.cwd, opts.sessionId, opts.now);
  if (path === null) return null;
  const file = Bun.file(path);
  const size = file.size;

  const head = await file.slice(0, Math.min(size, HEAD_BYTES)).text();
  const tail = await file.slice(Math.max(0, size - TAIL_BYTES), size).text();
  const excerpt = buildExcerpt(head, tail);

  // A session that was just opened or cleared has nothing to summarise. Say
  // so without a model call, which would only invent a topic.
  if (conversationTurns(tail).length === 0) {
    return writeSummary(opts.summaryDir, opts.sessionId, {
      state: "parked",
      topic: "no conversation yet",
      next: null,
      needs: null,
      transcriptSize: size,
      at: opts.now,
    });
  }

  // The runner works in this directory, so it has to exist before the call.
  await mkdir(opts.summaryDir, { recursive: true });
  const reply = await opts.run(PROMPT, excerpt);
  if (reply === null) return null;
  const parsed = parseModelReply(reply);
  if (parsed === null) return null;

  return writeSummary(opts.summaryDir, opts.sessionId, {
    ...parsed,
    transcriptSize: size,
    at: opts.now,
  });
}

async function writeSummary(
  dir: string,
  sessionId: string,
  summary: SessionSummary,
): Promise<SessionSummary> {
  await mkdir(dir, { recursive: true });
  const target = summaryPath(dir, sessionId);
  // Write then rename, so the dashboard never reads a half-written file.
  await writeFile(`${target}.tmp`, JSON.stringify(summary));
  await rename(`${target}.tmp`, target);
  return summary;
}

// Summarise the idle sessions that are due, one at a time. One pass handles at
// most `limit` sessions, so a daemon that starts with a dozen stale sessions
// spreads the model calls over several ticks.
export async function summarizeDue(opts: {
  projectsDir: string;
  summaryDir: string;
  sessions: { sessionId: string; cwd: string; status: string }[];
  now: () => number;
  run: RunModel;
  limit: number;
  // When each session last failed, so a failing one is not retried every tick.
  failedAt: Map<string, number>;
}): Promise<number> {
  let done = 0;
  for (const s of opts.sessions) {
    if (done >= opts.limit) break;
    if (s.status !== "idle") continue;
    const failed = opts.failedAt.get(s.sessionId);
    if (failed !== undefined && opts.now() - failed < RETRY_AFTER_FAILURE_MS) continue;
    const path = await findTranscript(opts.projectsDir, s.cwd, s.sessionId, opts.now());
    if (path === null) continue;
    const existing = await readSummary(opts.summaryDir, s.sessionId);
    if (!isDue(existing, Bun.file(path).size, opts.now())) continue;
    const made = await summarizeSession({
      projectsDir: opts.projectsDir,
      summaryDir: opts.summaryDir,
      cwd: s.cwd,
      sessionId: s.sessionId,
      now: opts.now(),
      run: opts.run,
    });
    if (made === null) opts.failedAt.set(s.sessionId, opts.now());
    else opts.failedAt.delete(s.sessionId);
    done += 1;
  }
  return done;
}
