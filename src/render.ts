import type { SessionRow, Snapshot } from "./collect";
import { bar, pad, relAge, resetLabel, shortPath, truncate } from "./format";
import { basename } from "node:path";
import { isOk } from "./result";

// The selection is a pid, not an index. The list re-sorts whenever a session
// changes status, and an index would then point at a different session than the
// one the user is looking at.
export type UiState = { selectedPid: number | null; idleExpanded: boolean };
export type Group = "waiting" | "busy" | "other";

const IDLE_PREVIEW = 5;
const STALE_USAGE_MS = 120_000;
// The model sits in a fixed column so the eye can scan it. Nine characters
// covers the longest short name in use (fable-5-1, haiku-4-5).
const MODEL_W = 9;
const AGE_W = 4;
const MARKER: Record<Group, string> = { waiting: "●", busy: "◆", other: " " };
const TOOL_ICON: Record<Group, string> = { waiting: "⏸", busy: "⚙", other: "·" };

export function groupOf(status: string): Group {
  if (status === "waiting") return "waiting";
  if (status === "busy") return "busy";
  return "other";
}

// A task is the unit Mark thinks in: one cmux workspace holding one tmux
// session, usually over one worktree, with two or three Claude sessions in it.
// The tmux session name is that task's name. A session outside tmux falls back
// to the last part of its working directory.
export function taskOf(row: SessionRow): string {
  if (row.tmux !== null) {
    const name = row.tmux.split(":")[0];
    if (name !== undefined && name.length > 0) return name;
  }
  return basename(row.cwd) || row.cwd;
}

const GROUP_ORDER: Group[] = ["waiting", "busy", "other"];

function rankOf(row: SessionRow): number {
  return GROUP_ORDER.indexOf(groupOf(row.status));
}

function compareRows(a: SessionRow, b: SessionRow): number {
  const byRank = rankOf(a) - rankOf(b);
  if (byRank !== 0) return byRank;
  return b.statusUpdatedAt - a.statusUpdatedAt;
}

// Tasks sort by their most urgent session, then by their most recent change.
// Sessions inside a task sort the same way. The result is the order the rows
// are drawn in, and the order j and k move through.
export function orderRows(sessions: SessionRow[]): SessionRow[] {
  const tasks = new Map<string, SessionRow[]>();
  for (const row of sessions) {
    const key = taskOf(row);
    const rows = tasks.get(key) ?? [];
    rows.push(row);
    tasks.set(key, rows);
  }

  const groups = [...tasks.values()].map((rows) => rows.sort(compareRows));
  groups.sort((a, b) => compareRows(a[0]!, b[0]!));
  return groups.flat();
}

// Collapsed, the list keeps every waiting and running session and the five
// most recently changed idle ones. The kept rows stay in task order.
export function visibleRows(
  sessions: SessionRow[],
  ui: UiState,
): SessionRow[] {
  const ordered = orderRows(sessions);
  if (ui.idleExpanded) return ordered;

  const recentIdle = new Set(
    ordered
      .filter((row) => groupOf(row.status) === "other")
      .sort((a, b) => b.statusUpdatedAt - a.statusUpdatedAt)
      .slice(0, IDLE_PREVIEW)
      .map((row) => row.pid),
  );
  return ordered.filter(
    (row) => groupOf(row.status) !== "other" || recentIdle.has(row.pid),
  );
}

export function shortModel(model: string | null): string {
  if (model === null || model.length === 0) return "—";
  return model.replace(/^claude-/, "").replace(/-\d{8}$/, "");
}

function fit(left: string, right: string, width: number): string {
  const room = width - right.length - 1;
  const head = pad(truncate(left, Math.max(0, room)), Math.max(0, room));
  return truncate(`${head} ${right}`, width);
}

function sectionLine(title: string, width: number): string {
  const prefix = truncate(` ── ${title} `, width);
  const dashes = Math.max(0, width - prefix.length);
  return prefix + "─".repeat(dashes);
}

// The header names the branch when every session in the task is on the same
// one. Sessions on different branches each show their own in the detail lines.
function taskTitle(task: string, sessions: SessionRow[]): string {
  const rows = sessions.filter((row) => taskOf(row) === task);
  const branches = new Set(rows.map((row) => row.branch));
  const [only] = branches;
  if (branches.size !== 1 || only === null || only === undefined) return task;
  // A worktree's home branch often carries the task's own name. Saying it twice
  // adds nothing.
  return only === task ? task : `${task} · ${only}`;
}

