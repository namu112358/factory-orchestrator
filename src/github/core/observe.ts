import * as v from "valibot";

import { REVIEW_WRITERS } from "../../flow/core/rules.ts";
import { intAtLeast, record } from "../../flow/core/schema.ts";
import { isSplitChild, type SplitOrigin, splitOriginOf } from "../../flow/core/split.ts";
import { autoRefinable } from "../../flow/core/triage.ts";
import { isQueueCheck, queueExit } from "../../repository/core/merge-queue.ts";
import {
  DEFAULT_NAMING,
  isCiCheck,
  isGateCheck,
  isReviewBot,
  isReviewCheck,
  matchBranch,
  type Naming,
} from "../../repository/core/naming.ts";
/**
 * GitHub の今の姿を、REST の答えの JSON から読む。出来事は使わない（出来事は「この Issue を見直せ」という合図だけにする）。
 * 題・コメントの文は読まない（PR の本文の閉じる言葉は linked.ts が、分割で作った子の印は flow/core/split.ts が読む）。Issue の本文は、
 * 実装を始めたときの控え（director/plan-store.ts の noteStart）に渡すだけで、ここでは決めるのに使わない。
 */
import {
  type Check,
  type CheckState,
  combine,
  countsExtra,
  extraStateOf,
  gatesOf,
  lastMoveOf,
  latest,
  queueRunOf,
  stateOf,
  withExtra,
} from "./check-state.ts";
import { statusRunsOf } from "./commit-status.ts";
import { countsInDraft } from "./draft-check.ts";
import type { UnansweredFindings } from "./findings.ts";
import { ownPull } from "./github.ts";
import { pickLinkedPull } from "./linked.ts";
import { ciMissingOf, ciOf, ciRunsOf, namesWhole, othersHold } from "./named-checks.ts";
import {
  type CheckRun,
  checkRunShape,
  id,
  isoTime,
  nested,
  orNull,
  present,
  type Pull,
  pullShape,
  read,
  reviewShape,
  rows,
  text,
} from "./schema.ts";

/** GitHub の Issue の `status.category` */
type StatusCategory = "backlog" | "planned" | "started" | "completed" | "not_planned";

/** 見直しの記録（plan_shadow）に残すだけで、判定には使わない */
type IssueStatus = { name: string; category: StatusCategory };

/** `issue_field_values`（名前 → 値）。個人のリポジトリでは空 */
type FieldValues = Readonly<Record<string, string | number | null>>;

/**
 * changesRequestedAt: 頭の commit に対する、書き込みの権限のある人（とレビュー役の bot）の「変更を求める」レビューの、いちばん新しい
 * 時刻（後の Approve で消えたものは数えない）。
 * conflict: `mergeable` が false か `mergeable_state` が dirty。GitHub が計算中・読まなかったときは false（次の見直しで読み直す）。
 * reopenedAt: needsReopenRead のときだけ読む（読まなければ null）。
 * conflictPending: 衝突を読んだが、GitHub が計算中だった（土台が進んだ直後に多い）。オーケストレーターは少し後に読み直し（plan-ledger.ts の
 * conflictRecheck）、前の見直しで同じ頭に衝突を読んでいれば、衝突のままとする（carryConflict）。
 * queueFailed: マージの列のテストで落ちて外れた。queueLeft: 列から外れた（queueFailed を含む。読み方は
 * repository/core/merge-queue.ts）。
 * behind: 土台より遅れている（needsBehindRead のときだけ読む。読まなければ false）。
 * gateSeen: 頭の commit に付いている門のチェック（GATE_CHECKS の名前）。オーケストレーターが、そのリポジトリで付くものとして覚える。
 * gateMissing: そのリポジトリで付くはず（Reads.knownGates）なのに、頭の commit に付いていない門のチェック。付いていないものは
 * ci のまとめに入らない（まだと読まない）ので、別に持つ。どちらも無ければ空と読む。
 * ciMissing: 設定の名前（CI_CHECK_NAMES）がそろっていない。ほかのチェックが流れている・落ちているか、門を待っていると ci に
 * 出ないので、別に持つ。
 * bodyOnly: 落ちた CI・門のチェックが、題と本文のチェック（BODY_CHECKS）だけ（ci のまとめは内訳を持たないので、別に持つ）。
 * checksMovedAt: Ready の後に、通っていないチェックが最後に動いた（始まった・終わった）GitHub の時刻。無ければ null（draft では入れない）。
 * findings: 返信の無い指摘（findings.ts。findings-read.ts の needsFindingsRead のときだけ読む。読まなければ無い）。null は、読めなかった（0 件と混ぜない）。
 * attended: 会話で進めた PR（attended.ts）。土台との衝突だけを直す。quietAt は会話が手を離したと見る時刻（衝突しているときだけ、
 * オーケストレーターが入れる）。outside: 直しを受け持てない PR（向き先が土台でないなど。直しの途中で積み直されることもある）。
 * ready: Ready にしてよい draft（検査とレビューが通り、門のチェックが欠けていない。読まなければ無い）。会話で進めた PR の
 * gateMissing は、検査とレビューが通ったときだけ入れる。unfinished: 検査かレビューが付かない・終わらないので Ready にできない
 * （Ready の後は、落ちたものも含めて通っていないチェックが残った。列に入っている間は立てず、ready だけを false にする）。
 * awaitsApproval: 持ち主の Approve を待つ PR（stillAwaits）。会話で進めた PR では、AFK の間に
 * 衝突し、検査とレビューが通ったと確かめたときだけ入れる（attended.ts の awaitsOnlyApproval）
 */
