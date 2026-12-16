import { d1UsageSafely } from "./d1-usage.ts";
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
 * ports: 起動の上限（429）で今待っている口の名前（D1 の routine_fire_attempts.port と同じ）と、待つ終わりの時刻
 * （Issue #201。過ぎた口は出さない。口の URL・起動の ID・トークンは出さない）。
 * plan の各行の fireWait: 上限で起動を待っている間だけ、受け直す時刻（until）と待たせた口（port。決まらなければ null）。
 * 起動中の借り・待っていないときは null（Issue #201）。読むだけで、指揮には書き込まない。
 * d1Writes: 今日（UTC）D1 に書いた行の見積もりと、1 日の上限（D1_DAILY_WRITE_LIMIT。既定 10 万行）に対する割合
 * （Issue #271。src/d1-usage.ts・docs/d1-writes.md。行を入れた分だけで、書き換えた分は入らない。読めなければ null）。
 */
export async function handleState(request: Request, env: Env): Promise<Response> {
  const auth = request.headers.get("authorization");
  const given = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : null;
  const keyFailure = await checkKey(env.STATE_READ_KEY, given);
  if (keyFailure) return rejectJson("認められません", 401, keyFailure);
  const director = env.DIRECTOR.getByName(DIRECTOR_NAME);
  const plan = await director.planSnapshot();
  const limits = await director.fireLimits();
  const waits = new Map(limits.waits.map((w) => [`${w.issue}/${w.run}`, w.wait]));
  return Response.json({
    plan: plan.map((row) => ({
      ...row,
      fireWait: row.run === null ? null : (waits.get(`${row.issue}/${row.run}`) ?? null),
    })),
    ports: limits.ports,
    firePorts: await director.firePorts(),
    d1: await director.d1Status(),
    d1Writes: await d1UsageSafely(env, Date.now()),
  });
}
