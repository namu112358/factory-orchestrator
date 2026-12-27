import { summaryOf } from "./core/results.ts";
import { MINE, mineOf, readLedger } from "./ledger.ts";
import type { ApiAnswer, PortsEnv } from "./ports-api.ts";
import type { Session } from "./session.ts";

const DAYS = 30;

/** PR ごとの費用と結果（docs/design/console.md） */
export async function showResults(
  env: PortsEnv,
  who: Session,
  account: string,
  now: number,
): Promise<ApiAnswer> {
  const [listed, ledger] = await Promise.all([
    env.DB.prepare(`SELECT r.repository FROM repositories r WHERE ${MINE} ORDER BY 1`)
      .bind(...mineOf(who, account))
      .all<{ repository: string }>(),
    readLedger(env, who, account, now - DAYS * 24 * 60 * 60 * 1000),
  ]);
  // 手で足した台帳の行と記録とで、大文字と小文字が違うことがある
  const rows = Map.groupBy(ledger, (row) => row.repository.toLowerCase());
  const repositories = listed.results.map(({ repository }) => {
    const pulls = (rows.get(repository.toLowerCase()) ?? []).map(
      ({ repository: _name, ...pull }) => pull,
    );
    const summary = { auto: summaryOf(pulls, "auto"), other: summaryOf(pulls, "other") };
    return { repository, summary, pulls };
  });
  return { status: 200, body: { days: DAYS, repositories } };
}
