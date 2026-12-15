import { join } from "node:path";
import { readBranchFromGit } from "./branch";
import { readRexMap, type RexMap, type RexTarget } from "./rexmap";
import { isOk, ok, type Result } from "./result";
import {
  readSessionsDir,
  type RawSession,
  type SessionScan,
} from "./sessions";
import {
  emptyDetail,
  readDetail,
  type SessionDetail,
} from "./transcript";
import { prKey, readPr, wantsPr, type PrInfo } from "./pr";
import { readSummary, type SessionSummary } from "./summary";
import { getUsage, type UsageCache, type UsageRow } from "./usage";

export type SessionRow = RawSession &
  SessionDetail & {
    target: RexTarget | null;
    summary: SessionSummary | null;
    pr: PrInfo | null;
  };

export type Snapshot = {
  generatedAt: number;
  usage: Result<UsageRow[]>;
  // When those usage rows were fetched. Null when there are none. The renderer
  // needs this to say so when a failed refresh left old numbers on screen.
  usageAt: number | null;
  sessions: SessionRow[];
  malformed: number;
  dead: number;
};

export function assemble(args: {
  now: number;
  scan: SessionScan;
  details: Map<number, SessionDetail>;
  summaries?: Map<string, SessionSummary>;
  prs?: Map<number, PrInfo>;
  usage: Result<UsageCache>;
  map: RexMap;
}): Snapshot {
  const sessions = args.scan.sessions.map((s): SessionRow => {
    const detail = args.details.get(s.pid) ?? emptyDetail();
    return {
      ...s,
      ...detail,
      target: args.map.get(s.pid) ?? null,
      summary: args.summaries?.get(s.sessionId) ?? null,
      pr: args.prs?.get(s.pid) ?? null,
    };
  });

  return {
    generatedAt: args.now,
    usage: isOk(args.usage) ? ok(args.usage.value.rows) : args.usage,
    usageAt: isOk(args.usage) ? args.usage.value.fetchedAt : null,
    sessions,
    malformed: args.scan.malformed,
    dead: args.scan.dead,
  };
}

let rexCache: { at: number; map: RexMap } | null = null;

async function cachedRexMap(now: number, ttlMs: number): Promise<RexMap> {
  if (rexCache !== null && now - rexCache.at >= 0 && now - rexCache.at < ttlMs) {
    return rexCache.map;
  }
  const map = await readRexMap();
  rexCache = { at: now, map };
  return map;
}

export async function collect(opts: {
  now: number;
  claudeDir: string;
  cachePath: string;
  usageTtlMs: number;
  rexTtlMs: number;
  // Off for the watch daemon, which never focuses a session. Each Rex lookup
  // is one process call per pane.
  locate?: boolean;
  summaryDir: string;
  prDir: string;
}): Promise<Snapshot> {
  const projectsDir = join(opts.claudeDir, "projects");

  const [fullScan, usage, map] = await Promise.all([
    readSessionsDir(join(opts.claudeDir, "sessions")),
    getUsage({
      cachePath: opts.cachePath,
      now: opts.now,
      ttlMs: opts.usageTtlMs,
    }),
    opts.locate === false ? Promise.resolve<RexMap>(new Map()) : cachedRexMap(opts.now, opts.rexTtlMs),
  ]);

  // The summarizer is itself a short-lived Claude Code session. It runs in the
  // summary directory, which is how it is told apart from Mark's own sessions.
  const scan = {
    ...fullScan,
    sessions: fullScan.sessions.filter((s) => s.cwd !== opts.summaryDir),
  };

  const summaries = new Map<string, SessionSummary>();
  await Promise.all(
    scan.sessions.map(async (s) => {
      const summary = await readSummary(opts.summaryDir, s.sessionId);
      if (summary !== null) summaries.set(s.sessionId, summary);
    }),
  );

  const details = new Map<number, SessionDetail>();
  await Promise.all(
    scan.sessions.map(async (s) => {
      let detail: SessionDetail;
      try {
        detail = await readDetail(projectsDir, s.cwd, s.sessionId, opts.now);
      } catch {
        // readDetail rejects when it reaches the read itself and the file is
        // unreadable: an unreadable transcript rejects with EACCES once the
        // detail cache misses on size or mtime. Promise.all is fail-fast, so
        // without this catch one such session would discard the whole
        // snapshot, including the usage rows fetched alongside it.
        detail = emptyDetail();
      }
      const branch = detail.branch ?? readBranchFromGit(s.cwd);
      details.set(s.pid, { ...detail, branch });
    }),
  );

  const prs = new Map<number, PrInfo>();
  await Promise.all(
    scan.sessions.map(async (s) => {
      const branch = details.get(s.pid)?.branch ?? null;
      if (!wantsPr(branch)) return;
      const pr = await readPr(opts.prDir, prKey(s.cwd, branch));
      if (pr !== null) prs.set(s.pid, pr);
    }),
  );

  return assemble({ now: opts.now, scan, details, summaries, prs, usage, map });
}
