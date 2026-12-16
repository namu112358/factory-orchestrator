import { DIRECTOR_NAME } from "./director.ts";
import { checkKey } from "./ingest.ts";
import { rejectJson } from "./rejection.ts";

/**
 * GET /state: 読むだけの鍵（`Authorization: Bearer <鍵>`。`STATE_READ_KEY`）が合えば、
 * Issue ごとの番・期限・回の番号などを JSON で返す。合わなければ 401。時刻は UNIX 時刻のミリ秒。
 * labelGaveUp: ラベルの写しの受け手が書くのをあきらめ、まだ後の写しで書き直していない写し（番号と時刻。無ければ null）。
 * GitHub のラベルが、指揮の番と食い違っているかもしれない印（書き込みの結果は D1 の github_writes にもある）。
 * phase・hold: 名前のある状態と、人の番の理由（人の番でなければ null。Issue #126。docs/holds.md）。
 */
export async function handleState(request: Request, env: Env): Promise<Response> {
  const auth = request.headers.get("authorization");
  const given = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : null;
  const keyFailure = await checkKey(env.STATE_READ_KEY, given);
  if (keyFailure) return rejectJson("認められません", 401, keyFailure);
  const director = env.DIRECTOR.getByName(DIRECTOR_NAME);
  const states = await director.snapshot();
  const gaveUp = new Map((await director.labelStatus()).map((l) => [l.issue, l.gaveUp]));
  return Response.json({
    issues: states.map((s) => ({
      issue: s.issue,
      turn: s.turn,
      deadline: s.deadline,
      run: s.run,
      expired: s.expired,
      claimed: s.phase === "working",
      phase: s.phase,
      hold: s.phase === "human" ? s.hold : null,
      waitingSince: s.waitingSince,
      labelGaveUp: gaveUp.get(s.issue) ?? null,
    })),
  });
}
