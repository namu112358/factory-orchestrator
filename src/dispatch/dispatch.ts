import {
  DIRECTOR_NAME,
  isShadow,
  type BeginFire,
  type BeginLabel,
  type FireOutcome,
  type FireResult,
} from "../director/contract.ts";
import type { Action } from "../flow/core/types.ts";
import { GITHUB_API_VERSION } from "../github/api.ts";
import { namingOf } from "../repository/naming.ts";
import { repositoryOf } from "../repository/repository.ts";
import { isSlackContinue } from "../slack/core/slack-action.ts";
import { isSlackAnswer } from "../slack/core/slack-answer.ts";
import { handleSlackContinue } from "../slack/slack-action.ts";
import { handleSlackAnswer } from "../slack/slack-answer.ts";
import type { NoticeDirector } from "../slack/slack.ts";
import {
  classifyFireStatus,
  classifyGithubResponse,
  DEFAULT_RETRY_AFTER_SECONDS,
  fireText,
  graphqlError,
  isFireRequest,
  isLabelSync,
  labelNames,
  isReadyRequest,
  isCommentRequest,
  isStatusRequest,
  MARK_READY_MUTATION,
  markedReady,
  parseFireResponse,
  readyCheck,
  retryAfterSeconds,
  fireRateLimit,
  writeResult,
  type FireRequest,
  type GithubVerdict,
  type GraphqlError,
  type LabelSync,
  type ReadyRequest,
  type CommentRequest,
  type StatusRequest,
  type WriteResult,
} from "./core/dispatch.ts";
import { portOf } from "./core/ports.ts";
import { portBookOf } from "./ports.ts";

/** 起動の依頼のキューの名前（wrangler.jsonc の queues。1 つめのリポジトリの名前。受け手は名前の終わりで見分ける: src/repository/core/queues.ts） */
export const FIRE_QUEUE_NAME = "routines-metrics-fire";
/** GitHub への写しのキューの名前（wrangler.jsonc の queues。1 つめのリポジトリの名前。受け手は名前の終わりで見分ける: src/repository/core/queues.ts） */
export const GITHUB_SYNC_QUEUE_NAME = "routines-metrics-github-sync";

/** `/fire` に付ける API の版 */
const ANTHROPIC_VERSION = "2023-06-01";
const CALL_TIMEOUT_MS = 30_000;

/**
 * 影でないとき（`DIRECTOR_MODE` が "live"）に、指揮が決めた「すること」をキューに送る口。
 * Routine の起動の依頼は FIRE_QUEUE へ、ラベルの写しと PR を Ready にする頼みは GITHUB_SYNC_QUEUE へ送る。
 * 指揮は、ここが例外を投げたとき（キューに渡せたかが分からない）同じ「すること」をもう一度渡す。受け手が重複を捨てる
 * （起動は Issue・回・仕事で 1 回だけ。ラベルの写しは何度しても結果が同じ）。D1 に書けないだけなら、送り直さない。
 * 指揮は 1 回に 50 行の記録から集めて渡すので、sendBatch の上限（100 件）に当たらない。
 */
export async function sendActions(env: Env, actions: readonly Action[]): Promise<void> {
  const fires: MessageSendRequest<FireRequest>[] = [];
  const labels: MessageSendRequest<LabelSync | ReadyRequest | StatusRequest | CommentRequest>[] =
    [];
  for (const a of actions) {
    if (a.type === "fire") fires.push({ body: { issue: a.issue, run: a.run, job: a.job } });
    else if (a.type === "ready") {
      labels.push({ body: { kind: "ready", issue: a.issue, pr: a.pr, sha: a.sha } });
    } else if (a.type === "status") {
      labels.push({ body: { kind: "status", issue: a.issue, name: a.name } });
    } else if (a.type === "comment") {
      labels.push({ body: { kind: "comment", issue: a.issue, run: a.run, body: a.body } });
    } else if (a.seq === undefined) console.error("番号の無いラベルの写しは送りません", a);
    else labels.push({ body: { issue: a.issue, add: a.add, remove: a.remove, seq: a.seq } });
  }
  if (fires.length > 0) await env.FIRE_QUEUE.sendBatch(fires);
  if (labels.length > 0) await env.GITHUB_SYNC_QUEUE.sendBatch(labels);
}

