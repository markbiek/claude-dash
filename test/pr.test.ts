import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pickPr, prLabel, readPr, prKey, refreshPrs, rollupChecks, wantsPr, type RunGh } from "../src/pr";

const NOW = 1_788_978_000_000;

test("rollupChecks reads check runs and commit statuses together", () => {
  expect(rollupChecks([])).toBe("none");
  expect(rollupChecks([{ conclusion: "SUCCESS" }, { state: "SUCCESS" }, { conclusion: "SKIPPED" }])).toBe("pass");
  expect(rollupChecks([{ conclusion: "SUCCESS" }, { status: "IN_PROGRESS", conclusion: "" }])).toBe("pending");
  expect(rollupChecks([{ status: "IN_PROGRESS", conclusion: "" }, { conclusion: "FAILURE" }])).toBe("fail");
});

test("pickPr prefers an open pull request over a newer merged one", () => {
  const pr = pickPr(
    [
      { number: 2, state: "MERGED", isDraft: false, reviewDecision: "APPROVED", statusCheckRollup: [] },
      { number: 1, state: "OPEN", isDraft: false, reviewDecision: "", statusCheckRollup: [] },
    ],
    NOW,
  );
  expect(pr.found && pr.number).toBe(1);
});

test("pickPr reports no pull request for an empty list", () => {
  expect(pickPr([], NOW)).toEqual({ found: false, at: NOW });
});

test("prLabel names the checks and the review", () => {
  const base = { found: true as const, number: 7, state: "OPEN" as const, draft: false, review: "", url: "", at: NOW };
  expect(prLabel({ ...base, checks: "fail" })).toBe("#7 ✗ in review");
  expect(prLabel({ ...base, checks: "pass", review: "APPROVED" })).toBe("#7 ✓ approved");
  expect(prLabel({ ...base, checks: "none", draft: true })).toBe("#7 draft");
  expect(prLabel({ ...base, checks: "pass", state: "MERGED" })).toBe("#7 merged");
  expect(prLabel({ found: false, at: NOW })).toBe(null);
});

test("wantsPr skips default branches and detached heads", () => {
  expect(wantsPr("fix/footer")).toBe(true);
  expect(wantsPr("trunk")).toBe(false);
  expect(wantsPr("HEAD")).toBe(false);
  expect(wantsPr("a1b2c3d")).toBe(false);
  expect(wantsPr(null)).toBe(false);
});

test("refreshPrs looks each branch up once and then serves the cache", async () => {
  const prDir = mkdtempSync(join(tmpdir(), "claude-dash-pr-"));
  const calls: string[] = [];
  const run: RunGh = async (cwd, args) => {
    calls.push(`${cwd} ${args[3]}`);
    return JSON.stringify([{ number: 9, state: "OPEN", statusCheckRollup: [{ conclusion: "SUCCESS" }] }]);
  };
  const sessions = [
    { cwd: "/w/a", branch: "fix/a" },
    { cwd: "/w/a", branch: "fix/a" },
    { cwd: "/w/b", branch: "trunk" },
  ];
  const opts = { prDir, sessions, now: () => NOW, run, failedAt: new Map<string, number>() };

  expect(await refreshPrs(opts)).toBe(1);
  expect(await refreshPrs(opts)).toBe(0);
  expect(calls).toEqual(["/w/a fix/a"]);
  const saved = await readPr(prDir, prKey("/w/a", "fix/a"));
  expect(saved?.found && saved.checks).toBe("pass");
});
