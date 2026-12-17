import { axiomConfig, type AxiomEnv } from "./axiom.ts";
import { axiomView } from "./core/axiom.ts";
import { missingEnv, presentEnvNames } from "./core/env-names.ts";
import { isMissingMethodError } from "./core/retry.ts";
import { d1UsageSafely } from "./d1-usage.ts";
import { DIRECTOR_NAME } from "./director.ts";
import { firePortOrderOf } from "./ports.ts";
import { checkKey } from "./ingest.ts";
import { rejectJson } from "./rejection.ts";

/**
 * GET /state: 読むだけの鍵（`Authorization: Bearer <鍵>`。`STATE_READ_KEY`）が合えば、指揮の台帳の Issue ごとの見直しの答え
 * （状態の名前・人待ちの理由・待ちの仕事・動いている回・関門で数える番・次に見直す時刻・見直した時刻）を JSON で返す。
 * 合わなければ 401。時刻は UNIX 時刻のミリ秒。
 * labelGaveUp: ラベルの写しの受け手が書くのをあきらめ、まだ後の写しで書き直していない写し（番号と時刻。無ければ null）。
 * GitHub のラベルが、見直しで決めたものと食い違っているかもしれない印（書き込みの結果は D1 の github_writes にもある）。
 * firePorts: 起動の口ごとの、この時間の幅に呼んだ回数・残り・待たせている仕事（Issue #238。呼んだ口だけ。
 * 待たせている仕事は、アカウントの残りも含めた判断。Issue #306）。
 * fireAccounts: アカウント（口の値の `account`）ごとの、この時間の幅に呼んだ回数・残り・待たせている仕事
 * （Issue #306。呼んだアカウントだけ。アカウントの名前の順）。
 * firePortOrder: 今の口の選び方（FIRE_PORT_ORDER。first・most-room。Issue #306）。
 * d1: 指揮が D1 に書けているか・送り待ちの記録の数・最後に書けた時刻と書けなかった時刻・この時間帯に書いた行と上限・
 * 書き終える見込み（Issue #249・#284。D1 に書けない間は failing が true になり、pending が溜まる）と、溜め置きの上限
 * （outboxLimit）・今日捨てた細かい記録の数（dropped。Issue #321）。
 * ports: 起動の上限（429）で今待っている口の名前（D1 の routine_fire_attempts.port と同じ）と、待つ終わりの時刻
 * （Issue #201。過ぎた口は出さない。口の URL・起動の ID・トークンは出さない）。
 * accountRests: 使用量の上限で休んだとみなしたアカウント（Issue #308）。owner: 口の持ち主（既定の口は null）・account: 設定で付けた
 * アカウントの名前・until: 休みが解ける見込みの時刻・resting: まだ休みの中か（false は、終わりを過ぎて試しているところ）。
 * 口の値の URL・トークンは出さない。fireLimits が無ければ ports と一緒に抜く（前の版の指揮で、fireLimits が返さなければ空の配列）。
 * plan の各行の fireWait: 上限で起動を待っている間だけ、受け直す時刻（until）と待たせた口（port。決まらなければ null）。
 * 起動中の借り・待っていないときは null（Issue #201）。読むだけで、指揮には書き込まない。
 * sqlUsage: 指揮の SQLite の今日（UTC）の読み・書きの行・上限・上限に対する割合・しきい値と、動きごとの読み・書きの行
 * （byOp。Issue #285・#309。docs/director.md）と、書く量を絞っているか（throttle。Issue #321）。読んだこと自体も、指揮の今日の数えに入る（合図の終わりに sql_usage_ops の行を書く）。
 * axiom: OTel の細かい記録を Axiom へ流した数（Issue #320。docs/axiom.md）。enabled: 設定がそろっているか・enqueued: キューに
 * 入れた件・sent: 送れた件・gaveUp: 諦めた数の合計（内訳は gaveUpBy）・pending: 入れた件 − 送れた件 − 受け手が諦めた件。
 * 数は指揮が持つ（D1 には書かない）。
 * d1Writes: D1 全体（受け口・指揮・Cron と、D1 を共有するほかのリポジトリの Worker の分も入る）に今日（UTC）入れた行を、
 * 索引に書いた行を含めて見積もった数と、1 日の上限（D1_DAILY_WRITE_LIMIT。既定 10 万行）に対する割合（Issue #271。
 * src/d1-usage.ts・docs/d1-writes.md。行を入れた分だけで、書き換えた分は入らない。読めなければ null）。
 * D1 の書き込みの数は d1 にもあるが、範囲と単位が違う: d1.writtenThisHour は、指揮が送り待ちからこの時間帯に D1 へ流した
 * 文（statement）の数で、1 時間の上限（rowsPerHour）と比べるためのもの（索引の行は数えない。受け口・Cron の書き込みは入らない）。
 * d1Writes.writes は、1 日の上限と比べる、D1 全体の「表の行 + 索引の行」の見積もり。
 * catchUp: 書けない状態（D1 に書けない・書く量の絞り）から戻ったときの追いつき（Issue #327。docs/director.md）。pending: まだ使って
 * いない追いつき待ちの印（cause・書けなくなった時刻 since・戻った時刻 at。無ければ null）・last: 最後の追いつきの結果（見直しに
 * 積んだ数 swept・開いている Issue の一覧を読めたか sweepStatus・since 以降に失敗した Webhook の配達の数 dropped（読めなければ
 * null）・読み切ったか complete・読めなかった理由 unreadable（no-token・forbidden・not-found・ambiguous・api-error）。無ければ null）。
 * missingEnv: Worker が読む秘密の値・変数のうち、値の入っていない名前（Issue #323。required: 必ず要るもの・optional: 機能を使うときだけ
 * 要るか既定の値があるもの。どちらも名前の順。表と判定は src/core/env-names.ts）。名前だけを返し、値・値の長さ・値の一部は返さない。
 * 空の文字列は無いとみなす。人ごとの ROUTINE_FIRE_PORTS_<ログイン名> は判定に入れない。指揮には聞かない（Worker の env だけで決める）。
 * unavailable: 配り直しの直後で、指揮が前の版のまま動き、呼んだ関数が無かった（Issue #272）項目の名前。その項目は答えから抜く
 * （fireLimits が無ければ ports を抜き、plan の各行の fireWait は null）。抜いていなければ空の配列。
 * 「関数が無い」以外の誤りは、そのまま落とす（500）。
 */
