import { isOwnPull, issueOfBranch } from "./github.ts";
import { DEFAULT_NAMING, type Naming } from "./naming.ts";
import { WRITTEN_LABELS } from "./rules.ts";
import type { CommentNote, Job, StatusLabel } from "./types.ts";

/** 起動の依頼（キューの中身）。Issue・回・仕事の 3 つで一意 */
export type FireRequest = { issue: number; run: number; job: Job };

/**
 * GitHub への写し（キューの中身）。付けるのが先、外すのが後（Issue #66。外した瞬間に人の番のラベルが無くなると、
 * その出来事が人が外したと読まれて、前の仕事の待ちに戻るため。こだまは中身で見分ける（core/echo.ts）が、書き方でも避ける）。
 * seq は、指揮が Issue ごとに付けた写しの番号。受け手は、書く前に指揮に聞き、いちばん新しい写しだけを書く。
 */
export type LabelSync = { issue: number; add: StatusLabel[]; remove: StatusLabel[]; seq: number };

/**
 * draft の PR を Ready for Review にする頼み（GitHub への写しのキューの中身）。kind で、ラベルの写しと分ける。
 * 受け手は、PR がまだ Issue のブランチで開いていて、頭の commit が sha のときだけ Ready にする（古い commit の成功では Ready にしない）。
 */
export type ReadyRequest = { kind: "ready"; issue: number; pr: number; sha: string };

/**
 * Issue にコメントを書く頼み（GitHub への写しのキューの中身。Issue #126 の R7）。kind で、ラベルの写しと分ける。
 * 本文は note から受け手が決める（commentBody。キューにも D1 にも本文を持たない）
 */
export type CommentRequest = { kind: "comment"; issue: number; note: CommentNote };

const COMMENT_NOTES: readonly string[] = ["no-auto", "no-signal"];

/** キューから受けた中身が、コメントを書く頼みの形か */
export function isCommentRequest(v: unknown): v is CommentRequest {
  const r = asRecord(v);
  return (
    !!r && r.kind === "comment" && positiveInt(r.issue) && COMMENT_NOTES.includes(r.note as string)
  );
}

/**
 * コメントの本文（人が needs:* を外しても、自動の流れに戻らなかった理由。Issue #126 の R7）。
 * 公開のリポジトリに書くので、ログイン名・ID などを入れない
 */
export function commentBody(note: CommentNote): string {
  const why =
    note === "no-auto"
      ? "`implement:auto` が無い（か `implement:interactive` がある）ため、AI の作業には戻しませんでした。"
      : "着手の合図（`status:ready` と `implement:auto`）がそろっていないため、着手の待ちに入れませんでした。";
  return [
    "人の番のラベル（`needs:*`）が外れましたが、自動の流れには戻っていません。",
    "",
    why,
    "AI に任せるときは、`status:ready` と `implement:auto` をそろえてください（整えからなら `refine`）。",
  ].join("\n");
}

/** Queues で遅らせられるのは 24 時間まで */
export const MAX_DELAY_SECONDS = 24 * 60 * 60;

/** 429 に Retry-After が無い・読めないときに待つ秒数 */
export const DEFAULT_RETRY_AFTER_SECONDS = 60;

/** 5xx・通信の失敗が、この回数続いたら起動をあきらめ、人の番にする */
export const MAX_FIRE_FAILURES = 5;

/** 失敗の後に待つ秒数の上限 */
export const MAX_BACKOFF_SECONDS = 15 * 60;

/** `/fire` の本文（text）の上限 */
export const MAX_FIRE_TEXT = 65_536;

/** 写しに入ってよいラベル（指揮が書くラベルのすべて。旧ラベルは外すときだけ） */
const STATUS_LABELS: readonly string[] = WRITTEN_LABELS;
const JOBS: readonly string[] = ["implement", "refine", "fix", "rereview"];

const positiveInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 1;
const asRecord = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const labels = (v: unknown): v is StatusLabel[] =>
  Array.isArray(v) && v.every((l) => typeof l === "string" && STATUS_LABELS.includes(l));

/** 起動の依頼の鍵（指揮と D1 で 1 行にまとめる） */
export function fireKey(r: FireRequest): string {
  return `${r.issue}:${r.run}:${r.job}`;
}

/** キューから受けた中身が、起動の依頼の形か */
export function isFireRequest(v: unknown): v is FireRequest {
  const r = asRecord(v);
  return !!r && positiveInt(r.issue) && positiveInt(r.run) && JOBS.includes(r.job as string);
}

/** commit の SHA の形（16 進の 40 文字か 64 文字） */
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** キューから受けた中身が、Ready にする頼みの形か */
export function isReadyRequest(v: unknown): v is ReadyRequest {
  const r = asRecord(v);
  return (
    !!r &&
    r.kind === "ready" &&
    positiveInt(r.issue) &&
    positiveInt(r.pr) &&
    typeof r.sha === "string" &&
    SHA.test(r.sha)
  );
}

