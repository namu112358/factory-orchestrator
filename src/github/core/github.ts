import {
  autoImplement,
  decided,
  humanHeld,
  isHumanLabel,
  isSignalLabel,
  LABELS,
  type LabelFlags,
  labelFlags,
  startSignal,
} from "../../flow/core/labels.ts";
import { byCodeUnit } from "../../flow/core/order.ts";
import { PERMISSION_CACHE_MS, REVIEW_WRITERS, WRITE_ROLES } from "../../flow/core/rules.ts";
import { record } from "../../flow/core/schema.ts";
import { assessed, autoRefinable } from "../../flow/core/triage.ts";
import type { TurnEvent } from "../../flow/core/types.ts";
import {
  DEFAULT_NAMING,
  isCiCheck,
  conclusionOf,
  isGateCheck,
  isReviewBot,
  isReviewCheck,
  matchBranch,
  type Naming,
} from "../../repository/core/naming.ts";
import { answererToAsk, isAnswer } from "./answer.ts";
import {
  eventShape,
  readEvent,
  type CheckRun,
  type GithubEvent,
  type Pull,
  read,
  type Review,
  text,
  present,
} from "./schema.ts";

/** 本文・コメントの文・タイトルは持たない */
type GithubRecord = {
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
type TaskLabels = {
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
type IgnoredReason = "echo" | "no-permission" | "fork" | "wrong-app";

/**
 * author_association で数えなかった書き手について、GitHub に権限を聞いた結果（github_events.permission_check）。
 * unverified: 聞けなかった（上限・誤り・読むトークンが無い）。数えない
 */
export type PermissionCheck = "write" | "denied" | "unverified";

/**
 * writer: 変更を求めるレビューか答えのコメントの書き手に、書き込みの権限があると GitHub に聞いて確かめた
 * （author_association に依らず数える）。
 * unverified: 答えのコメントの書き手の権限を聞けなかった。答えとは数えず、聞き直す人（verify）を付けた answered をオーケストレーターへ渡す
 * （オーケストレーターが見直しで聞き直す。レビューは見直しが毎回読み直すので付けない）
 */
type Verified = { writer?: boolean; unverified?: boolean };

/** 直す仕事を起動する */
const FAILED_CONCLUSIONS = new Set(["failure", "timed_out"]);
/**
 * 人の番にする。どちらも、コードを直しても通らない（直す仕事を起動しても、同じ commit で流し直されない）ので、失敗とは分ける。
 * neutral・skipped は読まない（失敗ではない。通ってもいないので、Mergify は入れず、外の番の期限で起こし直してから人の番になる）
 */
const HALTED_CONCLUSIONS = new Set(["cancelled", "action_required"]);

/**
 * PR が、このリポジトリのブランチから出たものか（fork から出た PR でない）。PR の頭と元のリポジトリを比べる。
 * - Webhook の pull_request・REST の pulls: head.repo.full_name と base.repo.full_name（大文字と小文字は区別しない）
 * - check_run の pull_requests（full_name が無い）: head.repo.id と base.repo.id
 * どちらも読めない（head.repo が null の、消えた fork を含む）なら false（数えない側に倒す）。
 */
export function ownPull(pull: Pull | null): boolean {
  if (pull === null) return false;
  const head = pull.head.repo;
  const base = pull.base.repo;
  if (head.full_name !== null && base.full_name !== null) {
    return head.full_name.toLowerCase() === base.full_name.toLowerCase();
  }
  return head.id !== null && head.id === base.id;
}

/** PR に、自動で触らせない印（next:human）が付いている */
export const markedHuman = (pull: Pull): boolean =>
  pull.labels.some((l) => l?.name === LABELS.human);

/** issue_comment は、PR へのコメントなら PR の番号にする */
function numbers(event: string, p: GithubEvent): { issue: number | null; pr: number | null } {
  const pr = p.pull_request.number;
  if (pr !== null) return { issue: null, pr };
  const issue = p.issue.number;
  if (issue !== null) {
    const isPr = event === "issue_comment" && p.issue.pull_request !== null;
    return isPr ? { issue: null, pr: issue } : { issue, pr: null };
  }
  const prs = (p.check_run ?? p.check_suite).pull_requests;
  return { issue: null, pr: prs[0]?.number ?? null };
}

/** 本文・コメントの文・タイトルは読まない。形が合わない値は null にする */
export function githubRecord(event: string, payload: unknown): GithubRecord {
  const p = readEvent(payload);
  const checkRun = p.check_run;
  return {
    event,
    action: p.action,
    ...numbers(event, p),
    label: p.label.name,
    checkName: checkRun?.name ?? p.check_suite.app.slug,
    checkConclusion: checkRun?.conclusion ?? p.check_suite.conclusion,
    reviewState: p.review.state,
    merged: event === "pull_request" && p.action === "closed" ? p.pull_request.merged : null,
    sender: p.sender.login,
  };
}

function pick(names: string[], prefix: string, keepPrefix = false): string | null {
  const values = names
    .filter((name) => name.startsWith(prefix))
    .map((name) => (keepPrefix ? name : name.slice(prefix.length)))
    .sort(byCodeUnit);
  return values.length > 0 ? values.join(",") : null;
}

/** PR の出来事は、PR に付いたラベルなので写さない */
export function taskLabels(event: string, payload: unknown): TaskLabels | null {
  if (event !== "issues") return null;
  const p = readEvent(payload);
  const number = p.issue.number;
  if (number === null) return null;
  const names = issueLabelNames(p);
  return {
    issue: number,
    type: pick(names, "type:"),
    risk: pick(names, "risk:"),
    // 列の名前は旧い難しさ（difficulty:*）のまま。列の改名は配りとマイグレーションの順が絡むので避ける。
    // 前からの行（low・mid・high）と語が重なるので、接頭辞ごと写して見分ける
    difficulty: pick(names, "effort:", true),
  };
}

/** 設定のブランチの形（core/naming.ts の matchBranch）に合わなければ null */
export function issueOfBranch(ref: unknown, naming: Naming = DEFAULT_NAMING): number | null {
  return matchBranch(ref, naming)?.issue ?? null;
}

function issueLabelNames(p: GithubEvent): string[] {
  return p.issue.labels.map((label) => label?.name ?? null).filter(present);
}

/**
 * 見立ての無い Issue は、開いただけ・ほかのラベルが付いただけ・本文を直しただけでは見直さない（見立てのラベルが付けばその出来事で、付かなければ
 * 毎時の突き合わせで見直す。すぐに拾うと、見立てが付く前に、範囲の外として数えてしまう）
 */
function touched(action: string | null, labels: readonly string[]): boolean {
  const fresh = autoRefinable(labels);
  if (action === "opened") return fresh && assessed(labels);
  if (action === "labeled" || action === "edited") return !fresh || assessed(labels);
  return action === "unlabeled";
}

/**
 * ほかのラベルの付け外し・本文の変更と、見立てのラベルを付けて開いたもの（自動のリファインメントで拾う。flow/core/triage.ts）は、
 * 番を動かさない見直しの合図にする
 */
function touchEvent(
  action: "opened" | "labeled" | "unlabeled" | "edited",
  labels: readonly string[],
  time: number,
): TurnEvent | null {
  return touched(action, labels) ? { type: "touch", at: time } : null;
}

function refineEvent(flags: LabelFlags, time: number): TurnEvent | null {
  return humanHeld(flags) ? null : { type: "refine", at: time };
}

function signalEvent(flags: LabelFlags, time: number): TurnEvent {
  return { type: startSignal(flags) ? "ready" : "unready", at: time };
}

/** 整えか調査の合図。どちらも番を動かさない見直しの合図なので、同じ出来事にする（どちらを始めるかは nextWork が決める） */
const isRefineLabel = (name: string | null): boolean =>
  name === LABELS.refine || name === LABELS.research;
const refineSignal = (f: LabelFlags): boolean => f.refine || f.research;

function openedEvent(labels: readonly string[], time: number): TurnEvent | null {
  const flags = labelFlags(labels);
  // 整えと調査の合図を先に見る。人待ちで null になったものを、touch の判定に落とさない
  return refineSignal(flags) ? refineEvent(flags, time) : touchEvent("opened", labels, time);
}

const heldEvent = (label: string, time: number): TurnEvent => ({
  type: label === LABELS.answer ? "blocked" : "hold",
  at: time,
});

function labeledEvent(
  label: string | null,
  labels: readonly string[],
  time: number,
): TurnEvent | null {
  const flags = labelFlags(labels);
  if (isRefineLabel(label)) return refineEvent(flags, time);
  if (label !== null && isHumanLabel(label)) return heldEvent(label, time);
  if (label !== null && isSignalLabel(label)) return signalEvent(flags, time);
  return touchEvent("labeled", labels, time);
}

/**
 * 人の番のラベルを外した。もう 1 つの人の番のラベルが残っていれば、まだ人の番なので動かさない。next:refine か next:research があれば、
 * 着手の合図が並んでいても、そちらを先にする（resume にすると、実装の待ちへ戻る）
 */
function releasedEvent(flags: LabelFlags, time: number): TurnEvent | null {
  if (humanHeld(flags)) return null;
  if (refineSignal(flags)) return { type: "refine", at: time };
  return { type: "resume", auto: autoImplement(flags), ready: decided(flags), at: time };
}

function unlabeledEvent(
  label: string | null,
  labels: readonly string[],
  time: number,
): TurnEvent | null {
  const flags = labelFlags(labels);
  if (label !== null && isRefineLabel(label)) {
    // 出来事の後のラベルにまだあれば（付け直しと前後した）、外したと読まない。もう一方が残っていれば、始めるものが替わるので見直す
    return labels.includes(label) ? null : { type: "unrefine", at: time };
  }
  if (label !== null && isHumanLabel(label)) return releasedEvent(flags, time);
  if (label !== null && isSignalLabel(label)) return signalEvent(flags, time);
  return touchEvent("unlabeled", labels, time);
}

/** 題だけの変更は、触るファイルの見積もりを変えないので読まない */
function editedEvent(p: GithubEvent, labels: readonly string[], time: number): TurnEvent | null {
  return p.changes.body === null ? null : touchEvent("edited", labels, time);
}

type IssueReader = (p: GithubEvent, labels: readonly string[], time: number) => TurnEvent | null;

/** 表に無い action は読まない。action は外から来る文字列なので、`constructor` などに当たらない Map で引く */
const ISSUE_READERS: ReadonlyMap<string | null, IssueReader> = new Map<string | null, IssueReader>([
  ["closed", (_p, _labels, time) => ({ type: "closed", at: time })],
  ["opened", (_p, labels, time) => openedEvent(labels, time)],
  ["labeled", (p, labels, time) => labeledEvent(p.label.name, labels, time)],
  ["unlabeled", (p, labels, time) => unlabeledEvent(p.label.name, labels, time)],
  ["edited", editedEvent],
]);

/**
 * action で読み手を 1 つに決め、その答えをそのまま返す。読み手の null は「番を動かさない」で、「次の判定へ」ではない
 * （ほかの読み手に `??` でつなぐと、動かさないはずの出来事が touch になる）
 */
function issueEvent(p: GithubEvent, time: number): TurnEvent | null {
  // issue.labels は、ラベルを付けた・外した後のラベルの一覧
  return ISSUE_READERS.get(p.action)?.(p, issueLabelNames(p), time) ?? null;
}

function fromIssues(p: GithubEvent, time: number): IssueTurnEvent | null {
  const issue = p.issue.number;
  if (issue === null) return null;
  // 送り手（sender）では捨てない。人もオーケストレーターも同じアカウントで動く（出来事は見直しの合図にするだけで、中身で番を変えない）
  const event = issueEvent(p, time);
  return event === null ? null : { issue, event };
}

/**
 * だれの操作か・どこから来たかの見分けのうち、外して読むもの（ignoredReason が「見分けが無ければ番の出来事になったか」を
 * 同じ判定で確かめるため。toTurnEvent は、どれも外さない）
 */
type Loosen = {
  fork?: boolean;
  anyReviewer?: boolean;
  anyAnswerer?: boolean;
  unverified?: boolean;
  anyApp?: boolean;
  naming?: Naming;
};

/** このリポジトリのブランチから出た PR（ownPull）でなければ null */
function pullIssue(pull: Pull | null, loose: Loosen): number | null {
  return loose.fork || ownPull(pull)
    ? issueOfBranch(pull?.head.ref, loose.naming ?? DEFAULT_NAMING)
    : null;
}

function ownPullIssue(p: GithubEvent, loose: Loosen = {}): number | null {
  return pullIssue(p.pull_request, loose);
}

function fromPullRequest(p: GithubEvent, time: number, loose: Loosen = {}): IssueTurnEvent | null {
  const issue = ownPullIssue(p, loose);
  if (issue === null) return null;
  const action = p.action;
  if (action === "opened") return { issue, event: { type: "pr-opened", at: time } };
  if (action === "ready_for_review") return { issue, event: { type: "pr-ready", at: time } };
  if (action === "closed") {
    const merged = p.pull_request.merged === true;
    return { issue, event: { type: merged ? "merged" : "pr-closed", at: time } };
  }
  return null;
}

/** チェックが付いた PR のうち、このリポジトリのブランチから出て、ブランチの名前から Issue を引けた最初のもの */
function checkPull(
  run: CheckRun | null,
  loose: Loosen = {},
): { issue: number; pr: number | null; headSha: string | null } | null {
  for (const pr of run?.pull_requests ?? []) {
    const issue = pullIssue(pr, loose);
    if (issue !== null) {
      return { issue, pr: pr?.number ?? null, headSha: pr?.head.sha ?? null };
    }
  }
  return null;
}

function isVerdict(run: CheckRun | null, naming: Naming, anyApp = false): boolean {
  const slug = anyApp ? naming.reviewCheck?.appSlug : run?.app.slug;
  return isReviewCheck(run?.name, slug, naming);
}

/** どちらかの sha が無ければ、古いとは言えないので false */
function isStaleCheck(sha: string | null, pullHeadSha: string | null): boolean {
  return sha !== null && pullHeadSha !== null && sha !== pullHeadSha;
}

/** 番を動かすチェックの種類（ci は App のチェックを含む）。どちらでもなければ null */
function checkKind(run: CheckRun | null, loose: Loosen): "ci" | "review" | null {
  const naming = loose.naming ?? DEFAULT_NAMING;
  if (isCiCheck(run?.name, naming) || isGateCheck(run?.name, run?.app.slug)) return "ci";
  return isVerdict(run, naming, loose.anyApp) ? "review" : null;
}

/** 成功は、どの commit で通ったかが要るので、チェックの commit と PR の番号が無ければ null */
function checkEvent(
  run: CheckRun | null,
  pull: { pr: number | null; headSha: string | null },
  time: number,
  loose: Loosen = {},
): TurnEvent | null {
  const conclusion = conclusionOf(run) ?? "";
  const sha = run?.head_sha ?? null;
  if (isStaleCheck(sha, pull.headSha)) return null;
  const kind = checkKind(run, loose);
  if (kind === null) return null;
  if (HALTED_CONCLUSIONS.has(conclusion)) return { type: "check-halted", at: time };
  const head = sha !== null && pull.pr !== null ? { pr: pull.pr, sha } : null;
  return verdictEvent(kind === "ci", conclusion, head, time);
}

/** CI（App のチェックを含む）かレビューの合否の結論。通ったことは、どの PR のどの commit かが分かるときだけ数える */
function verdictEvent(
  ci: boolean,
  conclusion: string,
  head: { pr: number; sha: string } | null,
  time: number,
): TurnEvent | null {
  if (FAILED_CONCLUSIONS.has(conclusion))
    return { type: ci ? "ci-failed" : "review-changes", at: time };
  if (conclusion !== "success" || head === null) return null;
  return ci
    ? { type: "ci-passed", head, at: time }
    : { type: "review-passed", humanCheck: false, head, at: time };
}

function fromCheckRun(p: GithubEvent, time: number, loose: Loosen = {}): IssueTurnEvent | null {
  if (p.action !== "completed") return null;
  const run = p.check_run;
  const pull = checkPull(run, loose);
  const event = pull === null ? null : checkEvent(run, pull, time, loose);
  return pull === null || event === null ? null : { issue: pull.issue, event };
}

function countedReviewer(review: Review, naming: Naming = DEFAULT_NAMING): boolean {
  const association = review.author_association;
  if (association !== null && REVIEW_WRITERS.includes(association)) return true;
  return isReviewBot(review.user.login, naming);
}

/**
 * レビューの対象の commit（review.commit_id）がその時の PR の頭（pull_request.head.sha）と同じものだけ数える（どちらかが無ければ
 * 数えない）
 */
function fromReview(p: GithubEvent, time: number, loose: Loosen = {}): IssueTurnEvent | null {
  const issue = ownPullIssue(p, loose);
  if (issue === null || p.action !== "submitted") return null;
  const review = p.review;
  const commit = review.commit_id;
  const changes =
    review.state === "changes_requested" && commit !== null && commit === p.pull_request.head.sha;
  if (!changes || !(loose.anyReviewer || countedReviewer(review, loose.naming))) return null;
  return { issue, event: { type: "review-changes", at: time } };
}

/**
 * time は出来事の時刻（UNIX 時刻のミリ秒。受け口は githubEventTime、読めなければ受けた時刻を渡す）。
 * 送り手（sender）では捨てない（出来事は見直しの合図にするだけ。自動の書き込みも、見直しが今の姿を読み直すだけ）。
 * レビューの合否の success は、人が確かめる PR ではない、として読む。承認・コメントだけのレビューは直さない（合否はチェックで読む）。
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
    verified.writer
      ? { anyReviewer: true, anyAnswerer: true, naming }
      : { unverified: verified.unverified === true, naming },
  );
}

/** 番の出来事に読む Webhook の種類ごとの読み方。ほかの種類は読まない */
const TURN_READERS: ReadonlyMap<
  string,
  (p: GithubEvent, time: number, loose: Loosen) => IssueTurnEvent | null
> = new Map([
  ["issues", (p, time) => fromIssues(p, time)],
  ["pull_request", fromPullRequest],
  ["check_run", fromCheckRun],
  ["pull_request_review", fromReview],
  ["issue_comment", fromComment],
]);

function turnEventWith(
  event: string,
  payload: unknown,
  time: number,
  loose: Loosen,
): IssueTurnEvent | null {
  const reader = TURN_READERS.get(event);
  const p = reader === undefined ? null : read(eventShape, payload);
  return p === null || reader === undefined ? null : reader(p, time, loose);
}

/**
 * 答えでないコメントは、見直しの合図にしない。書き手の権限を聞けなかった答えの候補は、聞き直す人（verify）を付けて渡す
 */
function fromComment(p: GithubEvent, time: number, loose: Loosen = {}): IssueTurnEvent | null {
  const issue = p.issue.number;
  const commentId = p.comment.id;
  if (issue === null || commentId === null) return null;
  if (isAnswer("issue_comment", p, loose.anyAnswerer === true)) {
    return { issue, event: { type: "answered", commentId, at: time } };
  }
  const verify = loose.unverified ? answererToAsk("issue_comment", p) : null;
  if (verify === null) return null;
  return { issue, event: { type: "answered", commentId, at: time, verify } };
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
  if (would({ anyReviewer: true, anyAnswerer: true })) return "no-permission";
  if (would({ anyApp: true })) return "wrong-app";
  return null;
}

/**
 * 書き込みの権限を GitHub に聞く書き手（変更を求めるレビューか、答えのコメント）。小文字にそろえる。
 * ignoredReason が no-permission になる出来事だけ。ほかは null（聞かない）。
 */
export function writerToAsk(
  event: string,
  payload: unknown,
  naming: Naming = DEFAULT_NAMING,
): string | null {
  if (ignoredReason(event, payload, naming) !== "no-permission") return null;
  const p = readEvent(payload);
  if (event === "issue_comment") return answererToAsk(event, p);
  const login = p.review.user.login;
  return login === null || login === "" ? null : login.toLowerCase();
}

/**
 * `GET /repos/{owner}/{repo}/collaborators/{username}/permission` の答え。role_name を先に見て、無ければ permission を見る。
 * どちらも読めなければ null（聞けなかったとして扱う）。
 * 独自の役割（WRITE_ROLES にない role_name）は、permission が write 以上なら数える（独自の役割は write を元に作れる）
 */
export function writerFromPermission(json: unknown): boolean | null {
  const answer = read(permissionShape, json);
  const role = answer?.role_name ?? null;
  const permission = answer?.permission ?? null;
  if (role === null && permission === null) return null;
  return [role, permission].some((v) => v !== null && WRITE_ROLES.includes(v));
}

const permissionShape = record({ role_name: text, permission: text });

/** 時計が戻ったときは使わない */
export function permissionFresh(askedAt: number, now: number): boolean {
  return askedAt <= now && now - askedAt < PERMISSION_CACHE_MS;
}

/** 選んだ時刻が無ければ、更新の時刻 */
function pullEventTime(p: GithubEvent): number | null {
  const pull = p.pull_request;
  if (p.action === "opened") return pull.created_at ?? pull.updated_at;
  if (p.action !== "closed") return pull.updated_at;
  const closedAt = pull.merged === true ? pull.merged_at : pull.closed_at;
  return closedAt ?? pull.updated_at;
}

const EVENT_TIMES: ReadonlyMap<string, (p: GithubEvent) => number | null> = new Map([
  [
    "issues",
    (p: GithubEvent) => (p.action === "closed" ? p.issue.closed_at : null) ?? p.issue.updated_at,
  ],
  ["pull_request", pullEventTime],
  ["check_run", (p: GithubEvent) => p.check_run?.completed_at ?? null],
  ["pull_request_review", (p: GithubEvent) => p.review.submitted_at],
  ["issue_comment", (p: GithubEvent) => p.comment.created_at],
]);

/**
 * UNIX 時刻のミリ秒（GitHub の本文の時刻なので秒の精度）。
 * 受けた時刻ではなくこちらを番の出来事の時刻に使うのは、送り直し（GitHub の再配送を含む）・届く順の入れ替わりでも、
 * 出来事の前後が変わらないようにするため（src/flow/core/order.ts の決まりで、古い出来事を捨てる）。
 */
export function githubEventTime(event: string, payload: unknown): number | null {
  const timeOf = EVENT_TIMES.get(event);
  const p = timeOf === undefined ? null : read(eventShape, payload);
  return p === null || timeOf === undefined ? null : timeOf(p);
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
  const p = read(eventShape, payload);
  if (p === null) return false;
  switch (event) {
    case "pull_request": {
      return (
        p.action === "closed" &&
        p.pull_request.merged === true &&
        p.pull_request.base.ref === naming.baseBranch
      );
    }
    case "push": {
      return p.ref === `refs/heads/${naming.baseBranch}` && p.deleted !== true;
    }
    default: {
      return false;
    }
  }
}

/** Webhook の本文のリポジトリ（repository.full_name）。リポジトリに付かない出来事は null */
export function payloadRepository(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const repository: unknown = (payload as { repository?: unknown }).repository;
  if (typeof repository !== "object" || repository === null) return null;
  const name: unknown = (repository as { full_name?: unknown }).full_name;
  return typeof name === "string" && name.trim() !== "" ? name.trim() : null;
}
