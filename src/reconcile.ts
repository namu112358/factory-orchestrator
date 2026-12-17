import { beforeD1RowidsMigration, type RowidSnapshot } from "./core/d1-writes.ts";
import {
  NET_LIMIT,
  NET_WINDOW_MS,
  parseIssues,
  reconcileWindow,
  withNet,
  type IssueView,
} from "./core/reconcile.ts";
import { issueMetas, type IssueMeta } from "./core/slack.ts";
import { DIRECTOR_NAME } from "./director.ts";
import type { ForwardResult } from "./forward.ts";
import { labelFlags } from "./core/labels.ts";
import { repositoryOf } from "./repository.ts";

/** 開いている Issue を読むページの上限（1 ページ 100 件） */
export const MAX_ISSUE_PAGES = 5;

const API = "https://api.github.com";
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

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
async function sweepWithNet(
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
class GithubApiError extends Error {
  readonly rateLimited: boolean;

  constructor(message: string, rateLimited: boolean) {
    super(message);
    this.rateLimited = rateLimited;
  }
}

type RunStatus = "ok" | "skipped" | "failed" | "rate-limited";

/**
 * 1 回の突き合わせの答え（reconcile_runs に書く中身）。issues: 読んだ開いている Issue の数・swept: 見直しに積んだ Issue の数
 * （台帳の Issue を含む。GitHub を読めなかった回も積む）
 */
export type ReconcileResult = {
  status: RunStatus;
  detail: string | null;
  apiCalls: number;
  issues: number | null;
  swept?: number;
  /** 開いている Issue の題・担当者・作った人（毎時の人待ちのまとめが使う。Issue #71。GitHub を読めた回だけ） */
  issueMeta?: IssueMeta[];
};

/** GitHub の API を読むだけの小さな口。呼んだ回数を数える。fetcher はテストで偽の応答に差し替える */
class GithubReader {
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
      throw new GithubApiError(`GitHub の API が ${response.status} を返しました`, rateLimited);
    }
    return response.json();
  }
}

/** 一覧の答えを配列として読む。200 でも配列でなければ、API の失敗としてその回を諦める */
async function getList(reader: GithubReader, path: string): Promise<unknown[]> {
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

/**
 * 毎時の突き合わせ。開いている Issue の一覧を読み、見直しに積む（docs/director.md の「毎時の突き合わせ」）。
 * 積むのは、開いていて合図のラベルか係が書くラベルがある Issue（sweepIssues）と、直近 1 時間に出来事があったのに見直しの記録が
 * 無い Issue（網。readNetIssues。Issue #202）と、指揮の台帳に終わっていない回・解いていない
 * 人待ちがある Issue・前の見直しで係が進めている状態だった Issue（指揮の planSweep）。落ちた Webhook は、ここで拾う。
 * - 秘密の値（GITHUB_READ_TOKEN）かリポジトリの名前（GITHUB_REPOSITORY）が無ければ、GitHub を読まずに飛ばす。
 * - 一覧を読めなかった・上限に当たったときも、台帳の Issue と網の Issue は見直しに積む（見直しは 1 本ずつ読む）。
 */
export async function runReconcile(
  env: ReconcileEnv,
  fetcher: typeof fetch = (input, init) => fetch(input, init),
): Promise<ReconcileResult> {
  const token = env.GITHUB_READ_TOKEN;
  const repository = env.GITHUB_REPOSITORY;
  const base = { apiCalls: 0, issues: null };
  if (!token) return { ...base, status: "skipped", detail: "GITHUB_READ_TOKEN がありません" };
  if (!repository || !REPOSITORY.test(repository)) {
    return {
      ...base,
      status: "skipped",
      detail: "GITHUB_REPOSITORY が owner/name の形ではありません",
    };
  }
  const director = env.DIRECTOR.getByName(DIRECTOR_NAME);
  const reader = new GithubReader(token, repository, fetcher);
  const issueMeta: IssueMeta[] = [];
  let issues: IssueView[];
  try {
    issues = await readOpenIssues(reader, issueMeta);
  } catch (error) {
    if (!(error instanceof GithubApiError)) throw error;
    // 一覧を読めなくても、網の Issue は積む（Issue #202）
    const net = await sweepWithNet(env, [], Date.now());
    const swept = await director.planSweep(net.issues);
    return {
      ...base,
      apiCalls: reader.calls,
      status: error.rateLimited ? "rate-limited" : "failed",
      detail: net.note === null ? error.message : `${error.message}。${net.note}`,
      swept,
    };
  }
  const net = await sweepWithNet(env, sweepIssues(issues), Date.now());
  const swept = await director.planSweep(net.issues);
  return {
    status: "ok",
    detail: net.note,
    apiCalls: reader.calls,
    issues: issues.length,
    swept,
    issueMeta,
  };
}

/**
 * 1 回の突き合わせ（と渡し直し）の記録を D1 の reconcile_runs に書く。前の決まりの列（prs・fixes・records）は書かない
 * （prs は NULL、fixes・records は 0。reconcile_fixes にも書かない。列と表は残す）。
 * rowids: 突き合わせの始めに読んだ表ごとの rowid の最大（1 日の書き込みの見積もりの目印。Issue #271。src/d1-usage.ts。
 * 読めなければ null）。d1_rowids の列が無い D1（マイグレーション 0029 を当てる前に Worker を配った間）では、その列を除いて
 * 書く（目印だけを落とし、突き合わせの記録は残す）。
 */
export async function recordReconcile(
  env: Env,
  scheduledTime: number,
  startedAt: number,
  result: ReconcileResult,
  forward: ForwardResult,
  rowids: RowidSnapshot | null = null,
): Promise<string> {
  const window = reconcileWindow(scheduledTime);
  const runId = crypto.randomUUID();
  const now = Date.now();
  const values = [
    runId,
    window,
    startedAt,
    now,
    result.status,
    result.detail,
    result.apiCalls,
    result.issues,
    forward.forwarded,
    forward.failed,
    forward.skipped,
    repositoryOf(env),
  ];
  const columns = `id, window_at, started_at, finished_at, status, detail, api_calls, issues, prs,
          fixes, records, forwarded, forward_failed, forward_skipped, repository`;
  const placeholders = "?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, 0, ?, ?, ?, ?";
  try {
    await env.DB.prepare(
      `INSERT INTO reconcile_runs (${columns}, d1_rowids) VALUES (${placeholders}, ?)`,
    )
      .bind(...values, rowids === null ? null : JSON.stringify(rowids))
      .run();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!beforeD1RowidsMigration(message)) throw error;
    console.warn(
      "D1 にマイグレーション 0029 がまだ当たっていないので、突き合わせの記録を d1_rowids の列を除いて書きます",
    );
    await env.DB.prepare(`INSERT INTO reconcile_runs (${columns}) VALUES (${placeholders})`)
      .bind(...values)
      .run();
  }
  return runId;
}
