/**
 * 今の姿を読んで決める形の影（Issue #133。docs/plan-shadow.md）。設定 PLAN_SHADOW が "1" のときだけ動く。
 * 1 つの Issue の今の姿を、読み取りのトークン（GITHUB_READ_TOKEN）で本物の GitHub から読む（読むだけ）。
 * 書き込み・起動・ラベル・Slack は一切しない。判定は src/core/plan.ts、記録は指揮（src/director.ts の planShadow）。
 */
import type { Naming } from "./core/naming.ts";
import { needsPullDetail, observe, type Observed, pickPull } from "./core/observe.ts";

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
 * 1 つの Issue の今の姿を読む。Issue（1 回）・PR の一覧（1 回）と、開いた PR があれば頭の commit のチェック（1 回）とレビュー（1 回）。
 * 書き手の権限は聞かない（author_association で数える人と Pullfrog だけ）
 */
export async function readObserved(
  env: ShadowEnv,
  issue: number,
  naming: Naming,
  fetcher: typeof fetch,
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
    const pulls = await get("/pulls?state=all&sort=updated&direction=desc&per_page=100");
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
