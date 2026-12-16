import {
  ciConclusion,
  closeCandidates,
  DONE_LABELS,
  doneRelabels,
  type Finding,
  type GithubView,
  isClosedIssue,
  type IssueView,
  parseClosedIssues,
  parseIssues,
  parsePulls,
  prsNeedingCi,
  reconcile,
  reconcileDeliveryId,
  reconcileEventTime,
  reconcileWindow,
  relabels,
} from "./core/reconcile.ts";
import { DEFAULT_NAMING, type Naming } from "./core/naming.ts";
import { issueMetas, type IssueMeta } from "./core/slack.ts";
import type { IssueState } from "./core/types.ts";
import { DIRECTOR_NAME } from "./director.ts";
import { type ForwardResult, forwardDelivery, inboxStatement } from "./forward.ts";
import { namingOf } from "./naming.ts";
import { shadowBatch } from "./core/plan-shadow.ts";
import { MAX_SHADOW_ISSUES, planShadowOn } from "./plan-shadow.ts";
import { engineOf } from "./core/plan-ledger.ts";
import { labelFlags } from "./core/labels.ts";
import { repositoryOf } from "./repository.ts";

/** 開いている Issue を読むページの上限（1 ページ 100 件） */
export const MAX_ISSUE_PAGES = 5;
/** 閉じたかを読み直す Issue の数の上限（残りは次の回） */
export const MAX_CLOSE_CHECKS = 20;
/** CI の結論を読む PR の数の上限（1 回の突き合わせで API を呼びすぎないため） */
export const MAX_CI_READS = 10;

const API = "https://api.github.com";
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** 突き合わせが読む設定。GITHUB_READ_TOKEN は任意の秘密の値なので、生成した Env の型には無い（GITHUB_REPOSITORY は仮の値の型になる） */
export type ReconcileEnv = Omit<Env, "GITHUB_REPOSITORY"> & {
  GITHUB_REPOSITORY?: string;
  GITHUB_READ_TOKEN?: string;
  /** "1" のときだけ、今の姿を読んで決める形の影を残す（Issue #133。docs/plan-shadow.md） */
  PLAN_SHADOW?: string;
  /** "plan" のときは、今の姿を読んで決める形で指揮が決める（Issue #136。docs/plan-engine.md） */
  DIRECTOR_ENGINE?: string;
};

/**
 * plan のときの毎時の見直しに積む Issue（開いていて、合図のラベル（refine、または status:ready と implement:auto）か、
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

/** GitHub の API が失敗した・上限に当たった（その回を諦める） */
class GithubApiError extends Error {
  readonly rateLimited: boolean;

  constructor(message: string, rateLimited: boolean) {
    super(message);
    this.rateLimited = rateLimited;
  }
}

type RunStatus = "ok" | "skipped" | "failed" | "rate-limited";

