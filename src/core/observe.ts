/**
 * GitHub の今の姿（Issue #133 の試作）。Issue 1 つを見直すときに読むものと、REST の答えからの読み。
 * 出来事は使わない（出来事は「この Issue を見直せ」という合図だけにする）。GitHub も Cloudflare も読まない（答えの JSON を受ける）。
 * 本文・題・コメントの文は読まない。
 */
import { isOwnPull } from "./github.ts";
import {
  DEFAULT_NAMING,
  isCiCheck,
  isQueueCheck,
  isQueueFailedTitle,
  matchBranch,
  type Naming,
} from "./naming.ts";
import {
  PULLFROG_CHECK_NAME,
  PULLFROG_APP_SLUG,
  PULLFROG_REVIEWER,
  REVIEW_WRITERS,
} from "./rules.ts";

/**
 * チェックの今の結果（頭の commit の、CI のまとめか Pullfrog の合否）。
 * success: 通った・failure: 落ちた（failure・timed_out）・pending: まだ（流れている・待っている）・
 * cancelled: 取り消し・action_required: 人の承認待ち・none: チェックが無い
 */
export type CheckState =
  | "success"
  | "failure"
  | "pending"
  | "cancelled"
  | "action_required"
  | "none";

/** チェックの結果と、いちばん新しく終わった時刻（終わったものが無ければ null） */
export type Check = { state: CheckState; completedAt: number | null };

/** Issue のステータスの分類（GitHub の Issue の `status.category`） */
export type StatusCategory = "backlog" | "planned" | "started" | "completed" | "not_planned";

/** Issue のステータス（名前は表示のため。比べるのは分類） */
export type IssueStatus = { name: string; category: StatusCategory };

/** 組織で決めるフィールドの値（`issue_field_values`。名前 → 値。個人のリポジトリでは空） */
export type FieldValues = Readonly<Record<string, string | number | null>>;

/**
 * その Issue のブランチの PR の今の姿。
 * changesRequestedAt: 頭の commit に対する、書き込みの権限のある人（と Pullfrog）の「変更を求める」レビューの、いちばん新しい時刻
 * （無ければ null。後の Approve で消えたものも数えない）。
 * closedAt: 閉じた・マージされた時刻（開いていれば null）。
 * conflict: 土台と衝突している（PR の `mergeable` が false か `mergeable_state` が dirty。Issue #237）。GitHub が計算中
 * （`mergeable` が null・`mergeable_state` が unknown）・読まなかったときは false（衝突していないものとして扱い、次の見直しで読み直す）。
 * reopenedAt: PR を最後に開き直した時刻（PR の出来事の `reopened` のいちばん新しい `created_at`。無ければ・読まなかったときは null。
 * Issue #225。needsReopenRead のときだけ読む）
 * conflictPending: 衝突を読んだが、GitHub が計算中だった（`mergeable` が null・`mergeable_state` が unknown。土台が進んだ直後に
 * 多い）。指揮は少し後に読み直し（plan-ledger.ts の conflictRecheck）、前の見直しで同じ頭に衝突を読んでいれば、衝突のままとする
 * （carryConflict。Issue #270）。
 * queueFailed: マージの列のチェック（naming.ts の queueCheck）が、頭の commit で「列のテストで落ちて外れた」を示している
 * （題が queueFailedTitles のどれかで始まる。Issue #270）。列のチェックが無い・待っている・ほかの理由で外れたときは false
 */
export type ObservedPull = {
  number: number;
  state: "open" | "closed" | "merged";
  draft: boolean;
  headSha: string;
  closedAt: number | null;
  ci: Check;
  review: Check;
  changesRequestedAt: number | null;
  conflict: boolean;
  reopenedAt: number | null;
  conflictPending: boolean;
  queueFailed: boolean;
};

