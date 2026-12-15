import { collect, type Snapshot } from "./collect";
import { resetLabel } from "./format";
import { join } from "node:path";
import { isOk } from "./result";
import { ghRunner, refreshPrs } from "./pr";
import { claudeRunner, summarizeDue } from "./summary";

// Only the usage alerts are left here. Rex now raises the "needs you" alert
// itself, because Claude Code reports its status to the terminal.
export type WatchState = {
  firedUsage: Record<string, number>;
};

export type Action = {
  text: string;
  // The usage key this alert is for. A failed alert must not let its state
  // advance, or the crossing it announced is lost with no way to retry.
  key: string;
};

export const THRESHOLDS = [50, 80, 95];

const SUMMARIES_PER_PASS = 2;

export function emptyWatchState(): WatchState {
  return { firedUsage: {} };
}

export function diffWatch(
  prev: WatchState,
  snap: Snapshot,
  thresholds: number[],
): { actions: Action[]; next: WatchState } {
  const actions: Action[] = [];
  const next: WatchState = { firedUsage: { ...prev.firedUsage } };

  if (isOk(snap.usage)) {
    const live = new Set<string>();
    for (const usage of snap.usage.value) {
      const key = `${usage.kind}:${usage.resetsAt ?? "none"}`;
      live.add(key);
      const fired = prev.firedUsage[key] ?? 0;
      const crossed = thresholds.filter((t) => usage.percent >= t && t > fired);
      const highest = crossed[crossed.length - 1];
      if (highest === undefined) {
        next.firedUsage[key] = fired;
        continue;
      }
      actions.push({
        text: `Claude ${usage.label} at ${Math.round(usage.percent)}%, resets ${resetLabel(usage.resetsAt, snap.generatedAt)}`,
        key,
      });
      next.firedUsage[key] = highest;
    }
    for (const key of Object.keys(next.firedUsage)) {
      if (!live.has(key)) delete next.firedUsage[key];
    }
  }

  return { actions, next };
}

async function readState(path: string): Promise<WatchState> {
  try {
    const file = Bun.file(path);
    if (!(await file.exists())) return emptyWatchState();
    const parsed = (await file.json()) as Partial<WatchState>;
    return { firedUsage: parsed.firedUsage ?? {} };
  } catch {
    return emptyWatchState();
  }
}

// The alert command comes from CLAUDE_DASH_NOTIFY, so where alerts go stays
// out of this repository. It runs under bash with the alert text as $1, for
// example: . ~/my-notify.sh && send_message "$1"
export function notifyArgv(command: string, text: string): string[] {
  return ["bash", "-c", command, "claude-dash", text];
}

async function runAction(command: string | undefined, action: Action): Promise<boolean> {
  // With no command, nothing can be sent. The alert counts as handled, so the
  // state still advances instead of retrying every tick forever.
  if (command === undefined || command.length === 0) return true;
  try {
    const proc = Bun.spawn(notifyArgv(command, action.text), {
      stdout: "ignore",
      stderr: "ignore",
    });
    return (await proc.exited) === 0;
  } catch {
    return false;
  }
}

// Commit the diff, except for the keys whose alerts failed. Those keep their
// previous value so the next tick sees the same crossing and retries it. A key
// with no previous value is dropped, which has the same effect.
export function commit(
  prev: WatchState,
  next: WatchState,
  failed: ReadonlySet<string>,
): WatchState {
  const out: Record<string, number> = {};
  for (const key of new Set([...Object.keys(prev.firedUsage), ...Object.keys(next.firedUsage)])) {
    if (failed.has(key)) {
      const previous = prev.firedUsage[key];
      if (previous !== undefined) out[key] = previous;
      continue;
    }
    const value = next.firedUsage[key];
    if (value !== undefined) out[key] = value;
  }
  return { firedUsage: out };
}

export async function runWatch(opts: {
  claudeDir: string;
  cachePath: string;
  statePath: string;
  usageTtlMs: number;
  rexTtlMs: number;
  summaryDir: string;
  prDir: string;
  intervalMs: number;
}): Promise<void> {
  let state = await readState(opts.statePath);
  const run = claudeRunner(opts.summaryDir);
  const failedAt = new Map<string, number>();
  let summarizing = false;
  const gh = ghRunner();
  const prFailedAt = new Map<string, number>();
  let refreshingPrs = false;

  async function tick(): Promise<void> {
    let snap: Snapshot;
    try {
      snap = await collect({
        now: Date.now(),
        claudeDir: opts.claudeDir,
        cachePath: opts.cachePath,
        usageTtlMs: opts.usageTtlMs,
        rexTtlMs: opts.rexTtlMs,
        locate: false,
        summaryDir: opts.summaryDir,
        prDir: opts.prDir,
      });
    } catch {
      return;
    }

    const { actions, next } = diffWatch(state, snap, THRESHOLDS);
    const failed = new Set<string>();
    for (const action of actions) {
      if (!(await runAction(process.env.CLAUDE_DASH_NOTIFY, action))) {
        failed.add(action.key);
      }
    }
    state = commit(state, next, failed);
    await Bun.write(opts.statePath, JSON.stringify(state));

    // A model call takes seconds. It runs beside the tick, not inside it, so
    // the usage alerts keep their two-second cadence.
    if (!summarizing) {
      summarizing = true;
      void summarizeDue({
        projectsDir: join(opts.claudeDir, "projects"),
        summaryDir: opts.summaryDir,
        sessions: snap.sessions,
        now: Date.now,
        run,
        limit: SUMMARIES_PER_PASS,
        failedAt,
      })
        .catch(() => 0)
        .finally(() => {
          summarizing = false;
        });
    }

    if (!refreshingPrs) {
      refreshingPrs = true;
      void refreshPrs({
        prDir: opts.prDir,
        sessions: snap.sessions,
        now: Date.now,
        run: gh,
        failedAt: prFailedAt,
      })
        .catch(() => 0)
        .finally(() => {
          refreshingPrs = false;
        });
    }
  }

  await tick();
  setInterval(() => void tick(), opts.intervalMs);
  await new Promise<void>(() => {});
}
