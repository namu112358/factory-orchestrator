import { SONAR_CHECK } from "../flow/core/rules.ts";
import { GithubApiError, GithubReader } from "../github/reader.ts";
import { namingOf } from "../repository/naming.ts";
import { byPerson, commitsOf, failedOnce, mergedPulls } from "./core/pull-facts.ts";
import { githubConfig, type ReconcileEnv } from "./sweep.ts";

const DAY = 24 * 60 * 60 * 1000;
/** ダッシュボードの 30 日と、その前の 30 日と、いちばん古い配布の前の 7 日 */
const KEEP_DAYS = 67;
/** 1 件に GitHub を 10 回ほど読む。過去の分は、毎時少しずつ埋める */
const MAX_PULLS = 60;
const MAX_PAGES = 30;
const PER_PAGE = 100;

type Check = { name: string; appSlug: string };

async function unrecorded(env: ReconcileEnv, reader: GithubReader, since: number, base: string) {
  const { results } = await env.DB.prepare(
    "SELECT pr FROM pull_facts WHERE repository = ? AND merged_at >= ?",
  )
    .bind(env.GITHUB_REPOSITORY, since)
    .all<{ pr: number }>();
  const known = new Set(results.map(({ pr }) => pr));
  const found: { pr: number; mergedAt: number }[] = [];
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
    found.push(...pulls.filter(({ pr }) => !known.has(pr)));
    if (done || data.length < PER_PAGE) break;
  }
  return found.slice(0, MAX_PULLS);
}

/** check が不合格にした commit。force push で消えた commit は、GitHub の一覧に無いので、届いた記録から足す */
async function failedShas(
  env: ReconcileEnv,
  reader: GithubReader,
  { pr, shas }: { pr: number; shas: readonly string[] },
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
  const failed = new Set(results.map(({ sha }) => sha));
  for (const sha of shas) {
    if (failed.has(sha)) continue;
    const { data } = await reader.client.request(
      "GET /repos/{owner}/{repo}/commits/{ref}/check-runs",
      { ...reader.repository, ref: sha, check_name: check.name, filter: "all", per_page: 100 },
    );
    if (failedOnce(data, check.appSlug)) failed.add(sha);
  }
  return failed;
}

async function record(
  env: ReconcileEnv,
  reader: GithubReader,
  { pr, mergedAt }: { pr: number; mergedAt: number },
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
  const review = await failedShas(env, reader, { pr, shas }, reviewCheck);
  const sonar = await failedShas(env, reader, { pr, shas }, SONAR_CHECK);
  await env.DB.prepare(
    `INSERT INTO pull_facts (repository, pr, merged_at, by_person, first_commit_at, review_failed,
       sonar_failed, returned) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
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
    )
    .run();
}

/**
 * マージした PR のうち、まだ記録していないものを GitHub から読んで足す（docs/design/console.md の「ダッシュボード」）。
 * 読めない PR は飛ばし、次の毎時の仕事でもう一度読む。そこで止めると、その後ろの PR がいつまでも埋まらない
 */
export async function keepPullFacts(
  env: ReconcileEnv,
  now: number,
  fetcher: typeof fetch = (input, init) => fetch(input, init),
): Promise<void> {
  const config = await githubConfig(env, fetcher);
  if ("skipped" in config) return;
  const reader = new GithubReader(config.token, config.repository, fetcher);
  const { baseBranch, reviewCheck } = namingOf(env);
  const pulls = await unrecorded(env, reader, now - KEEP_DAYS * DAY, baseBranch);
  let failed: GithubApiError | undefined;
  for (const pull of pulls) {
    try {
      await record(env, reader, pull, reviewCheck);
    } catch (error) {
      if (!(error instanceof GithubApiError) || error.rateLimited) throw error;
      failed = error;
    }
  }
  if (failed !== undefined) throw failed;
}