/**
 * Issue の今の姿。labels は付いているラベルの名前そのまま（旧ラベルは、読むときに新しいラベルとして読む。labels.ts の labelFlags）。
 * pull は Issue のブランチの PR のうち、いちばん新しい（番号の大きい）開いた PR。開いた PR が無ければ、いちばん新しい PR（無ければ null）
 */
export type Observed = {
  issue: number;
  open: boolean;
  closedAt: number | null;
  labels: readonly string[];
  assignees: readonly string[];
  status: IssueStatus | null;
  fields: FieldValues;
  pull: ObservedPull | null;
};

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : null;
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const pos = (v: unknown): number | null =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null;
const time = (v: unknown): number | null => {
  if (typeof v !== "string") return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
};
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

const CATEGORIES: readonly StatusCategory[] = [
  "backlog",
  "planned",
  "started",
  "completed",
  "not_planned",
];

/** Issue の答えの `status` を読む（形が合わなければ null） */
export function readStatus(v: unknown): IssueStatus | null {
  const s = obj(v);
  const name = str(s?.["name"]);
  const category = str(s?.["category"]);
  if (name === null || category === null) return null;
  return CATEGORIES.includes(category as StatusCategory)
    ? { name, category: category as StatusCategory }
    : null;
}

/**
 * `issue_field_values` を読む。形は組織ごとに確かめていない（このリポジトリには無い）ので、
 * 名前（`field.name` か `name`）と値（`value`・`single_select_option.name`・`text`・`number`・`date` のどれか）を広く読む
 */
export function readFields(v: unknown): FieldValues {
  const out: Record<string, string | number | null> = {};
  for (const row of list(v)) {
    const r = obj(row);
    const name = str(obj(r?.["field"])?.["name"]) ?? str(r?.["name"]);
    if (r === null || name === null) continue;
    const option = str(obj(r["single_select_option"])?.["name"]);
    const raw = option ?? r["value"] ?? r["text"] ?? r["number"] ?? r["date"] ?? null;
    out[name] = typeof raw === "string" || typeof raw === "number" ? raw : null;
  }
  return out;
}

/**
 * `GET /repos/{owner}/{repo}/issues/{n}` の答え（一覧の 1 行でもよい）を、Issue の今の姿（PR を除く）に直す。
 * PR の行・形の合わない答えは null
 */
export function readIssue(json: unknown): Omit<Observed, "pull"> | null {
  const r = obj(json);
  const issue = pos(r?.["number"]);
  if (r === null || issue === null || r["pull_request"] !== undefined) return null;
  const labels = list(r["labels"]).flatMap((l) => {
    const name = str(obj(l)?.["name"]) ?? str(l);
    return name === null ? [] : [name];
  });
  const assignees = list(r["assignees"]).flatMap((a) => {
    const login = str(obj(a)?.["login"]);
    return login === null ? [] : [login];
  });
  return {
    issue,
    open: r["state"] === "open",
    closedAt: time(r["closed_at"]),
    labels: [...new Set(labels)],
    assignees,
    status: readStatus(r["status"]),
    fields: readFields(r["issue_field_values"]),
  };
}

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
>;

/**
 * `GET /repos/{owner}/{repo}/pulls?state=all` の答えから、Issue のブランチ（設定の形。naming.ts）の PR を選ぶ。
 * fork から出た PR は数えない。いちばん新しい開いた PR、無ければいちばん新しい PR（無ければ null）
 */