export type ObservedPull = {
  number: number;
  state: "open" | "closed" | "merged";
  draft: boolean;
  headSha: string;
  /** 向き先のブランチ。答えから読めなければ null */
  baseRef?: string | null;
  closedAt: number | null;
  ci: Check;
  review: Check;
  changesRequestedAt: number | null;
  conflict: boolean;
  reopenedAt: number | null;
  conflictPending: boolean;
  queueFailed: boolean;
  queueLeft: boolean;
  behind: boolean;
  gateSeen?: readonly string[];
  gateMissing?: readonly string[];
  ciMissing?: boolean;
  bodyOnly?: boolean;
  checksMovedAt?: number | null;
  awaitsApproval?: boolean;
  findings?: UnansweredFindings | null;
  attended?: { quietAt: number | null; outside?: boolean; ready?: boolean; unfinished?: boolean };
};

/**
 * Issue を書いた人を、自動で拾ってよいか。trusted: 内の人（author_association が REVIEW_WRITERS）か GitHub App の bot に
 * 見える・書き込みの権限があると GitHub に聞いた。outside: 権限が無いと聞いた。unverified: 聞けなかった・聞かなかった
 */
export type AuthorTrust = "trusted" | "outside" | "unverified";

/**
 * pull: Issue のブランチの PR のうち、いちばん新しい開いた PR。開いた PR が無ければ、いちばん新しい PR。
 * blockedBy: 開いている前提の Issue（GitHub の Issue の依存の blocked by）の数。無ければ 0 と読む
 * authorTrust: 書いた人の信頼（自動のリファインメントで拾うかと、自動で進める上限に使う）。observe は必ず入れる。無ければ unverified として扱う（拾わない）
 * splitChild: 分割で作った子（本文の印だけで見る。個人のトークンで作った子もあるので、書いた人の種類では見分けない）
 * splitOrigin: 分割で作った子の、元の Issue を書いた人の信頼（split.ts の splitOriginOf）
 * splitRecorded: 分割の記録（D1）に、分割で作った子として載っているか（director/plan-observe.ts が足す。読まなかった・読めなければ無い）
 * linkedPull: 枝の形に合わない、同じリポジトリの枝の開いた PR のうち、本文の閉じる言葉でこの Issue を指す、いちばん新しいもの
 * （linked.ts。linked-read.ts の needsLinkedRead のときだけ読む。読まなかった・無ければ null か無い）
 */
export type Observed = {
  issue: number;
  open: boolean;
  closedAt: number | null;
  labels: readonly string[];
  assignees: readonly string[];
  status: IssueStatus | null;
  fields: FieldValues;
  blockedBy?: number;
  pull: ObservedPull | null;
  authorTrust?: AuthorTrust;
  splitChild?: boolean;
  splitOrigin?: SplitOrigin | null;
  splitRecorded?: boolean;
  linkedPull?: number | null;
  body?: string | null;
};

const STATUS_CATEGORIES = ["backlog", "planned", "started", "completed", "not_planned"] as const;

const statusShape = record({ name: v.string(), category: v.picklist(STATUS_CATEGORIES) });

/** 値の欄は、名前の順に最初の null でない値を読み、文字列でも数でもなければ null にする（今の扱い）ので、形を問わず受ける */
const fieldRowShape = record({
  field: nested({ name: text }),
  name: text,
  single_select_option: nested({ name: text }),
  value: v.optional(v.unknown()),
  text: v.optional(v.unknown()),
  number: v.optional(v.unknown()),
  date: v.optional(v.unknown()),
});

