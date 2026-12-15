import { DIRECTOR_NAME } from "./director.ts";
import { sameKey } from "./ingest.ts";

/**
 * GET /state: 読むだけの鍵（`Authorization: Bearer <鍵>`。`STATE_READ_KEY`）が合えば、
 * Issue ごとの番・期限・回の番号などを JSON で返す。合わなければ 401。時刻は UNIX 時刻のミリ秒。
 */
export async function handleState(request: Request, env: Env): Promise<Response> {
  const auth = request.headers.get("authorization");
  const given = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : null;
  if (!(await sameKey(env.STATE_READ_KEY, given))) {
    return Response.json({ error: "認められません" }, { status: 401 });
  }
  const states = await env.DIRECTOR.getByName(DIRECTOR_NAME).snapshot();
  return Response.json({
    issues: states.map((s) => ({
      issue: s.issue,
      turn: s.turn,
      deadline: s.deadline,
      run: s.run,
      expired: s.expired,
      claimed: s.claimed,
      waitingSince: s.waitingSince,
    })),
  });
}
