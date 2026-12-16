import {
  autoImplement,
  humanHeld,
  isHumanLabel,
  isSignalLabel,
  LABELS,
  labelFlags,
  normalizeLabel,
  startSignal,
} from "./labels.ts";
import { DEFAULT_NAMING, isCiCheck, matchBranch, type Naming } from "./naming.ts";
import {
  PULLFROG_APP_SLUG,
  PULLFROG_CHECK_NAME,
  PERMISSION_CACHE_MS,
  PULLFROG_REVIEWER,
  REVIEW_WRITERS,
  WRITE_ROLES,
} from "./rules.ts";
import type { LabelChange } from "./echo.ts";
import type { TurnEvent } from "./types.ts";

/**
 * GitHub の出来事から残す項目。本文・コメントの文・タイトルは持たない。
 * issue と pr は、出来事が指す Issue・PR の番号（どちらか、または両方が null）。
 * label は、ラベルを付けた・外した出来事のラベルの名前。checkName・checkConclusion は、チェックの名前と結論。
 * reviewState は、レビューの種類（approved・changes_requested・commented）。merged は、PR を閉じた出来事でマージされたか。
 */
export type GithubRecord = {
  event: string;
  action: string | null;
  issue: number | null;
  pr: number | null;
  label: string | null;
  checkName: string | null;
  checkConclusion: string | null;
  reviewState: string | null;
  merged: boolean | null;
  sender: string | null;
};

/** Issue の種類・リスク・難しさのラベル（接頭辞を外した値。同じ接頭辞が 2 つ以上あれば「,」でつなぐ。無ければ null） */
export type TaskLabels = {
  issue: number;
  type: string | null;
  risk: string | null;
  difficulty: string | null;
};

/** 番の出来事と、それが指す Issue の番号 */
export type IssueTurnEvent = { issue: number; event: TurnEvent };

/**
 * 数えずに捨てた出来事の理由（github_events.ignored。Issue #70）。
 * echo: 係の書き込みのこだまとして受け流した（指揮が決める。core/echo.ts）・
 * no-permission: 書き手に書き込みの権限が無いので数えなかった（変更を求めるレビュー）・
 * fork: fork から出た PR の出来事なので数えなかった・
 * wrong-app: 合否のチェックの名前でも、決めた App が付けたものでないので数えなかった
 */
export type IgnoredReason = "echo" | "no-permission" | "fork" | "wrong-app";

/**
 * author_association で数えなかった書き手について、GitHub に権限を聞いた結果（github_events.permission_check。Issue #118）。
 * write: 書き込みの権限があったので数えた（ignored は NULL）・
 * denied: 書き込みの権限が無かった（ignored は no-permission）・
 * unverified: 聞けなかった（上限・誤り・読むトークンが無い。数えず、ignored は no-permission）
 */
export type PermissionCheck = "write" | "denied" | "unverified";

/**
 * 番の出来事に直すときに、受け口が確かめて足す事実。
 * writer: 変更を求めるレビューの書き手に、書き込みの権限があると GitHub に聞いて確かめた（author_association に依らず数える）
 */
export type Verified = { writer?: boolean };

/** 失敗として読むチェックの結論（直す仕事を起動する） */
const FAILED_CONCLUSIONS = new Set(["failure", "timed_out"]);
/**
 * 止まったとして読むチェックの結論（人の番にする）。cancelled: 人か仕組みが取り消した・action_required: 人の承認を待つ。
 * どちらも、コードを直しても通らない（直す仕事を起動しても、同じ commit で流し直されない）ので、失敗とは分ける。
 * neutral・skipped は読まない（失敗ではない。通ってもいないので、Mergify は入れず、外の番の期限で起こし直してから人の番になる）
 */
const HALTED_CONCLUSIONS = new Set(["cancelled", "action_required"]);

type Json = Record<string, unknown>;

const obj = (v: unknown): Json | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : null;
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null;
const bool = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);
const at = (v: unknown, ...keys: string[]): unknown =>
  keys.reduce<unknown>((cur, key) => obj(cur)?.[key], v);

/**
 * PR が、このリポジトリのブランチから出たものか（fork から出た PR でない）。PR の頭と元のリポジトリを比べる。
 * - Webhook の pull_request・REST の pulls: head.repo.full_name と base.repo.full_name（大文字と小文字は区別しない）
 * - check_run の pull_requests（full_name が無い）: head.repo.id と base.repo.id
 * どちらも読めない（head.repo が null の、消えた fork を含む）なら false（数えない側に倒す）。
 */
