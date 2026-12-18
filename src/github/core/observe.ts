import {
  MERGE_QUEUE_LEFT_TITLES,
  PULLFROG_CHECK_NAME,
  PULLFROG_APP_SLUG,
  PULLFROG_REVIEWER,
  REVIEW_WRITERS,
} from "../../flow/core/rules.ts";
import {
  DEFAULT_NAMING,
  isCiCheck,
  isQueueCheck,
  isQueueFailedTitle,
  matchBranch,
  type Naming,
} from "../../repository/core/naming.ts";
/**
 * GitHub の今の姿を、REST の答えの JSON から読む。出来事は使わない（出来事は「この Issue を見直せ」という合図だけにする）。
 * 本文・題・コメントの文は読まない。
 */
import { isOwnPull } from "./github.ts";

/** 頭の commit の、CI のまとめか Pullfrog の合否。failure は failure・timed_out。none はチェックが無い */
type CheckState = "success" | "failure" | "pending" | "cancelled" | "action_required" | "none";

/** completedAt は、いちばん新しく終わったチェックの時刻 */
export type Check = { state: CheckState; completedAt: number | null };

/** GitHub の Issue の `status.category` */
export type StatusCategory = "backlog" | "planned" | "started" | "completed" | "not_planned";

/** 名前は表示のため。比べるのは分類 */
export type IssueStatus = { name: string; category: StatusCategory };

/** `issue_field_values`（名前 → 値）。個人のリポジトリでは空 */
export type FieldValues = Readonly<Record<string, string | number | null>>;

/**
 * changesRequestedAt: 頭の commit に対する、書き込みの権限のある人（と Pullfrog）の「変更を求める」レビューの、いちばん新しい
 * 時刻（後の Approve で消えたものは数えない）。
 * conflict: `mergeable` が false か `mergeable_state` が dirty。GitHub が計算中・読まなかったときは false（次の見直しで読み直す）。
 * reopenedAt: needsReopenRead のときだけ読む（読まなければ null）。
 * conflictPending: 衝突を読んだが、GitHub が計算中だった（土台が進んだ直後に多い）。指揮は少し後に読み直し（plan-ledger.ts の
 * conflictRecheck）、前の見直しで同じ頭に衝突を読んでいれば、衝突のままとする（carryConflict）。
 * queueFailed: マージの列のチェックの題が queueFailedTitles のどれかで始まる。列のチェックが無い・待っている・ほかの理由で
 * 外れたときは false。
 * queueLeft: 列から外れた（queueFailed か、題が MERGE_QUEUE_LEFT_TITLES のどれかで始まる）。
 * behind: 土台より遅れている（needsBehindRead のときだけ読む。読まなければ false）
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
  queueLeft: boolean;
  behind: boolean;
};

/** pull: Issue のブランチの PR のうち、いちばん新しい開いた PR。開いた PR が無ければ、いちばん新しい PR */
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

const CATEGORIES: ReadonlySet<string> = new Set([
  "backlog",
  "planned",
  "started",
  "completed",
  "not_planned",
]);

function readStatus(v: unknown): IssueStatus | null {
  const s = obj(v);
  const name = str(s?.["name"]);
  const category = str(s?.["category"]);
  if (name === null || category === null) return null;
  return CATEGORIES.has(category as StatusCategory)
    ? { name, category: category as StatusCategory }
    : null;
}

/** 形は組織ごとに確かめていない（このリポジトリには無い）ので、名前と値の置き場を広く読む */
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

/** `GET /repos/{owner}/{repo}/issues/{n}` の答え（一覧の 1 行でもよい）を読む。PR の行は null */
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
  | "queueLeft"
  | "behind"
>;

/** `GET /repos/{owner}/{repo}/pulls?state=all` の答えから、Issue のブランチの PR を選ぶ。fork から出た PR は数えない */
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

/** 強い順（まとめは、含まれるいちばん強いもの） */
const ORDER: readonly CheckState[] = [
  "failure",
  "cancelled",
  "action_required",
  "pending",
  "success",
];

function combine(runs: Json[]): Check {
  if (runs.length === 0) return { state: "none", completedAt: null };
  const states = new Set(runs.map(stateOf));
  const state = ORDER.find((s) => states.has(s)) ?? "pending";
  const done = runs.flatMap((r) => {
    const t = time(r["completed_at"]);
    return t === null ? [] : [t];
  });
  return { state, completedAt: done.length === 0 ? null : Math.max(...done) };
}

