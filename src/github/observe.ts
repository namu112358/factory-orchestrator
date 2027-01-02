/**
 * オーケストレーターの見直しが、1 つの Issue の今の姿を、読み取りのトークン（GITHUB_READ_TOKEN）で GitHub から読む（読むだけ。docs/design/director.md の
 * 「読む回数」）。判定は src/github/core/observe.ts（読んだ答えを今の姿に直す）と src/director/core/plan.ts（決める）。
 */
import { RequestError } from "@octokit/request-error";

import { limitOf } from "../flow/core/limits.ts";
import type { Naming } from "../repository/core/naming.ts";
import type { GithubClient } from "./client.ts";
import {
  awaitsOnlyApproval,
  countedHead,
  draftSeen,
  leftAway,
  leftChecks,
  maybeLeft,
  maybeReady,
  readAttended,
  watched,
} from "./core/attended.ts";
import { awaitsApprovalIn, withoutOwn } from "./core/draft-check.ts";
import { settledStamp } from "./core/issue-stamp.ts";
import { needsLinkedRead } from "./core/linked-read.ts";
import {
  authorToAsk,
  candidateRefs,
  needsBehindRead,
  needsConflictRead,
  needsPullDetail,
  needsReopenRead,
  observe,
  type Observed,
  type ObservedPull,
  pickPull,
  type PullRow,
  type Reads,
  readIssue,
  reviewersToAsk,
} from "./core/observe.ts";
import type { OnRateLimit } from "./core/rate-limit.ts";
import { pageRows } from "./core/schema.ts";
import { estimateOfIssue, pullFilesOf } from "./core/touches.ts";
import { withFindings } from "./findings-read.ts";
import { hasNextPage, ReadError, readKind, type ReadOutcome, readAllRows } from "./read-rows.ts";
import type { ReadTokenEnv } from "./read-token.ts";
import { repositoryClient, type RepositoryClient as Reader } from "./repository-client.ts";

/** 読むのに使う設定（どれも任意。生成した Env の型には無い） */
export type ReadEnv = ReadTokenEnv;

export const READ_TIMEOUT_MS = 10_000;

/** 変更ファイルの全部を読めたかは、director/core/overlap.ts が同じ値で見分ける */
const PER_PAGE = limitOf("read-page");

/**
 * 書き手の書き込みの権限を答える口。writer は、聞けなければ null。
 * asked は GitHub に実際に聞いたか（覚えから答えたときは false。読む回数に数えるのは聞いたときだけ）
 */
export type WriterAnswer = { writer: boolean | null; asked: boolean };

/**
 * 触るファイル（src/director/core/overlap.ts）。estimate: 本文の見積もり。files: 開いた PR の頭の変更ファイル（読んだときだけ。
 * 読めなかったら paths は null）
 */
export type ObservedTouch = {
  estimate: string[] | null;
  files: { sha: string; paths: string[] | null } | null;
};

/** 会話で進めた PR の触るファイル。counted: 重なりに数える PR か。files: 頭の変更ファイル（読んだときだけ） */
type AttendedTouch = { counted: boolean; files: ObservedTouch["files"] };

/** 読んだ答え。outcome が ok でなければ observed は null。ok の detail は、読めずに飛ばしたものの記録 */
export type ObservedRead = {
  outcome: ReadOutcome;
  detail: string | null;
  calls: number;
  observed: Observed | null;
  touch?: ObservedTouch;
  attendedTouch?: AttendedTouch;
  /** 読んだ Issue の、変わったかを比べる印（core/issue-stamp.ts） */
  stamp?: string | null;
};

/**
 * 答えの `Link` から、`rel="last"` のページの番号を取る。URL そのものは呼ばない（GitHub は `/repositories/{id}/…` の形で返すことがあり、
 * 知らない送り先にトークンを送らないため、同じ道に番号だけ渡して読む）
 */
function lastPage(link: string | undefined): number | null {
  for (const part of link?.split(",") ?? []) {
    const m = /^\s*<([^>]+)>\s*;\s*rel="last"\s*$/u.exec(part);
    if (m === null) continue;
    const page = Number(URL.parse(m[1])?.searchParams.get("page"));
    return Number.isInteger(page) && page > 1 ? page : null;
  }
  return null;
}

