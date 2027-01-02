import * as v from "valibot";

import { ASSESS_LABELS } from "../../flow/core/assessment.ts";
import { MAX_NOTE_LENGTH } from "../../flow/core/interactive-note.ts";
import { limitOf } from "../../flow/core/limits.ts";
import { WRITTEN_LABELS } from "../../flow/core/rules.ts";
import { nonEmptyText, positiveInt, record } from "../../flow/core/schema.ts";
import { type Action, JOBS, type WrittenLabel } from "../../flow/core/types.ts";
import { stillAttended } from "../../github/core/attended.ts";
import { issueOfBranch, markedHuman, ownPull } from "../../github/core/github.ts";
import {
  nested,
  orNull,
  type Pull,
  pullShape,
  read as readShape,
  rows,
} from "../../github/core/schema.ts";
import { DEFAULT_NAMING, type Naming } from "../../repository/core/naming.ts";

/** GitHub の login の上限は 39 字 */
const MAX_LOGIN = 39;

const FireRequestSchema = record({ issue: positiveInt, run: positiveInt, job: v.picklist(JOBS) });

/** Issue・回・仕事の 3 つで一意 */
export type FireRequest = v.InferOutput<typeof FireRequestSchema>;

const SYNC_LABELS: readonly WrittenLabel[] = [...WRITTEN_LABELS, ...ASSESS_LABELS];
const syncLabels = v.array(v.picklist(SYNC_LABELS));

const LabelSyncSchema = record({
  issue: positiveInt,
  add: syncLabels,
  remove: syncLabels,
  seq: positiveInt,
});

/**
 * GitHub への写し（キューの中身）。付けるのが先、外すのが後（外した瞬間に人の番のラベルが無くなると、外した後の今の姿を、
 * 見直しが人の操作と読み違えないため）。seq は、オーケストレーターが Issue ごとに付けた写しの番号。受け手は、書く前にオーケストレーターに聞き、いちばん
 * 新しい写しだけを書く。
 */
export type LabelSync = v.InferOutput<typeof LabelSyncSchema>;

const ReadyRequestSchema = record({
  kind: v.literal("ready"),
  issue: positiveInt,
  pr: positiveInt,
  sha: v.pipe(v.string(), v.regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u)),
  // 前の版で積んだ頼みには無い（担当者もレビューも頼まない）
  owner: v.optional(v.nullable(nonEmptyText(MAX_LOGIN))),
  review: v.optional(v.boolean()),
});

/**
 * GitHub への写しのキューの中身（kind で、ラベルの写しと分ける）。受け手は、PR がまだ Issue のブランチ（会話で進めた PR なら、
 * 受け持てる形）で開いていて、頭の commit が sha のときだけ Ready にする（古い commit の成功では Ready にしない）。owner を担当者に付け、review なら owner にレビューを頼む
 * （src/dispatch/core/pull-people.ts）。
 */
export type ReadyRequest = v.InferOutput<typeof ReadyRequestSchema>;

/** オーケストレーターの「すること」から、キューに積む頼みを作る */
export function readyRequestOf(a: Extract<Action, { type: "ready" }>): ReadyRequest {
  return {
    kind: "ready",
    issue: a.issue,
    pr: a.pr,
    sha: a.sha,
    owner: a.owner ?? null,
    review: a.review === true,
  };
}

const CommentRequestSchema = record({
  kind: v.literal("comment"),
  issue: positiveInt,
  run: positiveInt,
  body: nonEmptyText(MAX_NOTE_LENGTH),
  /** 無ければ、refined-interactive・researched の決まった文 */
  note: v.optional(v.picklist(["leftovers", "continued", "continue-held"])),
});

/**
 * refined-interactive・researched の決まった文か、範囲の外にした仕事の知らせか、分けた PR の残りを続けるか人を待つかの知らせ。受け手は、同じ Issue・回・種類のコメントをもう書いていれば
 * 書かない。影のときは書かずに捨てる
 */
export type CommentRequest = v.InferOutput<typeof CommentRequestSchema>;

export function commentRequestOf({
  issue,
  run,
  body,
  note,
}: Extract<Action, { type: "comment" }>): CommentRequest {
  return { kind: "comment", issue, run, body, ...(note === undefined ? {} : { note }) };
}

export function isCommentRequest(x: unknown): x is CommentRequest {
  return v.is(CommentRequestSchema, x);
}

/** Queues で遅らせられるのは 24 時間まで */
export const MAX_DELAY_SECONDS = 24 * 60 * 60;

export const DEFAULT_RETRY_AFTER_SECONDS = 60;