export function pickPull(
  json: unknown,
  issue: number,
  naming: Naming = DEFAULT_NAMING,
): PullRow | null {
  const rows = list(json).flatMap((row): PullRow[] => {
    const r = obj(row);
    const number = pos(r?.["number"]);
    const head = obj(r?.["head"]);
    const sha = str(head?.["sha"]);
    if (r === null || number === null || sha === null || !isOwnPull(r)) return [];
    if (matchBranch(head?.["ref"], naming)?.issue !== issue) return [];
    const mergedAt = time(r["merged_at"]);
    const state = r["state"] === "open" ? "open" : mergedAt !== null ? "merged" : "closed";
    return [
      {
        number,
        state,
        draft: r["draft"] === true,
        headSha: sha,
        closedAt: state === "open" ? null : (time(r["closed_at"]) ?? mergedAt),
      },
    ];
  });
  const newest = (a: PullRow, b: PullRow) => b.number - a.number;
  return (
    rows.filter((p) => p.state === "open").toSorted(newest)[0] ?? rows.toSorted(newest)[0] ?? null
  );
}

const FAILED = new Set(["failure", "timed_out"]);

/** チェックの 1 つを結果に直す */
function stateOf(run: Json): CheckState {
  if (run["status"] !== "completed") return "pending";
  const c = str(run["conclusion"]);
  if (c === "success") return "success";
  if (c !== null && FAILED.has(c)) return "failure";
  if (c === "cancelled") return "cancelled";
  if (c === "action_required") return "action_required";
  // neutral・skipped・stale は、通ったとも落ちたとも読まない（まだ）
  return "pending";
}

/** 結果のまとめ（強い順: 落ちた・取り消し・承認待ち・まだ・通った） */
const ORDER: readonly CheckState[] = [
  "failure",
  "cancelled",
  "action_required",
  "pending",
  "success",
];

function combine(runs: Json[]): Check {
  if (runs.length === 0) return { state: "none", completedAt: null };
  const states = runs.map(stateOf);
  const state = ORDER.find((s) => states.includes(s)) ?? "pending";
  const done = runs.flatMap((r) => {
    const t = time(r["completed_at"]);
    return t === null ? [] : [t];
  });
  return { state, completedAt: done.length === 0 ? null : Math.max(...done) };
}

const isReviewCheck = (name: unknown, appSlug: string | null): boolean =>
  name === PULLFROG_CHECK_NAME && appSlug === PULLFROG_APP_SLUG;

/**
 * 終わったチェックの出来事が、見直しの答えを変えうるか（Issue #155）。readChecks が読むチェック（CI のまとめの名前と、
 * Pullfrog の App が付けた合否）だけが変えうる。ほかのチェック（Pullfrog の実行そのもの・ほかの App のチェック）は、
 * 届いても見直さない（GitHub を読まない）。
 * マージの列のチェック（Issue #270）は、題が「列のテストで落ちて外れた」を示すときだけ見直す（列が動くたびに題が変わるので、
 * 待っている間の出来事では読まない）。題の無い事実（題を残す前の受け箱の行）は、見直す
 */
export function readsCheck(
  check: { name: string; appSlug: string | null; title?: string | null },
  naming: Naming = DEFAULT_NAMING,
): boolean {
  if (isQueueCheck(check.name, naming)) {
    return check.title === undefined || isQueueFailedTitle(check.title, naming);
  }
  return isCiCheck(check.name, naming) || isReviewCheck(check.name, check.appSlug);
}

/**
 * `GET /repos/{owner}/{repo}/commits/{sha}/check-runs` の答えから、CI のまとめ（設定の名前のチェック）と Pullfrog の合否
 * （名前が pullfrog-approval で、Pullfrog の App が付けたもの）を読む。同じ名前のチェックが何度も流れたら、いちばん新しく
 * 始まったものだけを読む（流し直しで前の結果を上書きする）。
 * 同じ答えから、マージの列のチェック（設定の名前。Issue #270）の題も読む（読む回数は増やさない）。いちばん新しく始まった列の
 * チェックの `output.title` が、落ちたと読む題で始まれば queueFailed。列のチェックが無ければ false
 */