const fieldValue = v.union([v.string(), v.number()]);

/** ラベルは `{ name }` でも文字列でも読む */
const labelName = v.union([
  v.pipe(
    record({ name: v.string() }),
    v.transform((l) => l.name),
  ),
  v.string(),
]);

const issueShape = record({
  number: id,
  /** PR の行は、この欄がある（値は問わない） */
  pull_request: v.optional(v.unknown()),
  state: text,
  closed_at: isoTime,
  labels: rows(labelName),
  assignees: rows(nested({ login: text })),
  status: v.optional(v.unknown()),
  issue_field_values: v.optional(v.unknown()),
  issue_dependencies_summary: v.optional(v.unknown()),
  user: nested({ login: text, type: text }),
  author_association: text,
  body: text,
});

// blocked_by は開いている前提だけを数える（閉じたものも含む数は total_blocked_by）。依存を変えた直後の数秒は、前の数を返す
const dependenciesShape = record({ blocked_by: intAtLeast(0) });

type IssueJson = v.InferOutput<typeof issueShape>;

/**
 * GitHub に聞かずに信頼する書いた人。bot の書いた Issue は、このリポジトリに入れた GitHub App のもの（入れるのは管理者。
 * 自動で作った Issue もこれ）。bot の権限は collaborators の道で聞けない
 */
const trustedByLook = (r: IssueJson): boolean =>
  r.user.type === "Bot" ||
  (r.author_association !== null && REVIEW_WRITERS.includes(r.author_association));

/** Issue を書いた人を、GitHub に聞かずに信頼できるか。できなければ、login の書き込みの権限を聞いて決める */
export function authorStanding(json: unknown): { trusted: boolean; login: string | null } {
  const r = read(issueShape, json);
  return r === null
    ? { trusted: false, login: null }
    : { trusted: trustedByLook(r), login: r.user.login || null };
}

/**
 * 書き込みの権限を GitHub に聞く、Issue を書いた人（小文字）。自動のリファインメントで拾いうる（autoRefinable）Issue で、
 * 内の人にも bot にも見えないときだけ。ほかは null（聞かない）。any なら、拾いうるかを問わず、開いた Issue で聞く
 */
export function authorToAsk(json: unknown, any = false): string | null {
  const r = read(issueShape, json);
  if (r === null || trustedByLook(r)) return null;
  if (!(any ? r.state === "open" : autoRefinable(r.labels.filter(present)))) return null;
  const login = r.user.login;
  return login === null || login === "" ? null : login.toLowerCase();
}

/** writer: authorToAsk の人の書き込みの権限（聞けない・聞かなければ null か undefined） */
function authorTrustOf(json: unknown, writer: boolean | null | undefined): AuthorTrust {
  const r = read(issueShape, json);
  if (r !== null && trustedByLook(r)) return "trusted";
  if (writer === true) return "trusted";
  return writer === false ? "outside" : "unverified";
}

/** 形は組織ごとに確かめていない（このリポジトリには無い）ので、名前と値の置き場を広く読む */
export function readFields(value: unknown): FieldValues {
  const out: Record<string, string | number | null> = {};
  for (const r of v.parse(rows(fieldRowShape), value).filter(present)) {
    const name = r.field.name ?? r.name;
    if (name === null) continue;
    const raw = r.single_select_option.name ?? r.value ?? r.text ?? r.number ?? r.date ?? null;
    out[name] = read(fieldValue, raw);
  }
  return out;
}

/** `GET /repos/{owner}/{repo}/issues/{n}` の答え（一覧の 1 行でもよい）を読む。PR の行は null */
export function readIssue(json: unknown): Omit<Observed, "pull"> | null {
  const r = read(issueShape, json);
  const issue = r?.number ?? null;
  if (r === null || issue === null || r.pull_request !== undefined) return null;
  const labels = r.labels.filter(present);
  return {
    issue,
    open: r.state === "open",
    closedAt: r.closed_at,
    labels: [...new Set(labels)],
    assignees: r.assignees.map((a) => a?.login ?? null).filter(present),
    status: read(statusShape, r.status),
    fields: readFields(r.issue_field_values),
    blockedBy: read(dependenciesShape, r.issue_dependencies_summary)?.blocked_by ?? 0,
    splitChild: isSplitChild(r.body ?? ""),
    splitOrigin: splitOriginOf(r.body ?? ""),
  };
}