/** 5xx・通信の失敗が、この回数続いたら起動をあきらめ、人の番にする */
export const MAX_FIRE_FAILURES = limitOf("fire-failures");

export const MAX_BACKOFF_SECONDS = 15 * 60;

/** 空の文字列も null にする */
const filled = orNull(nonEmptyText());

/** オーケストレーターと D1 で、同じ依頼を 1 行にまとめる鍵 */
export function fireKey(r: FireRequest): string {
  return `${r.issue}:${r.run}:${r.job}`;
}

export function isFireRequest(x: unknown): x is FireRequest {
  return v.is(FireRequestSchema, x);
}

export function isReadyRequest(x: unknown): x is ReadyRequest {
  return v.is(ReadyRequestSchema, x);
}

/** `GET /repos/{owner}/{repo}/pulls/{n}` の答えから、Ready にしてよいかを決める。stale は古い頼み */
export type ReadyCheck = { kind: "go"; nodeId: string } | { kind: "done" } | { kind: "stale" };

/** まだ頼みの Issue のブランチ（会話で進めた PR なら、受け持てる形）で、next:human が無い */
const stillBound = (request: ReadyRequest, json: unknown, pull: Pull, naming: Naming): boolean =>
  request.issue === request.pr
    ? stillAttended(json, naming)
    : issueOfBranch(pull.head.ref, naming) === request.issue && !markedHuman(pull);

export function readyCheck(
  request: ReadyRequest,
  pull: unknown,
  naming: Naming = DEFAULT_NAMING,
): ReadyCheck {
  const r = readShape(pullShape, pull);
  if (r === null || r.state !== "open" || !ownPull(r) || !stillBound(request, pull, r, naming)) {
    return { kind: "stale" };
  }
  if (r.head.sha !== request.sha) return { kind: "stale" };
  if (r.draft !== true) return { kind: "done" };
  return r.node_id === null || r.node_id === ""
    ? { kind: "stale" }
    : { kind: "go", nodeId: r.node_id };
}

/** draft を外す GraphQL の mutation（REST には無い）。変数 id は PR の node_id */
export const MARK_READY_MUTATION =
  "mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } } }";

/** MARK_READY_MUTATION の答え */
const markReadyAnswer = record({
  errors: rows(nested({ type: filled, message: filled })),
  data: nested({
    markPullRequestReadyForReview: nested({
      pullRequest: nested({ isDraft: orNull(v.boolean()) }),
    }),
  }),
});

/** GraphQL は 200 でも errors があれば失敗 */
export function markedReady(body: unknown): boolean {
  const r = readShape(markReadyAnswer, body);
  if (r === null || r.errors.length > 0) return false;
  return r.data.markPullRequestReadyForReview.pullRequest.isDraft === false;
}

export type GraphqlError = { type: string | null; message: string | null };

export const MAX_GRAPHQL_MESSAGE = 200;

/** 文は PR の node_id などを含みうるが、本文・秘密の値は含まない（GitHub が返す誤りの文）ので、長さだけ切って残す */
export function graphqlError(body: unknown): GraphqlError | null {
  const [first] = readShape(markReadyAnswer, body)?.errors ?? [];
  if (first === undefined) return null;
  return {
    type: first?.type ?? null,
    message: first?.message?.slice(0, MAX_GRAPHQL_MESSAGE) ?? null,
  };
}

/**
 * GitHub への写しのキューで、受け直しをあきらめる受け取りの回数（wrangler.jsonc の routines-metrics-github-sync の
 * max_retries と同じ。test/core/harden.test.ts が確かめる）。この回数めの受け取りでまだ受け直すなら、あきらめたとして残す
 * （キューが黙って捨てる前に、結果を残すため）
 */
export const GITHUB_SYNC_MAX_ATTEMPTS = limitOf("github-sync-attempts");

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

/** 1 つでも名前の読めない行があれば、全体を読めないとする */
const labelRows = v.array(
  v.pipe(
    record({ name: v.string() }),
    v.transform((label) => label.name),
  ),
);

/**
 * `POST`・`GET /repos/{owner}/{repo}/issues/{n}/labels` の答え（付いているラベルの配列）から名前を取り出す。読めなければ null
 * （外す一覧を絞らない）
 */
export function labelNames(body: unknown): string[] | null {
  return readShape(labelRows, body);
}

export function isLabelSync(x: unknown): x is LabelSync {
  return v.is(LabelSyncSchema, x);
}

/**
 * 指示の文は入れない（起動したセッションでは、渡した中身は信頼できないデータとして扱われる。何をするかは Routine の指示文に書く）。
 * repository は、Routine が自分の取り出したリポジトリと比べ、別のリポジトリの Routine に届いた起動で回を取らないためのもの
 * （Routine の環境の URL にリポジトリの頭を入れずに済ませる）
 */
