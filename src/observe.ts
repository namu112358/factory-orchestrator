/**
 * 指揮の見直しが、1 つの Issue の今の姿を、読み取りのトークン（GITHUB_READ_TOKEN）で GitHub から読む（読むだけ。docs/director.md の
 * 「読む回数」）。判定は src/core/observe.ts（読んだ答えを今の姿に直す）と src/core/plan.ts（決める）。
 */
import type { Naming } from "./core/naming.ts";
import {
  candidateRefs,
  needsConflictRead,
  needsPullDetail,
  needsReopenRead,
  observe,
  type Observed,
  pickPull,
  readIssue,
  reviewersToAsk,
} from "./core/observe.ts";

/** 読むのに使う設定（どれも任意。生成した Env の型には無い） */
export type ReadEnv = {
  GITHUB_READ_TOKEN?: string;
  GITHUB_REPOSITORY?: string;
  GITHUB_API_URL?: string;
};

/** 1 回の読みの長さの上限（ミリ秒） */
export const READ_TIMEOUT_MS = 10_000;

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * 書き手の書き込みの権限を答える口（Issue #216）。writer は true・false、聞けなければ null。
 * asked は GitHub に実際に聞いたか（覚えから答えたときは false。読む回数に数えるのは聞いたときだけ）
 */
export type WriterAnswer = { writer: boolean | null; asked: boolean };

/** 読んだ答え。outcome が ok でなければ observed は null */
export type ObservedRead = {
  outcome: "ok" | "not-found" | "failed" | "rate-limited" | "skipped";
  detail: string | null;
  calls: number;
  observed: Observed | null;
};

/**
 * 答えの `Link` から、`rel="last"` のページの URL を取る（GitHub は `/repositories/{id}/…` の形で返すことがある）。
 * 同じ API（base）の URL でなければ null（知らない送り先にトークンを送らない）
 */
export function lastPage(link: string | null, base: string): string | null {
  if (link === null) return null;
  for (const part of link.split(",")) {
    const m = /^\s*<([^>]+)>\s*;\s*rel="last"\s*$/.exec(part);
    if (m && m[1].startsWith(`${base}/`)) return m[1];
  }
  return null;
}

class ReadError extends Error {
  readonly outcome: ObservedRead["outcome"];

  constructor(message: string, outcome: ObservedRead["outcome"]) {
    super(message);
    this.outcome = outcome;
  }
}

/**
 * 1 つの Issue の今の姿を読む。Issue（1 回）・その Issue のブランチの PR（`head=` で絞って、ブランチの名前ごとに 1 回。既定の形なら
 * 1 回）と、開いた PR があれば頭の commit のチェック（1 回）とレビュー（1 回）。チェックが通った・CI のチェックが無いときは、
 * 土台と衝突しているかを PR 1 つの答えで読む（1 回。一覧の答えには無い。needsConflictRead。Issue #237）。`{login}` を含む形は、回の持ち主（from.logins）と
 * 担当者で作る。係が知っている PR のブランチ（from.knownRefs）も読む。
 * from.isWriter があれば、頭の commit にレビューした人のうち author_association で数えない人（Pullfrog を除く）の書き込みの権限を
 * 人ごとに聞き、権限がある人のレビューも数える（Issue #216。聞けない・権限が無い人は数えない）。GitHub に実際に聞いた回数は calls に足す。
 * isWriter が無ければ聞かない（author_association で数える人と Pullfrog だけ）
 */
