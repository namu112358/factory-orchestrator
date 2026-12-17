import { MAX_NOTE_LENGTH } from "./interactive-note.ts";
import { isOwnPull, issueOfBranch } from "./github.ts";
import { DEFAULT_NAMING, type Naming } from "./naming.ts";
import { WRITTEN_LABELS } from "./rules.ts";
import { JOBS, type Job, type StatusLabel } from "./types.ts";

/** Issue・回・仕事の 3 つで一意 */
export type FireRequest = { issue: number; run: number; job: Job };

/**
 * GitHub への写し（キューの中身）。付けるのが先、外すのが後（外した瞬間に人の番のラベルが無くなると、外した後の今の姿を、
 * 見直しが人の操作と読み違えないため）。seq は、指揮が Issue ごとに付けた写しの番号。受け手は、書く前に指揮に聞き、いちばん
 * 新しい写しだけを書く。
 */
export type LabelSync = { issue: number; add: StatusLabel[]; remove: StatusLabel[]; seq: number };

/**
 * GitHub への写しのキューの中身（kind で、ラベルの写しと分ける）。受け手は、PR がまだ Issue のブランチで開いていて、頭の commit
 * が sha のときだけ Ready にする（古い commit の成功では Ready にしない）。
 */
export type ReadyRequest = { kind: "ready"; issue: number; pr: number; sha: string };

/**
 * PLAN_WRITE_STATUS が "true" のときだけ送る。受け手は Issue の PATCH の status に name を渡す。書けなくても記録するだけで、
 * ほかの処理を止めない
 */
export type StatusRequest = { kind: "status"; issue: number; name: string };

/** refined-interactive の決まった文。受け手は、同じ Issue・回のコメントをもう書いていれば書かない。影のときは書かずに捨てる */
export type CommentRequest = { kind: "comment"; issue: number; run: number; body: string };

export function isCommentRequest(v: unknown): v is CommentRequest {
  const r = asRecord(v);
  return (
    !!r &&
    r.kind === "comment" &&
    positiveInt(r.issue) &&
    positiveInt(r.run) &&
    typeof r.body === "string" &&
    r.body.length > 0 &&
    r.body.length <= MAX_NOTE_LENGTH
  );
}

const MAX_STATUS_NAME = 100;

export function isStatusRequest(v: unknown): v is StatusRequest {
  const r = asRecord(v);
  return (
    !!r &&
    r.kind === "status" &&
    positiveInt(r.issue) &&
    typeof r.name === "string" &&
    r.name.length > 0 &&
    r.name.length <= MAX_STATUS_NAME
  );
}

/** Queues で遅らせられるのは 24 時間まで */
export const MAX_DELAY_SECONDS = 24 * 60 * 60;

export const DEFAULT_RETRY_AFTER_SECONDS = 60;

/** 5xx・通信の失敗が、この回数続いたら起動をあきらめ、人の番にする */
export const MAX_FIRE_FAILURES = 5;

export const MAX_BACKOFF_SECONDS = 15 * 60;

export const MAX_FIRE_TEXT = 65_536;

const STATUS_LABELS: readonly string[] = WRITTEN_LABELS;

const positiveInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 1;
const asRecord = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const labels = (v: unknown): v is StatusLabel[] =>
  Array.isArray(v) && v.every((l) => typeof l === "string" && STATUS_LABELS.includes(l));

/** 指揮と D1 で、同じ依頼を 1 行にまとめる鍵 */
export function fireKey(r: FireRequest): string {
  return `${r.issue}:${r.run}:${r.job}`;
}

export function isFireRequest(v: unknown): v is FireRequest {
  const r = asRecord(v);
  return (
    !!r &&
    positiveInt(r.issue) &&
    positiveInt(r.run) &&
    (JOBS as readonly unknown[]).includes(r.job)
  );
}

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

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

/** `GET /repos/{owner}/{repo}/pulls/{n}` の答えから、Ready にしてよいかを決める。stale は古い頼み */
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

/** GraphQL は 200 でも errors があれば失敗 */
export function markedReady(body: unknown): boolean {
  const r = asRecord(body);
  if (!r || (Array.isArray(r.errors) && r.errors.length > 0)) return false;
  const pr = asRecord(asRecord(asRecord(r.data)?.markPullRequestReadyForReview)?.pullRequest);
  return pr?.isDraft === false;
}

export type GraphqlError = { type: string | null; message: string | null };

export const MAX_GRAPHQL_MESSAGE = 200;

/** 文は PR の node_id などを含みうるが、本文・秘密の値は含まない（GitHub が返す誤りの文）ので、長さだけ切って残す */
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

/** D1 の github_writes に残す。unchanged は書くまでもなかった（もう Ready）・retry は遅らせて受け直す */
export type WriteResult = "written" | "unchanged" | "stale" | "retry" | "gave-up";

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
 * `POST`・`GET /repos/{owner}/{repo}/issues/{n}/labels` の答え（付いているラベルの配列）から名前を取り出す。読めなければ null
 * （外す一覧を絞らない）
 */
export function labelNames(body: unknown): string[] | null {
  if (!Array.isArray(body)) return null;
  const names = body.map((row) => asRecord(row)?.name);
  return names.every((n): n is string => typeof n === "string") ? names : null;
}

