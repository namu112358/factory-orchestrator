import { isMissingMethodError } from "../d1/core/retry.ts";
import { d1UsageSafely } from "../d1/d1-usage.ts";
import { maskAccountName } from "../dispatch/core/account-name.ts";
import { firePortOrderOf } from "../dispatch/ports.ts";
import { byCodeUnit } from "../flow/core/order.ts";
import { checkKey } from "../ingest/ingest.ts";
import { rejectJson } from "../ingest/rejection.ts";
import { missingEnv, presentEnvNames } from "../repository/core/env-names.ts";
import { watchedRepositoriesOf } from "../repository/registry.ts";
import { directorOf } from "../repository/scope.ts";
import { axiomConfig, type AxiomEnv } from "./axiom.ts";
import { axiomView } from "./core/axiom.ts";

async function repositoriesView(env: AxiomEnv, unavailable: string[]) {
  const watched = await watchedRepositoriesOf(env);
  if (watched.unavailable) unavailable.push("repositories");
  return watched.repositories.map((w) => ({
    repository: w.repository,
    mode: w.mode,
    source: w.source,
    settings: Object.keys(w.settings).sort(byCodeUnit),
    ignored: w.ignored,
    malformed: w.malformed,
  }));
}

const masked = <T extends { account: string }>(rows: readonly T[]): T[] =>
  rows.map((row) => ({ ...row, account: maskAccountName(row.account) }));

/**
 * GET /state: 読むだけの鍵（`Authorization: Bearer <鍵>`。`STATE_READ_KEY`）が合えば、オーケストレーターの今を JSON で返す。合わなければ 401。
 * 時刻は UNIX 時刻のミリ秒。読むだけで、オーケストレーターには書き込まない（読んだこと自体は、オーケストレーターの SQLite の今日の数えに入る）。
 * 口の URL・起動の ID・トークンは出さない。
 * plan の各行の fireWait: 上限で起動を待っている間だけ入る（ほかは null）。
 * accountRests の resting: false は、休みの終わりを過ぎて試しているところ。
 * labelGaveUp: GitHub のラベルが、見直しで決めたものと食い違っているかもしれない印（書き込みの結果は D1 の github_writes にもある）。
 * D1 の書き込みの数は d1 と d1Writes で範囲と単位が違う: d1.writtenThisHour は、オーケストレーターが送り待ちからこの時間帯に D1 へ流した
 * 文（statement）の数で、1 時間の上限（rowsPerHour）と比べるためのもの（索引の行は数えない。受け口・Cron の書き込みは入らない）。
 * d1Writes.writes は、1 日の上限と比べる、D1 全体（D1 を共有するほかのリポジトリの Worker の分も入る）の「表の行 + 索引の行」の
 * 見積もり（行を入れた分だけで、書き換えた分は入らない。docs/design/d1-writes.md）。
 * claimAuth: 取った回を、共有の合言葉（key）と起動の札（token）のどちらで通したかの数と、いちばん新しい時刻（数え始める前の回は入らない）。
 * missingEnv: 名前だけを返し、値・値の長さ・値の一部は返さない。人ごとの ROUTINE_FIRE_PORTS_<ログイン名> は判定に入れない。
 * オーケストレーターには聞かない（Worker の env だけで決める）。
 * repositories: 対象のリポジトリ（D1 の台帳と環境変数から。docs/design/repositories.md）。設定は名前だけを返す。
 * 台帳を読めなければ、環境変数のリポジトリだけを返し、unavailable に repositories を足す。
 * unavailable: 配り直しの直後で、オーケストレーターが前の版のまま動き、呼んだ関数が無かった項目の名前。その項目は答えから抜く
 * （fireLimits が無ければ ports を抜き、plan の各行の fireWait は null）。「関数が無い」以外の誤りは、そのまま落とす（500）。
 */
export async function handleState(request: Request, env: AxiomEnv): Promise<Response> {
  const auth = request.headers.get("authorization");
  const given = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : null;
  const keyFailure = await checkKey(env.STATE_READ_KEY, given);
  if (keyFailure) return rejectJson("認められません", 401, keyFailure);
  const director = directorOf(env);
  const unavailable: string[] = [];
  const read = async <T>(name: string, call: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await call();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!isMissingMethodError(message)) throw error;
      console.warn("オーケストレーターに関数が無いので、項目を抜きます", name);
      unavailable.push(name);
      return undefined;
    }
  };
  const plan = await read("plan", () => director.planSnapshot());
  const limits = await read("ports", () => director.fireLimits());
  const firePorts = await read("firePorts", () => director.firePorts());
  const fireAccounts = await read("fireAccounts", () => director.fireAccounts());
  const d1 = await read("d1", () => director.d1Status());
  /** 読めた項目だけを、その名前で答えに入れる */
  const field = async <T>(name: string, call: () => Promise<T>) => {
    const value = await read(name, call);
    return value === undefined ? {} : { [name]: value };
  };
  const sqlUsage = await field("sqlUsage", () => director.sqlUsage());
  const catchUp = await field("catchUp", () => director.catchUpStatus());
  const axiom = await read("axiom", () => director.axiomCounts());
  const claimAuth = await field("claimAuth", () => director.claimAuth());
  const repositories = await repositoriesView(env, unavailable);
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
      : { ports: limits.ports, accountRests: masked(limits.accountRests ?? []) }),
    ...(firePorts === undefined ? {} : { firePorts }),
    ...(fireAccounts === undefined ? {} : { fireAccounts: masked(fireAccounts) }),
    firePortOrder: firePortOrderOf(env),
    ...(d1 === undefined ? {} : { d1 }),
    ...sqlUsage,
    ...catchUp,
    ...(axiom === undefined ? {} : { axiom: axiomView(axiomConfig(env) !== null, axiom) }),
    ...claimAuth,
    d1Writes: await d1UsageSafely(env, Date.now()),
    repositories,
    missingEnv: missingEnv(presentEnvNames(env as unknown as Record<string, unknown>)),
    unavailable,
  });
}
