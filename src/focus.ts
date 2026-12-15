import type { SessionRow } from "./collect";
import { err, ok, type Result } from "./result";

export type FocusPlan = { commands: string[][]; hint: string | null };

// Show the session's Rex session and tab in the app, then put the cursor in
// its pane. session.select needs Remote Control on in the Rex app.
export function planFocus(
  row: Pick<SessionRow, "target" | "name">,
): Result<FocusPlan> {
  if (row.target === null) return err("session is not in a Rex pane");
  const { sessionId, windowId, blockId } = row.target;
  return ok({
    commands: [
      ["rex", "do", "session.select", `session_id=${sessionId}`, `window_id=${windowId}`],
      ["rex", "focus", "-s", sessionId, blockId],
    ],
    hint: null,
  });
}

export async function runFocus(plan: FocusPlan): Promise<Result<null>> {
  for (const argv of plan.commands) {
    let proc;
    try {
      proc = Bun.spawn(argv, { stdout: "ignore", stderr: "pipe" });
    } catch (e) {
      return err(`${argv[0]} could not start: ${String(e)}`);
    }
    const code = await proc.exited;
    if (code !== 0) {
      const detail = await new Response(proc.stderr).text();
      return err(`${argv.join(" ")} exited ${code}: ${detail.trim()}`);
    }
  }
  return ok(null);
}