function failedOutcome({ status, headers }: NonNullable<RequestError["response"]>): ReadOutcome {
  // 読む権限のあるリポジトリで消された Issue は 410
  if (status === 404 || status === 410) return "not-found";
  const limited = status === 429 || (status === 403 && headers["x-ratelimit-remaining"] === "0");
  return limited ? "rate-limited" : "failed";
}

/**
 * 権限が無くて断られた答え。非公開のものは 404 で隠すこともある。二次の上限の 403 は、残りが 0 とは限らないので、見出しと文でも除く
 * （権限が無いと読み違えると、読めていないまま Ready にする）
 */
function deniedBy({ status, headers, data }: NonNullable<RequestError["response"]>): boolean {
  if (status === 404) return true;
  if (status !== 403 || headers["x-ratelimit-remaining"] === "0") return false;
  return headers["retry-after"] === undefined && !/rate limit|abuse/iu.test(JSON.stringify(data));
}

/** Octokit の誤りを ReadError に読み替える。GitHub の答えの本文は文に入れない */
function readErrorOf(error: unknown, path: string): ReadError {
  // Octokit は、届かなかったときも status 500 の RequestError にする。答えが無ければ届かなかったと見る
  const response = error instanceof RequestError ? error.response : undefined;
  if (response === undefined) {
    const cause = error instanceof RequestError && error.cause !== undefined ? error.cause : error;
    return new ReadError(`GitHub の API に届きません: ${String(cause)}`, "failed");
  }
  return new ReadError(
    `GitHub の API が ${response.status} を返しました（${readKind(path)}）`,
    failedOutcome(response),
    deniedBy(response),
  );
}

/** Issue そのものの答えでない 404・410 は、Issue が消えた印にしない（読めている待ちを、枠の候補から外さないため） */
function besideIssue(error: unknown): never {
  if (error instanceof ReadError && error.outcome === "not-found")
    throw new ReadError(error.message, "failed");
  throw error;
}

/**
 * 答えの Issue が、読んだリポジトリのものか。名前が設定と違うときだけ、リポジトリの今の名前を 1 回読んで比べる（改名したときに、
 * 全部の Issue を移されたと見ないため）
 */
async function isOwnIssue(repositoryUrl: unknown, { client, repo }: Reader): Promise<boolean> {
  if (typeof repositoryUrl !== "string") return true;
  const url = repositoryUrl.toLowerCase();
  const names = (fullName: string) => url.endsWith(`/repos/${fullName.toLowerCase()}`);
  if (names(`${repo.owner}/${repo.repo}`)) return true;
  const { data } = await client.request("GET /repos/{owner}/{repo}", repo).catch(besideIssue);
  return names(data.full_name);
}

async function readIssueJson(issue: number, reader: Reader) {
  const { client, repo } = reader;
  const { data } = await client.request("GET /repos/{owner}/{repo}/issues/{issue_number}", {
    ...repo,
    issue_number: issue,
  });
  // 移された Issue は 301 で、fetch が移った先まで追う。移った先で、たまたま同じ番号になることもある
  if (data.number !== issue || !(await isOwnIssue(data.repository_url, reader))) {
    throw new ReadError("別の Issue が返りました（移された Issue）", "not-found");
  }
  return data;
}

/** ブランチ（core の candidateRefs）の PR の一覧。名前ごとに 1 回 */
async function readBranchPulls(
  refs: readonly string[],
  { client, repo }: Reader,
): Promise<unknown[]> {
  const pulls: unknown[] = [];
  for (const ref of refs) {
    const page = await client.request("GET /repos/{owner}/{repo}/pulls", {
      ...repo,
      state: "all",
      head: `${repo.owner}:${ref}`,
      per_page: PER_PAGE,
    });
    pulls.push(...pageRows(page.data));
  }
  return pulls;
}

/** 頭の commit のチェック */
const readCheckRuns = (sha: string, { client, repo }: Reader): Promise<unknown[]> =>
  readAllRows("check-runs", async (query) => {
    const route = "GET /repos/{owner}/{repo}/commits/{ref}/check-runs";
    const { data, headers } = await client.request(route, { ...repo, ref: sha, ...query });
    return { rows: data.check_runs, link: headers.link };
  });

const STATUSES_DENIED =
  "commit status を読む権限が無いので、Ready の条件に入れていません（App の Commit statuses の Read-only が要る）";

