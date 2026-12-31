import { isShadow } from "../director/contract.ts";
import { CONSULT_GUIDE, ENTRY_GUIDE, JOB_GUIDES } from "../flow/guides.ts";
import { sameRepository } from "../repository/core/registry.ts";
import { SOURCE_REPOSITORY } from "../repository/core/source-repository.ts";
import { repositoryOf } from "../repository/repository.ts";
import { type SkipRepository, watchedScopes } from "../repository/scope.ts";
import { type DeployNotice, deployNoticeId } from "../slack/core/deploy-notice.ts";
import { digestChannel } from "../slack/core/slack.ts";
import { deployIssueRequest } from "./core/deploy-issue.ts";
import {
  BASELINE_DAYS,
  BASELINE_MS,
  type DeployWatch,
  isWatching,
  nextWatch,
  type Tally,
  worsenedChecks,
} from "./core/deploy-watch.ts";

/** 任意の設定なので、生成した Env の型には無い */
type WatchEnv = Env & { GIT_SHA?: string; SLACK_DIGEST_CHANNEL?: string };

/**
 * 表ごとに、記録を check・repository・subject・at・ok の形で読む（D1 は UNION の項の数を絞るので、表ごとの文にする）。
 * 起動の 429（使用量の上限）・結果の分からない起動・古い頼み（stale）・頼む相手のいない依頼（skipped）は、成功とも失敗とも数えない。
 * 突き合わせの skipped は、秘密の値が抜けた配布で増えるので失敗に数える
 */
const SOURCES = [
  `SELECT 'fire' AS name, repository, issue AS subject, called_at AS at, result = 'fired' AS ok
     FROM routine_fire_attempts WHERE result IN ('fired', 'error', 'fatal')`,
  `SELECT 'reconcile' AS name, repository, window_at AS subject, window_at AS at, status = 'ok' AS ok
     FROM reconcile_runs`,
  `SELECT 'inbox' AS name, repository, delivery_id AS subject, received_at AS at, 0 AS ok
     FROM director_inbox`,
  `SELECT kind AS name, repository, issue AS subject, at, result IN ('written', 'unchanged') AS ok
     FROM github_writes WHERE result <> 'stale'`,
  ...(
    [
      ["comment", "comment_writes"],
      ["people", "pull_people_writes"],
    ] as const
  ).map(
    ([name, table]) =>
      `SELECT '${name}' AS name, repository, issue AS subject, at,
         result IN ('written', 'unchanged') AS ok
       FROM ${table} WHERE result NOT IN ('stale', 'skipped')`,
  ),
];

/** 同じ相手への 1 時間の中のやり直しは 1 件にまとめ、1 度でも通れば成功と数える */
const tallySql = (source: string): string =>
  `SELECT name, late, COUNT(*) AS total, SUM(1 - ok) AS bad,
     COUNT(DISTINCT CASE WHEN ok = 0 THEN hour END) AS bad_hours,
     COUNT(DISTINCT CASE WHEN ok = 0 THEN repository || '#' || subject END) AS bad_subjects
   FROM (
     SELECT name, repository, subject, at / 3600000 AS hour, at >= ?2 AS late, MAX(ok) AS ok
     FROM (${source})
     WHERE at >= ?1 AND at <= ?3 AND repository IN (SELECT value FROM json_each(?4))
     GROUP BY name, repository, subject, hour, late
   )
   GROUP BY name, late`;

type TallyRow = {
  name: Tally["check"];
  late: number;
  total: number;
  bad: number;
  bad_hours: number;
  bad_subjects: number;
};

async function readTallies(
  db: D1Database,
  repositories: readonly string[],
  deployedAt: number,
  now: number,
): Promise<Tally[]> {
  const from = deployedAt - BASELINE_MS;
  const results = await db.batch<TallyRow>(
    SOURCES.map((source) =>
      db.prepare(tallySql(source)).bind(from, deployedAt, now, JSON.stringify(repositories)),
    ),
  );
  return results.flatMap(({ results: rows }) =>
    rows.map((row) => ({
      check: row.name,
      after: row.late === 1,
      total: row.total,
      bad: row.bad,
      badHours: row.bad_hours,
      badSubjects: row.bad_subjects,
    })),
  );
}

type WatchRow = {
  version: string;
  deployed_at: number;
  checked_at: number;
  notified_at: number | null;
};

async function readWatch(db: D1Database, worker: string): Promise<DeployWatch | null> {
  const row = await db
    .prepare(
      "SELECT version, deployed_at, checked_at, notified_at FROM deploy_watches WHERE worker = ?",
    )
    .bind(worker)
    .first<WatchRow>();
  return row === null
    ? null
    : {
        version: row.version,
        deployedAt: row.deployed_at,
        checkedAt: row.checked_at,
        notifiedAt: row.notified_at,
      };
}

const watchRow = (db: D1Database, worker: string, watch: DeployWatch): D1PreparedStatement =>
  db
    .prepare(
      `INSERT INTO deploy_watches (worker, version, deployed_at, checked_at, notified_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (worker) DO UPDATE SET version = excluded.version,
         deployed_at = excluded.deployed_at, checked_at = excluded.checked_at,
         notified_at = excluded.notified_at`,
    )
    .bind(worker, watch.version, watch.deployedAt, watch.checkedAt, watch.notifiedAt);