const bodyOf = (json: unknown): string | null => read(issueShape, json)?.body ?? null;

/** PR の一覧の 1 行（チェックとレビューは別に読む） */
export type PullRow = Omit<
  ObservedPull,
  | "ci"
  | "review"
  | "changesRequestedAt"
  | "conflict"
  | "reopenedAt"
  | "conflictPending"
  | "queueFailed"
  | "queueLeft"
  | "behind"
  | "gateSeen"
  | "gateMissing"
  | "ciMissing"
  | "bodyOnly"
  | "checksMovedAt"
  | "awaitsApproval"
  | "findings"
  | "attended"
>;

function pullStateOf(state: Pull["state"], mergedAt: number | null): PullRow["state"] {
  if (state === "open") return "open";
  return mergedAt === null ? "closed" : "merged";
}

/** `GET /repos/{owner}/{repo}/pulls?state=all` の答えから、Issue のブランチの PR を選ぶ。fork から出た PR は数えない */
export function pickPull(
  json: unknown,
  issue: number,
  naming: Naming = DEFAULT_NAMING,
): PullRow | null {
  const readable = v.parse(rows(pullShape), json).filter(present);
  const pulls = readable.flatMap((r): PullRow[] => {
    const { number } = r;
    const { sha } = r.head;
    if (number === null || sha === null || !ownPull(r)) return [];
    if (matchBranch(r.head.ref, naming)?.issue !== issue) return [];
    const mergedAt = r.merged_at;
    const state = pullStateOf(r.state, mergedAt);
    return [
      {
        number,
        state,
        draft: r.draft === true,
        headSha: sha,
        baseRef: r.base.ref,
        closedAt: state === "open" ? null : (r.closed_at ?? mergedAt),
      },
    ];
  });
  const newest = (a: PullRow, b: PullRow) => b.number - a.number;
  return (
    pulls.filter((p) => p.state === "open").toSorted(newest)[0] ?? pulls.toSorted(newest)[0] ?? null
  );
}

const checkRunsShape = record({ check_runs: rows(checkRunShape) });

/** `GET /pulls/{n}` の答え。mergeable の、無い・null（計算中）と、真偽でない値（今は計算を終えた clean と読む）を分ける */
const mergeableShape = record({
  head: nested({ sha: text }),
  mergeable_state: text,
  mergeable: v.optional(v.fallback(v.nullable(v.boolean()), true)),
});

const issueEventShape = record({ event: text, created_at: isoTime });

const compareShape = record({ behind_by: orNull(v.number()) });

const countedAssociation = (association: string | null): boolean =>
  association !== null && REVIEW_WRITERS.includes(association);

/** レビュー役を使わないリポジトリでは、合否を通ったものとして扱う（待たず、起こし直さない） */
const reviewOf = (runs: CheckRun[], naming: Naming): Check =>
  naming.reviewCheck === null ? { state: "success", completedAt: null } : combine(runs);

/**
 * 終わったチェックの出来事が、見直しの答えを変えうるか。readChecks が読むチェックだけが変えうるので、ほかは届いても見直さない
 * （GitHub を読まない。設定に無いチェックは、まとめて見直す。draft-check.ts）。マージの列のチェックは、題が「列のテストで落ちて
 * 外れた」を示すときだけ見直す（列が動くたびに題が変わるので、待っている間の出来事では読まない）。題の無い事実（題を残す前の
 * 受け箱の行）は、見直す
 */
export function readsCheck(
  check: { name: string; appSlug: string | null; title?: string | null },
  naming: Naming = DEFAULT_NAMING,
): boolean {
  if (isQueueCheck(check.name, naming.mergeQueue)) {
    return check.title === undefined || queueExit(check.title, naming.mergeQueue) !== null;
  }
  return (
    isCiCheck(check.name, naming) ||
    isGateCheck(check.name, check.appSlug) ||
    isReviewCheck(check.name, check.appSlug, naming)
  );
}

/** 名前を知らずに数える、付いたほかのチェック。別の App の同じ名前のチェックは、混ぜずに両方読む */
function extraRunsOf(runs: CheckRun[], naming: Naming): CheckRun[] {
  const extra = runs.filter((r) => {
    const check = { name: r.name ?? "", appSlug: r.app.slug };
    return !readsCheck(check, naming) && countsInDraft(check, naming);
  });
  return latest(extra, (r) => JSON.stringify([r.app.slug, r.name]));
}