/** 起動の受け手が指揮に聞く口（テストで、別の名前の指揮に差し替える） */
export type FireDirector = {
  beginFire(request: FireRequest): Promise<BeginFire>;
  dropFire(request: FireRequest): Promise<void>;
  fireResult(request: FireRequest, result: FireResult): Promise<FireOutcome>;
};

/**
 * 写しの受け手が指揮に聞く口（テストで、別の名前の指揮に差し替える）。
 * endLabel の gaveUp: 写しをあきらめた（`GET /state` に出す）。
 * readyFailed: PR を Ready にするのをあきらめた（人待ちにする）
 */
export type LabelDirector = {
  beginLabel(sync: LabelSync): Promise<BeginLabel>;
  endLabel(sync: LabelSync, written: boolean, gaveUp?: boolean): Promise<void>;
  readyFailed(request: ReadyRequest): Promise<void>;
};

/** httpStatus: 最後に受けた応答の状態 */
type WriteOutcome = {
  verdict: GithubVerdict;
  detail: "written" | "unchanged" | "stale";
  httpStatus: number | null;
  graphql: GraphqlError | null;
};

const failedCall = (error: unknown, what: string): WriteOutcome => {
  console.error(what, error);
  return {
    verdict: { kind: "retry", delaySeconds: DEFAULT_RETRY_AFTER_SECONDS },
    detail: "written",
    httpStatus: null,
    graphql: null,
  };
};

/**
 * 書き込みの結果を D1 の github_writes に 1 行残す。書けなくても、写しの受け手は止めない（記録は要の道に入れない。ログに残すだけ）。
 * 本文・秘密の値は残さない。
 */
async function recordWrite(
  env: Env,
  row: {
    issue: number;
    kind: "label" | "ready";
    seq?: number;
    pr?: number;
    sha?: string;
    result: WriteResult;
    httpStatus: number | null;
    graphql: GraphqlError | null;
    attempts: number;
    at: number;
  },
): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT INTO github_writes
         (id, issue, kind, seq, pr, sha, result, http_status, graphql_error_type,
          graphql_error_message, attempts, at, repository)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        crypto.randomUUID(),
        row.issue,
        row.kind,
        row.seq ?? null,
        row.pr ?? null,
        row.sha ?? null,
        row.result,
        row.httpStatus,
        row.graphql?.type ?? null,
        row.graphql?.message ?? null,
        row.attempts,
        row.at,
        repositoryOf(env),
      )
      .run();
  } catch (error) {
    console.error("書き込みの結果を D1 に残せませんでした", row.kind, row.issue, error);
  }
}

/** 受け手が外に出るときに使うもの（テストで、偽の `/fire`・偽の GitHub に差し替える） */
export type Deps = {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  now: () => number;
};

const defaultDeps = (): Deps => ({ fetch: (input, init) => fetch(input, init), now: Date.now });

/**
 * 起動の依頼の受け手。指揮に始めてよいかを聞き、`/fire` を呼び、結果を指揮に渡す。
 * 影（`DIRECTOR_MODE` が "live" でない）のときは、live の間に積まれて遅れて届いた依頼でも `/fire` を呼ばず、
 * 捨てたことを指揮に残して受け取る（止めるつもりで影へ戻したときに、外へ出さないため）。
 * 429 は Retry-After の時間だけ遅らせて受け直す（依頼は消さない）。5xx・通信の失敗は、指揮が決める間を空けて受け直す。
 * 指揮が起動をあきらめた・もう起動した・その回をもう待っていない依頼は、受け取って終える。
 */
export async function handleFireBatch(
  batch: MessageBatch<unknown>,
  env: Env,
  deps: Partial<Deps> & { director?: FireDirector } = {},
): Promise<void> {
  const d = { ...defaultDeps(), ...deps };
  const director = deps.director ?? env.DIRECTOR.getByName(DIRECTOR_NAME);
  for (const message of batch.messages) {
    if (!isFireRequest(message.body)) {
      console.error("起動の依頼の形が合いません", message.id);
      message.ack();
      continue;
    }
    try {
      if (isShadow(env.DIRECTOR_MODE)) {
        console.warn("影なので、起動の依頼を呼ばずに捨てます", message.body);
        await director.dropFire(message.body);
        message.ack();
        continue;
      }
      await fireOne(message as Message<FireRequest>, env, director, d);
    } catch (error) {
      console.error("起動の依頼を処理できませんでした", message.id, error);
      message.retry({ delaySeconds: DEFAULT_RETRY_AFTER_SECONDS });
    }
  }
}