export function readChecks(
  json: unknown,
  naming: Naming = DEFAULT_NAMING,
): { ci: Check; review: Check; queueFailed: boolean } {
  const runs = list(obj(json)?.["check_runs"]).flatMap((r) => {
    const o = obj(r);
    return o === null ? [] : [o];
  });
  const latest = (rows: Json[]): Json[] => {
    const byName = new Map<string, Json>();
    for (const r of rows) {
      const name = str(r["name"]) ?? "";
      const prev = byName.get(name);
      const t = time(r["started_at"]) ?? 0;
      if (!prev || (time(prev["started_at"]) ?? 0) <= t) byName.set(name, r);
    }
    return [...byName.values()];
  };
  const ci = latest(runs.filter((r) => isCiCheck(r["name"], naming)));
  const review = latest(runs.filter((r) => isReviewCheck(r["name"], str(obj(r["app"])?.["slug"]))));
  const queue = latest(runs.filter((r) => isQueueCheck(r["name"], naming)))[0];
  const queueFailed =
    queue !== undefined && isQueueFailedTitle(obj(queue["output"])?.["title"], naming);
  return { ci: combine(ci), review: combine(review), queueFailed };
}

/**
 * `GET /repos/{owner}/{repo}/pulls/{n}/reviews` の答えから、頭の commit に対する「変更を求める」レビューの時刻を読む。
 * 数えるのは、書き込みの権限のある人（author_association が REVIEW_WRITERS。ほかの人は writers で渡す。Issue #118）と Pullfrog。
 * 同じ人が後で同じ commit に Approve したら、その人の「変更を求める」は数えない。無ければ null
 */
export function readChangesRequested(
  json: unknown,
  headSha: string,
  writers: ReadonlySet<string> = new Set(),
): number | null {
  const last = new Map<string, { state: string; at: number }>();
  for (const row of list(json)) {
    const r = obj(row);
    const login = str(obj(r?.["user"])?.["login"]);
    const state = str(r?.["state"]);
    const at = time(r?.["submitted_at"]);
    if (r === null || login === null || state === null || at === null) continue;
    if (r["commit_id"] !== headSha) continue;
    const writer =
      login === PULLFROG_REVIEWER ||
      REVIEW_WRITERS.includes(String(r["author_association"])) ||
      writers.has(login.toLowerCase());
    if (!writer || (state !== "CHANGES_REQUESTED" && state !== "APPROVED")) continue;
    const prev = last.get(login);
    if (!prev || prev.at <= at) last.set(login, { state, at });
  }
  const times = [...last.values()].filter((v) => v.state === "CHANGES_REQUESTED").map((v) => v.at);
  return times.length === 0 ? null : Math.max(...times);
}

/**
 * `GET /repos/{owner}/{repo}/pulls/{n}/reviews` の答えから、書き込みの権限を聞く人（小文字のログイン名。重ねない）を集める（Issue #216）。
 * 頭の commit に対する「変更を求める」・Approve のうち、author_association が REVIEW_WRITERS でなく、Pullfrog でもない人。
 * 聞いて権限があると分かった人を Reads.writers で渡すと、readChangesRequested が数える
 */
export function reviewersToAsk(json: unknown, headSha: string): string[] {
  const logins = new Set<string>();
  for (const row of list(json)) {
    const r = obj(row);
    const login = str(obj(r?.["user"])?.["login"]);
    const state = str(r?.["state"]);
    if (r === null || login === null || login === "" || r["commit_id"] !== headSha) continue;
    if (state !== "CHANGES_REQUESTED" && state !== "APPROVED") continue;
    if (login === PULLFROG_REVIEWER || REVIEW_WRITERS.includes(String(r["author_association"])))
      continue;
    logins.add(login.toLowerCase());
  }
  return [...logins];
}

/**
 * `GET /repos/{owner}/{repo}/pulls/{n}` の答えから、土台と衝突しているかを読む（Issue #237）。`mergeable` が false か
 * `mergeable_state` が dirty なら衝突。GitHub が計算中（`mergeable` が null・`mergeable_state` が unknown）・答えの頭の commit が
 * 一覧で読んだ頭と違う（読む間に送られた）・形が合わないときは、衝突していないものとする（次の見直しで読み直す）
 */