/**
 * 頭の commit の commit status。まとめの答え（`/status`）には付けた人が無いので、履歴の一覧を読む。読む権限が無ければ null
 */
async function readStatuses(sha: string, { client, repo }: Reader): Promise<unknown[] | null> {
  try {
    return await readAllRows("statuses", async (query) => {
      const route = "GET /repos/{owner}/{repo}/commits/{ref}/statuses";
      const { data, headers } = await client.request(route, { ...repo, ref: sha, ...query });
      return { rows: data, link: headers.link };
    });
  } catch (error) {
    if (error instanceof ReadError && error.denied) return null;
    throw error;
  }
}

/** チェックの答えに commit status を足す。detail は、読めなかったことの記録 */
async function readAllChecks(
  row: Pick<PullRow, "headSha">,
  reader: Reader,
): Promise<{ checks: unknown; awaitsApproval: boolean; detail: string | null }> {
  const all = await readCheckRuns(row.headSha, reader);
  const awaitsApproval = awaitsApprovalIn(all, reader.appId);
  const statuses = await readStatuses(row.headSha, reader);
  const checks = { check_runs: withoutOwn(all, reader.appId), ...(statuses && { statuses }) };
  return { checks, awaitsApproval, detail: statuses === null ? STATUSES_DENIED : null };
}

/** 頭の commit に付いたチェックと commit status。PR の見直しと同じ読み方。読めなければ投げる */
export async function readHeadChecks(
  env: ReadEnv,
  headSha: string,
  fetcher: typeof fetch,
): Promise<{ checks: unknown; statusesRead: boolean }> {
  let read: Awaited<ReturnType<typeof readAllChecks>> | undefined;
  const { detail } = await reading(env, { fetcher, onRateLimit: undefined }, async (reader) => {
    read = await readAllChecks({ headSha }, reader);
    return { outcome: "ok", detail: read.detail, calls: 0, observed: null };
  });
  if (read === undefined) throw new Error(detail ?? "頭の commit のチェックを読めません");
  return { checks: read.checks, statusesRead: read.detail === null };
}

type PullDetail = Pick<Reads, "knownGates" | "checks" | "awaitsApproval" | "reviews">;

/**
 * 開いた PR の、頭の commit のチェック（ページごとに 1 回）とレビュー（1 回）。開いた PR が無ければ読まない。
 * moreReviews: レビューに次のページがある
 */
async function readPullDetail(
  row: PullRow | null,
  knownGates: readonly string[] | undefined,
  reader: Reader,
): Promise<{ reads: PullDetail; detail: string | null; moreReviews: boolean }> {
  if (!needsPullDetail(row)) return { reads: {}, detail: null, moreReviews: false };
  const { client, repo } = reader;
  const { checks, awaitsApproval, detail } = await readAllChecks(row, reader);
  const reviews = await client.request("GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews", {
    ...repo,
    pull_number: row.number,
    per_page: PER_PAGE,
  });
  const moreReviews = hasNextPage(reviews.headers.link);
  const reads = { knownGates, checks, awaitsApproval, reviews: reviews.data };
  return { reads, detail, moreReviews };
}

/** 頭の commit にレビューした人（core の reviewersToAsk）のうち、書き込みの権限がある人。asked は GitHub に実際に聞いた回数 */
async function askReviewWriters(
  reviews: unknown,
  row: PullRow | null,
  naming: Naming,
  isWriter: ((login: string) => Promise<WriterAnswer>) | undefined,
): Promise<{ writers: Set<string>; asked: number }> {
  const writers = new Set<string>();
  let asked = 0;
  if (isWriter === undefined || row === null || reviews === undefined) return { writers, asked };
  for (const login of reviewersToAsk(reviews, row.headSha, naming)) {
    const answer = await isWriter(login);
    if (answer.asked) asked++;
    if (answer.writer === true) writers.add(login);
  }
  return { writers, asked };
}

/**
 * 開き直した時刻を読むための、PR の出来事。古い順に並ぶので、2 ページ以上あれば、いちばん後ろのページも読む
 * （新しいほうの reopened を使うため）
 */