async function fireOne(
  message: Message<FireRequest>,
  env: Env,
  director: FireDirector,
  d: Deps,
): Promise<void> {
  const request = message.body;
  const begin = await director.beginFire(request);
  if (!begin.go) {
    if (begin.reason === "busy") message.retry({ delaySeconds: begin.retryAfterSeconds });
    else message.ack();
    return;
  }
  const result = await callFire(env, request, begin.port, d);
  const outcome = await director.fireResult(request, {
    ...result,
    attemptId: begin.attemptId,
    port: begin.port,
  });
  if (outcome.delaySeconds === null) message.ack();
  else message.retry({ delaySeconds: outcome.delaySeconds });
}

/**
 * `/fire` を 1 回呼ぶ。送り先とトークンは、指揮が決めた起動の口（port）から引く。口・`/claim` の送り先が置かれていなければ
 * （指揮が決めた後に設定が変わったなど）、やり直しても無駄な失敗にする（指揮は、その口を使い切って次の口に移る）
 */
async function callFire(
  env: Env,
  request: FireRequest,
  port: string,
  d: Deps,
): Promise<FireResult> {
  const target = portOf(port, portBookOf(env));
  const calledAt = d.now();
  if (!target || !env.WORKER_PUBLIC_URL) {
    console.error("`/fire` の送り先・トークン・Worker の URL のどれかが置かれていません");
    return { kind: "error", retryable: false, calledAt, httpStatus: null };
  }
  const { url, token } = target;
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    "anthropic-version": ANTHROPIC_VERSION,
    "content-type": "application/json",
  };
  if (env.ROUTINE_FIRE_BETA) headers["anthropic-beta"] = env.ROUTINE_FIRE_BETA;
  const claimUrl = new URL("/claim", env.WORKER_PUBLIC_URL).href;
  let response: Response;
  try {
    response = await d.fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: fireText(request.issue, request.run, claimUrl) }),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
  } catch (error) {
    console.error("`/fire` を呼べませんでした", error);
    return { kind: "error", retryable: true, calledAt, httpStatus: null };
  }
  const kind = classifyFireStatus(response.status);
  const httpStatus = response.status;
  // 上限に関わるヘッダーは、応答を受けたらどの結果でも残す（許可リストの名前だけ）
  const rateLimit = fireRateLimit(response.headers, d.now());
  if (kind === "fired") {
    const body: unknown = await response.json().catch(() => null);
    return { kind: "fired", ...parseFireResponse(body), calledAt, httpStatus, rateLimit };
  }
  await response.body?.cancel();
  if (kind === "rate-limited") {
    const delaySeconds = retryAfterSeconds(response.headers.get("retry-after"), d.now());
    return { kind: "rate-limited", delaySeconds, calledAt, httpStatus, rateLimit };
  }
  console.error("`/fire` が失敗を返しました", response.status);
  return { kind: "error", retryable: kind === "retry", calledAt, httpStatus, rateLimit };
}

/** ラベルの写しでない件（Ready・状態・コメント・Slack の押し）を受けたら true */
async function handleOtherKind(
  message: Message<unknown>,
  env: Env,
  director: LabelDirector,
  d: Deps & { noticeDirector?: NoticeDirector },
): Promise<boolean> {
  const body = message.body;
  if (isSlackContinue(body)) {
    const notice = d.noticeDirector ? { director: d.noticeDirector } : {};
    await handleSlackContinue(message, body, env, { fetch: d.fetch, now: d.now, ...notice });
  } else if (isSlackAnswer(body)) {
    const notice = d.noticeDirector ? { director: d.noticeDirector } : {};
    await handleSlackAnswer(message, body, env, { fetch: d.fetch, now: d.now, ...notice });
  } else if (isReadyRequest(body)) await handleReady(message, body, env, director, d);
  else if (isStatusRequest(body)) await handleStatus(message, body, env, d);
  else if (isCommentRequest(body)) await handleComment(message, body, env, d);
  else return false;
  return true;
}