export function isOwnPull(pull: unknown): boolean {
  const head = at(pull, "head", "repo");
  const base = at(pull, "base", "repo");
  const headName = str(at(head, "full_name"));
  const baseName = str(at(base, "full_name"));
  if (headName !== null && baseName !== null) {
    return headName.toLowerCase() === baseName.toLowerCase();
  }
  const headId = num(at(head, "id"));
  return headId !== null && headId === num(at(base, "id"));
}

/** チェック（check_run・check_suite）が付いた PR の番号（最初の 1 つ） */
function checkPr(check: Json | null): number | null {
  const prs = check?.["pull_requests"];
  return Array.isArray(prs) ? num(at(prs[0], "number")) : null;
}

/** 出来事が指す Issue・PR の番号。issue_comment は、PR へのコメントなら PR の番号にする */
function numbers(event: string, payload: Json): { issue: number | null; pr: number | null } {
  const pr = num(at(payload, "pull_request", "number"));
  if (pr !== null) return { issue: null, pr };
  const issue = num(at(payload, "issue", "number"));
  if (issue !== null) {
    const isPr = event === "issue_comment" && obj(at(payload, "issue", "pull_request")) !== null;
    return isPr ? { issue: null, pr: issue } : { issue, pr: null };
  }
  const check = obj(payload["check_run"]) ?? obj(payload["check_suite"]);
  return { issue: null, pr: checkPr(check) };
}

/**
 * GitHub の出来事（`X-GitHub-Event` の値と、本文の JSON）から、残す項目だけを取り出す。
 * 本文・コメントの文・タイトルは読まない。形が合わない値は null にする。
 */
export function githubRecord(event: string, payload: unknown): GithubRecord {
  const p = obj(payload) ?? {};
  const checkRun = obj(p["check_run"]);
  const checkSuite = obj(p["check_suite"]);
  return {
    event,
    action: str(p["action"]),
    ...numbers(event, p),
    label: str(at(p, "label", "name")),
    checkName: str(checkRun?.["name"]) ?? str(at(checkSuite, "app", "slug")),
    checkConclusion: str(checkRun?.["conclusion"]) ?? str(checkSuite?.["conclusion"]),
    reviewState: str(at(p, "review", "state")),
    merged:
      event === "pull_request" && p["action"] === "closed"
        ? bool(at(p, "pull_request", "merged"))
        : null,
    sender: str(at(p, "sender", "login")),
  };
}

function pick(names: string[], prefix: string): string | null {
  const values = names
    .filter((name) => name.startsWith(prefix))
    .map((name) => name.slice(prefix.length))
    .sort();
  return values.length > 0 ? values.join(",") : null;
}

/**
 * Issue の出来事（issues）なら、その時点の Issue の種類・リスク・難しさのラベルを写す。ほかの出来事は null。
 * PR の出来事は、PR に付いたラベルなので写さない。
 */
export function taskLabels(event: string, payload: unknown): TaskLabels | null {
  if (event !== "issues") return null;
  const issue = obj(at(payload, "issue"));
  const number = num(issue?.["number"]);
  if (number === null) return null;
  const raw = issue?.["labels"];
  const names = Array.isArray(raw)
    ? raw.map((label) => str(at(label, "name"))).filter((n): n is string => n !== null)
    : [];
  return {
    issue: number,
    type: pick(names, "type:"),
    risk: pick(names, "risk:"),
    difficulty: pick(names, "difficulty:"),
  };
}

/**
 * PR のブランチの名前から Issue の番号を引く（設定のブランチの形に合わなければ null。既定は `claude/issue-<番号>` で始まる形。
 * core/naming.ts の matchBranch）
 */
export function issueOfBranch(ref: unknown, naming: Naming = DEFAULT_NAMING): number | null {
  return matchBranch(ref, naming)?.issue ?? null;
}

/** Issue に付いているラベルの名前（Issue の出来事の本文の issue.labels） */
function issueLabelNames(p: Json): string[] {
  const raw = at(p, "issue", "labels");
  return Array.isArray(raw)
    ? raw.map((label) => str(at(label, "name"))).filter((n): n is string => n !== null)
    : [];
}

/**
 * Issue の出来事を番の出来事に直す。ラベルは、旧ラベルを新しいラベルとして読む（core/labels.ts）。
 * issue.labels は、ラベルを付けた・外した後のラベルの一覧（GitHub の出来事の本文）。
 */