async function readReopenEvents(row: PullRow, { client, repo }: Reader): Promise<unknown[]> {
  const route = "GET /repos/{owner}/{repo}/issues/{issue_number}/events";
  const params = { ...repo, issue_number: row.number, per_page: 100 };
  const first = await client.request(route, params);
  const events: unknown[] = pageRows(first.data);
  const last = lastPage(first.headers.link);
  if (last !== null) {
    events.push(...pageRows((await client.request(route, { ...params, page: last })).data));
  }
  return events;
}

/** 頭の commit を、PR の今の向き先と比べた答え。向き先を読めなければ、既定のブランチと比べる */
async function readCompare(
  row: PullRow,
  naming: Naming,
  { client, repo }: Reader,
): Promise<unknown> {
  const answer = await client.request("GET /repos/{owner}/{repo}/compare/{basehead}", {
    ...repo,
    basehead: `${row.baseRef ?? naming.baseBranch}...${row.headSha}`,
    per_page: 1,
  });
  return answer.data;
}

/**
 * 決め手になりうるときだけ、もう少し読む。土台との衝突は、PR 1 つの答えにしか無い。衝突が決め手になりうるとき（チェックが通った・
 * 設定の名前の CI のチェックがそろわない・題と本文のチェックだけが落ちた）だけ読む。開き直した時刻は、PR が通った（Approve 待ちになりうる）ときだけ読む。
 * 土台より遅れているかは、列から外れた・門のチェックが欠けた PR が通っているときだけ読む（1 回）
 */
async function readMore(
  reads: Reads,
  row: PullRow,
  naming: Naming,
  reader: Reader,
): Promise<Observed | null> {
  const { client, repo } = reader;
  let observed = observe(reads, naming);
  if (!needsConflictRead(observed?.pull ?? null)) return observed;
  const pull = (
    await client.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
      ...repo,
      pull_number: row.number,
    })
  ).data;
  observed = observe({ ...reads, pull }, naming);
  let events: unknown[] | undefined;
  if (needsReopenRead(observed?.pull ?? null, naming)) {
    events = await readReopenEvents(row, reader);
    observed = observe({ ...reads, pull, events }, naming);
  }
  if (!needsBehindRead(observed?.pull ?? null)) return observed;
  const compare = await readCompare(row, naming, reader);
  return observe({ ...reads, pull, events, compare }, naming);
}

/**
 * 本文の見積もりと、開いた PR の頭の変更ファイル（wantFiles のとき、頭が touchSha と違えば 1 回。100 件まで）。
 * 変更ファイルを読めなくても見直しは止めない（重なりに数えないだけ）
 */
async function readTouch(
  issueJson: unknown,
  row: PullRow | null,
  from: { wantFiles?: boolean; touchSha?: string | null },
  reader: Reader,
): Promise<ObservedTouch> {
  const estimate = estimateOfIssue(issueJson);
  if (from.wantFiles !== true || row?.state !== "open" || row.headSha === from.touchSha) {
    return { estimate, files: null };
  }
  return { estimate, files: await readFiles(row, reader) };
}

async function readFiles(
  row: Pick<PullRow, "number" | "headSha">,
  { client, repo }: Reader,
): Promise<{ sha: string; paths: string[] | null }> {
  try {
    const page = await client.request("GET /repos/{owner}/{repo}/pulls/{pull_number}/files", {
      ...repo,
      pull_number: row.number,
      per_page: PER_PAGE,
    });
    return { sha: row.headSha, paths: pullFilesOf(page.data) };
  } catch (error) {
    if (error instanceof ReadError && error.outcome !== "rate-limited") {
      return { sha: row.headSha, paths: null };
    }
    throw error;
  }
}

/**
 * 自動で拾いうる Issue（PR が無い）を書いた人（core の authorToAsk）の書き込みの権限。聞かなければ writer は null。
 * askAnyAuthor なら、拾ったか合図が付いたかを問わず、開いた PR が無い間は聞く
 */
function authorWriter(
  issueJson: unknown,
  row: PullRow | null,
  from: Pick<ObservedFrom, "askAuthor" | "askAnyAuthor" | "isWriter">,
): Promise<WriterAnswer> {
  const any = from.askAnyAuthor === true && row?.state !== "open";
  const login = any || (from.askAuthor && row === null) ? authorToAsk(issueJson, any) : null;
  if (login === null || from.isWriter === undefined)
    return Promise.resolve({ writer: null, asked: false });
  return from.isWriter(login);
}