export async function handleState(request: Request, env: AxiomEnv): Promise<Response> {
  const auth = request.headers.get("authorization");
  const given = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : null;
  const keyFailure = await checkKey(env.STATE_READ_KEY, given);
  if (keyFailure) return rejectJson("認められません", 401, keyFailure);
  const director = env.DIRECTOR.getByName(DIRECTOR_NAME);
  const unavailable: string[] = [];
  /** 指揮の関数を 1 つ呼ぶ。「関数が無い」で落ちたら、名前を unavailable に入れて undefined を返す */
  const read = async <T>(name: string, call: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await call();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!isMissingMethodError(message)) throw error;
      console.warn("指揮に関数が無いので、項目を抜きます", name);
      unavailable.push(name);
      return undefined;
    }
  };
  const plan = await read("plan", () => director.planSnapshot());
  const limits = await read("ports", () => director.fireLimits());
  const firePorts = await read("firePorts", () => director.firePorts());
  const fireAccounts = await read("fireAccounts", () => director.fireAccounts());
  const d1 = await read("d1", () => director.d1Status());
  const sqlUsage = await read("sqlUsage", () => director.sqlUsage());
  const catchUp = await read("catchUp", () => director.catchUpStatus());
  const axiom = await read("axiom", () => director.axiomCounts());
  const waits = new Map((limits?.waits ?? []).map((w) => [`${w.issue}/${w.run}`, w.wait]));
  return Response.json({
    ...(plan === undefined
      ? {}
      : {
          plan: plan.map((row) => ({
            ...row,
            fireWait: row.run === null ? null : (waits.get(`${row.issue}/${row.run}`) ?? null),
          })),
        }),
    ...(limits === undefined
      ? {}
      : { ports: limits.ports, accountRests: limits.accountRests ?? [] }),
    ...(firePorts === undefined ? {} : { firePorts }),
    ...(fireAccounts === undefined ? {} : { fireAccounts }),
    firePortOrder: firePortOrderOf(env),
    ...(d1 === undefined ? {} : { d1 }),
    ...(sqlUsage === undefined ? {} : { sqlUsage }),
    ...(catchUp === undefined ? {} : { catchUp }),
    ...(axiom === undefined ? {} : { axiom: axiomView(axiomConfig(env) !== null, axiom) }),
    d1Writes: await d1UsageSafely(env, Date.now()),
    missingEnv: missingEnv(presentEnvNames(env as unknown as Record<string, unknown>)),
    unavailable,
  });
}
