import { limitMs, limitOf } from "../flow/core/limits.ts";
import { SONAR_CHECK } from "../flow/core/rules.ts";
import { GithubApiError, GithubReader } from "../github/reader.ts";
import { namingOf } from "../repository/naming.ts";
import {
  byPerson,
  changedLinks,
  commitsOf,
  failedOnce,
  type MergedPull,
  mergedPulls,
} from "./core/pull-facts.ts";
import { githubConfig, type ReconcileEnv } from "./sweep.ts";

/** 30 日ずつの 2 つの期間を、7 日前とも比べられる長さ */
const KEEP_MS = limitMs("pull-facts-keep");
/** 1 件に GitHub を「3 + commit の数」回読む。過去の分は、毎時少しずつ埋める */
const MAX_PULLS = limitOf("pull-facts-per-run");
const MAX_PAGES = limitOf("pull-facts-pages");
const PER_PAGE = 100;

type Check = { name: string; appSlug: string };

/** 題を残す前に記録した行には、一覧の答えにある題を入れる（1 件ずつ読み直すと、呼び出しの枠を使い切る） */
async function fillTitles(env: ReconcileEnv, pulls: readonly MergedPull[]): Promise<void> {
  if (pulls.length === 0) return;
  const update = env.DB.prepare("UPDATE pull_facts SET title = ? WHERE repository = ? AND pr = ?");
  await env.DB.batch(pulls.map(({ pr, title }) => update.bind(title, env.GITHUB_REPOSITORY, pr)));
}

/** 一覧の答えに本文も入っているので、外への呼び出しは増えない。マージの後に本文を直しても、次の回で合わせ直す */
async function keepLinks(env: ReconcileEnv, pulls: readonly MergedPull[]): Promise<void> {
  const { DB, GITHUB_REPOSITORY: repository } = env;
  const { results } = await DB.prepare(
    "SELECT pr, issue FROM pull_issues WHERE repository = ? AND pr IN (SELECT value FROM json_each(?))",
  )
    .bind(repository, JSON.stringify(pulls.map(({ pr }) => pr)))
    .all<{ pr: number; issue: number }>();
  const statements = changedLinks(pulls, results).flatMap(({ pr, issues }) => [
    DB.prepare("DELETE FROM pull_issues WHERE repository = ? AND pr = ?").bind(repository, pr),
    ...issues.map((issue) =>
      DB.prepare("INSERT INTO pull_issues (repository, pr, issue) VALUES (?, ?, ?)").bind(
        repository,
        pr,
        issue,
      ),
    ),
  ]);
  if (statements.length > 0) await DB.batch(statements);
}

async function unrecorded(env: ReconcileEnv, reader: GithubReader, since: number, base: string) {
  const { results } = await env.DB.prepare(
    "SELECT pr, title FROM pull_facts WHERE repository = ? AND merged_at >= ?",
  )
    .bind(env.GITHUB_REPOSITORY, since)
    .all<{ pr: number; title: string | null }>();
  const known = new Map(results.map(({ pr, title }) => [pr, title]));
  const found: MergedPull[] = [];
  for (let page = 1; page <= MAX_PAGES && found.length < MAX_PULLS; page++) {
    const { data } = await reader.client.request("GET /repos/{owner}/{repo}/pulls", {
      ...reader.repository,
      state: "closed",
      base,
      sort: "updated",
      direction: "desc",
      per_page: PER_PAGE,
      page,
    });
    const { pulls, done } = mergedPulls(data, since);
    await keepLinks(env, pulls);
    found.push(...pulls.filter(({ pr }) => !known.has(pr)));
    await fillTitles(
      env,
      pulls.filter(({ pr, title }) => title !== null && known.get(pr) === null),
    );
    if (done || data.length < PER_PAGE) break;
  }
  return found.slice(0, MAX_PULLS);
}

type Runs = { sha: string; json: unknown };

/** 外への呼び出しを減らすため、commit のチェックは名前で絞らず、commit ごとに 1 回で読む */
async function runsOf(reader: GithubReader, shas: readonly string[]): Promise<Runs[]> {
  const runs: Runs[] = [];
  for (const sha of shas) {
    const { data } = await reader.client.request(
      "GET /repos/{owner}/{repo}/commits/{ref}/check-runs",
      { ...reader.repository, ref: sha, filter: "all", per_page: 100 },
    );
    runs.push({ sha, json: data });
  }
  return runs;
}

