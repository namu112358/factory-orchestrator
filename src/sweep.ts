/**
 * 見直しに積む Issue を読む（開いている Issue の一覧と網）。毎時の突き合わせ（src/reconcile.ts）と、指揮が書けない状態から
 * 戻ったときの追いつき（Issue #327。src/director.ts）が使う。指揮は呼ばない（積むのは呼んだ側）。
 */
import {
  NET_LIMIT,
  NET_WINDOW_MS,
  parseIssues,
  withNet,
  type IssueView,
} from "./core/reconcile.ts";
import { issueMetas, type IssueMeta } from "./core/slack.ts";
import { labelFlags } from "./core/labels.ts";
import { repositoryOf } from "./repository.ts";

/** 開いている Issue を読むページの上限（1 ページ 100 件） */
export const MAX_ISSUE_PAGES = 5;

const API = "https://api.github.com";
export const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** 突き合わせが読む設定。GITHUB_READ_TOKEN は任意の秘密の値なので、生成した Env の型には無い（GITHUB_REPOSITORY は仮の値の型になる） */
export type ReconcileEnv = Omit<Env, "GITHUB_REPOSITORY"> & {
  GITHUB_REPOSITORY?: string;
  GITHUB_READ_TOKEN?: string;
};

/**
 * 毎時の見直しに積む Issue（開いていて、合図のラベル（refine、または status:ready と implement:auto）か、
 * 係が書くラベル（status:in-progress・needs:*）が付いている）。Issue #136
 */
export function sweepIssues(issues: readonly IssueView[]): number[] {
  return issues
    .filter((v) => {
      const f = labelFlags(v.labels);
      return (
        f.refine ||
        (f.ready && f.auto) ||
        f.answer ||
        f.help ||
        v.labels.includes("status:in-progress")
      );
    })
    .map((v) => v.issue);
}

/** 網の Issue を D1 から読む行数の上限（足すのは core/reconcile.ts の NET_LIMIT まで。超えた分を数えるため、少し多めに読む） */
const NET_READ_LIMIT = NET_LIMIT * 4;

/**
 * 網（Issue #202）: 自分のリポジトリで、since 以後に Issue の出来事（捨てた出来事を除く）を受けたのに、その Issue の最後の
 * 出来事より後の見直しの記録（plan_shadow の engine = plan）が無い Issue。古い出来事の順。読めなければ空（突き合わせは止めない）
 */
export async function readNetIssues(
  db: D1Database,
  repository: string,
  since: number,
): Promise<number[]> {
  try {
    const result = await db
      .prepare(
        `SELECT e.issue AS issue FROM (
           SELECT issue, MAX(received_at) AS last FROM github_events
           WHERE repository = ? AND issue > 0 AND received_at >= ? AND ignored IS NULL
           GROUP BY issue
         ) e
         WHERE NOT EXISTS (
           SELECT 1 FROM plan_shadow s
           WHERE s.repository = ? AND s.issue = e.issue AND s.engine = 'plan' AND s.at > e.last
         )
         ORDER BY e.last, e.issue LIMIT ?`,
      )
      .bind(repository, since, repository, NET_READ_LIMIT)
      .all<{ issue: number }>();
    return result.results.map((r) => r.issue);
  } catch (error) {
    console.error("突き合わせの網を D1 から読めませんでした", error);
    return [];
  }
}

/** 網の Issue を足した見直しの一覧と、上限で次の回へ回した数の控え（無ければ null） */
export async function sweepWithNet(
  env: ReconcileEnv,
  swept: readonly number[],
  now: number,
): Promise<{ issues: number[]; note: string | null }> {
  const net = await readNetIssues(env.DB, repositoryOf(env), now - NET_WINDOW_MS);
  const merged = withNet(swept, net);
  if (merged.deferred === 0) return { issues: merged.issues, note: null };
  const note = `網の Issue のうち ${merged.deferred} 件は上限（${NET_LIMIT} 件）を超えたので次の回へ回しました`;
  console.warn(note);
  return { issues: merged.issues, note };
}

/** GitHub の API が失敗した・上限に当たった（その回を諦める） */
export class GithubApiError extends Error {
  readonly rateLimited: boolean;
  /** GitHub が返した status（届かなかった・答えの形が合わないときは null） */
  readonly status: number | null;

  constructor(message: string, rateLimited: boolean, status: number | null = null) {
    super(message);
    this.rateLimited = rateLimited;
    this.status = status;
  }
}

export type RunStatus = "ok" | "skipped" | "failed" | "rate-limited";

/** GitHub の API を読むだけの小さな口。呼んだ回数を数える。fetcher はテストで偽の応答に差し替える */
export class GithubReader {
  calls = 0;
  private readonly token: string;
  private readonly repository: string;
  private readonly fetcher: typeof fetch;

  constructor(token: string, repository: string, fetcher: typeof fetch) {
    this.token = token;
    this.repository = repository;
    // this に依らない形で持つ（Workers のグローバルの fetch は、別の this で呼ぶと Illegal invocation になる）
    this.fetcher = (input, init) => fetcher(input, init);
  }

  async get(path: string): Promise<unknown> {
    return (await this.getWithLink(path)).json;
  }