function fromIssues(p: Json, time: number): IssueTurnEvent | null {
  const issue = num(at(p, "issue", "number"));
  if (issue === null) return null;
  const action = p["action"];
  const raw = str(at(p, "label", "name"));
  // 送り手（sender）では捨てない。人も係も同じアカウントで動くので、係の書き込みのこだまは、指揮が中身で見分ける（core/echo.ts）
  if (action === "closed") return { issue, event: { type: "closed", at: time } };
  const flags = labelFlags(issueLabelNames(p));
  if (action === "reopened") {
    // 閉じた Issue を開き直した（Issue #126 の R6）。人の番のラベルが残っていれば、合図も refine も無いとして人待ちに戻す
    const held = humanHeld(flags);
    return {
      issue,
      event: {
        type: "reopened",
        go: !held && startSignal(flags),
        refine: !held && flags.refine,
        at: time,
      },
    };
  }
  const label = raw === null ? null : normalizeLabel(raw);
  // refine を付けた（付けて開いた）: 整えの待ちへ。人の番のラベルが残っていれば、待ちに入れない
  if ((action === "opened" && flags.refine) || (action === "labeled" && label === LABELS.refine)) {
    return humanHeld(flags) ? null : { issue, event: { type: "refine", at: time } };
  }
  if (action === "unlabeled" && label === LABELS.refine) {
    // 旧ラベルと新しいラベルの両方が付いていて、片方だけを外したときは、まだ付いている
    return flags.refine ? null : { issue, event: { type: "unrefine", at: time } };
  }
  if (action === "labeled" && label === LABELS.answer) {
    return { issue, event: { type: "blocked", at: time } };
  }
  if (action === "labeled" && label === LABELS.help) {
    return { issue, event: { type: "hold", at: time } };
  }
  if (action === "unlabeled" && raw !== null && isHumanLabel(raw)) {
    // 人の番のラベルが、もう残っていない: 人の番の出口。refine が付いていれば整えから、ほかは前の仕事の待ちに戻す
    if (humanHeld(flags)) return null;
    if (flags.refine) return { issue, event: { type: "refine", at: time } };
    return {
      issue,
      event: { type: "resume", auto: autoImplement(flags), ready: flags.ready, at: time },
    };
  }
  if ((action === "labeled" || action === "unlabeled") && raw !== null && isSignalLabel(raw)) {
    // 着手の合図（status:ready と implement:auto がそろい、implement:interactive と人の番のラベルが無い）を読み直す
    return { issue, event: { type: startSignal(flags) ? "ready" : "unready", at: time } };
  }
  return null;
}

/**
 * だれの操作か・どこから来たかの見分けのうち、外して読むもの（ignoredReason が「見分けが無ければ番の出来事になったか」を
 * 同じ判定で確かめるため。toTurnEvent は、どれも外さない）。
 * fork: fork から出た PR も読む・anyReviewer: 書き込みの権限の無い書き手のレビューも読む・anyApp: 合否のチェックの名前なら、どの App のものも読む
 */
type Loosen = { fork?: boolean; anyReviewer?: boolean; anyApp?: boolean; naming?: Naming };

/** PR から Issue を引く。このリポジトリのブランチから出た PR（isOwnPull）でなければ null（loose.fork のときは fork も読む） */
function pullIssue(pull: unknown, loose: Loosen): number | null {
  return loose.fork || isOwnPull(pull)
    ? issueOfBranch(at(pull, "head", "ref"), loose.naming ?? DEFAULT_NAMING)
    : null;
}

/** 出来事の PR から Issue を引く */
function ownPullIssue(p: Json, loose: Loosen = {}): number | null {
  return pullIssue(at(p, "pull_request"), loose);
}

function fromPullRequest(p: Json, time: number, loose: Loosen = {}): IssueTurnEvent | null {
  const issue = ownPullIssue(p, loose);
  if (issue === null) return null;
  const action = p["action"];
  if (action === "opened") return { issue, event: { type: "pr-opened", at: time } };
  if (action === "ready_for_review") return { issue, event: { type: "pr-ready", at: time } };
  // 閉じた PR を開き直した（Issue #126 の R5）
  if (action === "reopened") return { issue, event: { type: "pr-reopened", at: time } };
  if (action === "closed") {
    const merged = at(p, "pull_request", "merged") === true;
    return { issue, event: { type: merged ? "merged" : "pr-closed", at: time } };
  }
  return null;
}

/**
 * チェックが付いた PR のうち、このリポジトリのブランチから出て（isOwnPull）、ブランチの名前から Issue を引けた最初のもの
 * （PR の番号と、その時の PR の頭の commit も）
 */