/**
 * `GET /repos/{owner}/{repo}/commits/{sha}/check-runs` の答えから読む。同じ名前のチェックが何度も流れたら、いちばん新しく
 * 始まったものだけを読む（流し直しで前の結果を上書きする）。マージの列のチェックの題も同じ答えから読む（読む回数は増やさない）。
 * draft を渡すと、付いたほかのチェックと commit status（答えに足した `statuses`）も全部 ci に入れる。Ready（false）で列に入っている間
 * だけは入れない（直しを送ると、列から外れるため）。渡さなければ（null）、設定の名前・門・レビュー役だけを読む。
 * unfinished: 数えるチェックのどれかが、付いていないか終わっていない（ほかが落ちていても見る）
 */
export function readChecks(
  json: unknown,
  naming: Naming = DEFAULT_NAMING,
  knownGates: readonly string[] = [],
  draft: boolean | null = null,
): {
  ci: Check;
  review: Check;
  ciMissing: boolean;
  unfinished: boolean;
  checksMovedAt: number | null;
  queueFailed: boolean;
  queueLeft: boolean;
  gateSeen: string[];
  gateMissing: string[];
  bodyOnly: boolean;
} {
  const { runs, ...counted } = countedRuns(json, naming);
  const queue = queueRunOf(runs, naming.mergeQueue);
  const exit = queueExit(queue?.output.title, naming.mergeQueue);
  const named = ciOf(runs, naming);
  const [extraRuns, unread] = countsExtra(draft, queue) ? [counted.extra, []] : [[], counted.extra];
  const extra = combine(extraRuns, extraStateOf);
  const ci = withExtra(named, extra, unread);
  const review = reviewOf(counted.review, naming);
  const each = [...counted.named.map(stateOf), ...extraRuns.map(extraStateOf)];
  const states = [named.state, review.state, ...each];
  return {
    ci,
    review,
    ciMissing: ciMissingOf(runs, named, naming),
    unfinished: !namesWhole(runs, naming) || states.some((s) => s === "none" || s === "pending"),
    checksMovedAt:
      draft === false ? lastMoveOf([...counted.named, ...counted.review], extraRuns) : null,
    queueFailed: exit === "failed",
    queueLeft: exit !== null,
    ...gatesOf(runs, knownGates),
    bodyOnly: named.state === "failure" && extra.state !== "failure" && othersHold(runs, naming),
  };
}

/** readChecks がまとめるチェック。named は設定の名前と門、extra は名前を知らずに数えるもの */
export function countedRuns(json: unknown, naming: Naming) {
  const runs = checkRunsOf(json);
  return {
    runs,
    named: ciRunsOf(runs, naming),
    review: latest(runs.filter((r) => isReviewCheck(r.name, r.app.slug, naming))),
    extra: [...extraRunsOf(runs, naming), ...statusRunsOf(json)],
  };
}

const checkRunsOf = (json: unknown): CheckRun[] =>
  (read(checkRunsShape, json)?.check_runs ?? []).filter(present);

/** 落ちた CI のチェック。url は実行の画面（details_url。無ければ html_url） */
export type FailedCheck = { name: string; url: string | null };

/**
 * 土台のブランチの頭の commit の CI（`GET /repos/{owner}/{repo}/commits/{branch}/check-runs` の答え）。読み方は readChecks と同じ
 * （CI のチェックだけ。GATE_CHECKS は PR にだけ求める）。
 * sha は CI のチェックの head_sha（ブランチの名前で読むので、答えから頭の commit を知る）
 */
export function readBranchCi(
  json: unknown,
  naming: Naming = DEFAULT_NAMING,
): { sha: string | null; state: CheckState; failed: FailedCheck[] } {
  const ci = latest(checkRunsOf(json).filter((r) => isCiCheck(r.name, naming)));
  const failed = ci
    .filter((r) => stateOf(r) === "failure")
    .map((r) => ({ name: r.name ?? "", url: r.details_url ?? r.html_url }))
    .toSorted((a, b) => a.name.localeCompare(b.name));
  const sha = ci.map((r) => r.head_sha).find((s) => s !== null) ?? null;
  return { sha, state: combine(ci).state, failed };
}

/** 頭の commit への判断（変更を求める・Approve）。counted は、書き込みの権限を聞かなくても数える書き手（レビュー役の bot を含む） */
type HeadVerdict = { login: string; state: string; at: number | null; counted: boolean };

