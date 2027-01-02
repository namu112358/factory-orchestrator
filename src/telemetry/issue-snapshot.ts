import {
  flowLabels,
  type IssueSnapshot,
  parseReviewed,
  type SnapshotIssue,
} from "../flow/core/issue-snapshot.ts";
import { autoRefinesIn } from "../repository/auto-stage.ts";
import { repositoryOf } from "../repository/repository.ts";
import { directorOf } from "../repository/scope.ts";
import { reportCaughtError } from "./coverage.ts";

type Links = Pick<SnapshotIssue, "issue" | "parent" | "children" | "blockers">;

const NO_LINKS: Omit<Links, "issue"> = { parent: null, children: null, blockers: null };

/** 毎時の突き合わせが読んだ、開いている Issue（GitHub を読めなかった回は、どちらも無い） */
type OpenIssues = {
  issueMeta?: readonly { issue: number; title: string; people: string[] }[];
  issueLabels?: readonly { issue: number; labels: readonly string[] }[];
  issueLinks?: readonly Links[];
};

type View = Awaited<ReturnType<ReturnType<typeof directorOf>["planSnapshot"]>>[number];

type Listed = Pick<SnapshotIssue, "issue" | "title" | "people" | "labels">;

/** 台帳に無い Issue（合図も見直しも、まだ無い）は、状態を空にする */
function ledgerOf(view: View | undefined): Omit<SnapshotIssue, keyof Listed | keyof Links> {
  if (view === undefined) {
    const none = { phase: null, wait: null, since: null, linkedHold: null, autoSkip: null };
    return { ...none, retry: null, blockedBy: 0, overlapWith: [] };
  }
  return {
    ...parseReviewed(view),
    since: view.phaseSince,
    blockedBy: view.blockedBy,
    overlapWith: view.overlapWith ?? [],
    linkedHold: view.linkedHold,
    autoSkip: view.autoSkip,
    retry: view.gateRetry,
  };
}

/**
 * 管理画面の「Issue の状況」が読む控えを D1 に置く（docs/design/console.md）。管理画面は GitHub のトークンも
 * オーケストレーターへの口も持たないので、毎時の突き合わせが読んだ一覧に、台帳の見直しの答えを重ねて渡す
 */
export async function publishIssues(
  env: Env,
  { issueMeta, issueLabels, issueLinks = [] }: OpenIssues,
): Promise<void> {
  if (issueMeta === undefined || issueLabels === undefined) return;
  // 台帳を読む間に終わった見直しを、画面が「控えより後」と読めるよう、読む前の時刻にする
  const readAt = Date.now();
  const views = new Map((await directorOf(env).planSnapshot()).map((view) => [view.issue, view]));
  const limitHits = await limitHitsIn(env);
  const labels = new Map(issueLabels.map((row) => [row.issue, row.labels]));
  const links = new Map(issueLinks.map((row) => [row.issue, row]));
  const issues = issueMeta.map(({ issue, title, people }): SnapshotIssue => ({
    issue,
    title,
    people,
    labels: flowLabels(labels.get(issue) ?? []),
    ...ledgerOf(views.get(issue)),
    ...(links.get(issue) ?? NO_LINKS),
  }));
  const snapshot: Omit<IssueSnapshot, "accountRests"> = {
    autoRefine: autoRefinesIn(env),
    issues,
    stoppedUntil: null,
    limitHits,
  };
  // 止まっている時刻と休みはオーケストレーターが同じ行に書くので、読んでから書き直さず、1 つの文で引き継ぐ
  const row = await env.DB.prepare(
    `INSERT INTO issue_snapshots (repository, snapshot, read_at) VALUES (?, ?, ?)
     ON CONFLICT (repository) DO UPDATE SET read_at = excluded.read_at,
       snapshot = json_set(excluded.snapshot,
         '$.stoppedUntil', json_extract(issue_snapshots.snapshot, '$.stoppedUntil'),
         '$.accountRests', json_extract(issue_snapshots.snapshot, '$.accountRests'))
     RETURNING json_extract(snapshot, '$.stoppedUntil') AS until,
       json_extract(snapshot, '$.accountRests') AS rests`,
  )
    .bind(repositoryOf(env), JSON.stringify(snapshot), readAt)
    .first<{ until: number | null; rests: string | null }>();
  if ((row?.until ?? null) === null) await restateStopped(env);
  if (row?.rests !== NO_RESTS) await restateRests(env);
}

/** 配り直しの直後は、この関数の無い前の版のオーケストレーターが答えることがある。読めなくても、控えは置く */
async function limitHitsIn(env: Env): Promise<IssueSnapshot["limitHits"]> {
  try {
    return await directorOf(env).limitHits();
  } catch (error) {
    console.error("書き込みの上限に当たった履歴を読めませんでした", error);
    reportCaughtError(error, "scheduled");
    return null;
  }
}

/** 休みの無い控えの accountRests（json_extract は、並びを JSON の文字列で返す） */
const NO_RESTS = "[]";

/**
 * 行が無い間に入った休みと、前の版の Worker が置き直した控えから落ちた休みを、書き直させる。
 * 休みがあれば、今も使うアカウントかも決め直させる（口の登録を消しただけでは、控えは書き直されない）
 */
async function restateRests(env: Env): Promise<void> {
  try {
    await directorOf(env).restateRests();
  } catch (error) {
    console.error("アカウントの休みの書き直しを頼めませんでした", error);
    reportCaughtError(error, "scheduled");
  }
}

/** 行が無い間に止まった時刻は書けていないので、書き直しを頼む。頼めなくても、置いた控えは使える */
async function restateStopped(env: Env): Promise<void> {
  try {
    await directorOf(env).restateStopped();
  } catch (error) {
    console.error("見直しが止まっている時刻の書き直しを頼めませんでした", error);
    reportCaughtError(error, "scheduled");
  }
}
