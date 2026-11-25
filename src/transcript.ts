import { readdir } from "node:fs/promises";
import { join } from "node:path";

export type SessionDetail = {
  model: string | null;
  effort: string | null;
  lastUserMessage: string | null;
  lastTool: string | null;
  branch: string | null;
  // The text of Claude's most recent reply, for the expanded idle row.
  lastResponse: string | null;
};

const TOOL_TARGET_KEYS = [
  "command",
  "file_path",
  "pattern",
  "path",
  "prompt",
  "query",
  "url",
  "skill",
];

export function emptyDetail(): SessionDetail {
  return {
    model: null,
    effort: null,
    lastUserMessage: null,
    lastTool: null,
    branch: null,
    lastResponse: null,
  };
}

export function projectDirName(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9-]/g, "-");
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null) return null;
  return value as Record<string, unknown>;
}

// The harness injects several kinds of turn with the user role. Some open with
// the tag, and some carry a prose prefix before it, so a leading-"<" test alone
// is not enough. A turn holding any of these is machinery, not something a
// person typed, so the scan keeps walking back to the last real message.
const INJECTED_BLOCK =
  /<(system-reminder|teammate-message|cross-session-message|local-command-caveat|command-name|command-message|task-notification)\b/;

function cleanUserText(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.startsWith("<")) return null;
  if (INJECTED_BLOCK.test(trimmed)) return null;
  return trimmed.replace(/\s+/g, " ");
}

export function userText(message: Record<string, unknown> | null): string | null {
  if (message === null) return null;
  const content = message.content;
  if (typeof content === "string") return cleanUserText(content);
  if (!Array.isArray(content)) return null;
  for (const block of content) {
    const b = asRecord(block);
    if (b === null || b.type !== "text") continue;
    if (typeof b.text !== "string") continue;
    const cleaned = cleanUserText(b.text);
    if (cleaned !== null) return cleaned;
  }
  return null;
}

function toolLabel(block: Record<string, unknown>): string | null {
  const name = block.name;
  if (typeof name !== "string" || name.length === 0) return null;
  const input = asRecord(block.input);
  if (input === null) return name;
  for (const key of TOOL_TARGET_KEYS) {
    const value = input[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return `${name}(${value.replace(/\s+/g, " ").trim()})`;
    }
  }
  return name;
}

function lastToolFrom(message: Record<string, unknown> | null): string | null {
  if (message === null) return null;
  const content = message.content;
  if (!Array.isArray(content)) return null;
  for (let i = content.length - 1; i >= 0; i--) {
    const b = asRecord(content[i]);
    if (b === null || b.type !== "tool_use") continue;
    const label = toolLabel(b);
    if (label !== null) return label;
  }
  return null;
}

// A reply longer than this is cut from the front. The expanded row shows only
// its last lines, and the cache holds one of these for every session.
const RESPONSE_MAX = 4_000;

// Claude Code writes each content block of a reply as its own line, so the
// text of one reply can sit on several lines that share a message id.
function responseText(message: Record<string, unknown> | null): string | null {
  if (message === null || !Array.isArray(message.content)) return null;
  const parts: string[] = [];
  for (const block of message.content) {
    const b = asRecord(block);
    if (b?.type === "text" && typeof b.text === "string" && b.text.trim().length > 0) {
      parts.push(b.text.trim());
    }
  }
  return parts.length > 0 ? parts.join("\n\n") : null;
}

function complete(d: SessionDetail): boolean {
  return (
    d.model !== null &&
    d.branch !== null &&
    d.lastUserMessage !== null &&
    d.lastTool !== null &&
    d.lastResponse !== null
  );
}

export function parseTranscript(text: string): SessionDetail {
  const detail = emptyDetail();
  const lines = text.split("\n");
  // The message id of the reply whose text is being collected, walking back.
  let responseId: string | null = null;
  let responseParts: string[] = [];
  let responseDone = false;

  for (let i = lines.length - 1; i >= 0; i--) {
    if (complete(detail)) break;
    const line = lines[i];
    if (line === undefined || line.length === 0) continue;

    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      continue;
    }
    const d = asRecord(raw);
    if (d === null) continue;
    if (d.isSidechain === true) continue;

    if (
      detail.branch === null &&
      typeof d.gitBranch === "string" &&
      d.gitBranch.length > 0
    ) {
      detail.branch = d.gitBranch;
    }

    const message = asRecord(d.message);

    if (d.type === "assistant") {
      if (detail.model === null && typeof message?.model === "string") {
        detail.model = message.model;
        detail.effort = typeof d.effort === "string" ? d.effort : null;
      }
      if (detail.lastTool === null) {
        detail.lastTool = lastToolFrom(message);
      }
      if (!responseDone) {
        const id = typeof message?.id === "string" ? message.id : null;
        const said = responseText(message);
        if (responseId !== null && id !== responseId) {
          // Walked past the start of the reply being collected.
          responseDone = true;
        } else if (said !== null) {
          responseId = id ?? "";
          responseParts.unshift(said);
        }
      }
    } else if (d.type === "user" && responseId !== null) {
      // A user turn before the reply ends it as well.
      responseDone = true;
    }

    if (d.type === "user" && detail.lastUserMessage === null) {
      detail.lastUserMessage = userText(message);
    }

    // Claude Code appends a last-prompt record after each prompt, and again
    // from time to time later on, so it is often nearer the tail than the
    // user turn itself.
    if (
      d.type === "last-prompt" &&
      detail.lastUserMessage === null &&
      typeof d.lastPrompt === "string"
    ) {
      detail.lastUserMessage = cleanUserText(d.lastPrompt);
    }
  }

  if (responseParts.length > 0) {
    const full = responseParts.join("\n\n");
    detail.lastResponse =
      full.length <= RESPONSE_MAX ? full : "…" + full.slice(full.length - RESPONSE_MAX + 1);
  }
  return detail;
}