function headVerdicts(json: unknown, headSha: string, naming: Naming): HeadVerdict[] {
  return v
    .parse(rows(reviewShape), json)
    .filter(present)
    .filter((r) => r.commit_id === headSha)
    .flatMap(({ user: { login }, state, submitted_at: at, author_association: association }) => {
      if (login === null || login === "") return [];
      if (state !== "CHANGES_REQUESTED" && state !== "APPROVED") return [];
      const counted = isReviewBot(login, naming) || countedAssociation(association);
      return [{ login, state, at, counted }];
    });
}

/**
 * `GET /repos/{owner}/{repo}/pulls/{n}/reviews` の答えから読む。author_association が REVIEW_WRITERS でない書き手は、権限が
 * あると分かった人を writers で渡す。同じ人が後で同じ commit に Approve したら、その人の「変更を求める」は数えない
 */
export function readChangesRequested(
  json: unknown,
  headSha: string,
  writers: ReadonlySet<string> = new Set(),
  naming: Naming = DEFAULT_NAMING,
): number | null {
  const last = new Map<string, { state: string; at: number }>();
  for (const { login, state, at, counted } of headVerdicts(json, headSha, naming)) {
    if (at === null || !(counted || writers.has(login.toLowerCase()))) continue;
    const prev = last.get(login);
    if (!prev || prev.at <= at) last.set(login, { state, at });
  }
  const times = [...last.values()].filter((r) => r.state === "CHANGES_REQUESTED").map((r) => r.at);
  return times.length === 0 ? null : Math.max(...times);
}

const OPINIONS: ReadonlySet<string | null> = new Set([
  "APPROVED",
  "CHANGES_REQUESTED",
  "DISMISSED",
]);

/**
 * 持ち主の Approve をまだ待っているか。merge-approval は Approve されても neutral のままなので、書き込みの権限のある人の、今も効く
 * Approve（人ごとに、いちばん後の答え）があれば待っていない。土台を取り込んだだけなら Approve は残り、中身が変われば外される
 * （src/dispatch/approval-recall.ts）ので、どの commit への答えかは見ない
 */
export function stillAwaits({
  awaitsApproval,
  reviews,
  writers,
}: Pick<Reads, "awaitsApproval" | "reviews" | "writers">): boolean {
  if (awaitsApproval !== true) return false;
  const given = (read(rows(reviewShape), reviews) ?? [])
    .filter(present)
    .filter((r) => r.user.type === "User" && OPINIONS.has(r.state));
  const last = new Map(given.map((r) => [(r.user.login ?? "").toLowerCase(), r]));
  return ![...last].some(
    ([login, r]) =>
      r.state === "APPROVED" &&
      (countedAssociation(r.author_association) || writers?.has(login) === true),
  );
}

/**
 * 書き込みの権限を聞く人（小文字のログイン名）を集める。聞いて権限があると分かった人を Reads.writers で渡すと、
 * readChangesRequested が数える
 */
export function reviewersToAsk(
  json: unknown,
  headSha: string,
  naming: Naming = DEFAULT_NAMING,
): string[] {
  const asked = headVerdicts(json, headSha, naming).filter((r) => !r.counted);
  return [...new Set(asked.map((r) => r.login.toLowerCase()))];
}

/** `GET /repos/{owner}/{repo}/pulls/{n}` の答えから読む。計算中も衝突していないものとする（次の見直しで読み直す） */
export function readConflict(json: unknown, headSha: string): boolean {
  return readMergeable(json, headSha) === "conflict";
}

/** 頭の commit が一覧と違う・形が合わないときも clean（頭が変われば PR の出来事が届く）。unknown は GitHub が計算中 */
export function readMergeable(json: unknown, headSha: string): "conflict" | "clean" | "unknown" {
  const r = read(mergeableShape, json);
  if (r === null || r.head.sha !== headSha) return "clean";
  const state = r.mergeable_state;
  if (state === "unknown") return "unknown";
  if (state === "dirty" || r.mergeable === false) return "conflict";
  return r.mergeable === null || r.mergeable === undefined ? "unknown" : "clean";
}

