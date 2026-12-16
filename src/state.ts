import { DIRECTOR_NAME } from "./director.ts";
import { checkKey } from "./ingest.ts";
import { rejectJson } from "./rejection.ts";

/**
 * GET /state: 読むだけの鍵（`Authorization: Bearer <鍵>`。`STATE_READ_KEY`）が合えば、指揮の台帳の Issue ごとの見直しの答え
 * （状態の名前・人待ちの理由・待ちの仕事・動いている回・関門で数える番・次に見直す時刻・見直した時刻）を JSON で返す。
 * 合わなければ 401。時刻は UNIX 時刻のミリ秒。
 * labelGaveUp: ラベルの写しの受け手が書くのをあきらめ、まだ後の写しで書き直していない写し（番号と時刻。無ければ null）。
 * GitHub のラベルが、見直しで決めたものと食い違っているかもしれない印（書き込みの結果は D1 の github_writes にもある）。
 * firePorts: 起動の口ごとの、この時間の幅に呼んだ回数・残り・待たせている仕事（Issue #238。呼んだ口だけ）。
 * d1: 指揮が D1 に書けているか・送り待ちの記録の数・最後に書けた時刻と書けなかった時刻（Issue #249。D1 に書けない間は
 * failing が true になり、pending が溜まる）。
 */
export async function handleState(request: Request, env: Env): Promise<Response> {
  const auth = request.headers.get("authorization");
  const given = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : null;
  const keyFailure = await checkKey(env.STATE_READ_KEY, given);
  if (keyFailure) return rejectJson("認められません", 401, keyFailure);
  const director = env.DIRECTOR.getByName(DIRECTOR_NAME);
  return Response.json({
    plan: await director.planSnapshot(),
    firePorts: await director.firePorts(),
    d1: await director.d1Status(),
  });
}