/** check が不合格にした commit。force push で消えた commit は、GitHub の一覧に無いので、届いた記録から足す */
async function failedShas(
  env: ReconcileEnv,
  { pr, runs }: { pr: number; runs: readonly Runs[] },
  check: Check | null,
): Promise<Set<string>> {
  if (check === null) return new Set();
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT sha FROM check_results
     WHERE repository = ? AND pr = ? AND name = ? AND app_slug = ? AND conclusion = 'failure'
       AND sha IS NOT NULL`,
  )
    .bind(env.GITHUB_REPOSITORY, pr, check.name, check.appSlug)
    .all<{ sha: string }>();
  const listed = runs.filter(({ json }) => failedOnce(json, check));
  return new Set([...results, ...listed].map(({ sha }) => sha));
}

async function record(
  env: ReconcileEnv,
  reader: GithubReader,
  { pr, mergedAt, title }: MergedPull,
  reviewCheck: Check | null,
): Promise<void> {
  const at = { ...reader.repository, pull_number: pr };
  const pull = await reader.client.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", at);
  const reviews = await reader.client.request(
    "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews",
    { ...at, per_page: 100 },
  );
  const commits = await reader.client.request(
    "GET /repos/{owner}/{repo}/pulls/{pull_number}/commits",
    { ...at, per_page: 100 },
  );
  const { shas, firstAt } = commitsOf(commits.data);
  const runs = await runsOf(reader, shas);
  const review = await failedShas(env, { pr, runs }, reviewCheck);
  const sonar = await failedShas(env, { pr, runs }, SONAR_CHECK);
  await env.DB.prepare(
    `INSERT INTO pull_facts (repository, pr, merged_at, by_person, first_commit_at, review_failed,
       sonar_failed, returned, title) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT DO NOTHING`,
  )
    .bind(
      env.GITHUB_REPOSITORY,
      pr,
      mergedAt,
      byPerson(pull.data, reviews.data) ? 1 : 0,
      firstAt,
      review.size,
      sonar.size,
      new Set([...review, ...sonar]).size,
      title,
    )
    .run();
}

/**
 * マージした PR のうち、まだ記録していないものを GitHub から読んで足す（docs/design/records.md の「マージした PR の KPI」）。
 * 読めない PR は飛ばし、次の毎時の仕事でもう一度読む。そこで止めると、その後ろの PR がいつまでも埋まらない
 */
async function fill(env: ReconcileEnv, now: number, fetcher: typeof fetch): Promise<void> {
  const config = await githubConfig(env, fetcher);
  if ("skipped" in config) return;
  const reader = new GithubReader(config.token, config.repository, fetcher);
  const { baseBranch, reviewCheck } = namingOf(env);
  const pulls = await unrecorded(env, reader, now - KEEP_MS, baseBranch);
  let failed: GithubApiError | undefined;
  for (const pull of pulls) {
    try {
      await record(env, reader, pull, reviewCheck);
    } catch (error) {
      if (!(error instanceof GithubApiError) || error.rateLimited || outOfCalls(error)) throw error;
      failed = error;
    }
  }
  if (failed !== undefined) throw failed;
}

/** 1 回の起動で外へ呼べる回数（Workers の無料の枠は 50 回。有料は既定で 10,000 回）を使い切った */
export const outOfCalls = (error: unknown): boolean =>
  String(error).includes("Too many subrequests");

/** 外への呼び出しを使い切ったら、誤りにせずに終え、残りは次の回に足す（起動の最後に流すので、ほかの仕事は落ちない） */
export async function keepPullFacts(
  env: ReconcileEnv,
  now: number,
  fetcher: typeof fetch = (input, init) => fetch(input, init),
): Promise<void> {
  try {
    await fill(env, now, fetcher);
  } catch (error) {
    if (!outOfCalls(error)) throw error;
    console.warn(
      "外への呼び出しを使い切ったので、残りの PR は次の回に足します",
      env.GITHUB_REPOSITORY,
    );
  }
}