/**
 * 土台と衝突しているかを読むか。PR の一覧の答え（`pull-request-simple`）には `mergeable` が無く、1 つの PR の答え
 * （`GET /pulls/{n}`）にしか無いので、衝突が決め手になりうるときだけ読む。開いた PR で、変更を求めるレビューが無く、次のどれか:
 * - CI とレビューの合否が通った（読まなければ Approve 待ち）
 * - 頭の commit に、設定の名前の CI のチェックがそろっていない（土台と衝突した PR では GitHub Actions が CI を起動しないので、
 *   読まなければレビュー待ちのまま止まる）。ほかのチェックが流れていても・落ちていても、門を待っていても読む
 * - 落ちたのが題と本文のチェックだけで、レビューは落ちていない（衝突した PR では、本文を直しても検査が流れ直さず、古い失敗が
 *   残るので、読まなければ衝突に気付けない）
 * ほかのチェックが落ちたと分かっているときと、CI が流れている途中のときは読まない（読む回数を増やさない。CI が流れていれば、
 * その頭では衝突していなかった）。列のテストで落ちた（queueFailed）PR も、チェックが通っていれば読む（遅れているかを読むか決めるため。
 * director/core/requeue.ts）
 */
export function needsConflictRead(pull: ObservedPull | null): pull is ObservedPull {
  if (pull?.state !== "open" || pull.changesRequestedAt !== null) return false;
  if (pull.ci.state === "success") return pull.review.state === "success";
  const undecided = pull.ci.state === "none" || pull.ciMissing === true || pull.bodyOnly === true;
  return undecided && ["none", "pending", "success"].includes(pull.review.state);
}

/** `GET /repos/{owner}/{repo}/issues/{PR の番号}/events` の答え（いくつかのページをつないだものでもよい）から読む */
export function readReopenedAt(json: unknown): number | null {
  const times = v
    .parse(rows(issueEventShape), json)
    .flatMap((r) => (r?.event === "reopened" && r.created_at !== null ? [r.created_at] : []));
  return times.length === 0 ? null : Math.max(...times);
}

/**
 * 開き直した時刻は、Approve 待ちで止まっているか（マージの列に戻っていないか）を見分けるのにだけ使うので、開いた PR が通った
 * （plan.ts の passed と同じ条件）ときだけ読む。列を使わないリポジトリでは、開き直しても止まらないので読まない
 */
export function needsReopenRead(
  pull: ObservedPull | null,
  naming: Naming = DEFAULT_NAMING,
): pull is ObservedPull {
  if (naming.mergeQueue === null || pull?.state !== "open") return false;
  return checksPassed(pull) && !pull.conflict && !pull.queueFailed;
}

/**
 * 向き先のブランチ（土台）より遅れているかを読むか。列から外れた・門のチェックが付かない AI が作った PR を、土台の取り込みで動かすか決めるのにだけ使う
 * （director/core/requeue.ts）ので、開いた PR が列から外れた（draft でないときだけ）・門のチェックが欠け、チェックが通り、
 * 衝突していない（計算中でもない）ときだけ読む。
 * `GET /pulls/{n}` の `mergeable_state` は、土台に追いつくことを求める保護の規則が無いリポジトリでは、遅れていても `clean` を
 * 返す（本物の PR #464 で確かめた）ので、比べる答え（`GET /compare/{土台}...{頭}`）の behind_by で読む
 */
export function needsBehindRead(pull: ObservedPull | null): pull is ObservedPull {
  return pull !== null && stuckOpen(pull) && movable(pull);
}

const stuckOpen = (pull: ObservedPull): boolean =>
  pull.state === "open" && (leftQueue(pull) || gatesMissing(pull));

/** 列から外れた扱いは、Ready の後だけ */
const leftQueue = (pull: ObservedPull): boolean => pull.queueLeft && !pull.draft;

/** そのリポジトリで付くはずの門のチェックが、頭の commit に欠けている */
export const gatesMissing = (pull: ObservedPull): boolean => (pull.gateMissing?.length ?? 0) > 0;

const movable = (pull: ObservedPull): boolean => checksPassed(pull) && unconflicted(pull);

const checksPassed = (pull: ObservedPull): boolean =>
  pull.ci.state === "success" &&
  pull.review.state === "success" &&
  pull.changesRequestedAt === null;

const unconflicted = (pull: ObservedPull): boolean => !pull.conflict && !pull.conflictPending;

/** `GET /repos/{owner}/{repo}/compare/{base}...{head}` の答えから読む。形が合わなければ遅れていないものとする */
function readBehind(json: unknown): boolean {
  return (read(compareShape, json)?.behind_by ?? 0) > 0;
}

