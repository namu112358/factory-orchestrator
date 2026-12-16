/**
 * 今の姿を読んで決める形の影（Issue #133。docs/plan-shadow.md）。設定 PLAN_SHADOW が "1" のときだけ動く。
 * 1 つの Issue の今の姿を、読み取りのトークン（GITHUB_READ_TOKEN）で本物の GitHub から読む（読むだけ）。
 * 書き込み・起動・ラベル・Slack は一切しない。判定は src/core/plan.ts、記録は指揮（src/director.ts の planShadow）。
 */
import type { Naming } from "./core/naming.ts";
import {
  candidateRefs,
  needsPullDetail,
  observe,
  type Observed,
  pickPull,
  readIssue,
} from "./core/observe.ts";

/** 影が読む設定（どれも任意。生成した Env の型には無い） */
export type ShadowEnv = {
  PLAN_SHADOW?: string;
  GITHUB_READ_TOKEN?: string;
  GITHUB_REPOSITORY?: string;
  GITHUB_API_URL?: string;
};

/** 影を動かすか（PLAN_SHADOW が "1" のときだけ） */
export function planShadowOn(env: ShadowEnv): boolean {
  return env.PLAN_SHADOW === "1";
}

/**
 * 1 回の見回り（毎時の突き合わせ）で影が GitHub を読む回数の上限。影は、今の仕組み（突き合わせ・書き手の権限）と同じ
 * 読み取りのトークン（GITHUB_READ_TOKEN）の上限（1 時間 5,000 回）を分け合うので、超えたら残りの Issue を読まない
 */
export const MAX_SHADOW_CALLS = 200;

/**
 * 影が 1 時間に GitHub を読む回数の上限（出来事ごとの見直しと毎時の見回りを合わせて。指揮が時間帯ごとに数える）。
 * Webhook がまとめて届いても、今の仕組みと分け合う読み取りのトークンの上限（1 時間 5,000 回）を削りすぎない
 */
export const MAX_SHADOW_CALLS_PER_HOUR = 600;

/** 1 回の見回りで見直す Issue の数の上限（毎時の突き合わせ。超えた分は、時間帯ごとに先頭をずらして次の回に。core/plan-shadow.ts の shadowBatch） */
export const MAX_SHADOW_ISSUES = 50;

/** 1 回の読みの長さの上限（ミリ秒） */
export const SHADOW_READ_TIMEOUT_MS = 10_000;

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** 読んだ答え。outcome が ok でなければ observed は null */
export type ShadowRead = {
  outcome: "ok" | "not-found" | "failed" | "rate-limited" | "skipped";
  detail: string | null;
  calls: number;
  observed: Observed | null;
};

class ReadError extends Error {
  readonly outcome: ShadowRead["outcome"];

  constructor(message: string, outcome: ShadowRead["outcome"]) {
    super(message);
    this.outcome = outcome;
  }
}

/**
 * 1 つの Issue の今の姿を読む。Issue（1 回）・その Issue のブランチの PR（`head=` で絞って、ブランチの名前ごとに 1 回。既定の形なら
 * 1 回）と、開いた PR があれば頭の commit のチェック（1 回）とレビュー（1 回）。`{login}` を含む形は、回の持ち主（from.logins）と
 * 担当者で作る。係が知っている PR のブランチ（from.knownRefs）も読む。書き手の権限は聞かない（author_association で数える人と
 * Pullfrog だけ）
 */
export async function readObserved(
  env: ShadowEnv,
  issue: number,
  naming: Naming,
  fetcher: typeof fetch,
  from: { logins?: readonly string[]; knownRefs?: readonly string[] } = {},
): Promise<ShadowRead> {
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
  const api = `${env.GITHUB_API_URL || "https://api.github.com"}/repos/${repository}`;
  let calls = 0;
  const get = async (path: string): Promise<unknown> => {
    calls++;
    let response: Response;
    try {
      response = await fetcher(`${api}${path}`, {
        signal: AbortSignal.timeout(SHADOW_READ_TIMEOUT_MS),
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token}`,
          "user-agent": "routines-metrics-plan-shadow",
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
    return response.json();
  };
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
    const observed = observe({ issue: issueJson, pulls, ...detail }, naming);
    if (observed === null)
      return { outcome: "not-found", detail: "Issue ではありません", calls, observed: null };
    return { outcome: "ok", detail: null, calls, observed };
  } catch (error) {
    if (!(error instanceof ReadError)) throw error;
    return { outcome: error.outcome, detail: error.message, calls, observed: null };
  }
}