function usageLines(snap: Snapshot, width: number): string[] {
  if (!isOk(snap.usage)) {
    return [truncate(` USAGE    ${snap.usage.reason}`, width)];
  }
  if (snap.usage.value.length === 0) {
    return [truncate(" USAGE    no limits reported", width)];
  }

  const barWidth = Math.max(6, Math.min(21, width - 41));
  const lines = snap.usage.value.map((u) => {
    const percent = String(Math.round(u.percent)).padStart(3);
    const reset = resetLabel(u.resetsAt, snap.generatedAt);
    const line =
      ` ${pad(u.label, 8)} ${bar(u.percent, barWidth)} ${percent}%   resets ${reset}`;
    return truncate(line, width);
  });

  // A failed refresh serves the last good numbers. Say how old they are, or the
  // dashboard is confidently wrong and the only tell is a reset time in the past.
  const age = snap.usageAt === null ? 0 : snap.generatedAt - snap.usageAt;
  if (age >= STALE_USAGE_MS) {
    lines.push(truncate(` ${relAge(age)} old — refresh failing`, width));
  }

  return lines;
}

function detailLines(
  row: SessionRow,
  selected: boolean,
  snap: Snapshot,
  width: number,
  home: string,
): string[] {
  const group = groupOf(row.status);
  const sel = selected ? "▸" : " ";
  const age = relAge(snap.generatedAt - row.statusUpdatedAt);

  const head = fit(
    `${sel}${MARKER[group]} ${row.name}`,
    `${pad(shortModel(row.model), MODEL_W)} ${age.padStart(AGE_W)}`,
    width,
  );

  const branch = row.branch ?? "—";
  const place = truncate(
    `   ${shortPath(row.cwd, home, Math.max(8, width - branch.length - 7))} · ${branch}`,
    width,
  );

  // A missing message is not a message that says "—". Leave it unquoted.
  const said =
    row.lastUserMessage === null
      ? "   › —"
      : truncate(`   › "${row.lastUserMessage}"`, width);
  const tool = truncate(`   ${TOOL_ICON[group]} ${row.lastTool ?? "—"}`, width);

  return [head, place, said, tool];
}

function idleLine(
  row: SessionRow,
  selected: boolean,
  snap: Snapshot,
  width: number,
  home: string,
): string {
  const sel = selected ? "▸" : " ";
  const age = relAge(snap.generatedAt - row.statusUpdatedAt);
  const name = pad(truncate(row.name, 18), 18);
  const place = shortPath(row.cwd, home, Math.max(8, width - 30));
  return fit(`${sel}  ${name} ${place}`, age.padStart(AGE_W), width);
}

// One frame of output. `pids` runs parallel to `lines`: the pid of the session
// drawn on that line, or null for anything that is not a session (usage bars,
// section headers, blanks). A mouse click resolves through it.
export type Frame = { lines: string[]; pids: (number | null)[] };

export function renderFrame(
  snap: Snapshot,
  width: number,
  ui: UiState,
  home: string,
): Frame {
  const lines: string[] = [];
  const pids: (number | null)[] = [];
  function push(line: string, pid: number | null = null): void {
    lines.push(line);
    pids.push(pid);
  }

  for (const line of usageLines(snap, width)) push(line);
  push("");

  const ordered = orderRows(snap.sessions);
  const visible = visibleRows(snap.sessions, ui);
  const hidden = ordered.length - visible.length;

  if (ordered.length === 0) {
    push(truncate(" no live sessions", width));
  }

  let lastTask: string | null = null;
  visible.forEach((row) => {
    const task = taskOf(row);
    if (task !== lastTask) {
      // A detail block already ends in a blank line. Do not add a second.
      if (lastTask !== null && lines[lines.length - 1] !== "") push("");
      push(sectionLine(taskTitle(task, snap.sessions), width));
      lastTask = task;
    }
    const group = groupOf(row.status);
    const selected = row.pid === ui.selectedPid;
    if (group === "other") {
      push(idleLine(row, selected, snap, width, home), row.pid);
    } else {
      for (const line of detailLines(row, selected, snap, width, home)) {
        push(line, row.pid);
      }
      push("");
    }
  });

  if (hidden > 0) {
    push(truncate(`   + ${hidden} more`, width));
  }
  if (snap.malformed > 0) {
    const noun = snap.malformed === 1 ? "file" : "files";
    push(truncate(` ${snap.malformed} unreadable session ${noun}`, width));
  }

  return { lines, pids };
}

export function render(
  snap: Snapshot,
  width: number,
  ui: UiState,
  home: string,
): string[] {
  return renderFrame(snap, width, ui, home).lines;
}