function checkPull(
  run: Json | null,
  loose: Loosen = {},
): { issue: number; pr: number | null; headSha: string | null } | null {
  const prs = run?.["pull_requests"];
  if (!Array.isArray(prs)) return null;
  for (const pr of prs) {
    const issue = pullIssue(pr, loose);
    if (issue !== null) {
      return { issue, pr: num(at(pr, "number")), headSha: str(at(pr, "head", "sha")) };
    }
  }
  return null;
}

/** Pullfrog の合否のチェック（名前が PULLFROG_CHECK_NAME で、App の slug が PULLFROG_APP_SLUG）か */
export function isPullfrogApproval(run: unknown): boolean {
  return (
    str(at(run, "name")) === PULLFROG_CHECK_NAME &&
    str(at(run, "app", "slug")) === PULLFROG_APP_SLUG
  );
}

/**
 * 終わったチェックを番の出来事に直す。数えないチェック・結論なら null。
 * チェックの commit（head_sha）と、その時の PR の頭（pull_requests の head.sha）が両方あって違えば、古い commit の結果なので null。
 * 成功は、どの commit で通ったかが要るので、チェックの commit と PR の番号が無ければ null。
 */
function checkEvent(
  run: Json | null,
  pull: { pr: number | null; headSha: string | null },
  time: number,
  loose: Loosen = {},
): TurnEvent | null {
  const conclusion = str(run?.["conclusion"]) ?? "";
  const sha = str(run?.["head_sha"]);
  if (sha !== null && pull.headSha !== null && sha !== pull.headSha) return null;
  const failed = FAILED_CONCLUSIONS.has(conclusion);
  const head = sha !== null && pull.pr !== null ? { pr: pull.pr, sha } : null;
  const passed = conclusion === "success" && head !== null;
  const ci = isCiCheck(run?.["name"], loose.naming ?? DEFAULT_NAMING);
  const approval = loose.anyApp
    ? str(run?.["name"]) === PULLFROG_CHECK_NAME
    : isPullfrogApproval(run);
  if (!ci && !approval) return null;
  if (HALTED_CONCLUSIONS.has(conclusion)) return { type: "check-halted", at: time };
  if (ci) {
    if (failed) return { type: "ci-failed", at: time };
    return passed ? { type: "ci-passed", head, at: time } : null;
  }
  if (failed) return { type: "review-changes", at: time };
  return passed ? { type: "review-passed", humanCheck: false, head, at: time } : null;
}

function fromCheckRun(p: Json, time: number, loose: Loosen = {}): IssueTurnEvent | null {
  if (p["action"] !== "completed") return null;
  const run = obj(p["check_run"]);
  const pull = checkPull(run, loose);
  const event = pull === null ? null : checkEvent(run, pull, time, loose);
  return pull === null || event === null ? null : { issue: pull.issue, event };
}

/**
 * レビューの書き手を数えるか。書き込みの権限のある人（author_association が REVIEW_WRITERS）か、Pullfrog（PULLFROG_REVIEWER）だけ。
 * login は大文字と小文字を区別しないので、そろえて比べる
 */
function countedReviewer(review: unknown): boolean {
  const association = str(at(review, "author_association"));
  if (association !== null && REVIEW_WRITERS.includes(association)) return true;
  const login = str(at(review, "user", "login"));
  return login !== null && login.toLowerCase() === PULLFROG_REVIEWER;
}

/**
 * 変更を求めるレビューを番の出来事に直す。数えるのは、このリポジトリのブランチから出た PR で、書き手が countedReviewer で、
 * レビューの対象の commit（review.commit_id）がその時の PR の頭（pull_request.head.sha）と同じものだけ（どちらかが無ければ数えない）
 */
function fromReview(p: Json, time: number, loose: Loosen = {}): IssueTurnEvent | null {
  const issue = ownPullIssue(p, loose);
  if (issue === null || p["action"] !== "submitted") return null;
  const review = at(p, "review");
  if (at(review, "state") !== "changes_requested") return null;
  if (!loose.anyReviewer && !countedReviewer(review)) return null;
  const commit = str(at(review, "commit_id"));
  if (commit === null || commit !== str(at(p, "pull_request", "head", "sha"))) return null;
  return { issue, event: { type: "review-changes", at: time } };
}