/**
 * GitHub への写しの受け手（GitHub の REST API）。
 * 書く前に指揮に聞き（beginLabel）、もっと新しい写しがある・もう書いた写しは捨てる。同じ Issue の別の写しを書いている間は後で受け直す。
 * 書き終えたら（書けなくても）指揮に知らせる（endLabel）。いちばん新しい写しだけを書くので、
 * 5xx で遅れた古い写しが、新しい写しの後に GitHub を上書きすることはない。
 * 影のときは、live の間に積まれて遅れて届いた写しでも GitHub に書かず、捨てたことを記録（ログ）に残して受け取る。
 * 外すときの 404（もう付いていない）は成功に数え、付けるのは付いていても同じ結果なので、同じ写しを 2 回受けても結果は同じ。
 * 上限と 5xx は遅らせて受け直す。ほかの失敗はやり直しても無駄なので、記録して受け取る。
 * あきらめた写しは、指揮に知らせて `GET /state` に出す（人待ちにはしない。人待ちの写しも、同じ理由で書けないことが多いため）。
 * 書き終えないまま時間が過ぎた写しは、次の見直しで送り直す。
 * 結果は、受け取るたびに D1 の github_writes に残す（後回しにした受け取りは残さない）。
 */
export async function handleGithubSyncBatch(
  batch: MessageBatch<unknown>,
  env: Env,
  deps: Partial<Deps> & { director?: LabelDirector; noticeDirector?: NoticeDirector } = {},
): Promise<void> {
  const d = { ...defaultDeps(), ...deps };
  const director = deps.director ?? env.DIRECTOR.getByName(DIRECTOR_NAME);
  for (const message of batch.messages) {
    if (await handleOtherKind(message, env, director, d)) continue;
    if (!isLabelSync(message.body)) {
      console.error("ラベルの写しの形が合いません", message.id);
      message.ack();
      continue;
    }
    if (isShadow(env.DIRECTOR_MODE)) {
      console.warn("影なので、ラベルの写しを GitHub に書かずに捨てます", message.body);
      message.ack();
      continue;
    }
    const sync = message.body;
    let begin: BeginLabel;
    try {
      begin = await director.beginLabel(sync);
    } catch (error) {
      console.error("指揮に写してよいかを聞けませんでした", message.id, error);
      message.retry({ delaySeconds: DEFAULT_RETRY_AFTER_SECONDS });
      continue;
    }
    const record = { issue: sync.issue, kind: "label" as const, seq: sync.seq };
    if (!begin.go) {
      if (begin.reason === "busy") {
        message.retry({ delaySeconds: begin.retryAfterSeconds });
        continue;
      }
      await recordWrite(env, {
        ...record,
        result: "stale",
        httpStatus: null,
        graphql: null,
        attempts: message.attempts,
        at: d.now(),
      });
      message.ack();
      continue;
    }
    let outcome: WriteOutcome;
    try {
      outcome = await syncLabels(env, sync, message.attempts, d);
    } catch (error) {
      outcome = failedCall(error, "GitHub に写せませんでした");
    }
    const result = writeResult(outcome.verdict, outcome.detail, message.attempts);
    try {
      await director.endLabel(sync, result === "written", result === "gave-up");
    } catch (error) {
      // 書く手の印は LABEL_LEASE_MS で切れる。書けた印が残らないだけなので、写しは受け取ってよい
      console.error("書き終えたことを指揮に知らせられませんでした", message.id, error);
    }
    await recordWrite(env, {
      ...record,
      result,
      httpStatus: outcome.httpStatus,
      graphql: null,
      attempts: message.attempts,
      at: d.now(),
    });
    if (result === "retry" && outcome.verdict.kind === "retry") {
      message.retry({ delaySeconds: outcome.verdict.delaySeconds });
    } else {
      if (result === "gave-up") console.error("GitHub への写しをあきらめました", message.id);
      message.ack();
    }
  }
}

const REPOSITORY = /^[\w.-]+\/[\w.-]+$/;

/**
 * PR を Ready for Review にする頼みを受ける（GitHub への写しのキュー）。影のときは書かずに捨てる。
 * PR を読み、まだ Issue のブランチ（このリポジトリのもの）で開いていて、頭の commit が頼みの sha で、draft のときだけ、GraphQL の
 * markPullRequestReadyForReview を呼ぶ（REST では draft を外せない）。もう Ready・古い頼みは、何もせずに受け取る。
 * 上限と 5xx は遅らせて受け直す。ほかの失敗はやり直しても無駄なので、あきらめる。あきらめたら指揮に知らせ、人待ちにする
 * （Mergify は draft を入れないので、待ってもマージされない）。結果は、受け取るたびに D1 の github_writes に残す
 * （GraphQL の誤りの種類と文の先頭も）。
 */