export function readConflict(json: unknown, headSha: string): boolean {
  return readMergeable(json, headSha) === "conflict";
}

/**
 * 土台との衝突の読み（Issue #270）。conflict: 衝突している・clean: 衝突していない（頭の commit が一覧と違う・形が合わないときも。
 * 頭が変われば PR の出来事が届く）・unknown: GitHub が計算中（`mergeable_state` が unknown、または `mergeable` が null で dirty でない）
 */
export function readMergeable(json: unknown, headSha: string): "conflict" | "clean" | "unknown" {
  const r = obj(json);
  if (r === null || str(obj(r["head"])?.["sha"]) !== headSha) return "clean";
  const state = str(r["mergeable_state"]);
  if (state === "unknown") return "unknown";
  if (state === "dirty" || r["mergeable"] === false) return "conflict";
  return r["mergeable"] === null || r["mergeable"] === undefined ? "unknown" : "clean";
}

/**
 * GitHub が計算中で衝突を読めなかった見直しで、前の見直しが同じ頭の commit に衝突を読んでいれば（knownConflictSha）、衝突のままと
 * する（Issue #270）。直しの待ちにいた PR を、計算中だけを理由にレビュー待ち・Approve 待ちへ戻さない。ほかは変えない
 */
export function carryConflict(observed: Observed, knownConflictSha: string | null): Observed {
  const pull = observed.pull;
  if (pull === null || pull.state !== "open" || !pull.conflictPending) return observed;
  if (knownConflictSha === null || knownConflictSha !== pull.headSha) return observed;
  return { ...observed, pull: { ...pull, conflict: true } };
}

/**
 * 土台と衝突しているかを読むか（Issue #237）。PR の一覧の答え（`pull-request-simple`）には `mergeable` が無く、1 つの PR の答え
 * （`GET /pulls/{n}`）にしか無いので、衝突が決め手になりうるときだけ読む。開いた PR で、変更を求めるレビューが無く、次のどちらか:
 * - CI と Pullfrog の合否が通った（読まなければ Approve 待ち）
 * - 頭の commit に CI のチェックが 1 つも無い（土台と衝突した PR では GitHub Actions が CI を起動しないので、読まなければ
 *   レビュー待ちのまま止まる）。Pullfrog の合否は、通った・まだ・無いのどれでもよい
 * 失敗が分かっている（CI か Pullfrog が落ちた・取り消し・承認待ち・変更を求めるレビュー）ときと、CI が流れている途中
 * （まだ）のときは読まない（読む回数を増やさない。CI が流れていれば、その頭では衝突していなかった）。
 * マージの列のテストで落ちて外れた（queueFailed。Issue #270）ときも、直しが要ると分かっているので読まない
 */
export function needsConflictRead(pull: ObservedPull | null): pull is ObservedPull {
  if (pull === null || pull.state !== "open" || pull.changesRequestedAt !== null) return false;
  if (pull.queueFailed) return false;
  if (pull.ci.state === "success") return pull.review.state === "success";
  return pull.ci.state === "none" && ["none", "pending", "success"].includes(pull.review.state);
}

/**
 * `GET /repos/{owner}/{repo}/issues/{PR の番号}/events` の答え（1 ページか、いくつかのページをつないだもの）から、
 * PR を最後に開き直した時刻（`event` が `reopened` の行のいちばん新しい `created_at`）を読む（Issue #225）。
 * 形の合わない行は読み飛ばす。`reopened` が無ければ null
 */
export function readReopenedAt(json: unknown): number | null {
  const times = list(json).flatMap((row) => {
    const r = obj(row);
    const at = time(r?.["created_at"]);
    return r?.["event"] === "reopened" && at !== null ? [at] : [];
  });
  return times.length === 0 ? null : Math.max(...times);
}