/**
 * 枝の形に合わない人の PR が、閉じる言葉でこの Issue を指しているかを読むための、開いた PR の一覧（1 回。100 件まで。
 * 新しい順なので、溢れるのは古い PR）。wantLinked（オーケストレーターの linkedWant。AI の実装の回があれば無い）があり、core の needsLinkedRead
 * のときだけ
 */
async function readLinked(
  issueJson: unknown,
  row: PullRow | null,
  from: { wantLinked?: "signal" | "any" | null; askAuthor?: boolean },
  { client, repo }: Reader,
): Promise<unknown> {
  const want = from.wantLinked ?? null;
  const issue = readIssue(issueJson);
  if (want === null || !needsLinkedRead(issue, row, want, from.askAuthor === true)) {
    return undefined;
  }
  const page = await client.request("GET /repos/{owner}/{repo}/pulls", {
    ...repo,
    state: "open",
    per_page: PER_PAGE,
  });
  return page.data;
}

type Via = { fetcher: typeof fetch; onRateLimit: OnRateLimit | undefined };

const NOT_CONFIGURED: ObservedRead = {
  outcome: "skipped",
  detail: "GITHUB_READ_TOKEN か GITHUB_REPOSITORY がありません",
  calls: 0,
  observed: null,
};

/** 読む相手を作り、読んだ回数を数え、読めなかったことを答えの形にそろえる */
async function reading(
  env: ReadEnv,
  { fetcher, onRateLimit }: Via,
  read: (reader: Reader, count: { calls: number }) => Promise<ObservedRead>,
): Promise<ObservedRead> {
  const reader = await repositoryClient(env, fetcher, {
    userAgent: "routines-metrics-director",
    timeoutMs: READ_TIMEOUT_MS,
    onRateLimit,
  });
  if (reader === null) return NOT_CONFIGURED;
  const count = { calls: 0 };
  watchRequests(reader.client, () => {
    count.calls++;
  });
  try {
    return await read(reader, count);
  } catch (error) {
    if (!(error instanceof ReadError)) throw error;
    return { outcome: error.outcome, detail: error.message, calls: count.calls, observed: null };
  }
}

type AttendedFrom = Via & {
  knownGates: readonly string[];
  wasReady: (sha: string) => boolean;
  isWriter: (login: string) => Promise<WriterAnswer>;
  /** 持ち主の Approve だけを待つかを読む PR か（assignees: 今読んだ担当者） */
  readsApproval: (assignees: readonly string[]) => boolean;
  /** 変更ファイルを読むか（assignees: 今読んだ担当者） */
  wantFiles: (assignees: readonly string[]) => boolean;
  touchSha: string | null;
};

type Asking = { naming: Naming; from: AttendedFrom; reader: Reader; count: { calls: number } };
type Seen = Observed & { pull: ObservedPull };
type SeenPull = { observed: Observed; detail: string | null };

type More = Partial<ObservedPull> | null;

const added = (seen: Seen, more: More, detail: string | null): SeenPull => ({
  observed: { ...seen, pull: { ...seen.pull, ...more } },
  detail,
});

/** チェックと commit status（ページごとに 1 回）とレビュー（1 回）と、権限を聞いた回数だけ読む */
async function readVerdict(pull: ObservedPull, { naming, from, reader, count }: Asking) {
  const { reads, detail } = await readPullDetail(pull, from.knownGates, reader);
  const { writers, asked } = await askReviewWriters(reads.reviews, pull, naming, from.isWriter);
  count.calls += asked;
  return { reads: { ...reads, writers }, detail };
}

/**
 * Ready の後に、通っていないチェックが残っているか（チェックと commit status をページごとに 1 回読む）。asks なら、レビューも
 * 読み、持ち主の Approve だけを待っているかも足す
 */
async function readLeft(observed: Seen, asks: boolean, ask: Asking): Promise<SeenPull> {
  const { pull } = observed;
  if (asks) {
    const { reads, detail } = await readVerdict(pull, ask);
    return added(observed, leftAway(reads, pull, ask.naming), detail);
  }
  const { checks, detail } = await readAllChecks(pull, ask.reader);
  return added(observed, leftChecks(checks, ask.naming), detail);
}