async function handleReady(
  message: Message<unknown>,
  request: ReadyRequest,
  env: Env,
  director: LabelDirector,
  d: Deps,
): Promise<void> {
  if (isShadow(env.DIRECTOR_MODE)) {
    console.warn("影なので、PR を Ready にせずに捨てます", request);
    message.ack();
    return;
  }
  let outcome: WriteOutcome;
  try {
    outcome = await markReady(env, request, message.attempts, d);
  } catch (error) {
    outcome = failedCall(error, "PR を Ready にできませんでした");
  }
  const result = writeResult(outcome.verdict, outcome.detail, message.attempts);
  await recordWrite(env, {
    issue: request.issue,
    kind: "ready",
    pr: request.pr,
    sha: request.sha,
    result,
    httpStatus: outcome.httpStatus,
    graphql: outcome.graphql,
    attempts: message.attempts,
    at: d.now(),
  });
  if (result === "retry" && outcome.verdict.kind === "retry") {
    message.retry({ delaySeconds: outcome.verdict.delaySeconds });
    return;
  }
  if (result === "gave-up") {
    console.error("PR を Ready にするのをあきらめました", request);
    try {
      await director.readyFailed(request);
    } catch (error) {
      // 知らせられなくても、あきらめたことは D1 の github_writes に残る（人待ちには入らない）
      console.error("Ready にするのをあきらめたことを指揮に知らせられませんでした", error);
    }
  }
  message.ack();
}

/**
 * Issue のステータスを書く頼みを受ける（PLAN_WRITE_STATUS が "true" のときだけ届く）。影のときは書かずに捨てる。
 * Issue の PATCH の status に名前を渡す。上限と 5xx は遅らせて受け直し、ほかの失敗はあきらめる。結果は D1 の status_writes に
 * 残す（github_writes の kind は CHECK で label・ready に限られるため。migrations/0024_plan_engine.sql）。ほかの処理は止めない
 */