/**
 * PR を開き直した時刻を読むか（Issue #225）。開き直した時刻は、Approve 待ちで止まっているか（Mergify の列に戻っていないか）を
 * 見分けるのにだけ使うので、開いた PR が通った（plan.ts の passed と同じ: CI と Pullfrog の合否が success・変更を求めるレビューが
 * 無い・土台と衝突していない・マージの列のテストで落ちていない）ときだけ読む。ほかのときは読まない（読む回数を増やさない）
 */
export function needsReopenRead(pull: ObservedPull | null): pull is ObservedPull {
  return (
    pull !== null &&
    pull.state === "open" &&
    pull.ci.state === "success" &&
    pull.review.state === "success" &&
    pull.changesRequestedAt === null &&
    !pull.conflict &&
    !pull.queueFailed
  );
}

/** 1 回の見直しで読んだ答え（読まなかったものは undefined） */
export type Reads = {
  issue: unknown;
  pulls: unknown;
  checks?: unknown;
  reviews?: unknown;
  /** 開いた PR 1 つの答え（`GET /pulls/{n}`。土台と衝突しているかを読む。needsConflictRead のときだけ。Issue #237） */
  pull?: unknown;
  /** 開いた PR の出来事（`GET /issues/{PR の番号}/events`。開き直した時刻を読む。needsReopenRead のときだけ。Issue #225） */
  events?: unknown;
  /** author_association では数えなかった書き手のうち、書き込みの権限があると分かった人（小文字） */
  writers?: ReadonlySet<string>;
};

/**
 * 読んだ答えを、Issue の今の姿にまとめる（observe）。Issue が読めなければ null。
 * 開いた PR の頭の commit のチェックとレビューは、読んだときだけ入れる（読まなければ none・null）。
 * 土台との衝突は、PR 1 つの答えを読んだときだけ入れる（読まなければ false）。列のチェックの落ちは、チェックの答えから読む（読まなければ false）。
 * 開き直した時刻は、PR の出来事を読んだときだけ入れる（読まなければ null）。
 * 閉じた・マージされた PR のチェックとレビューは読まない（決めるのに使わない）
 */
export function observe(reads: Reads, naming: Naming = DEFAULT_NAMING): Observed | null {
  const issue = readIssue(reads.issue);
  if (issue === null) return null;
  const row = pickPull(reads.pulls, issue.issue, naming);
  if (row === null) return { ...issue, pull: null };
  const none: Check = { state: "none", completedAt: null };
  const checks =
    reads.checks === undefined
      ? { ci: none, review: none, queueFailed: false }
      : readChecks(reads.checks, naming);
  const changesRequestedAt =
    reads.reviews === undefined
      ? null
      : readChangesRequested(reads.reviews, row.headSha, reads.writers);
  const mergeable =
    reads.pull === undefined || row.state !== "open"
      ? "clean"
      : readMergeable(reads.pull, row.headSha);
  const conflict = mergeable === "conflict";
  const conflictPending = mergeable === "unknown";
  const reopenedAt =
    reads.events === undefined || row.state !== "open" ? null : readReopenedAt(reads.events);
  return {
    ...issue,
    pull: { ...row, ...checks, changesRequestedAt, conflict, conflictPending, reopenedAt },
  };
}

/** 開いた PR のチェックとレビューを読むか（閉じた・マージされた PR では読まない） */
export function needsPullDetail(row: PullRow | null): row is PullRow {
  return row !== null && row.state === "open";
}

/**
 * PR を `head=` で絞って読むブランチの名前（Issue #133）。設定の形（naming.ts）に Issue の番号を入れたもの。`{login}` を含む形は、
 * 渡された人（回の持ち主・担当者）ごとに作る。known は、係がもう知っているその Issue の PR のブランチ（作り直しの `-r<n>` など、
 * 形から作れないもの）。重ねない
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
