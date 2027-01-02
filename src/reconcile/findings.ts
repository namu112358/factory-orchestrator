import { limitMs, limitOf } from "../flow/core/limits.ts";
import { PULLFROG_REVIEWER, SONAR_CHECK } from "../flow/core/rules.ts";
import { GithubApiError, GithubReader } from "../github/reader.ts";
import {
  annotationFindings,
  commentFindings,
  type Comments,
  type FailedCheck,
  type Finding,
  type ReadReview,
  reviewFindings,
  sonarFindings,
  sonarProject,
  type Source,
} from "./core/finding.ts";
import { outOfCalls } from "./pull-facts.ts";
import { githubConfig, type ReconcileEnv } from "./sweep.ts";

/** 数えるのは 30 日ごとの比べまで。始めた日に、古い分を読みに行かない */
const KEEP_MS = limitMs("finding-keep");
/**
 * 1 回に、出どころごとに読む数。新しい順に読むので、マージの多い日に 1 時間で増える数より少ないと、古い分をいつまでも読めない。
 * Workers の無料の枠（外への呼び出しが 1 回の起動で 50 回）では、使い切ったところで止まり、続きは次の回が読む
 */
export const MAX_READS = limitOf("finding-reads");
const SONAR_TIMEOUT_MS = 5_000;

interface Reading {
  env: ReconcileEnv;
  reader: GithubReader;
  repository: string;
  since: number;
  fetcher: typeof fetch;
}

