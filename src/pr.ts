import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type Checks = "pass" | "fail" | "pending" | "none";

export type PrInfo =
  | {
      found: true;
      number: number;
      state: "OPEN" | "MERGED" | "CLOSED";
      draft: boolean;
      review: string;
      checks: Checks;
      url: string;
      at: number;
    }
  | { found: false; at: number };

// The pull request state changes on the scale of minutes. The daemon refreshes
// each branch at most this often, and the dashboard only reads the cache.
const PR_TTL_MS = 3 * 60_000;
const RETRY_AFTER_FAILURE_MS = 10 * 60_000;
const GH_TIMEOUT_MS = 30_000;

// A session on the default branch has no pull request of its own, and a
// detached HEAD has no branch to look one up by.
const NO_PR_BRANCHES = new Set(["main", "master", "trunk", "HEAD"]);

export function prKey(cwd: string, branch: string): string {
  return createHash("sha1").update(`${cwd}\n${branch}`).digest("hex").slice(0, 16);
}

export function wantsPr(branch: string | null): branch is string {
  return branch !== null && !NO_PR_BRANCHES.has(branch) && !/^[0-9a-f]{7}$/.test(branch);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null) return null;
  return value as Record<string, unknown>;
}

const FAILED = new Set(["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
const PASSED = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

// GitHub reports two shapes in one list: check runs carry a conclusion once
// they complete, and commit statuses carry a state. A check run that has not
// completed has no conclusion yet.
export function rollupChecks(rollup: unknown): Checks {
  if (!Array.isArray(rollup) || rollup.length === 0) return "none";
  let pending = false;
  for (const item of rollup) {
    const c = asRecord(item);
    const result = c?.conclusion || c?.state;
    if (typeof result !== "string" || result.length === 0) {
      pending = true;
      continue;
    }
    if (FAILED.has(result)) return "fail";
    if (!PASSED.has(result)) pending = true;
  }
  return pending ? "pending" : "pass";
}

// gh lists the newest pull request first. An open one wins over a newer closed
// or merged one, because a reused branch name keeps its old pull requests.
export function pickPr(list: unknown, now: number): PrInfo {
  if (!Array.isArray(list) || list.length === 0) return { found: false, at: now };
  const prs = list.map(asRecord).filter((p): p is Record<string, unknown> => p !== null);
  const chosen = prs.find((p) => p.state === "OPEN") ?? prs[0];
  if (chosen === undefined) return { found: false, at: now };
  const state = chosen.state;
  return {
    found: true,
    number: Number(chosen.number),
    state: state === "MERGED" || state === "CLOSED" ? state : "OPEN",
    draft: chosen.isDraft === true,
    review: typeof chosen.reviewDecision === "string" ? chosen.reviewDecision : "",
    checks: rollupChecks(chosen.statusCheckRollup),
    url: typeof chosen.url === "string" ? chosen.url : "",
    at: now,
  };
}

export type RunGh = (cwd: string, args: string[]) => Promise<string | null>;

// gh finds the repository and its host from the worktree's git remote.
// Internal hosts may need a proxy. CLAUDE_DASH_GH_PROXY sets HTTPS_PROXY for
// every gh call the dashboard makes.
export function ghRunner(env: Record<string, string | undefined> = process.env): RunGh {
  const proxy = env.CLAUDE_DASH_GH_PROXY;
  const childEnv = { ...env, ...(proxy ? { HTTPS_PROXY: proxy, HTTP_PROXY: proxy } : {}) };
  return async (cwd, args) => {
    try {
      const proc = Bun.spawn(["gh", ...args], {
        cwd,
        env: childEnv,
        stdout: "pipe",
        stderr: "ignore",
      });
      const timer = setTimeout(() => proc.kill(), GH_TIMEOUT_MS);
      const out = await new Response(proc.stdout).text();
      clearTimeout(timer);
      return (await proc.exited) === 0 ? out : null;
    } catch {
      return null;
    }
  };
}

export async function lookupPr(
  run: RunGh,
  cwd: string,
  branch: string,
  now: number,
): Promise<PrInfo | null> {
  const out = await run(cwd, [
    "pr",
    "list",
    "--head",
    branch,
    "--state",
    "all",
    "--limit",
    "5",
    "--json",
    "number,state,isDraft,reviewDecision,statusCheckRollup,url",
  ]);
  if (out === null) return null;
  try {
    return pickPr(JSON.parse(out), now);
  } catch {
    return null;
  }
}

export async function readPr(dir: string, key: string): Promise<PrInfo | null> {
  try {
    const d = asRecord(JSON.parse(await readFile(join(dir, `${key}.json`), "utf8")));
    if (d === null || typeof d.found !== "boolean") return null;
    return d as unknown as PrInfo;
  } catch {
    return null;
  }
}

async function writePr(dir: string, key: string, pr: PrInfo): Promise<void> {
  await mkdir(dir, { recursive: true });
  const target = join(dir, `${key}.json`);
  await writeFile(`${target}.tmp`, JSON.stringify(pr));
  await rename(`${target}.tmp`, target);
}

// Refresh the pull request of every worktree branch that has a live session,
// once per branch however many sessions share it.
export async function refreshPrs(opts: {
  prDir: string;
  sessions: { cwd: string; branch: string | null }[];
  now: () => number;
  run: RunGh;
  failedAt: Map<string, number>;
}): Promise<number> {
  const seen = new Set<string>();
  let looked = 0;
  for (const s of opts.sessions) {
    if (!wantsPr(s.branch)) continue;
    const key = prKey(s.cwd, s.branch);
    if (seen.has(key)) continue;
    seen.add(key);

    const failed = opts.failedAt.get(key);
    if (failed !== undefined && opts.now() - failed < RETRY_AFTER_FAILURE_MS) continue;
    const cached = await readPr(opts.prDir, key);
    if (cached !== null && opts.now() - cached.at < PR_TTL_MS) continue;

    const pr = await lookupPr(opts.run, s.cwd, s.branch, opts.now());
    looked += 1;
    if (pr === null) {
      opts.failedAt.set(key, opts.now());
      continue;
    }
    opts.failedAt.delete(key);
    await writePr(opts.prDir, key, pr);
  }
  return looked;
}

// The words a task header uses for a pull request.
export function prLabel(pr: PrInfo): string | null {
  if (!pr.found) return null;
  if (pr.state === "MERGED") return `#${pr.number} merged`;
  if (pr.state === "CLOSED") return `#${pr.number} closed`;
  const checks = { pass: " ✓", fail: " ✗", pending: " …", none: "" }[pr.checks];
  let review = "in review";
  if (pr.draft) review = "draft";
  else if (pr.review === "APPROVED") review = "approved";
  else if (pr.review === "CHANGES_REQUESTED") review = "changes requested";
  return `#${pr.number}${checks} ${review}`;
}
