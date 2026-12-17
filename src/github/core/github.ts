import {
  autoImplement,
  humanHeld,
  isHumanLabel,
  isSignalLabel,
  LABELS,
  labelFlags,
  startSignal,
} from "../../flow/core/labels.ts";
import {
  PULLFROG_APP_SLUG,
  PULLFROG_CHECK_NAME,
  PERMISSION_CACHE_MS,
  PULLFROG_REVIEWER,
  REVIEW_WRITERS,
  WRITE_ROLES,
} from "../../flow/core/rules.ts";
import type { TurnEvent } from "../../flow/core/types.ts";
import {
  DEFAULT_NAMING,
  isCiCheck,
  matchBranch,
  type Naming,
} from "../../repository/core/naming.ts";

/** 本文・コメントの文・タイトルは持たない */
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

/** 接頭辞を外した値。同じ接頭辞が 2 つ以上あれば「,」でつなぐ */
export type TaskLabels = {
  issue: number;
  type: string | null;
  risk: string | null;
  difficulty: string | null;
};

export type IssueTurnEvent = { issue: number; event: TurnEvent };

/**
 * github_events.ignored。wrong-app: 合否のチェックの名前でも、決めた App が付けたものでない。
 * echo は今は付けない（古い行のために残す）
 */
export type IgnoredReason = "echo" | "no-permission" | "fork" | "wrong-app";

/**
 * author_association で数えなかった書き手について、GitHub に権限を聞いた結果（github_events.permission_check）。
 * unverified: 聞けなかった（上限・誤り・読むトークンが無い）。数えない
 */
export type PermissionCheck = "write" | "denied" | "unverified";

/**
 * writer: 変更を求めるレビューの書き手に、書き込みの権限があると GitHub に聞いて確かめた（author_association に依らず数える）
 */
export type Verified = { writer?: boolean };

/** 直す仕事を起動する */
const FAILED_CONCLUSIONS = new Set(["failure", "timed_out"]);
/**
 * 人の番にする。どちらも、コードを直しても通らない（直す仕事を起動しても、同じ commit で流し直されない）ので、失敗とは分ける。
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

function checkPr(check: Json | null): number | null {
  const prs = check?.["pull_requests"];
  return Array.isArray(prs) ? num(at(prs[0], "number")) : null;
}

/** issue_comment は、PR へのコメントなら PR の番号にする */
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

/** 本文・コメントの文・タイトルは読まない。形が合わない値は null にする */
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

/** PR の出来事は、PR に付いたラベルなので写さない */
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

/** 設定のブランチの形（core/naming.ts の matchBranch）に合わなければ null */
export function issueOfBranch(ref: unknown, naming: Naming = DEFAULT_NAMING): number | null {
  return matchBranch(ref, naming)?.issue ?? null;
}

function issueLabelNames(p: Json): string[] {
  const raw = at(p, "issue", "labels");
  return Array.isArray(raw)
    ? raw.map((label) => str(at(label, "name"))).filter((n): n is string => n !== null)
    : [];
}

/** issue.labels は、ラベルを付けた・外した後のラベルの一覧 */
function fromIssues(p: Json, time: number): IssueTurnEvent | null {
  const issue = num(at(p, "issue", "number"));
  if (issue === null) return null;
  const action = p["action"];
  const raw = str(at(p, "label", "name"));
  // 送り手（sender）では捨てない。人も係も同じアカウントで動く（出来事は見直しの合図にするだけで、中身で番を変えない）
  if (action === "closed") return { issue, event: { type: "closed", at: time } };
  const flags = labelFlags(issueLabelNames(p));
  const label = raw;
  if ((action === "opened" && flags.refine) || (action === "labeled" && label === LABELS.refine)) {
    return humanHeld(flags) ? null : { issue, event: { type: "refine", at: time } };
  }
  if (action === "unlabeled" && label === LABELS.refine) {
    // 出来事の後のラベルにまだ refine があれば（付け直しと前後した）、外したと読まない
    return flags.refine ? null : { issue, event: { type: "unrefine", at: time } };
  }
  if (action === "labeled" && label === LABELS.answer) {
    return { issue, event: { type: "blocked", at: time } };
  }
  if (action === "labeled" && label === LABELS.help) {
    return { issue, event: { type: "hold", at: time } };
  }
  if (action === "unlabeled" && raw !== null && isHumanLabel(raw)) {
    if (humanHeld(flags)) return null;
    if (flags.refine) return { issue, event: { type: "refine", at: time } };
    return {
      issue,
      event: { type: "resume", auto: autoImplement(flags), ready: flags.ready, at: time },
    };
  }
  if ((action === "labeled" || action === "unlabeled") && raw !== null && isSignalLabel(raw)) {
    return { issue, event: { type: startSignal(flags) ? "ready" : "unready", at: time } };
  }
  // ほかのラベルの付け外しは、番を動かさない見直しの合図にする
  if (action === "labeled" || action === "unlabeled") {
    return { issue, event: { type: "touch", at: time } };
  }
  return null;
}

/**
 * だれの操作か・どこから来たかの見分けのうち、外して読むもの（ignoredReason が「見分けが無ければ番の出来事になったか」を
 * 同じ判定で確かめるため。toTurnEvent は、どれも外さない）
 */
type Loosen = { fork?: boolean; anyReviewer?: boolean; anyApp?: boolean; naming?: Naming };

/** このリポジトリのブランチから出た PR（isOwnPull）でなければ null */
function pullIssue(pull: unknown, loose: Loosen): number | null {
  return loose.fork || isOwnPull(pull)
    ? issueOfBranch(at(pull, "head", "ref"), loose.naming ?? DEFAULT_NAMING)
    : null;
}