export async function readObserved(
  env: ReadEnv,
  issue: number,
  naming: Naming,
  fetcher: typeof fetch,
  from: {
    logins?: readonly string[];
    knownRefs?: readonly string[];
    isWriter?: (login: string) => Promise<WriterAnswer>;
  } = {},
): Promise<ObservedRead> {
  const token = env.GITHUB_READ_TOKEN;
  const repository = env.GITHUB_REPOSITORY ?? "";
  if (!token || !REPOSITORY.test(repository)) {
    return {
      outcome: "skipped",
      detail: "GITHUB_READ_TOKEN か GITHUB_REPOSITORY がありません",
      calls: 0,
      observed: null,
    };
  }
  const base = env.GITHUB_API_URL || "https://api.github.com";
  const api = `${base}/repos/${repository}`;
  let calls = 0;
  const getPage = async (url: string): Promise<{ json: unknown; link: string | null }> => {
    calls++;
    let response: Response;
    try {
      response = await fetcher(url, {
        signal: AbortSignal.timeout(READ_TIMEOUT_MS),
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token}`,
          "user-agent": "routines-metrics-director",
          "x-github-api-version": "2022-11-28",
        },
      });
    } catch (error) {
      throw new ReadError(`GitHub の API に届きません: ${String(error)}`, "failed");
    }
    if (!response.ok) {
      const limited =
        response.status === 429 ||
        (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0");
      await response.body?.cancel();
      throw new ReadError(
        `GitHub の API が ${response.status} を返しました`,
        response.status === 404 ? "not-found" : limited ? "rate-limited" : "failed",
      );
    }
    return { json: await response.json(), link: response.headers.get("link") };
  };
  const get = async (path: string): Promise<unknown> => (await getPage(`${api}${path}`)).json;
  try {
    const issueJson = await get(`/issues/${issue}`);
    const owner = repository.split("/")[0];
    const logins = [...(from.logins ?? []), ...(readIssue(issueJson)?.assignees ?? [])];
    const pulls: unknown[] = [];
    for (const ref of candidateRefs(issue, naming, logins, from.knownRefs)) {
      const page = await get(
        `/pulls?state=all&head=${encodeURIComponent(`${owner}:${ref}`)}&per_page=100`,
      );
      if (Array.isArray(page)) pulls.push(...page);
    }
    const row = pickPull(pulls, issue, naming);
    const detail = needsPullDetail(row)
      ? {
          checks: await get(`/commits/${row.headSha}/check-runs?per_page=100`),
          reviews: await get(`/pulls/${row.number}/reviews?per_page=100`),
        }
      : {};
    const writers = new Set<string>();
    if (from.isWriter && row !== null && detail.reviews !== undefined) {
      for (const login of reviewersToAsk(detail.reviews, row.headSha)) {
        const answer = await from.isWriter(login);
        if (answer.asked) calls++;
        if (answer.writer === true) writers.add(login);
      }
    }
    const reads = { issue: issueJson, pulls, ...detail, writers };
    let observed = observe(reads, naming);
    // 土台との衝突は、PR 1 つの答えにしか無い。衝突が決め手になりうるとき（チェックが通った・CI のチェックが無い）だけ読む（Issue #237）
    if (needsConflictRead(observed?.pull ?? null) && row !== null) {
      const pull = await get(`/pulls/${row.number}`);
      observed = observe({ ...reads, pull }, naming);
      // 開き直した時刻は、PR が通った（Approve 待ちになりうる）ときだけ読む（Issue #225）。出来事は古い順に並ぶので、
      // 2 ページ以上あれば、いちばん後ろのページも読み、新しいほうの reopened を使う
      if (needsReopenRead(observed?.pull ?? null)) {
        const first = await getPage(`${api}/issues/${row.number}/events?per_page=100`);
        const events = Array.isArray(first.json) ? [...first.json] : [];
        const last = lastPage(first.link, base);
        if (last !== null) {
          const tail = (await getPage(last)).json;
          if (Array.isArray(tail)) events.push(...tail);
        }
        observed = observe({ ...reads, pull, events }, naming);
      }
    }
    if (observed === null)
      return { outcome: "not-found", detail: "Issue ではありません", calls, observed: null };
    return { outcome: "ok", detail: null, calls, observed };
  } catch (error) {
    if (!(error instanceof ReadError)) throw error;
    return { outcome: error.outcome, detail: error.message, calls, observed: null };
  }
}