/**
 * `GET /repos/{owner}/{repo}/pulls/{n}` の答えから、Ready にしてよいかを決める。
 * go: Ready にする（node_id を返す）・done: もう Ready（何もしない）・
 * stale: 閉じた・fork から出た PR・ブランチが違う・頭が sha でない（古い頼み）
 */
export type ReadyCheck = { kind: "go"; nodeId: string } | { kind: "done" } | { kind: "stale" };

export function readyCheck(
  request: ReadyRequest,
  pull: unknown,
  naming: Naming = DEFAULT_NAMING,
): ReadyCheck {
  const r = asRecord(pull);
  const head = asRecord(r?.head);
  if (
    !r ||
    r.state !== "open" ||
    !isOwnPull(r) ||
    issueOfBranch(head?.ref, naming) !== request.issue
  ) {
    return { kind: "stale" };
  }
  if (head?.sha !== request.sha) return { kind: "stale" };
  if (r.draft !== true) return { kind: "done" };
  return typeof r.node_id === "string" && r.node_id.length > 0
    ? { kind: "go", nodeId: r.node_id }
    : { kind: "stale" };
}

/** draft を外す GraphQL の mutation（REST には無い）。変数 id は PR の node_id */
export const MARK_READY_MUTATION =
  "mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } } }";

/** GraphQL の答え（200 でも errors があれば失敗）が、Ready にできたか */
export function markedReady(body: unknown): boolean {
  const r = asRecord(body);
  if (!r || (Array.isArray(r.errors) && r.errors.length > 0)) return false;
  const pr = asRecord(asRecord(asRecord(r.data)?.markPullRequestReadyForReview)?.pullRequest);
  return pr?.isDraft === false;
}

/** GraphQL の誤りのうち残すもの。message は先頭の MAX_GRAPHQL_MESSAGE 文字まで */
export type GraphqlError = { type: string | null; message: string | null };

/** 残す GraphQL の誤りの文の長さの上限 */
export const MAX_GRAPHQL_MESSAGE = 200;

/**
 * GraphQL の答えから、最初の誤りの種類（type）と文の先頭を取り出す。誤りが無ければ null。
 * 文は PR の node_id などを含みうるが、本文・秘密の値は含まない（GitHub が返す誤りの文）。長さだけ切る。
 */
export function graphqlError(body: unknown): GraphqlError | null {
  const errors = asRecord(body)?.errors;
  if (!Array.isArray(errors) || errors.length === 0) return null;
  const first = asRecord(errors[0]);
  const text = (v: unknown) => (typeof v === "string" && v.length > 0 ? v : null);
  return {
    type: text(first?.type),
    message: text(first?.message)?.slice(0, MAX_GRAPHQL_MESSAGE) ?? null,
  };
}

/**
 * GitHub への写しのキューで、受け直しをあきらめる受け取りの回数（wrangler.jsonc の routines-metrics-github-sync の
 * max_retries と同じ。test/core/harden.test.ts が確かめる）。この回数めの受け取りでまだ受け直すなら、あきらめたとして残す
 * （キューが黙って捨てる前に、結果を残すため）
 */
export const GITHUB_SYNC_MAX_ATTEMPTS = 10;

/**
 * GitHub への書き込みの結果（D1 の github_writes に残す。0012_github_writes.sql）。
 * written: 書いた・unchanged: 書くまでもなかった（もう Ready）・stale: 古い頼みなので何もしなかった・
 * retry: 遅らせて受け直す（上限・5xx・通信の失敗）・gave-up: あきらめた
 */
export type WriteResult = "written" | "unchanged" | "stale" | "retry" | "gave-up";

/**
 * 書き込みの答え（verdict）と、書く前に分かったこと（detail）と、受け取りの回数から、残す結果を決める。
 * 受け直す答えでも、受け取りの回数が GITHUB_SYNC_MAX_ATTEMPTS に達していれば、あきらめたとする。
 */
export function writeResult(
  verdict: GithubVerdict,
  detail: "written" | "unchanged" | "stale",
  attempts: number,
): WriteResult {
  if (verdict.kind === "fatal") return "gave-up";
  if (verdict.kind === "retry") return attempts >= GITHUB_SYNC_MAX_ATTEMPTS ? "gave-up" : "retry";
  return detail;
}

/**
 * `POST /repos/{owner}/{repo}/issues/{n}/labels` の答え（付けた後に Issue に付いているラベルの配列）と、同じパスの GET の答え
 * （付いているラベルの配列）から、ラベルの名前を取り出す。
 * 配列でない・名前の無い行があるときは null（読めないので、外す一覧を絞らない）
 */
export function labelNames(body: unknown): string[] | null {
  if (!Array.isArray(body)) return null;
  const names = body.map((row) => asRecord(row)?.name);
  return names.every((n): n is string => typeof n === "string") ? names : null;
}