async function handleStatus(
  message: Message<unknown>,
  request: StatusRequest,
  env: Env,
  d: Deps,
): Promise<void> {
  if (isShadow(env.DIRECTOR_MODE)) {
    console.warn("影なので、ステータスを書かずに捨てます", request);
    message.ack();
    return;
  }
  let outcome: WriteOutcome;
  try {
    const token = env.GITHUB_WRITE_TOKEN;
    if (!token || !REPOSITORY.test(env.GITHUB_REPOSITORY ?? "")) outcome = notConfigured();
    else {
      const api = env.GITHUB_API_URL || "https://api.github.com";
      const call = await githubCall(
        d,
        `${api}/repos/${env.GITHUB_REPOSITORY}/issues/${request.issue}`,
        {
          method: "PATCH",
          headers: { ...githubHeaders(token), "content-type": "application/json" },
          body: JSON.stringify({ status: request.name }),
        },
        message.attempts,
      );
      outcome = {
        verdict: call.verdict,
        detail: "written",
        httpStatus: call.status,
        graphql: null,
      };
    }
  } catch (error) {
    outcome = failedCall(error, "ステータスを書けませんでした");
  }
  const result = writeResult(outcome.verdict, outcome.detail, message.attempts);
  try {
    await env.DB.prepare(
      `INSERT INTO status_writes (id, issue, name, result, http_status, attempts, at, repository)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        crypto.randomUUID(),
        request.issue,
        request.name,
        result,
        outcome.httpStatus,
        message.attempts,
        d.now(),
        repositoryOf(env),
      )
      .run();
  } catch (error) {
    console.error("ステータスの書き込みの結果を D1 に残せませんでした", request.issue, error);
  }
  if (result === "retry" && outcome.verdict.kind === "retry") {
    message.retry({ delaySeconds: outcome.verdict.delaySeconds });
  } else message.ack();
}

/**
 * Issue にコメントを書く頼みを受ける（refined-interactive の決まった文）。影のときは、書かずに、書くはずだった
 * 中身を残して捨てる。同じ Issue・回のコメントを、もう書いていれば（comment_writes）書かない（同じ回で 2 回書かない）。
 * 上限と 5xx は遅らせて受け直し、ほかの失敗はあきらめる。結果は D1 の comment_writes に残す。ほかの処理は止めない
 */
async function handleComment(
  message: Message<unknown>,
  request: CommentRequest,
  env: Env,
  d: Deps,
): Promise<void> {
  if (isShadow(env.DIRECTOR_MODE)) {
    console.warn("影なので、コメントを書かずに捨てます", request);
    message.ack();
    return;
  }
  const repository = repositoryOf(env);
  let outcome: WriteOutcome;
  try {
    const token = env.GITHUB_WRITE_TOKEN;
    if (!token || !REPOSITORY.test(env.GITHUB_REPOSITORY ?? "")) outcome = notConfigured();
    else if (await commentWritten(env, repository, request)) {
      outcome = {
        verdict: { kind: "ok" },
        detail: "unchanged",
        httpStatus: null,
        graphql: null,
      };
    } else {
      const api = env.GITHUB_API_URL || "https://api.github.com";
      const call = await githubCall(
        d,
        `${api}/repos/${env.GITHUB_REPOSITORY}/issues/${request.issue}/comments`,
        {
          method: "POST",
          headers: { ...githubHeaders(token), "content-type": "application/json" },
          body: JSON.stringify({ body: request.body }),
        },
        message.attempts,
      );
      outcome = {
        verdict: call.verdict,
        detail: "written",
        httpStatus: call.status,
        graphql: null,
      };
    }
  } catch (error) {
    outcome = failedCall(error, "コメントを書けませんでした");
  }
  const result = writeResult(outcome.verdict, outcome.detail, message.attempts);
  try {
    await env.DB.prepare(
      `INSERT INTO comment_writes (repository, id, issue, run, result, http_status, attempts, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        repository,
        crypto.randomUUID(),
        request.issue,
        request.run,
        result,
        outcome.httpStatus,
        message.attempts,
        d.now(),
      )
      .run();
  } catch (error) {
    console.error("コメントの書き込みの結果を D1 に残せませんでした", request.issue, error);
  }
  if (result === "retry" && outcome.verdict.kind === "retry") {
    message.retry({ delaySeconds: outcome.verdict.delaySeconds });
  } else message.ack();
}

/** 同じ Issue・回のコメントを、もう書いたか（読めなければ書いていないとして書く） */
async function commentWritten(
  env: Env,
  repository: string,
  request: CommentRequest,
): Promise<boolean> {
  try {
    const row = await env.DB.prepare(
      `SELECT 1 AS found FROM comment_writes
       WHERE repository = ? AND issue = ? AND run = ? AND result = 'written' LIMIT 1`,
    )
      .bind(repository, request.issue, request.run)
      .first();
    return row !== null;
  } catch (error) {
    console.error("書いたコメントを D1 から読めませんでした", request.issue, error);
    return false;
  }
}

function githubHeaders(token: string): Record<string, string> {
  return {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "x-github-api-version": GITHUB_API_VERSION,
    "user-agent": "routines-metrics",
  };
}

async function githubCall(
  d: Deps,
  url: string,
  init: RequestInit,
  attempts: number,
): Promise<{ verdict: GithubVerdict; body: unknown; status: number }> {
  const response = await d.fetch(url, { ...init, signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
  const body: unknown = response.ok ? await response.json().catch(() => null) : null;
  if (!response.ok) await response.body?.cancel();
  const h = response.headers;
  const verdict = classifyGithubResponse(
    {
      status: response.status,
      retryAfter: h.get("retry-after"),
      rateLimitRemaining: h.get("x-ratelimit-remaining"),
      rateLimitReset: h.get("x-ratelimit-reset"),
    },
    false,
    attempts,
    d.now(),
  );
  return { verdict, body, status: response.status };
}

const notConfigured = (): WriteOutcome => {
  console.error("GitHub の書き込みのトークンかリポジトリの名前が置かれていません");
  return { verdict: { kind: "fatal" }, detail: "written", httpStatus: null, graphql: null };
};

async function markReady(
  env: Env,
  request: ReadyRequest,
  attempts: number,
  d: Deps,
): Promise<WriteOutcome> {
  const token = env.GITHUB_WRITE_TOKEN;
  if (!token || !REPOSITORY.test(env.GITHUB_REPOSITORY ?? "")) return notConfigured();
  const api = env.GITHUB_API_URL || "https://api.github.com";
  const headers = githubHeaders(token);
  const read = await githubCall(
    d,
    `${api}/repos/${env.GITHUB_REPOSITORY}/pulls/${request.pr}`,
    { method: "GET", headers },
    attempts,
  );
  const answer = (detail: WriteOutcome["detail"], verdict: GithubVerdict, status: number) => ({
    verdict,
    detail,
    httpStatus: status,
    graphql: null,
  });
  if (read.verdict.kind !== "ok") return answer("written", read.verdict, read.status);
  const check = readyCheck(request, read.body, namingOf(env));
  if (check.kind !== "go") {
    if (check.kind === "stale") console.warn("古い頼みなので、PR を Ready にしません", request);
    return answer(check.kind === "stale" ? "stale" : "unchanged", { kind: "ok" }, read.status);
  }
  const write = await githubCall(
    d,
    `${api}/graphql`,
    {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ query: MARK_READY_MUTATION, variables: { id: check.nodeId } }),
    },
    attempts,
  );
  if (write.verdict.kind !== "ok") return answer("written", write.verdict, write.status);
  if (!markedReady(write.body)) {
    const graphql = graphqlError(write.body);
    console.error("GraphQL の答えが、Ready になったことを示しません", request, graphql?.type);
    return { verdict: { kind: "fatal" }, detail: "written", httpStatus: write.status, graphql };
  }
  return answer("written", { kind: "ok" }, write.status);
}

async function syncLabels(
  env: Env,
  sync: LabelSync,
  attempts: number,
  d: Deps,
): Promise<WriteOutcome> {
  const token = env.GITHUB_WRITE_TOKEN;
  if (!token || !REPOSITORY.test(env.GITHUB_REPOSITORY ?? "")) return notConfigured();
  const base = `${env.GITHUB_API_URL || "https://api.github.com"}/repos/${env.GITHUB_REPOSITORY}/issues/${sync.issue}/labels`;
  const headers = githubHeaders(token);
  let httpStatus: number | null = null;
  // 付けた後に Issue に付いているラベル（POST の答え。付けるものが無ければ GET の答え）。読めなければ null（外す一覧を絞らない）
  let present: string[] | null = null;
  const call = async (url: string, init: RequestInit, removing: boolean) => {
    const response = await d.fetch(url, { ...init, signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
    if (!removing && response.ok) {
      present = labelNames(await response.json().catch(() => null));
    } else {
      await response.body?.cancel();
    }
    // 外すラベルが無い 404 は成功に数えるので、残す状態は前の呼び出し（付けたとき）のものにする
    if (!(removing && response.status === 404) || httpStatus === null) httpStatus = response.status;
    const h = response.headers;
    return classifyGithubResponse(
      {
        status: response.status,
        retryAfter: h.get("retry-after"),
        rateLimitRemaining: h.get("x-ratelimit-remaining"),
        rateLimitReset: h.get("x-ratelimit-reset"),
      },
      removing,
      attempts,
      d.now(),
    );
  };
  const done = (verdict: GithubVerdict): WriteOutcome => ({
    verdict,
    detail: "written",
    httpStatus,
    graphql: null,
  });
  // 付けるのが先、外すのが後（core/dispatch.ts の LabelSync）
  if (sync.add.length > 0) {
    const verdict = await call(
      base,
      {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ labels: sync.add }),
      },
      false,
    );
    if (verdict.kind !== "ok") return done(verdict);
  } else if (sync.remove.length > 0) {
    // 付けるものが無い写し（終わった Issue から番のラベルを外す）は、付いているラベルを先に読む
    // （外す一覧は 5 つあり、付いていないものまで 1 つずつ呼ぶと書く手の印の期限を超えうる）
    const verdict = await call(`${base}?per_page=100`, { method: "GET", headers }, false);
    if (verdict.kind !== "ok") return done(verdict);
  }
  // 外すのは、付けた後にまだ付いているものだけ（外す一覧は 4 つまであり、1 つずつ呼ぶと書く手の印の期限を超えうる）
  const remove = present === null ? sync.remove : sync.remove.filter((l) => present?.includes(l));
  for (const label of remove) {
    const verdict = await call(
      `${base}/${encodeURIComponent(label)}`,
      { method: "DELETE", headers },
      true,
    );
    if (verdict.kind !== "ok") return done(verdict);
  }
  return done({ kind: "ok" });
}