function ownPullIssue(p: Json, loose: Loosen = {}): number | null {
  return pullIssue(at(p, "pull_request"), loose);
}

function fromPullRequest(p: Json, time: number, loose: Loosen = {}): IssueTurnEvent | null {
  const issue = ownPullIssue(p, loose);
  if (issue === null) return null;
  const action = p["action"];
  if (action === "opened") return { issue, event: { type: "pr-opened", at: time } };
  if (action === "ready_for_review") return { issue, event: { type: "pr-ready", at: time } };
  if (action === "closed") {
    const merged = at(p, "pull_request", "merged") === true;
    return { issue, event: { type: merged ? "merged" : "pr-closed", at: time } };
  }
  return null;
}

/** チェックが付いた PR のうち、このリポジトリのブランチから出て、ブランチの名前から Issue を引けた最初のもの */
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

function isPullfrogApproval(run: unknown): boolean {
  return (
    str(at(run, "name")) === PULLFROG_CHECK_NAME &&
    str(at(run, "app", "slug")) === PULLFROG_APP_SLUG
  );
}

/**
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

/** login は大文字と小文字を区別しないので、そろえて比べる */
function countedReviewer(review: unknown): boolean {
  const association = str(at(review, "author_association"));
  if (association !== null && REVIEW_WRITERS.includes(association)) return true;
  const login = str(at(review, "user", "login"));
  return login !== null && login.toLowerCase() === PULLFROG_REVIEWER;
}

/**
 * レビューの対象の commit（review.commit_id）がその時の PR の頭（pull_request.head.sha）と同じものだけ数える（どちらかが無ければ
 * 数えない）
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
 * time は出来事の時刻（UNIX 時刻のミリ秒。受け口は githubEventTime、読めなければ受けた時刻を渡す）。
 * 送り手（sender）では捨てない（出来事は見直しの合図にするだけ。係の書き込みも、見直しが今の姿を読み直すだけ）。
 * Pullfrog の合否の success は、人が確かめる PR ではない、として読む。承認・コメントだけのレビューは直さない（合否はチェックで読む）。
 * fork から出た PR は、どの出来事も直さない（他人が、名前の合うブランチで番を動かせないように）。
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
    case "issues": {
      return fromIssues(p, time);
    }
    case "pull_request": {
      return fromPullRequest(p, time, loose);
    }
    case "check_run": {
      return fromCheckRun(p, time, loose);
    }
    case "pull_request_review": {
      return fromReview(p, time, loose);
    }
    default: {
      return null;
    }
  }
}

/**
 * toTurnEvent と同じ判定で、「その見分けが無ければ番の出来事になった」ものだけに理由を付ける（もともと読まない出来事
 * （fork の PR の synchronize・Issue のブランチでない PR のチェックなど）には付けない）。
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
 * 小文字にそろえる。ignoredReason が no-permission になる出来事だけ。ほかは null（聞かない）。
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
 * `GET /repos/{owner}/{repo}/collaborators/{username}/permission` の答え。role_name を先に見て、無ければ permission を見る。
 * どちらも読めなければ null（聞けなかったとして扱う）。
 * 独自の役割（WRITE_ROLES にない role_name）は、permission が write 以上なら数える（独自の役割は write を元に作れる）
 */
export function writerFromPermission(json: unknown): boolean | null {
  const role = str(at(json, "role_name"));
  const permission = str(at(json, "permission"));
  if (role === null && permission === null) return null;
  return [role, permission].some((v) => v !== null && WRITE_ROLES.includes(v));
}

/** 時計が戻ったときは使わない */
export function permissionFresh(askedAt: number, now: number): boolean {
  return askedAt <= now && now - askedAt < PERMISSION_CACHE_MS;
}

const isoTime = (v: unknown): number | null => {
  if (typeof v !== "string") return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
};

/**
 * UNIX 時刻のミリ秒（GitHub の本文の時刻なので秒の精度）。
 * 受けた時刻ではなくこちらを番の出来事の時刻に使うのは、送り直し（GitHub の再配送を含む）・届く順の入れ替わりでも、
 * 出来事の前後が変わらないようにするため（src/core/order.ts の決まりで、古い出来事を捨てる）。
 */
export function githubEventTime(event: string, payload: unknown): number | null {
  const p = obj(payload);
  if (p === null) return null;
  const action = p["action"];
  switch (event) {
    case "issues": {
      return (
        (action === "closed" ? isoTime(at(p, "issue", "closed_at")) : null) ??
        isoTime(at(p, "issue", "updated_at"))
      );
    }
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
    case "check_run": {
      return isoTime(at(p, "check_run", "completed_at"));
    }
    case "pull_request_review": {
      return isoTime(at(p, "review", "submitted_at"));
    }
    default: {
      return null;
    }
  }
}

/**
 * 土台が進むと、開いている PR が衝突したり、列のテストが変わったりするのに、その PR には出来事が届かない。
 * fork から出た PR のマージでも、土台は進む。Webhook が push を送るのは、受け口で選んだときだけ
 */
export function baseAdvanced(
  event: string,
  payload: unknown,
  naming: Naming = DEFAULT_NAMING,
): boolean {
  const p = obj(payload);
  if (p === null) return false;
  switch (event) {
    case "pull_request": {
      return (
        p["action"] === "closed" &&
        at(p, "pull_request", "merged") === true &&
        at(p, "pull_request", "base", "ref") === naming.baseBranch
      );
    }
    case "push": {
      return p["ref"] === `refs/heads/${naming.baseBranch}` && p["deleted"] !== true;
    }
    default: {
      return false;
    }
  }
}