/**
 * GitHub の出来事を、指揮が受ける番の出来事に直す。直せない出来事は null（「無し」）。time は出来事の時刻（UNIX 時刻のミリ秒。受け口は githubEventTime、読めなければ受けた時刻を渡す）。
 * - issues（ラベルは Issue #66 の組。旧ラベルは新しいラベルとして読む）:
 *   status:ready・implement:auto・implement:interactive を付けた・外した → 着手の合図（core/labels.ts の startSignal）がそろえば ready、
 *   そろわなければ unready。needs:answer を付けた → blocked、needs:help を付けた → hold、
 *   needs:answer・needs:help を外して、もう残っていない → resume（refine が付いていれば refine）、閉じた → closed、
 *   refine を付けた・付けて開いた → refine（人の番のラベルが残っていれば直さない）、外した → unrefine。
 *   送り手（sender）では捨てない（係の書き込みのこだまは、指揮が中身で見分ける。core/echo.ts・labelChange）
 * - pull_request: 開いた → pr-opened、Ready にした → pr-ready、マージされた → merged、マージせずに閉じた → pr-closed
 * - check_run: CI のチェック・Pullfrog の合否が cancelled か action_required で終わった → check-halted（人の番にする）。
 *   CI のチェック（rules.ts の CI_CHECK_NAMES）が終わって failure か timed_out → ci-failed、success → ci-passed。
 *   Pullfrog の合否（rules.ts の PULLFROG_CHECK_NAME。App の slug が PULLFROG_APP_SLUG のものだけ）が終わって success → review-passed
 *   （人が確かめる PR ではない、として読む）、failure か timed_out → review-changes。ほかのチェック（Pullfrog の実行そのものの
 *   `pullfrog` を含む）は直さない。成功には、PR の番号とチェックの commit（head）を添える（無ければ直さない）。
 *   チェックの commit が、その時の PR の頭と違えば（古い commit の結果）、直さない
 * - pull_request_review: 変更を求めた → review-changes（承認・コメントだけのレビューは直さない。合否はチェックで読む）。
 *   書き込みの権限のある人か Pullfrog のレビューで、対象の commit が PR の頭のものだけ
 *   verified.writer（受け口が GitHub に聞いて、書き込みの権限があると確かめた。Issue #118）なら、author_association に依らず数える
 * PR から Issue は、PR のブランチの名前（naming のブランチの形。既定は `claude/issue-<番号>`）で引く（チェックは、付いた PR のうち引けた最初のもの）。引けなければ null。
 * CI のチェックの名前も naming のもの（既定は rules.ts の CI_CHECK_NAMES）。
 * fork から出た PR（isOwnPull でない）は、どの出来事も直さない（他人が、名前の合うブランチで番を動かせないように）。
 */
export function toTurnEvent(
  event: string,
  payload: unknown,
  time: number,
  verified: Verified = {},
  naming: Naming = DEFAULT_NAMING,
): IssueTurnEvent | null {
  return turnEventWith(
    event,
    payload,
    time,
    verified.writer ? { anyReviewer: true, naming } : { naming },
  );
}

function turnEventWith(
  event: string,
  payload: unknown,
  time: number,
  loose: Loosen,
): IssueTurnEvent | null {
  const p = obj(payload);
  if (p === null) return null;
  switch (event) {
    case "issues":
      return fromIssues(p, time);
    case "pull_request":
      return fromPullRequest(p, time, loose);
    case "check_run":
      return fromCheckRun(p, time, loose);
    case "pull_request_review":
      return fromReview(p, time, loose);
    default:
      return null;
  }
}

/**
 * Issue のラベルの出来事の中身（付けた・外したラベルの名前と向き）。ほかの出来事は null。
 * 指揮が、係の書き込みのこだまかを見分けるのに使う（core/echo.ts）。名前は GitHub の名前のまま（旧ラベルも直さない）。
 * labels は、出来事の後に Issue に付いているラベルの一覧（指揮が、付いているラベルを知るのに使う）
 */
export function labelChange(event: string, payload: unknown): LabelChange | null {
  if (event !== "issues") return null;
  const action = at(payload, "action");
  const label = str(at(payload, "label", "name"));
  if (label === null || (action !== "labeled" && action !== "unlabeled")) return null;
  return { label, action, labels: issueLabelNames(obj(payload) ?? {}) };
}