/** 手順書が変わった配布を見分けるための指紋。どこが変わったかは、commit の差分で見る */
async function guidesPrint(): Promise<string> {
  const text = new TextEncoder().encode(JSON.stringify([JOB_GUIDES, CONSULT_GUIDE, ENTRY_GUIDE]));
  return new Uint8Array(await crypto.subtle.digest("SHA-256", text)).toHex().slice(0, 16);
}

/** 今の版を控える。版が変わっていたら配布の記録も足す（控えだけが進んで、記録が抜けないように、まとめて書く） */
async function keepWatch(
  env: WatchEnv,
  previous: DeployWatch | null,
  watch: DeployWatch,
): Promise<void> {
  const worker = env.WORKER_PUBLIC_URL;
  const row = watchRow(env.DB, worker, watch);
  if (previous?.version === watch.version) {
    await row.run();
    return;
  }
  const deploy = env.DB.prepare(
    "INSERT OR REPLACE INTO deploys (worker, deployed_at, version, sha, guides) VALUES (?, ?, ?, ?, ?)",
  ).bind(worker, watch.deployedAt, watch.version, env.GIT_SHA || null, await guidesPrint());
  await env.DB.batch([row, deploy]);
}

/** 1 つ前の版の commit。前の行が無いか、その行の commit が分からなければ null */
const previousSha = (db: D1Database, worker: string, deployedAt: number): Promise<string | null> =>
  db
    .prepare(
      `SELECT sha FROM deploys WHERE worker = ? AND deployed_at < ?
       ORDER BY deployed_at DESC LIMIT 1`,
    )
    .bind(worker, deployedAt)
    .first<string>("sha");

/** 配布元のリポジトリに Issue を作る頼みを積む。書くのは写しの受け手で、影・止め札なら受け手が捨てる */
async function askIssue(
  env: WatchEnv,
  scopes: readonly WatchEnv[],
  notice: DeployNotice,
): Promise<void> {
  const source = scopes.find((s) => sameRepository(s.GITHUB_REPOSITORY ?? "", SOURCE_REPOSITORY));
  if (source === undefined) {
    console.warn("配布元のリポジトリを見ていないので、見張りの Issue は作りません", notice.id);
    return;
  }
  const previous = await previousSha(env.DB, env.WORKER_PUBLIC_URL, notice.deployedAt);
  await source.GITHUB_SYNC_QUEUE.sendBatch([{ body: deployIssueRequest(notice, previous) }]);
}

/**
 * Slack の知らせと Issue の頼みを渡し、両方を渡せたかを返す。片方を渡せなくても、もう片方は渡す（Slack を渡せなければ投げる）。
 * 次の回にもう 1 度渡しても、Slack の受け手は同じ ID の 2 通めを捨て、Issue の受け手は開いているものがあれば作らない
 */
async function handOver(
  env: WatchEnv,
  scopes: readonly WatchEnv[],
  target: WatchEnv,
  notice: DeployNotice,
): Promise<boolean> {
  const [slack, issue] = await Promise.allSettled([
    target.SLACK_QUEUE.send(notice),
    askIssue(env, scopes, notice),
  ]);
  if (issue.status === "rejected") {
    console.error("見張りの Issue の頼みを積めませんでした", issue.reason);
  }
  if (slack.status === "rejected") throw slack.reason;
  return issue.status === "fulfilled";
}

/**
 * 配った後の見張り（docs/design/worker.md）。毎時の仕事の終わりに 1 回呼ぶ。配布はどのリポジトリにも効くので、
 * リポジトリごとではなく、見ている全部をまとめて比べ、知らせも 1 通にする。
 * D1 を共有する別の Worker の失敗を、この配布のせいにしないよう、skip（毎時の仕事と同じ判定）のリポジトリは数えない
 */
export async function watchDeploy(
  env: WatchEnv,
  now: number,
  skip?: SkipRepository,
): Promise<void> {
  const worker = env.WORKER_PUBLIC_URL;
  const { id, timestamp } = env.CF_VERSION_METADATA;
  const current = { version: id, createdAt: Date.parse(timestamp) };
  const previous = await readWatch(env.DB, worker);
  const watch = nextWatch(previous, current, now);
  await keepWatch(env, previous, watch);
  if (!isWatching(watch, now)) return;

  const scopes = await watchedScopes(env, skip);
  const tallies = await readTallies(env.DB, scopes.map(repositoryOf), watch.deployedAt, now);
  const worsened = worsenedChecks(tallies, watch, now);
  // 送れる設定のリポジトリが無ければ、どれか 1 つに渡す（受け手が、送らなかった理由を slack_notices に残す）
  const target =
    scopes.find((s) => !isShadow(s.DIRECTOR_MODE) && digestChannel(s.SLACK_DIGEST_CHANNEL)) ??
    scopes[0];
  if (worsened.length === 0 || target === undefined) return;

  const notice: DeployNotice = {
    kind: "deploy",
    id: deployNoticeId(watch.version, watch.deployedAt),
    sha: env.GIT_SHA || null,
    deployedAt: watch.deployedAt,
    baselineDays: BASELINE_DAYS,
    worsened,
  };
  if (!(await handOver(env, scopes, target, notice))) return;
  await watchRow(env.DB, worker, { ...watch, notifiedAt: now }).run();
}