/** 1 回の突き合わせの答え（reconcile_runs に書く中身） */
export type ReconcileResult = {
  status: RunStatus;
  detail: string | null;
  apiCalls: number;
  issues: number | null;
  prs: number | null;
  findings: Finding[];
  /** 旧ラベルを新しいラベルに写す写しを送った Issue（Issue #66。指揮のいちばん新しい写しを書き終えていない Issue は、次の回に） */
  relabeled?: number[];
  /** 閉じた Issue に残った番のラベルを外す写しを送った Issue（Issue #97） */
  doneRelabeled?: number[];
  /** 開いている Issue の題・担当者・作った人（毎時の人の番のまとめが使う。Issue #71。GitHub を読めた回だけ） */
  issueMeta?: IssueMeta[];
  /** 影（Issue #133）で見直す Issue（PLAN_SHADOW が "1" のときだけ。runReconcileShadow が使う） */
  shadowIssues?: number[];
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
 * GitHub の今の姿を読む。一覧が読めない・上限に当たったら例外（読んだ分は使わない）。
 * 閉じたかは、開いている一覧に無い指揮の Issue を 1 件ずつ読み直して確かめる（MAX_CLOSE_CHECKS 件まで）。
 * 1 件が読めない（上限でない失敗）ときは、その Issue を閉じたとしないだけで、回は続ける。
 */
async function readGithub(
  reader: GithubReader,
  states: readonly IssueState[],
  metas: IssueMeta[] = [],
  naming: Naming = DEFAULT_NAMING,
): Promise<GithubView> {
  const issues: GithubView["issues"] = [];
  for (let page = 1; page <= MAX_ISSUE_PAGES; page++) {
    const json = await getList(reader, `/issues?state=open&per_page=100&page=${page}`);
    issues.push(...parseIssues(json));
    // 同じ一覧から、人の番のまとめに使う題・担当者・作った人を読む（API を余計に呼ばない。本文は読まない）
    metas.push(...issueMetas(json));
    if (json.length < 100) break;
  }
  // 開いている PR と、最近閉じた・マージされた PR（更新の新しい順に 100 件）
  const prs = parsePulls(
    await getList(reader, "/pulls?state=all&sort=updated&direction=desc&per_page=100"),
    naming,
  );
  for (const pr of prsNeedingCi(states, prs).slice(0, MAX_CI_READS)) {
    pr.ci = ciConclusion(await reader.get(`/commits/${pr.sha}/check-runs?per_page=100`), naming);
  }
  const closed: number[] = [];
  for (const issue of closeCandidates(states, issues).slice(0, MAX_CLOSE_CHECKS)) {
    try {
      if (isClosedIssue(await reader.get(`/issues/${issue}`))) closed.push(issue);
    } catch (error) {
      if (!(error instanceof GithubApiError) || error.rateLimited) throw error;
      console.error("Issue を読み直せませんでした（閉じたとしない）", issue, error.message);
    }
  }
  return { issues, closed, prs };
}

/**
 * 閉じた Issue のうち、番のラベル（core/reconcile.ts の DONE_LABELS）が残っているものを読む（Issue #97）。
 * GitHub の一覧の labels は「すべてを持つ」に絞るので、ラベルごとに 1 ページ（100 件）ずつ読む（残りは次の回）。
 * 読めない（上限を含む）ときは、そこまでに読んだ分だけを返す（片付けは急がないので、突き合わせの回は止めない）
 */
async function readClosedLeftovers(reader: GithubReader): Promise<IssueView[]> {
  const closed: IssueView[] = [];
  for (const label of DONE_LABELS) {
    try {
      const json = await getList(
        reader,
        `/issues?state=closed&labels=${encodeURIComponent(label)}&per_page=100`,
      );
      closed.push(...parseClosedIssues(json));
    } catch (error) {
      if (!(error instanceof GithubApiError)) throw error;
      console.error(
        "閉じた Issue のラベルを読めませんでした（残りは次の回）",
        label,
        error.message,
      );
      break;
    }
  }
  return closed;
}

/**
 * 毎時の突き合わせ。GitHub の今の姿（開いている Issue のラベル・PR の draft・CI の結論・マージ）を読み、
 * 指揮の番と突き合わせ（判定は core/reconcile.ts）、直すものは指揮に出来事として渡し、食い違いを D1 に書く。
 * - 秘密の値（GITHUB_READ_TOKEN）かリポジトリの名前（GITHUB_REPOSITORY）が無ければ、GitHub を読まずに飛ばす。
 * - GitHub の API が失敗した・上限に当たったら、その回を諦める（指揮には何も渡さない）。
 * - 開いている Issue に残った旧ラベル（refine:auto・status:blocked-question・status:needs-human）は、新しいラベルに写す
 *   （core/reconcile.ts の relabels。写しは指揮が番号を付けて、GitHub への写しのキューに送る）。
 * - 閉じた Issue に残った番のラベルは外す（core/reconcile.ts の doneRelabels。Issue #97。開いている Issue のラベルには触らない）。
 * - 指揮の状態は GitHub を読んだ後に読む。読んでいる間に指揮が受けた出来事のほうが新しいので、
 *   直す出来事の時刻（reconcileEventTime）を GitHub を読み始めた時刻より前にして、指揮が古い出来事として捨てる。
 */
export async function runReconcile(
  env: ReconcileEnv,
  scheduledTime: number,
  fetcher: typeof fetch = (input, init) => fetch(input, init),
): Promise<ReconcileResult> {
  const window = reconcileWindow(scheduledTime);
  const token = env.GITHUB_READ_TOKEN;
  const repository = env.GITHUB_REPOSITORY;
  const base = { apiCalls: 0, issues: null, prs: null, findings: [] };
  if (!token) return { ...base, status: "skipped", detail: "GITHUB_READ_TOKEN がありません" };
  if (!repository || !REPOSITORY.test(repository)) {
    return {
      ...base,
      status: "skipped",
      detail: "GITHUB_REPOSITORY が owner/name の形ではありません",
    };
  }

  // 受け箱・指揮は DB と DIRECTOR だけを使う（GITHUB_REPOSITORY の型の違いは関わらない）
  const workerEnv = env as unknown as Env;
  const director = env.DIRECTOR.getByName(DIRECTOR_NAME);
  const reader = new GithubReader(token, repository, fetcher);
  const readStartedAt = Date.now();
  let view: GithubView;
  const issueMeta: IssueMeta[] = [];
  const plan = engineOf(env.DIRECTOR_ENGINE) === "plan";
  try {
    view = await readGithub(reader, await director.snapshot(), issueMeta, namingOf(env));
  } catch (error) {
    if (!(error instanceof GithubApiError)) throw error;
    // plan: 一覧を読めなくても、台帳に終わっていない回・人待ちがある Issue は見直す（1 本ずつ読む）
    if (plan) await director.planSweep([]);
    return {
      ...base,
      apiCalls: reader.calls,
      status: error.rateLimited ? "rate-limited" : "failed",
      detail: error.message,
    };
  }

  if (plan) {
    // plan: 今の決まりの突き合わせ（番を直す出来事・旧ラベル・閉じた Issue のラベル）はせず、見直しに積む（Issue #136）。
    // 落ちた Webhook は、ここで拾う。開いている Issue の題・担当者は、毎時のまとめのために返す
    await director.planSweep(sweepIssues(view.issues));
    return {
      status: "ok",
      detail: null,
      apiCalls: reader.calls,
      issues: view.issues.length,
      prs: view.prs.length,
      findings: [],
      relabeled: [],
      doneRelabeled: [],
      issueMeta,
      shadowIssues: [],
    };
  }

  const closedLeftovers = await readClosedLeftovers(reader);

  const states = await director.snapshot();
  // 指揮のいちばん新しいラベルの写しを書き終えた Issue と、その時刻（着手したことのある Issue の status:ready の付け直しを見分ける）
  const labelStatus = await director.labelStatus();
  const settled = new Map(
    labelStatus
      .filter((l) => l.writtenSeq === l.seq && l.writtenAt !== null)
      .map((l) => [l.issue, l.writtenAt as number] as const),
  );
  // 指揮のいちばん新しい写しが待ちのラベル（status:ready か refine）の Issue と、書き終えた時刻（まだなら null）
  const ownReady = new Map(
    labelStatus
      .filter((l) => l.ready)
      .map((l) => [l.issue, l.writtenSeq === l.seq ? l.writtenAt : null] as const),
  );
  const findings = reconcile(states, view, reconcileEventTime(readStartedAt), settled, ownReady);
  for (const finding of findings) {
    if (finding.kind !== "fix" || finding.event === null) continue;
    const deliveryId = reconcileDeliveryId(window, finding);
    // ふだんの出来事と同じ口: 受け箱に入れてから指揮へ渡す。渡せなければ受け箱に残り、次の回に渡し直す
    await inboxStatement(
      workerEnv,
      deliveryId,
      { issue: finding.issue, event: finding.event },
      Date.now(),
    ).run();
    try {
      await forwardDelivery(workerEnv, deliveryId);
    } catch (error) {
      console.error("突き合わせの出来事を指揮へ渡せませんでした", deliveryId, error);
    }
  }
  // 開いている Issue に残った旧ラベルを、新しいラベルに写す（係は新しいラベルだけを書く。Issue #66）
  const relabelRequests = relabels(states, view.issues);
  const relabeled = relabelRequests.length > 0 ? await director.relabel(relabelRequests) : [];
  // 閉じた Issue に残った番のラベルを外す（Issue #97）
  const doneRequests = doneRelabels(states, closedLeftovers);
  const doneRelabeled =
    doneRequests.length > 0 ? await director.relabel(doneRequests, "done-labels") : [];
  // 今の姿を読んで決める形の影（Issue #133）で見直す Issue（影は、この回の記録を D1 に書いた後に流す。runReconcileShadow）
  const shadowIssues = planShadowOn(env)
    ? shadowBatch(
        [
          ...view.issues.map((v) => v.issue),
          ...states.filter((s) => s.turn !== "done").map((s) => s.issue),
        ],
        Math.floor(window / 3_600_000),
        MAX_SHADOW_ISSUES,
      )
    : [];
  return {
    status: "ok",
    detail: null,
    apiCalls: reader.calls,
    issues: view.issues.length,
    prs: view.prs.length,
    findings,
    relabeled,
    doneRelabeled,
    issueMeta,
    shadowIssues,
  };
}

/**
 * 今の姿を読んで決める形の影（Issue #133。docs/plan-shadow.md）を、毎時の突き合わせの後に流す。突き合わせの記録
 * （recordReconcile）を先に済ませてから呼ぶ。PLAN_SHADOW が無い・突き合わせが GitHub を読めなかったときは何もしない。
 * 書いた行の数を返す（失敗しても例外にしない）
 */
export async function runReconcileShadow(
  env: ReconcileEnv,
  result: ReconcileResult,
): Promise<number> {
  const issues = result.shadowIssues ?? [];
  if (!planShadowOn(env) || issues.length === 0) return 0;
  try {
    return await env.DIRECTOR.getByName(DIRECTOR_NAME).planShadow(issues, "reconcile");
  } catch (error) {
    console.error("影の見直しができませんでした", error);
    return 0;
  }
}

/** 1 回の突き合わせ（と渡し直し）の記録を D1 に書く。食い違いの無い Issue には書かない */
export async function recordReconcile(
  env: Env,
  scheduledTime: number,
  startedAt: number,
  result: ReconcileResult,
  forward: ForwardResult,
): Promise<string> {
  const window = reconcileWindow(scheduledTime);
  const runId = crypto.randomUUID();
  const now = Date.now();
  const fixes = result.findings.filter((f) => f.kind === "fix").length;
  const statements = [
    env.DB.prepare(
      `INSERT INTO reconcile_runs
         (id, window_at, started_at, finished_at, status, detail, api_calls, issues, prs,
          fixes, records, forwarded, forward_failed, forward_skipped, repository)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      runId,
      window,
      startedAt,
      now,
      result.status,
      result.detail,
      result.apiCalls,
      result.issues,
      result.prs,
      fixes,
      result.findings.length - fixes,
      forward.forwarded,
      forward.failed,
      forward.skipped,
      repositoryOf(env),
    ),
    ...result.findings.map((f) =>
      env.DB.prepare(
        `INSERT INTO reconcile_fixes
           (id, run_id, issue, kind, from_turn, to_turn, reason, event, at, repository)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO NOTHING`,
      ).bind(
        reconcileDeliveryId(window, f),
        runId,
        f.issue,
        f.kind,
        f.from,
        f.to,
        f.reason,
        f.event === null ? null : JSON.stringify(f.event),
        now,
        repositoryOf(env),
      ),
    ),
  ];
  await env.DB.batch(statements);
  return runId;
}