type PathCacheEntry = { path: string | null; at: number };

// Claude Code writes the session registry file seconds before it writes the
// transcript, and the dashboard polls faster than that gap. A found path is
// cached forever because it never moves, but a miss has to expire: otherwise a
// session that starts after the dashboard is running never gets its detail at
// all, for the life of the process.
const pathCache = new Map<string, PathCacheEntry>();
const MISS_TTL_MS = 15_000;

export async function findTranscript(
  projectsDir: string,
  cwd: string,
  sessionId: string,
  now: number,
): Promise<string | null> {
  const cached = pathCache.get(sessionId);
  if (cached !== undefined && (cached.path !== null || now - cached.at < MISS_TTL_MS)) {
    return cached.path;
  }

  const guess = join(projectsDir, projectDirName(cwd), `${sessionId}.jsonl`);
  if (await Bun.file(guess).exists()) {
    pathCache.set(sessionId, { path: guess, at: now });
    return guess;
  }

  let dirs: string[];
  try {
    dirs = await readdir(projectsDir);
  } catch {
    pathCache.set(sessionId, { path: null, at: now });
    return null;
  }

  for (const dir of dirs) {
    const candidate = join(projectsDir, dir, `${sessionId}.jsonl`);
    if (await Bun.file(candidate).exists()) {
      pathCache.set(sessionId, { path: candidate, at: now });
      return candidate;
    }
  }

  pathCache.set(sessionId, { path: null, at: now });
  return null;
}

// Where the parse stopped is the end of the last whole line read, not the file
// size. A line that is still being written when the dashboard reads it is
// parsed on the next read, once it is complete.
type DetailCacheEntry = { parsedTo: number; detail: SessionDetail };
const detailCache = new Map<string, DetailCacheEntry>();

// A long tool loop writes far more than the first window between two prompts,
// so the first read grows the window until it finds a prompt and a model.
// Later reads only parse the bytes appended since, so the cost is paid once
// per transcript.
const FIRST_WINDOW = 64 * 1024;
const MAX_WINDOW = 8 * 1024 * 1024;

const NEWLINE = 0x0a;

async function parseRange(
  file: ReturnType<typeof Bun.file>,
  start: number,
  end: number,
): Promise<{ detail: SessionDetail; parsedTo: number }> {
  const bytes = new Uint8Array(await file.slice(start, end).arrayBuffer());
  const lastNewline = bytes.lastIndexOf(NEWLINE);
  if (lastNewline === -1) return { detail: emptyDetail(), parsedTo: start };
  const text = new TextDecoder().decode(bytes.subarray(0, lastNewline));
  return { detail: parseTranscript(text), parsedTo: start + lastNewline + 1 };
}

// Fields found in the newer bytes win. A field the newer bytes lack keeps its
// older value. Model and effort come from the same turn, so they move together.
export function mergeDetail(older: SessionDetail, newer: SessionDetail): SessionDetail {
  const modelFromNewer = newer.model !== null;
  return {
    model: modelFromNewer ? newer.model : older.model,
    effort: modelFromNewer ? newer.effort : older.effort,
    lastUserMessage: newer.lastUserMessage ?? older.lastUserMessage,
    lastTool: newer.lastTool ?? older.lastTool,
    branch: newer.branch ?? older.branch,
    lastResponse: newer.lastResponse ?? older.lastResponse,
  };
}

async function firstRead(
  file: ReturnType<typeof Bun.file>,
  size: number,
): Promise<DetailCacheEntry> {
  let window = FIRST_WINDOW;
  for (;;) {
    const start = Math.max(0, size - window);
    const { detail, parsedTo } = await parseRange(file, start, size);
    const enough = detail.lastUserMessage !== null && detail.model !== null;
    if (enough || start === 0 || window >= MAX_WINDOW) {
      return { parsedTo, detail };
    }
    window *= 4;
  }
}

export async function readDetail(
  projectsDir: string,
  cwd: string,
  sessionId: string,
  now: number,
): Promise<SessionDetail> {
  const path = await findTranscript(projectsDir, cwd, sessionId, now);
  if (path === null) return emptyDetail();

  const file = Bun.file(path);
  const size = file.size;

  const cached = detailCache.get(path);
  if (cached && cached.parsedTo === size) return cached.detail;

  // A transcript that shrank was rewritten, so the old offset means nothing.
  if (cached === undefined || size < cached.parsedTo) {
    const entry = await firstRead(file, size);
    detailCache.set(path, entry);
    return entry.detail;
  }

  const { detail, parsedTo } = await parseRange(file, cached.parsedTo, size);
  const entry = { parsedTo, detail: mergeDetail(cached.detail, detail) };
  detailCache.set(path, entry);
  return entry.detail;
}
