import { LABELS, labelFlags } from "../flow/core/labels.ts";
import { autoRefinable } from "../flow/core/triage.ts";
import { openList, type SweepList } from "../github/core/issue-stamp.ts";
import { mainCiIssues } from "../github/core/main-ci-request.ts";
import type { ParentReopenRequest } from "../github/core/parent-issue.ts";
import { pullAssigneeRequests, type PullAssigneeRequest } from "../github/core/pull-assignee.ts";
import { staleSessionRequests, type StaleSessionRequest } from "../github/core/stale-session.ts";
import {
  workingAssigneeRequests,
  type WorkingAssigneeRequest,
} from "../github/core/working-assignee.ts";
import { readToken } from "../github/read-token.ts";
import { GithubApiError, GithubReader, type RunStatus } from "../github/reader.ts";
import { autoRefinesIn } from "../repository/auto-stage.ts";
import { repositoryOf } from "../repository/repository.ts";
import { issueMetas, type IssueMeta } from "../slack/core/slack.ts";
import { type IssueLinks, issueLinks } from "./core/issue-links.ts";
import { parentReopenRequests } from "./core/parent-reopen.ts";
/**
 * 見直しに積む Issue を読む（開いている Issue の一覧と網）。毎時の突き合わせ（src/reconcile/reconcile.ts）と、オーケストレーターが書けない状態から
 * 戻ったときの追いつき（src/reconcile/catch-up-store.ts）が使う。オーケストレーターは呼ばない（積むのは呼んだ側）。
 */
import {
  NET_LIMIT,
  NET_WINDOW_MS,
  parseIssues,
  withNet,
  type IssueView,
} from "./core/reconcile.ts";

/** 1 ページ 100 件 */
export const MAX_ISSUE_PAGES = 5;

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;

/** GITHUB_READ_TOKEN は任意の秘密の値なので、生成した Env の型には無い（GITHUB_REPOSITORY は仮の値の型になる） */
export type ReconcileEnv = Omit<Env, "GITHUB_REPOSITORY"> & {
  GITHUB_REPOSITORY?: string;
  GITHUB_READ_TOKEN?: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
};

/** autoRefine: 自動のリファインメントで拾う Issue も積む */
export function sweepIssues(issues: readonly IssueView[], autoRefine = false): number[] {
  return issues
    .filter((v) => {
      const f = labelFlags(v.labels);
      return (
        f.refine ||
        f.implement ||
        f.answer ||
        f.help ||
        v.labels.includes(LABELS.working) ||
        (autoRefine && autoRefinable(v.labels))
      );
    })
    .map((v) => v.issue);
}

/** 足すのは NET_LIMIT までだが、超えた分を数えるため、多めに読む */
const NET_READ_LIMIT = NET_LIMIT * 4;

/**
 * 網: since 以後に Issue の出来事を受けたのに、その Issue の最後の出来事より後の見直しの記録が無い Issue。読めなければ null
 * （突き合わせは止めない）
 */
async function readNetIssues(
  db: D1Database,
  repository: string,
  since: number,
): Promise<number[] | null> {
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
    return null;
  }
}

/** net: 網の全部。読めない・読む上限に当たったなら null（どれが網の Issue か言い切れない） */
async function sweepWithNet(
  env: ReconcileEnv,
  swept: readonly number[],
  now: number,
): Promise<{ issues: number[]; note: string | null; net: number[] | null }> {
  const read = await readNetIssues(env.DB, repositoryOf(env), now - NET_WINDOW_MS);
  const net = read !== null && read.length < NET_READ_LIMIT ? read : null;
  const merged = withNet(swept, read ?? []);
  if (merged.deferred === 0) return { issues: merged.issues, note: null, net };
  const note = `網の Issue のうち ${merged.deferred} 件は上限（${NET_LIMIT} 件）を超えたので次の回へ回しました`;
  console.warn(note);
  return { issues: merged.issues, note, net };
}

/** 200 でも配列でなければ、API の失敗としてその回を諦める */
async function openIssuesPage(reader: GithubReader, page: number): Promise<unknown[]> {
  const { data } = await reader.client.request("GET /repos/{owner}/{repo}/issues", {
    ...reader.repository,
    state: "open",
    per_page: 100,
    page,
  });
  const json: unknown = data;
  if (!Array.isArray(json))
    throw new GithubApiError("GitHub の API の答えが一覧ではありません: /issues", false);
  return json;
}

/** 一覧から issues のほかに読むもの（読んだ回だけ埋める） */
type Extras = {
  metas: IssueMeta[];
  mainCi: number[];
  rows: unknown[];
};

/**
 * 読めない・GitHub の上限に当たったら例外（読んだ分は使わない）。whole: 一覧の終わりまで読んだ（MAX_ISSUE_PAGES で切れていない）。人待ちのまとめに使う題・担当者・作った人と、土台の CI の落ちでオーケストレーターが
 * 作った Issue（本文の印とラベルだけを読む）と、親を持つ子も、同じ一覧から読む（API を余計に呼ばない）
 */