const insert = (env: ReconcileEnv, repository: string, f: Finding): D1PreparedStatement =>
  env.DB.prepare(
    `INSERT INTO findings (repository, source, id, pr, tool, kind, path, sha, stops, answer, url, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
  ).bind(
    repository,
    f.source,
    f.id,
    f.pr,
    f.tool,
    f.kind,
    f.path,
    f.sha,
    f.stops,
    f.answer,
    f.url,
    f.at,
  );

/** 指摘・答えと「読んだ」を一緒に書く（片方だけ残ると、読み漏らすか、読み直し続ける） */
async function keep(
  { env, repository }: Reading,
  { source, subject }: { source: Source; subject: number },
  findings: readonly Finding[],
  answers: Comments["answers"] = [],
): Promise<void> {
  await env.DB.batch([
    ...findings.map((finding) => insert(env, repository, finding)),
    ...answers.map(({ id, answer }) =>
      env.DB.prepare(
        `UPDATE findings SET answer = ? WHERE repository = ? AND source = 'comment' AND id = ?
           AND COALESCE(answer, '') <> 'false-positive'`,
      ).bind(answer, repository, id),
    ),
    env.DB.prepare(
      "INSERT INTO finding_reads (repository, source, subject) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
    ).bind(repository, source, subject),
  ]);
}

/** 続けて呼んでも断られるだけの誤り。残りは次の回が読む */
export const stopsReading = (error: unknown): boolean =>
  outOfCalls(error) || (error instanceof GithubApiError && error.rateLimited);

/** 1 つずつ読む。読めないものは飛ばして続け、次の回でもう一度読む（1 つの失敗で、後ろを読まないままにしない） */
async function eachOf<T>(subjects: readonly T[], one: (subject: T) => Promise<void>) {
  const errors: unknown[] = [];
  for (const subject of subjects) {
    try {
      await one(subject);
    } catch (error) {
      if (stopsReading(error)) throw error;
      errors.push(error);
    }
  }
  if (errors.length > 0) throw new Error(errors.map(String).join(" / "));
}

/** もう無い（404・410）ものは、読み直しても無いので、0 件として読んだことにする */
const gone = (error: unknown): boolean =>
  error instanceof GithubApiError && (error.status === 404 || error.status === 410);

async function readOr<T>(request: () => Promise<{ data: T }>): Promise<T | []> {
  try {
    return (await request()).data;
  } catch (error) {
    if (gone(error)) return [];
    throw error;
  }
}

async function readChecks(at: Reading): Promise<void> {
  const { results } = await at.env.DB.prepare(
    `SELECT c.id, c.pr, c.sha, c.name, c.completed_at AS at FROM check_results AS c
     WHERE c.repository = ? AND c.app_slug = 'github-actions' AND c.conclusion = 'failure'
       AND c.completed_at >= ?
       AND NOT EXISTS (SELECT 1 FROM finding_reads AS r
         WHERE r.repository = c.repository AND r.source = 'ci' AND r.subject = c.id)
     ORDER BY c.completed_at DESC LIMIT ?`,
  )
    .bind(at.repository, at.since, MAX_READS)
    .all<FailedCheck>();
  await eachOf(results, async (check) => {
    const data = await readOr(() =>
      at.reader.client.request("GET /repos/{owner}/{repo}/check-runs/{check_run_id}/annotations", {
        ...at.reader.repository,
        check_run_id: check.id,
        per_page: 100,
      }),
    );
    await keep(
      at,
      { source: "ci", subject: check.id },
      annotationFindings(data, check, at.repository),
    );
  });
}

async function readReviews(at: Reading): Promise<void> {
  const { results } = await at.env.DB.prepare(
    `SELECT v.id, v.pr, v.sha, v.submitted_at AS at FROM reviews AS v
     WHERE v.repository = ? AND v.reviewer_kind = 'pullfrog' AND (v.nonblocking_count > 0 OR v.parsed = 0)
       AND v.submitted_at >= ?
       AND NOT EXISTS (SELECT 1 FROM finding_reads AS r
         WHERE r.repository = v.repository AND r.source = 'review' AND r.subject = v.id)
     ORDER BY v.submitted_at DESC LIMIT ?`,
  )
    .bind(at.repository, at.since, MAX_READS)
    .all<ReadReview>();
  await eachOf(results, async (review) => {
    const data = await readOr(() =>
      at.reader.client.request(
        "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews/{review_id}",
        {
          ...at.reader.repository,
          pull_number: review.pr,
          review_id: review.id,
        },
      ),
    );
    const from = { repository: at.repository, reviewer: PULLFROG_REVIEWER };
    await keep(at, { source: "review", subject: review.id }, reviewFindings(data, review, from));
  });
}

/** 行への指摘と返事。前に読んだ所から先だけを読むので、読んだ所（更新の時刻）を finding_reads に残す */
async function readComments(at: Reading): Promise<void> {
  const { env, reader, repository } = at;
  const last = await env.DB.prepare(
    "SELECT MAX(subject) AS until FROM finding_reads WHERE repository = ? AND source = 'comment'",
  )
    .bind(repository)
    .first<{ until: number | null }>();
  const { data } = await reader.client.request("GET /repos/{owner}/{repo}/pulls/comments", {
    ...reader.repository,
    sort: "updated",
    direction: "asc",
    since: new Date(Math.max(last?.until ?? 0, at.since)).toISOString(),
    per_page: 100,
  });
  const { findings, answers, until } = commentFindings(data, PULLFROG_REVIEWER);
  if (until === null || until === last?.until) return;
  await keep(at, { source: "comment", subject: until }, findings, answers);
}

async function sonarIssues({ repository, fetcher }: Reading, pr: number): Promise<unknown> {
  const url = new URL("https://sonarcloud.io/api/issues/search");
  url.searchParams.set("componentKeys", sonarProject(repository));
  url.searchParams.set("pullRequest", String(pr));
  url.searchParams.set("ps", "100");
  const response = await fetcher(url, { signal: AbortSignal.timeout(SONAR_TIMEOUT_MS) });
  // 非公開のプロジェクトは鍵が無いと読めない。何度読んでも同じなので、0 件として読んだことにする
  if (response.status >= 400 && response.status < 500 && response.status !== 429) return null;
  if (!response.ok) throw new Error(`SonarQube Cloud が ${response.status} を返しました`);
  return response.json();
}

/** マージした PR だけを読む（開いている間は、指摘も、直ったかも変わる）。SonarQube Cloud を使っていない PR は聞かない */
async function readSonar(at: Reading): Promise<void> {
  const { results } = await at.env.DB.prepare(
    `SELECT p.pr FROM pull_requests AS p
     WHERE p.repository = ? AND p.merged_at >= ?
       AND EXISTS (SELECT 1 FROM check_results AS c
         WHERE c.repository = p.repository AND c.pr = p.pr AND c.app_slug = ?)
       AND NOT EXISTS (SELECT 1 FROM finding_reads AS r
         WHERE r.repository = p.repository AND r.source = 'sonar' AND r.subject = p.pr)
     ORDER BY p.merged_at DESC LIMIT ?`,
  )
    .bind(at.repository, at.since, SONAR_CHECK.appSlug, MAX_READS)
    .all<{ pr: number }>();
  await eachOf(results, async ({ pr }) => {
    await keep(
      at,
      { source: "sonar", subject: pr },
      sonarFindings(await sonarIssues(at, pr), pr, at.repository),
    );
  });
}

/**
 * 検査とレビューの指摘を、種類と場所だけ残す（docs/design/records.md の「指摘の記録」）。1 つの出どころが読めなくても、
 * ほかは読む。外への呼び出しを使い切ったときは、次の回が続きを読むので失敗にしない
 */
export async function keepFindings(
  env: ReconcileEnv,
  now: number,
  fetcher: typeof fetch = (input, init) => fetch(input, init),
): Promise<void> {
  const config = await githubConfig(env, fetcher);
  if ("skipped" in config) return;
  const reader = new GithubReader(config.token, config.repository, fetcher);
  const at = { env, reader, repository: config.repository, since: now - KEEP_MS, fetcher };
  try {
    await eachOf([readChecks, readComments, readReviews, readSonar], (readSource) =>
      readSource(at),
    );
  } catch (error) {
    if (outOfCalls(error)) return;
    throw new Error(`読めない出どころがありました: ${String(error)}`, { cause: error });
  }
}