export function isLabelSync(v: unknown): v is LabelSync {
  const r = asRecord(v);
  return !!r && positiveInt(r.issue) && labels(r.add) && labels(r.remove) && positiveInt(r.seq);
}

/**
 * 指示の文は入れない（起動したセッションでは、渡した中身は信頼できないデータとして扱われる。何をするかは Routine の指示文に書く）
 */
export function fireText(issue: number, run: number, claimUrl: string): string {
  return JSON.stringify({ issue, run, claim_url: claimUrl });
}

const clampDelay = (seconds: number): number =>
  Math.min(MAX_DELAY_SECONDS, Math.max(1, Math.ceil(seconds)));

/** Retry-After（秒数か HTTP の日付。英字を含むかで見分ける）を、待つ秒数（1 秒から 24 時間）に直す */
export function retryAfterSeconds(header: string | null, now: number): number {
  const value = header?.trim() ?? "";
  if (/^\d+(?:\.\d+)?$/.test(value)) return clampDelay(Number(value));
  if (!/[A-Za-z]/.test(value)) return DEFAULT_RETRY_AFTER_SECONDS;
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return DEFAULT_RETRY_AFTER_SECONDS;
  return clampDelay((at - now) / 1000);
}

export function backoffSeconds(failures: number): number {
  return Math.min(MAX_BACKOFF_SECONDS, 30 * 2 ** Math.max(0, failures - 1));
}

/** rate-limited は待ってやり直す・retry は間を空けてやり直す・fatal はやり直しても無駄 */
export type FireStatusKind = "fired" | "rate-limited" | "retry" | "fatal";

export function classifyFireStatus(status: number): FireStatusKind {
  if (status >= 200 && status < 300) return "fired";
  if (status === 429) return "rate-limited";
  if (status >= 500 || status === 408) return "retry";
  return "fatal";
}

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

/** ラベルを外すときの 404 は「もう付いていない」なので成功に数える（同じ写しを 2 回受けても結果を同じにする） */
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

/**
 * `/fire` の答えの、上限に関わるヘッダー（D1 の routine_fire_attempts に残す）。headers は許可リストに合ったヘッダーの JSON
 * （名前は小文字）。resetAt はエポックのミリ秒
 */
export type FireRateLimit = {
  headers: string | null;
  remaining: number | null;
  resetAt: number | null;
};

export const MAX_RATE_LIMIT_VALUE = 200;

export const MAX_RATE_LIMIT_HEADERS = 20;

/** 残してよいヘッダーの名前の頭（これ以外は、retry-after だけ） */
const RATE_LIMIT_PREFIXES = ["anthropic-ratelimit-", "x-ratelimit-", "ratelimit-"] as const;

/** 先にあるものから読む */
const REMAINING_HEADERS = [
  "anthropic-ratelimit-requests-remaining",
  "x-ratelimit-remaining",
  "ratelimit-remaining",
] as const;

/** 先にあるものから読む */
const RESET_HEADERS = [
  "anthropic-ratelimit-requests-reset",
  "x-ratelimit-reset",
  "ratelimit-reset",
] as const;

const RFC3339 = /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/;

const isRateLimitHeader = (name: string): boolean =>
  name === "retry-after" || RATE_LIMIT_PREFIXES.some((p) => name.startsWith(p));

const nonNegativeInt = (value: string): number | null => {
  const v = value.trim();
  if (!/^\d+$/.test(v)) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : null;
};

/** 整数は、10^12 以上をエポックのミリ秒・10^9 以上をエポックの秒・それ未満を今からの秒数と読む */
export function rateLimitResetAt(value: string, now: number): number | null {
  const v = value.trim();
  if (RFC3339.test(v)) {
    const at = Date.parse(v);
    return Number.isFinite(at) ? at : null;
  }
  const n = nonNegativeInt(v);
  if (n === null) return null;
  if (n >= 1e12) return n;
  if (n >= 1e9) return n * 1000;
  return now + n * 1000;
}

/**
 * `/fire` の答えのヘッダーから、上限に関わるものだけを残す（authorization・set-cookie などは残さない）。同じ名前が 2 回あれば
 * 先のものを使う。残りの回数・上限が戻る時刻は、個数で切る前のヘッダーから読む
 */
export function fireRateLimit(headers: Iterable<[string, string]>, now: number): FireRateLimit {
  const allowed = new Map<string, string>();
  for (const [rawName, value] of headers) {
    const name = rawName.toLowerCase();
    if (!isRateLimitHeader(name) || allowed.has(name)) continue;
    allowed.set(name, value.slice(0, MAX_RATE_LIMIT_VALUE));
  }
  if (allowed.size === 0) return { headers: null, remaining: null, resetAt: null };
  const first = <T>(names: readonly string[], read: (v: string) => T | null): T | null => {
    for (const name of names) {
      const value = allowed.get(name);
      const parsed = value === undefined ? null : read(value);
      if (parsed !== null) return parsed;
    }
    return null;
  };
  const kept = Object.fromEntries([...allowed].slice(0, MAX_RATE_LIMIT_HEADERS));
  return {
    headers: JSON.stringify(kept),
    remaining: first(REMAINING_HEADERS, nonNegativeInt),
    resetAt: first(RESET_HEADERS, (v) => rateLimitResetAt(v, now)),
  };
}