  /** 答えと、次のページの URL（`Link` の `rel="next"`。無ければ null）を読む */
  async getWithLink(path: string): Promise<{ json: unknown; next: string | null }> {
    this.calls++;
    let response: Response;
    try {
      response = await this.fetcher(`${API}/repos/${this.repository}${path}`, {
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${this.token}`,
          "user-agent": "routines-metrics-reconcile",
          "x-github-api-version": "2022-11-28",
        },
      });
    } catch (error) {
      throw new GithubApiError(`GitHub の API に届きません: ${String(error)}`, false);
    }
    if (!response.ok) {
      const rateLimited =
        response.status === 429 ||
        (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0");
      await response.body?.cancel();
      throw new GithubApiError(
        `GitHub の API が ${response.status} を返しました`,
        rateLimited,
        response.status,
      );
    }
    const next = /<([^>]+)>;\s*rel="next"/.exec(response.headers.get("link") ?? "")?.[1] ?? null;
    return { json: await response.json(), next };
  }
}

/** 一覧の答えを配列として読む。200 でも配列でなければ、API の失敗としてその回を諦める */
export async function getList(reader: GithubReader, path: string): Promise<unknown[]> {
  const json = await reader.get(path);
  if (!Array.isArray(json))
    throw new GithubApiError(
      `GitHub の API の答えが一覧ではありません: ${path.split("?")[0]}`,
      false,
    );
  return json;
}

/**
 * 開いている Issue の一覧を読む（MAX_ISSUE_PAGES ページまで）。読めない・上限に当たったら例外（読んだ分は使わない）。
 * 同じ一覧から、人待ちのまとめに使う題・担当者・作った人を読む（API を余計に呼ばない。本文は読まない）
 */
async function readOpenIssues(reader: GithubReader, metas: IssueMeta[]): Promise<IssueView[]> {
  const issues: IssueView[] = [];
  for (let page = 1; page <= MAX_ISSUE_PAGES; page++) {
    const json = await getList(reader, `/issues?state=open&per_page=100&page=${page}`);
    issues.push(...parseIssues(json));
    metas.push(...issueMetas(json));
    if (json.length < 100) break;
  }
  return issues;
}

/** GitHub を読む設定（秘密の値とリポジトリの名前）。無い・形が合わなければ、その理由 */
export function githubConfig(
  env: ReconcileEnv,
): { token: string; repository: string } | { skipped: string } {
  const token = env.GITHUB_READ_TOKEN;
  const repository = env.GITHUB_REPOSITORY;
  if (!token) return { skipped: "GITHUB_READ_TOKEN がありません" };
  if (!repository || !REPOSITORY.test(repository)) {
    return { skipped: "GITHUB_REPOSITORY が owner/name の形ではありません" };
  }
  return { token, repository };
}

/**
 * 見直しに積む Issue の読み。sweep: 積む Issue（開いていて合図か係のラベルがある Issue と網の Issue。台帳の Issue は、積む側の
 * 指揮の planSweep が足す）・issues: 読んだ開いている Issue の数（読めなければ null）・apiCalls: GitHub の API を呼んだ回数
 */
export type SweepRead = {
  status: RunStatus;
  detail: string | null;
  apiCalls: number;
  issues: number | null;
  sweep: number[];
  /** 開いている Issue の題・担当者・作った人（GitHub を読めた回だけ） */
  issueMeta?: IssueMeta[];
};

const joined = (a: string, b: string | null) => (b === null ? a : `${a}。${b}`);

/**
 * 開いている Issue の一覧を読み、網の Issue を足して、見直しに積む Issue を返す。
 * - 秘密の値かリポジトリの名前が無ければ、GitHub を読まず、網の Issue だけを返す（status: skipped）。
 * - 一覧を読めなかった・上限に当たったときも、網の Issue は返す（status: failed・rate-limited）。
 */
export async function readSweep(
  env: ReconcileEnv,
  fetcher: typeof fetch,
  now: number,
): Promise<SweepRead> {
  const config = githubConfig(env);
  if ("skipped" in config) {
    const net = await sweepWithNet(env, [], now);
    return {
      status: "skipped",
      detail: joined(config.skipped, net.note),
      apiCalls: 0,
      issues: null,
      sweep: net.issues,
    };
  }
  const reader = new GithubReader(config.token, config.repository, fetcher);
  const issueMeta: IssueMeta[] = [];
  let issues: IssueView[];
  try {
    issues = await readOpenIssues(reader, issueMeta);
  } catch (error) {
    if (!(error instanceof GithubApiError)) throw error;
    // 一覧を読めなくても、網の Issue は積む（Issue #202）
    const net = await sweepWithNet(env, [], now);
    return {
      status: error.rateLimited ? "rate-limited" : "failed",
      detail: joined(error.message, net.note),
      apiCalls: reader.calls,
      issues: null,
      sweep: net.issues,
    };
  }
  const net = await sweepWithNet(env, sweepIssues(issues), now);
  return {
    status: "ok",
    detail: net.note,
    apiCalls: reader.calls,
    issues: issues.length,
    sweep: net.issues,
    issueMeta,
  };
}
