// Where each Claude Code session runs in Rex: the session, window and block
// (pane) that hold its process. Keyed by the pid from Claude's session file.

export type RexTarget = {
  sessionId: string;
  sessionLabel: string;
  windowId: string;
  blockId: string;
};

export type RexMap = Map<number, RexTarget>;

export type RexSession = { id: string; label: string };
export type RexBlock = { blockId: string; windowId: string };

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

// `rex ls --json`.
export function parseRexSessions(json: string): RexSession[] {
  try {
    const sessions = record(JSON.parse(json))?.sessions;
    if (!Array.isArray(sessions)) return [];
    const out: RexSession[] = [];
    for (const s of sessions) {
      const id = text(record(s)?.session_id);
      if (id !== null) out.push({ id, label: text(record(s)?.label) ?? id });
    }
    return out;
  } catch {
    return [];
  }
}

// `rex block ls -s SESSION --json`. Only blocks placed in a window: a detached
// block has no tab to focus.
export function parseRexBlocks(json: string): RexBlock[] {
  try {
    const blocks = record(JSON.parse(json))?.blocks;
    if (!Array.isArray(blocks)) return [];
    const out: RexBlock[] = [];
    for (const b of blocks) {
      const blockId = text(record(b)?.block_id);
      const windowId = text(record(b)?.window_id);
      if (blockId !== null && windowId !== null) out.push({ blockId, windowId });
    }
    return out;
  } catch {
    return [];
  }
}

// `rex block call -b BLOCK process`: the pids of the foreground process and of
// every process above it. Claude is usually the foreground process. While it
// runs a tool, a child of Claude can hold the foreground instead, and then
// Claude appears among the ancestors.
export function parseRexPids(json: string): number[] {
  try {
    const proc = record(JSON.parse(json));
    if (proc === null) return [];
    const candidates = [proc.foreground, ...(Array.isArray(proc.ancestors) ? proc.ancestors : [])];
    const pids: number[] = [];
    for (const c of candidates) {
      const pid = Number(record(c)?.pid);
      if (Number.isInteger(pid) && pid > 0) pids.push(pid);
    }
    return pids;
  } catch {
    return [];
  }
}

export function buildRexMap(
  entries: { session: RexSession; block: RexBlock; pids: number[] }[],
): RexMap {
  const map: RexMap = new Map();
  for (const { session, block, pids } of entries) {
    for (const pid of pids) {
      if (map.has(pid)) continue;
      map.set(pid, {
        sessionId: session.id,
        sessionLabel: session.label,
        windowId: block.windowId,
        blockId: block.blockId,
      });
    }
  }
  return map;
}

async function rex(args: string[]): Promise<string> {
  try {
    const proc = Bun.spawn(["rex", ...args], { stdout: "pipe", stderr: "ignore" });
    const out = await new Response(proc.stdout).text();
    return (await proc.exited) === 0 ? out : "";
  } catch {
    // rex is not on PATH, or no Rex server answers.
    return "";
  }
}

// One `rex block ls` per session and one `process` call per block, all in
// parallel. The caller caches the result, so this runs at most once per TTL.
export async function readRexMap(): Promise<RexMap> {
  const sessions = parseRexSessions(await rex(["ls", "--json"]));
  const perSession = await Promise.all(
    sessions.map(async (session) => {
      const blocks = parseRexBlocks(await rex(["block", "ls", "-s", session.id, "--json"]));
      return Promise.all(
        blocks.map(async (block) => ({
          session,
          block,
          pids: parseRexPids(
            await rex(["block", "call", "-s", session.id, "-b", block.blockId, "process"]),
          ),
        })),
      );
    }),
  );
  return buildRexMap(perSession.flat());
}