/** 1 回の見直しで読んだ答え（読まなかったものは undefined） */
export type Reads = {
  issue: unknown;
  pulls: unknown;
  checks?: unknown;
  /** checks から除いた、この App の merge-approval が待っているか（draft-check.ts の awaitsApprovalIn） */
  awaitsApproval?: boolean;
  reviews?: unknown;
  /** `GET /pulls/{n}` の答え（needsConflictRead のときだけ読む） */
  pull?: unknown;
  /** `GET /issues/{PR の番号}/events` の答え（needsReopenRead のときだけ読む） */
  events?: unknown;
  /** `GET /compare/{土台}...{頭}` の答え（needsBehindRead のときだけ読む） */
  compare?: unknown;
  /** このリポジトリの PR に最近付いた門のチェックの名前（オーケストレーターが覚えたもの。無ければ欠けを読まない） */
  knownGates?: readonly string[] | undefined;
  /** author_association では数えなかった書き手のうち、書き込みの権限があると分かった人（小文字） */
  writers?: ReadonlySet<string>;
  /** Issue を書いた人（authorToAsk）の書き込みの権限。聞かなかった・聞けなければ無いか null */
  authorWriter?: boolean | null;
  /** `GET /pulls?state=open` の答え（linked-read.ts の needsLinkedRead のときだけ読む） */
  linked?: unknown;
};

/** 開いた PR の一覧を読まなかった見直しでは、人の PR は無いとする */
function linkedOf(linked: unknown, issue: number): number | null {
  return linked === undefined ? null : pickLinkedPull(linked, issue);
}

function checksOf(
  reads: Reads,
  naming: Naming,
  draft: boolean,
): Omit<ReturnType<typeof readChecks>, "unfinished"> & Pick<ObservedPull, "awaitsApproval"> {
  if (reads.checks !== undefined) {
    const { unfinished: _, ...checks } = readChecks(reads.checks, naming, reads.knownGates, draft);
    return stillAwaits(reads) ? { ...checks, awaitsApproval: true } : checks;
  }
  const none: Check = { state: "none", completedAt: null };
  return {
    ci: none,
    review: none,
    checksMovedAt: null,
    queueFailed: false,
    queueLeft: false,
    gateSeen: [],
    gateMissing: [],
    ciMissing: false,
    bodyOnly: false,
  };
}

/**
 * 読まなかった答えの値は none・null・false にする。閉じた・マージされた PR のチェックとレビューは読まない（決めるのに使わない）
 */
export function observe(reads: Reads, naming: Naming = DEFAULT_NAMING): Observed | null {
  const base = readIssue(reads.issue);
  if (base === null) return null;
  const issue = {
    ...base,
    authorTrust: authorTrustOf(reads.issue, reads.authorWriter),
    linkedPull: linkedOf(reads.linked, base.issue),
    body: bodyOf(reads.issue),
  };
  const row = pickPull(reads.pulls, issue.issue, naming);
  if (row === null) return { ...issue, pull: null };
  const checks = checksOf(reads, naming, row.draft);
  const changesRequestedAt =
    reads.reviews === undefined
      ? null
      : readChangesRequested(reads.reviews, row.headSha, reads.writers, naming);
  const mergeable =
    reads.pull === undefined || row.state !== "open"
      ? "clean"
      : readMergeable(reads.pull, row.headSha);
  const conflict = mergeable === "conflict";
  const conflictPending = mergeable === "unknown";
  const reopenedAt =
    reads.events === undefined || row.state !== "open" ? null : readReopenedAt(reads.events);
  const behind = reads.compare !== undefined && row.state === "open" && readBehind(reads.compare);
  return {
    ...issue,
    pull: { ...row, ...checks, changesRequestedAt, conflict, conflictPending, reopenedAt, behind },
  };
}

export function needsPullDetail(row: PullRow | null): row is PullRow {
  return row !== null && row.state === "open";
}

/**
 * PR を `head=` で絞って読むブランチの名前。`{login}` を含む形は、渡された人（回の持ち主・担当者）ごとに作る。known は、オーケストレーターが
 * もう知っているその Issue の PR のブランチ（作り直しの `-r<n>` など、形から作れないもの）
 */
export function candidateRefs(
  issue: number,
  naming: Naming = DEFAULT_NAMING,
  logins: readonly string[] = [],
  known: readonly string[] = [],
): string[] {
  const refs = naming.branches.flatMap((pattern) => {
    const named = pattern.replace("{issue}", String(issue));
    return pattern.includes("{login}") ? logins.map((l) => named.replace("{login}", l)) : [named];
  });
  return [...new Set([...refs, ...known])].filter(
    (ref) => matchBranch(ref, naming)?.issue === issue,
  );
}
