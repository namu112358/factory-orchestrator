import { dayStartAt, deployDays } from "./core/deploys.ts";
import type { KpiPull } from "./core/kpi.ts";
import { MINE, mineOf, readLedger } from "./ledger.ts";
import type { ApiAnswer, PortsEnv } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { readWorks } from "./works.ts";

const DAY = 24 * 60 * 60 * 1000;
/** この 30 日と、その前の 30 日 */
const DAYS = 60;
/** 作業ごとの費用は、前の期間と比べない */
const WORK_DAYS = 30;
/** いちばん古い配布の、前の 7 日 */
const BEFORE_DAYS = 7;
/** PR を作る仕事。ほかの仕事が最初に積んだ PR は、人が作った PR を直しただけ */
const MAKING = new Set<string | null>(["implement", "reassess"]);

/** マイグレーションを当てる前は無い */
const hasTable = async (env: PortsEnv, name: string): Promise<boolean> =>
  (await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").bind(name).first()) !== null;

async function readDeploys(env: PortsEnv, account: string, since: number) {
  if (!(await hasTable(env, "deploys"))) return [];
  // D1 を共有する別の Worker の配布は、このアカウントのリポジトリに効かない
  const { results } = await env.DB.prepare(
    `SELECT d.deployed_at AS at, d.sha
     FROM deploys AS d
     JOIN worker_status AS s ON s.account = ? AND d.worker = json_extract(s.facts, '$.url')
     WHERE d.deployed_at >= ?
     ORDER BY d.deployed_at`,
  )
    .bind(account, since)
    .all<{ at: number; sha: string | null }>();
  return results;
}

type Fact = Pick<KpiPull, "repository" | "review_failed" | "sonar_failed" | "returned"> & {
  pr: number;
  at: number;
  by_person: number;
  first_commit_at: number | null;
  claimed_at: number | null;
};

/** claimed_at: PR に commit を積んだ回のうち、最初の回が仕事を受け取った時刻 */
async function readFacts(env: PortsEnv, who: Session, account: string, since: number) {
  if (!(await hasTable(env, "pull_facts"))) return [];
  const { results } = await env.DB.prepare(
    `SELECT f.repository, f.pr, f.merged_at AS at, f.by_person, f.first_commit_at,
       f.review_failed, f.sonar_failed, f.returned,
       (SELECT MIN(c.claimed_at) FROM pr_revisions AS p
        JOIN runs AS c ON c.repository = p.repository AND c.issue = p.issue AND c.run = p.run
        WHERE p.repository = f.repository AND p.pr = f.pr) AS claimed_at
     FROM pull_facts AS f
     WHERE f.merged_at >= ?4
       AND lower(f.repository) IN (SELECT lower(r.repository) FROM repositories r WHERE ${MINE})
     ORDER BY f.merged_at`,
  )
    .bind(...mineOf(who, account), since)
    .all<Fact>();
  return results;
}

const keyOf = ({ repository, pr }: { repository: string; pr: number }): string =>
  `${repository.toLowerCase()}#${pr}`;

/** ダッシュボード（docs/design/console.md） */
export async function showDashboard(
  env: PortsEnv,
  who: Session,
  account: string,
  now: number,
): Promise<ApiAnswer> {
  const until = dayStartAt(now) + DAY;
  const from = until - DAYS * DAY;
  const since = from - BEFORE_DAYS * DAY;
  const [deploys, facts, ledger, works] = await Promise.all([
    readDeploys(env, account, from),
    readFacts(env, who, account, since),
    readLedger(env, who, account, since),
    hasTable(env, "session_works").then((has) =>
      has ? readWorks(env, who, account, until - WORK_DAYS * DAY) : [],
    ),
  ]);
  const later = new Map(ledger.map((row) => [keyOf(row), row]));
  const pulls = facts.map((fact): KpiPull => {
    const row = later.get(keyOf(fact));
    const unattended = row?.driver === "auto" && MAKING.has(row.job);
    const start = unattended ? (fact.claimed_at ?? fact.first_commit_at) : fact.first_commit_at;
    return {
      repository: fact.repository,
      at: fact.at,
      auto: fact.by_person === 0,
      unattended,
      lead: start === null ? null : Math.max(0, fact.at - start) / 60_000,
      review_failed: fact.review_failed,
      sonar_failed: fact.sonar_failed,
      returned: fact.returned,
      troubled: row !== undefined && (row.reverted || row.caused_fix),
    };
  });
  return { status: 200, body: { until, now, days: deployDays(deploys), pulls, works } };
}