/** 衝突した PR か、人が draft に戻した PR が、持ち主の Approve だけを待っているか。読めなければ、分からないままにする（衝突は今までどおり直す） */
async function readHeld(observed: Seen, ask: Asking): Promise<SeenPull> {
  const { pull } = observed;
  try {
    const { reads, detail } = await readVerdict(pull, ask);
    return added(observed, { awaitsApproval: awaitsOnlyApproval(reads, pull, ask.naming) }, detail);
  } catch (error) {
    if (!(error instanceof ReadError) || error.outcome === "rate-limited") throw error;
    return { observed, detail: error.message };
  }
}

/** 会話で進めた PR の姿に、チェックとレビューで決まることを足す（Ready の後の残り・draft を Ready にしてよいか・Approve だけを待つか） */
async function readReady(observed: Observed, ask: Asking): Promise<SeenPull> {
  const asks = ask.from.readsApproval(observed.assignees);
  if (maybeLeft(observed)) return readLeft(observed, asks, ask);
  if (maybeReady(observed, ask.from.wasReady)) {
    const { reads, detail } = await readVerdict(observed.pull, ask);
    return added(observed, draftSeen(reads, observed.pull, ask.naming), detail);
  }
  return asks && watched(observed) ? readHeld(observed, ask) : { observed, detail: null };
}

/** 重なりに数える PR か。wantFiles で、頭が touchSha と違えば、変更ファイルも読む（1 回） */
async function readAttendedTouch(
  json: unknown,
  { observed, naming, from }: { observed: Observed; naming: Naming; from: AttendedFrom },
  reader: Reader,
): Promise<AttendedTouch> {
  const headSha = countedHead(json, naming);
  if (headSha === null) return { counted: false, files: null };
  const known = headSha === from.touchSha || !from.wantFiles(observed.assignees);
  const files = known ? null : await readFiles({ number: observed.issue, headSha }, reader);
  return { counted: true, files };
}

/** 会話で進めた PR の今の姿を読む（1 回。Ready にしうる draft ならチェックとレビューも、Ready の後ならチェックも、AFK の間と順番を決める間はどれもチェックとレビューも、頭が替わっていれば変更ファイルも読む） */
export function readAttendedPull(
  env: ReadEnv,
  pr: number,
  naming: Naming,
  from: AttendedFrom,
): Promise<ObservedRead> {
  return reading(env, from, async (reader, count) => {
    const { client, repo } = reader;
    const route = "GET /repos/{owner}/{repo}/pulls/{pull_number}";
    const { data } = await client.request(route, { ...repo, pull_number: pr });
    const observed = readAttended(data, naming);
    if (observed === null) {
      return {
        outcome: "not-found",
        detail: "PR の答えを読めません",
        calls: count.calls,
        observed,
      };
    }
    const seen = await readReady(observed, { naming, from, reader, count });
    const attendedTouch = await readAttendedTouch(data, { observed, naming, from }, reader);
    return { outcome: "ok", calls: count.calls, ...seen, attendedTouch };
  });
}

/** REST の要求ごとに onRequest を呼び（GraphQL は枠が別なので、読む回数に数えない）、失敗は ReadError にそろえる */
function watchRequests(client: GithubClient, onRequest: () => void): void {
  client.hook.wrap("request", async (request, options) => {
    if (options.url !== "/graphql") onRequest();
    try {
      return await request(options);
    } catch (error) {
      throw readErrorOf(error, options.url);
    }
  });
}

type ObservedFrom = {
  logins?: readonly string[];
  knownRefs?: readonly string[];
  knownGates?: readonly string[];
  isWriter?: (login: string) => Promise<WriterAnswer>;
  wantFiles?: boolean;
  touchSha?: string | null;
  askAuthor?: boolean;
  askAnyAuthor?: boolean;
  wantLinked?: "signal" | "any" | null;
  onRateLimit?: OnRateLimit;
  aiPull?: (pr: number) => boolean;
};