/**
 * 番の出来事に直さずに捨てる理由のうち、受け口で決まるもの（Issue #70。github_events.ignored に残し、理由ごとに数える）。
 * こだま（echo）は指揮が決めるので、ここでは返さない。
 * toTurnEvent と同じ判定で、「その見分けが無ければ番の出来事になった」ものだけに理由を付ける（もともと読まない出来事
 * （fork の PR の synchronize・Issue のブランチでない PR のチェックなど）には付けない）。
 * - fork: fork から出た PR の出来事（PR を開いた・閉じた・チェック・変更を求めるレビュー）
 * - no-permission: 書き込みの権限の無い書き手（Pullfrog でもない）の、変更を求めるレビュー
 * - wrong-app: 合否のチェックの名前（PULLFROG_CHECK_NAME）でも、決めた App（PULLFROG_APP_SLUG）が付けたものでない
 */
export function ignoredReason(
  event: string,
  payload: unknown,
  naming: Naming = DEFAULT_NAMING,
): IgnoredReason | null {
  const would = (loose: Loosen) => turnEventWith(event, payload, 0, { ...loose, naming }) !== null;
  if (would({})) return null;
  if (would({ fork: true })) return "fork";
  if (would({ anyReviewer: true })) return "no-permission";
  if (would({ anyApp: true })) return "wrong-app";
  return null;
}

/**
 * 書き込みの権限を GitHub に聞く書き手の login（小文字にそろえる。Issue #118）。
 * ignoredReason が no-permission になる出来事（書き手の author_association だけで数えなかった、変更を求めるレビュー）だけ。
 * ほかの出来事・login が読めないものは null（聞かない）。
 */
export function reviewerToAsk(
  event: string,
  payload: unknown,
  naming: Naming = DEFAULT_NAMING,
): string | null {
  if (ignoredReason(event, payload, naming) !== "no-permission") return null;
  const login = str(at(payload, "review", "user", "login"));
  return login === null || login === "" ? null : login.toLowerCase();
}

/**
 * `GET /repos/{owner}/{repo}/collaborators/{username}/permission` の答えから、書き込みの権限があるかを読む。
 * role_name（admin・maintain・write・triage・read。独自の役割の名前もある）を先に見て、無ければ permission（admin・write・read・none）を見る。
 * WRITE_ROLES にあれば true、読めて無ければ false、どちらも読めなければ null（聞けなかったとして扱う）。
 * 独自の役割（WRITE_ROLES にない role_name）は、permission が write 以上なら数える（独自の役割は write を元に作れる）
 */
export function writerFromPermission(json: unknown): boolean | null {
  const role = str(at(json, "role_name"));
  const permission = str(at(json, "permission"));
  if (role === null && permission === null) return null;
  return [role, permission].some((v) => v !== null && WRITE_ROLES.includes(v));
}

/** 覚えた権限が、まだ使えるか（聞いた時刻から PERMISSION_CACHE_MS の間。時計が戻ったときは使わない） */
export function permissionFresh(askedAt: number, now: number): boolean {
  return askedAt <= now && now - askedAt < PERMISSION_CACHE_MS;
}

const isoTime = (v: unknown): number | null => {
  if (typeof v !== "string") return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
};

/**
 * GitHub で出来事が起きた時刻（UNIX 時刻のミリ秒。GitHub の本文の時刻なので秒の精度）。読めなければ null。
 * 受けた時刻ではなくこちらを番の出来事の時刻に使うのは、送り直し（GitHub の再配送を含む）・届く順の入れ替わりでも、
 * 出来事の前後が変わらないようにするため（src/core/order.ts の決まりで、古い出来事を捨てる）。
 * - issues: 閉じた → issue.closed_at、ほか → issue.updated_at
 * - pull_request: 開いた → pull_request.created_at、マージされた → merged_at、マージせずに閉じた → closed_at、ほか → updated_at
 * - check_run: check_run.completed_at
 * - pull_request_review: review.submitted_at
 */
export function githubEventTime(event: string, payload: unknown): number | null {
  const p = obj(payload);
  if (p === null) return null;
  const action = p["action"];
  switch (event) {
    case "issues":
      return (
        (action === "closed" ? isoTime(at(p, "issue", "closed_at")) : null) ??
        isoTime(at(p, "issue", "updated_at"))
      );
    case "pull_request": {
      const key =
        action === "opened"
          ? "created_at"
          : action === "closed"
            ? at(p, "pull_request", "merged") === true
              ? "merged_at"
              : "closed_at"
            : "updated_at";
      return isoTime(at(p, "pull_request", key)) ?? isoTime(at(p, "pull_request", "updated_at"));
    }
    case "check_run":
      return isoTime(at(p, "check_run", "completed_at"));
    case "pull_request_review":
      return isoTime(at(p, "review", "submitted_at"));
    default:
      return null;
  }
}