export function fireText(fire: {
  issue: number;
  run: number;
  repository: string;
  claimUrl: string;
  claimToken: string;
}): string {
  return JSON.stringify({
    issue: fire.issue,
    run: fire.run,
    repository: fire.repository,
    claim_url: fire.claimUrl,
    claim_token: fire.claimToken,
  });
}

const clampDelay = (seconds: number): number =>
  Math.min(MAX_DELAY_SECONDS, Math.max(1, Math.ceil(seconds)));

/** Retry-After（秒数か HTTP の日付。英字を含むかで見分ける）を、待つ秒数（1 秒から 24 時間）に直す */
export function retryAfterSeconds(header: string | null, now: number): number {
  const value = header?.trim() ?? "";
  if (/^\d+(?:\.\d+)?$/u.test(value)) return clampDelay(Number(value));
  if (!/[A-Za-z]/u.test(value)) return DEFAULT_RETRY_AFTER_SECONDS;
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return DEFAULT_RETRY_AFTER_SECONDS;
  return clampDelay((at - now) / 1000);
}

export function backoffSeconds(failures: number): number {
  return Math.min(MAX_BACKOFF_SECONDS, 30 * 2 ** Math.max(0, failures - 1));
}

/** rate-limited は待ってやり直す・retry は間を空けてやり直す・fatal はやり直しても無駄 */
type FireStatusKind = "fired" | "rate-limited" | "retry" | "fatal";

export function classifyFireStatus(status: number): FireStatusKind {
  if (status >= 200 && status < 300) return "fired";
  if (status === 429) return "rate-limited";
  if (status >= 500 || status === 408) return "retry";
  return "fatal";
}

const fireAnswer = nested({ claude_code_session_id: filled, claude_code_session_url: filled });

export function parseFireResponse(body: unknown): {
  sessionId: string | null;
  sessionUrl: string | null;
} {
  const r = v.parse(fireAnswer, body);
  return { sessionId: r.claude_code_session_id, sessionUrl: r.claude_code_session_url };
}

type GithubResponse = {
  status: number;
  retryAfter: string | null;
  rateLimitRemaining: string | null;
  rateLimitReset: string | null;
};

export type GithubVerdict =
  | { kind: "ok" }
  | { kind: "retry"; delaySeconds: number }
  | { kind: "fatal" };

/** 403 は、残りが 0（1 つめの上限）か、Retry-After が付いた（2 つめの上限）ときだけ上限として待つ */
function isRateLimited(r: GithubResponse): boolean {
  if (r.status === 429) return true;
  return r.status === 403 && (r.rateLimitRemaining === "0" || r.retryAfter !== null);
}

function rateLimitDelaySeconds(r: GithubResponse, now: number): number {
  if (r.retryAfter !== null) return retryAfterSeconds(r.retryAfter, now);
  const reset = Number(r.rateLimitReset);
  return Number.isFinite(reset) && reset > 0
    ? clampDelay(reset - now / 1000)
    : DEFAULT_RETRY_AFTER_SECONDS;
}

/** ラベルを外すときの 404 は「もう付いていない」なので成功に数える（同じ写しを 2 回受けても結果を同じにする） */
export function classifyGithubResponse(
  r: GithubResponse,
  removing: boolean,
  attempts: number,
  now: number,
): GithubVerdict {
  if ((r.status >= 200 && r.status < 300) || (removing && r.status === 404)) return { kind: "ok" };
  if (isRateLimited(r)) return { kind: "retry", delaySeconds: rateLimitDelaySeconds(r, now) };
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

const RFC3339 = /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/u;

const isRateLimitHeader = (name: string): boolean =>
  name === "retry-after" || RATE_LIMIT_PREFIXES.some((p) => name.startsWith(p));

const nonNegativeInt = (value: string): number | null => {
  const trimmed = value.trim();
  if (!/^\d+$/u.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) ? n : null;
};

/** 整数は、10^12 以上をエポックのミリ秒・10^9 以上をエポックの秒・それ未満を今からの秒数と読む */
export function rateLimitResetAt(value: string, now: number): number | null {
  const trimmed = value.trim();
  if (RFC3339.test(trimmed)) {
    const at = Date.parse(trimmed);
    return Number.isFinite(at) ? at : null;
  }
  const n = nonNegativeInt(trimmed);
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
    resetAt: first(RESET_HEADERS, (header) => rateLimitResetAt(header, now)),
  };
}