async function readOpenIssues(
  reader: GithubReader,
  extras: Extras,
): Promise<{ issues: IssueView[]; whole: boolean }> {
  const issues: IssueView[] = [];
  for (let page = 1; page <= MAX_ISSUE_PAGES; page++) {
    const json = await openIssuesPage(reader, page);
    issues.push(...parseIssues(json));
    extras.metas.push(...issueMetas(json));
    extras.mainCi.push(...mainCiIssues(json));
    extras.rows.push(...json);
    if (json.length < 100) return { issues, whole: true };
  }
  return { issues, whole: false };
}

export async function githubConfig(
  env: ReconcileEnv,
  fetcher: typeof fetch,
): Promise<{ token: string; repository: string } | { skipped: string }> {
  const token = await readToken(env, fetcher);
  const repository = env.GITHUB_REPOSITORY;
  if (!token) return { skipped: "GITHUB_READ_TOKEN がありません" };
  if (!repository || !REPOSITORY.test(repository)) {
    return { skipped: "GITHUB_REPOSITORY が owner/name の形ではありません" };
  }
  return { token, repository };
}

export type IssueFix =
  | ParentReopenRequest
  | StaleSessionRequest
  | WorkingAssigneeRequest
  | PullAssigneeRequest;

/** sweep に台帳の Issue は入らない（積む側のオーケストレーターの planSweep が足す） */
type SweepRead = {
  status: RunStatus;
  detail: string | null;
  apiCalls: number;
  issues: number | null;
  sweep: number[];
  /** 台帳と比べる一覧（一覧の終わりまでと網を読めた回だけ。無ければ、比べずに全部積む） */
  list?: SweepList;
  /** GitHub を読めた回だけ */
  issueMeta?: IssueMeta[];
  /** GitHub を読めた回だけ */
  issueLabels?: IssueView[];
  /** GitHub を読めた回だけ。前提の番号は、まだ読んでいない（src/reconcile/blockers.ts が足す） */
  links?: IssueLinks[];
  /** GitHub を読めた回だけ。土台の CI の落ちで自動で作った、開いている Issue */
  mainCiIssues?: number[];
  /** GitHub を読めた回だけ。親を開け直してよいかの確かめ（親ごとに 1 つ）・止まった会話の印を確かめる頼み・担当者が空の Issue と PR に担当者を入れる頼み */
  issueFixes?: IssueFix[];
};

export const joined = (a: string, b: string | null) => (b === null ? a : `${a}。${b}`);

/** GitHub を読めない・読まないときも、網の Issue は返す */
async function netOnly(
  env: ReconcileEnv,
  now: number,
  read: { status: RunStatus; detail: string; apiCalls: number },
): Promise<SweepRead> {
  const net = await sweepWithNet(env, [], now);
  return { ...read, detail: joined(read.detail, net.note), issues: null, sweep: net.issues };
}

/** 切れた一覧では、載らなかった開いた PR と Issue が、無いものに見えるので、比べる一覧を返さない */
function comparedList(
  rows: readonly unknown[],
  whole: boolean,
  net: number[] | null,
): Pick<SweepRead, "list"> {
  if (!whole || net === null) return {};
  return { list: { ...openList(rows), net } };
}

export async function readSweep(
  env: ReconcileEnv,
  fetcher: typeof fetch,
  now: number,
): Promise<SweepRead> {
  const config = await githubConfig(env, fetcher);
  if ("skipped" in config) {
    return netOnly(env, now, { status: "skipped", detail: config.skipped, apiCalls: 0 });
  }
  const reader = new GithubReader(config.token, config.repository, fetcher);
  const extras: Extras = { metas: [], mainCi: [], rows: [] };
  let issues: IssueView[];
  let whole: boolean;
  try {
    ({ issues, whole } = await readOpenIssues(reader, extras));
  } catch (error) {
    if (!(error instanceof GithubApiError)) throw error;
    return netOnly(env, now, {
      status: error.rateLimited ? "rate-limited" : "failed",
      detail: error.message,
      apiCalls: reader.calls,
    });
  }
  const net = await sweepWithNet(env, sweepIssues(issues, autoRefinesIn(env)), now);
  return {
    status: "ok",
    detail: net.note,
    apiCalls: reader.calls,
    issues: issues.length,
    sweep: net.issues,
    ...comparedList(extras.rows, whole, net.net),
    issueMeta: extras.metas,
    issueLabels: issues,
    links: issueLinks(extras.rows, config.repository),
    mainCiIssues: extras.mainCi,
    // App の名前で書けない間は、担当者を入れたことも動きに見えるので、止まった会話の印を確かめる頼みを先に積む
    issueFixes: [
      ...parentReopenRequests(extras.rows),
      ...staleSessionRequests(extras.rows, now),
      ...workingAssigneeRequests(extras.rows),
      ...pullAssigneeRequests(extras.rows),
    ],
  };
}