/** キューから受けた中身が、ラベルの写しの形か */
export function isLabelSync(v: unknown): v is LabelSync {
  const r = asRecord(v);
  return !!r && positiveInt(r.issue) && labels(r.add) && labels(r.remove) && positiveInt(r.seq);
}

/**
 * `/fire` に渡す本文（text）。Issue の番号・回・`/claim` の送り先だけを入れ、指示の文は入れない
 * （起動したセッションでは、渡した中身は信頼できないデータとして扱われる。何をするかは Routine の指示文に書く）。
 */
export function fireText(issue: number, run: number, claimUrl: string): string {
  return JSON.stringify({ issue, run, claim_url: claimUrl });
}

const clampDelay = (seconds: number): number =>
  Math.min(MAX_DELAY_SECONDS, Math.max(1, Math.ceil(seconds)));

/**
 * Retry-After を、待つ秒数に直す。1 秒から 24 時間に収める。
 * - 0 以上の数（`120`・`1.5`）: その秒数（端数は切り上げ。24 時間より長ければ 24 時間）
 * - HTTP の日付（英字を含む。`Wed, 21 Oct 2026 07:28:00 GMT`）: その時刻までの秒数（過ぎていれば 1 秒）
 * - 無い・負の数（`-5`）・数でも日付でもない: 既定の秒数（DEFAULT_RETRY_AFTER_SECONDS）
 */
export function retryAfterSeconds(header: string | null, now: number): number {
  const value = header?.trim() ?? "";
  if (/^\d+(?:\.\d+)?$/.test(value)) return clampDelay(Number(value));
  if (!/[A-Za-z]/.test(value)) return DEFAULT_RETRY_AFTER_SECONDS;
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return DEFAULT_RETRY_AFTER_SECONDS;
  return clampDelay((at - now) / 1000);
}

/** 失敗が failures 回続いた後に待つ秒数（30 秒から倍に延ばし、15 分で止める） */
export function backoffSeconds(failures: number): number {
  return Math.min(MAX_BACKOFF_SECONDS, 30 * 2 ** Math.max(0, failures - 1));
}

/** `/fire` の応答の分け方。fired: 起動した・rate-limited: 上限（待ってやり直す）・retry: 間を空けてやり直す・fatal: やり直しても無駄 */
export type FireStatusKind = "fired" | "rate-limited" | "retry" | "fatal";

export function classifyFireStatus(status: number): FireStatusKind {
  if (status >= 200 && status < 300) return "fired";
  if (status === 429) return "rate-limited";
  if (status >= 500 || status === 408) return "retry";
  return "fatal";
}

/** `/fire` の応答から、セッションの ID と URL を取り出す（無ければ null） */
export function parseFireResponse(body: unknown): {
  sessionId: string | null;
  sessionUrl: string | null;
} {
  const r = asRecord(body);
  const text = (v: unknown) => (typeof v === "string" && v.length > 0 ? v : null);
  return {
    sessionId: text(r?.claude_code_session_id),
    sessionUrl: text(r?.claude_code_session_url),
  };
}

/** GitHub の応答の読むところ */
export type GithubResponse = {
  status: number;
  retryAfter: string | null;
  rateLimitRemaining: string | null;
  rateLimitReset: string | null;
};

export type GithubVerdict =
  | { kind: "ok" }
  | { kind: "retry"; delaySeconds: number }
  | { kind: "fatal" };

/**
 * GitHub の応答を分ける。ラベルを外すときの 404 は「もう付いていない」なので成功に数える（同じ写しを 2 回受けても結果を同じにする）。
 * 上限（429、残りが 0 か Retry-After 付きの 403）は Retry-After か上限が戻る時刻まで待つ。5xx は間を空けてやり直す。ほかはやり直しても無駄。
 */
export function classifyGithubResponse(
  r: GithubResponse,
  removing: boolean,
  attempts: number,
  now: number,
): GithubVerdict {
  if ((r.status >= 200 && r.status < 300) || (removing && r.status === 404)) return { kind: "ok" };
  // 403 は、残りが 0（1 つめの上限）か、Retry-After が付いた（2 つめの上限）ときだけ上限として待つ
  const limited =
    r.status === 429 ||
    (r.status === 403 && (r.rateLimitRemaining === "0" || r.retryAfter !== null));
  if (limited) {
    if (r.retryAfter !== null)
      return { kind: "retry", delaySeconds: retryAfterSeconds(r.retryAfter, now) };
    const reset = Number(r.rateLimitReset);
    const delaySeconds =
      Number.isFinite(reset) && reset > 0
        ? clampDelay(reset - now / 1000)
        : DEFAULT_RETRY_AFTER_SECONDS;
    return { kind: "retry", delaySeconds };
  }
  if (r.status >= 500) return { kind: "retry", delaySeconds: backoffSeconds(attempts) };
  return { kind: "fatal" };
}