const isReviewCheck = (name: unknown, appSlug: string | null): boolean =>
  name === PULLFROG_CHECK_NAME && appSlug === PULLFROG_APP_SLUG;

/**
 * 終わったチェックの出来事が、見直しの答えを変えうるか。readChecks が読むチェックだけが変えうるので、ほかは届いても見直さない
 * （GitHub を読まない）。マージの列のチェックは、題が「列のテストで落ちて外れた」を示すときだけ見直す（列が動くたびに題が変わる
 * ので、待っている間の出来事では読まない）。題の無い事実（題を残す前の受け箱の行）は、見直す
 */
export function readsCheck(
  check: { name: string; appSlug: string | null; title?: string | null },
  naming: Naming = DEFAULT_NAMING,
): boolean {
  if (isQueueCheck(check.name, naming)) {
    return check.title === undefined || isQueueLeftTitle(check.title, naming);
  }
  return isCiCheck(check.name, naming) || isReviewCheck(check.name, check.appSlug);
}

/**
 * `GET /repos/{owner}/{repo}/commits/{sha}/check-runs` の答えから読む。同じ名前のチェックが何度も流れたら、いちばん新しく
 * 始まったものだけを読む（流し直しで前の結果を上書きする）。マージの列のチェックの題も同じ答えから読む（読む回数は増やさない）
 */
export function readChecks(
  json: unknown,
  naming: Naming = DEFAULT_NAMING,
): { ci: Check; review: Check; queueFailed: boolean; queueLeft: boolean } {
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
  const title = queue === undefined ? null : obj(queue["output"])?.["title"];
  const queueFailed = isQueueFailedTitle(title, naming);
  const queueLeft = isQueueLeftTitle(title, naming);
  return { ci: combine(ci), review: combine(review), queueFailed, queueLeft };
}

function isQueueLeftTitle(title: unknown, naming: Naming): boolean {
  return (
    isQueueFailedTitle(title, naming) ||
    (typeof title === "string" && MERGE_QUEUE_LEFT_TITLES.some((t) => title.trim().startsWith(t)))
  );
}

/**
 * `GET /repos/{owner}/{repo}/pulls/{n}/reviews` の答えから読む。author_association が REVIEW_WRITERS でない書き手は、権限が
 * あると分かった人を writers で渡す。同じ人が後で同じ commit に Approve したら、その人の「変更を求める」は数えない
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
 * 書き込みの権限を聞く人（小文字のログイン名）を集める。聞いて権限があると分かった人を Reads.writers で渡すと、
 * readChangesRequested が数える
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

/** `GET /repos/{owner}/{repo}/pulls/{n}` の答えから読む。計算中も衝突していないものとする（次の見直しで読み直す） */
export function readConflict(json: unknown, headSha: string): boolean {
  return readMergeable(json, headSha) === "conflict";
}

/** 頭の commit が一覧と違う・形が合わないときも clean（頭が変われば PR の出来事が届く）。unknown は GitHub が計算中 */
export function readMergeable(json: unknown, headSha: string): "conflict" | "clean" | "unknown" {
  const r = obj(json);
  if (r === null || str(obj(r["head"])?.["sha"]) !== headSha) return "clean";
  const state = str(r["mergeable_state"]);
  if (state === "unknown") return "unknown";
  if (state === "dirty" || r["mergeable"] === false) return "conflict";
  return r["mergeable"] === null || r["mergeable"] === undefined ? "unknown" : "clean";
}

/**
 * GitHub が計算中で衝突を読めなかった見直しで、前の見直しが同じ頭の commit に衝突を読んでいれば、衝突のままとする。直しの待ちに
 * いた PR を、計算中だけを理由にレビュー待ち・Approve 待ちへ戻さない
 */
export function carryConflict(observed: Observed, knownConflictSha: string | null): Observed {
  const pull = observed.pull;
  if (pull === null || pull.state !== "open" || !pull.conflictPending) return observed;
  if (knownConflictSha === null || knownConflictSha !== pull.headSha) return observed;
  return { ...observed, pull: { ...pull, conflict: true } };
}