/** 読めた Issue の答えに、PR・チェック・レビューなどの答えを足して、今の姿にする */
async function readAround(
  issueJson: unknown,
  { issue, naming, from }: { issue: number; naming: Naming; from: ObservedFrom },
  { reader, count, readAt }: { reader: Reader; count: { calls: number }; readAt: number },
): Promise<ObservedRead> {
  const logins = [...(from.logins ?? []), ...(readIssue(issueJson)?.assignees ?? [])];
  const refs = candidateRefs(issue, naming, logins, from.knownRefs);
  const pulls = await readBranchPulls(refs, reader);
  const row = pickPull(pulls, issue, naming);
  const {
    reads: pullReads,
    detail,
    moreReviews,
  } = await readPullDetail(row, from.knownGates, reader);
  const { writers, asked } = await askReviewWriters(pullReads.reviews, row, naming, from.isWriter);
  count.calls += asked;
  const author = await authorWriter(issueJson, row, from);
  if (author.asked) count.calls++;
  const base = { issue: issueJson, pulls, ...pullReads, writers, authorWriter: author.writer };
  const reads = { ...base, linked: await readLinked(issueJson, row, from, reader) };
  const observed =
    row === null ? observe(reads, naming) : await readMore(reads, row, naming, reader);
  if (observed === null)
    return {
      outcome: "not-found",
      detail: "Issue ではありません",
      calls: count.calls,
      observed: null,
    };
  const touch = await readTouch(issueJson, row, from, reader);
  const stamp = settledStamp(issueJson, readAt);
  const around = { reads, moreReviews, naming, ...from };
  const seen = await withFindings({ observed, detail }, around, { reader, count });
  return { outcome: "ok", calls: count.calls, ...seen, touch, stamp };
}

/**
 * 1 つの Issue の今の姿を読む。Issue（1 回）・その Issue のブランチの PR（`head=` で絞って、ブランチの名前ごとに 1 回。既定の形なら
 * 1 回）と、開いた PR があれば頭の commit のチェック（100 件ごとに 1 回）とレビュー（1 回）と commit status
 * （100 件ごとに 1 回。権限が無ければ、数えずに detail に残す）。チェックが通った・設定の名前の CI のチェックがそろわないときは、
 * 土台と衝突しているかを PR 1 つの答えで読む（1 回。一覧の答えには無い。needsConflictRead）。列から外れた・門のチェックが欠けた PR が通っていれば、
 * 土台より遅れているかを比べる答えで読む（1 回。needsBehindRead）。`{login}` を含む形は、回の持ち主（from.logins）と
 * 担当者で作る。台帳が知っている PR のブランチ（from.knownRefs）も読む。
 * 門のチェックの欠けは、from.knownGates（このリポジトリの PR に最近付いたもの）だけで読む。
 * from.isWriter があれば、頭の commit にレビューした人のうち author_association で数えない人（レビュー役の bot を除く）の書き込みの権限を
 * 人ごとに聞き、権限がある人のレビューも数える（聞けない・権限が無い人は数えない）。GitHub に実際に聞いた回数は calls に足す。
 * isWriter が無ければ聞かない（author_association で数える人とレビュー役の bot だけ）。
 * from.wantFiles が真で、開いた PR の頭が from.touchSha（前に変更ファイルを読んだ頭）と違えば、変更ファイルも読む（1 回）
 * askAuthor（自動のリファインメントで拾う設定）なら、PR の無い、自動で拾いうる Issue を書いた人のうち、内の人にも bot にも
 * 見えない人の権限も isWriter で聞く（core の authorToAsk。答えは Observed.authorTrust）
 * askAnyAuthor（段階が「広い」）なら、自動で進める上限を決めるために、拾いうる Issue でなくても聞く
 * wantLinked（AI の実装の回がまだ無い）なら、閉じる言葉でこの Issue を指す人の PR を、開いた PR の一覧で読む（readLinked。
 * 答えは Observed.linkedPull）
 * from.aiPull が真の PR（AI の回が作ったもの）は、頭の commit の検査が終わっていれば、返信の無い指摘も読む（findings-read.ts。
 * 読めなくても、見直しは止めない）
 * onRateLimit には、答え（失敗も）ごとに、読みのトークンの枠の残りと、その出所を渡す（トークンを作る呼び出しは別の枠なので渡さない）
 */
export function readObserved(
  env: ReadEnv,
  issue: number,
  naming: Naming,
  fetcher: typeof fetch,
  from: ObservedFrom = {},
): Promise<ObservedRead> {
  const { onRateLimit } = from;
  return reading(env, { fetcher, onRateLimit }, async (reader, count) => {
    const reads = { reader, count, readAt: Date.now() };
    const issueJson = await readIssueJson(issue, reader);
    return readAround(issueJson, { issue, naming, from }, reads).catch(besideIssue);
  });
}