/**
 * 土台と衝突しているかを読むか。PR の一覧の答え（`pull-request-simple`）には `mergeable` が無く、1 つの PR の答え
 * （`GET /pulls/{n}`）にしか無いので、衝突が決め手になりうるときだけ読む。開いた PR で、変更を求めるレビューが無く、次のどちらか:
 * - CI と Pullfrog の合否が通った（読まなければ Approve 待ち）
 * - 頭の commit に CI のチェックが 1 つも無い（土台と衝突した PR では GitHub Actions が CI を起動しないので、読まなければ
 *   レビュー待ちのまま止まる）
 * チェックが落ちたと分かっているときと、CI が流れている途中のときは読まない（読む回数を増やさない。CI が流れていれば、その頭では
 * 衝突していなかった）。列のテストで落ちた（queueFailed）PR も、チェックが通っていれば読む（遅れているかを読むか決めるため。
 * director/core/requeue.ts）
 */
export function needsConflictRead(pull: ObservedPull | null): pull is ObservedPull {
  if (pull === null || pull.state !== "open" || pull.changesRequestedAt !== null) return false;
  if (pull.ci.state === "success") return pull.review.state === "success";
  return pull.ci.state === "none" && ["none", "pending", "success"].includes(pull.review.state);
}

/** `GET /repos/{owner}/{repo}/issues/{PR の番号}/events` の答え（いくつかのページをつないだものでもよい）から読む */
export function readReopenedAt(json: unknown): number | null {
  const times = list(json).flatMap((row) => {
    const r = obj(row);
    const at = time(r?.["created_at"]);
    return r?.["event"] === "reopened" && at !== null ? [at] : [];
  });
  return times.length === 0 ? null : Math.max(...times);
}

/**
 * 開き直した時刻は、Approve 待ちで止まっているか（Mergify の列に戻っていないか）を見分けるのにだけ使うので、開いた PR が通った
 * （plan.ts の passed と同じ条件）ときだけ読む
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

/**
 * 土台より遅れているかを読むか。列から外れた係の PR を、土台の取り込みで列に戻すか決めるのにだけ使う（director/core/requeue.ts）
 * ので、開いた draft でない PR が列から外れ、チェックが通り、衝突していない（計算中でもない）ときだけ読む。
 * `GET /pulls/{n}` の `mergeable_state` は、土台に追いつくことを求める保護の規則が無いリポジトリでは、遅れていても `clean` を
 * 返す（本物の PR #464 で確かめた）ので、比べる答え（`GET /compare/{土台}...{頭}`）の behind_by で読む
 */
export function needsBehindRead(pull: ObservedPull | null): pull is ObservedPull {
  return (
    pull !== null &&
    pull.state === "open" &&
    !pull.draft &&
    pull.queueLeft &&
    pull.ci.state === "success" &&
    pull.review.state === "success" &&
    pull.changesRequestedAt === null &&
    !pull.conflict &&
    !pull.conflictPending
  );
}

/** `GET /repos/{owner}/{repo}/compare/{base}...{head}` の答えから読む。形が合わなければ遅れていないものとする */
function readBehind(json: unknown): boolean {
  const n = obj(json)?.["behind_by"];
  return typeof n === "number" && n > 0;
}

/** 1 回の見直しで読んだ答え（読まなかったものは undefined） */
export type Reads = {
  issue: unknown;
  pulls: unknown;
  checks?: unknown;
  reviews?: unknown;
  /** `GET /pulls/{n}` の答え（needsConflictRead のときだけ読む） */
  pull?: unknown;
  /** `GET /issues/{PR の番号}/events` の答え（needsReopenRead のときだけ読む） */
  events?: unknown;
  /** `GET /compare/{土台}...{頭}` の答え（needsBehindRead のときだけ読む） */
  compare?: unknown;
  /** author_association では数えなかった書き手のうち、書き込みの権限があると分かった人（小文字） */
  writers?: ReadonlySet<string>;
};

/**
 * 読まなかった答えの値は none・null・false にする。閉じた・マージされた PR のチェックとレビューは読まない（決めるのに使わない）
 */
export function observe(reads: Reads, naming: Naming = DEFAULT_NAMING): Observed | null {
  const issue = readIssue(reads.issue);
  if (issue === null) return null;
  const row = pickPull(reads.pulls, issue.issue, naming);
  if (row === null) return { ...issue, pull: null };
  const none: Check = { state: "none", completedAt: null };
  const checks =
    reads.checks === undefined
      ? { ci: none, review: none, queueFailed: false, queueLeft: false }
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
 * PR を `head=` で絞って読むブランチの名前。`{login}` を含む形は、渡された人（回の持ち主・担当者）ごとに作る。known は、係が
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
