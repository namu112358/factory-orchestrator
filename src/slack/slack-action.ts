import { DIRECTOR_NAME, isShadow } from "../director/contract.ts";
/**
 * Slack の「答えた・続ける」のボタン（docs/runbooks/slack.md）。受け口は押しを確かめて GITHUB_SYNC_QUEUE に積むだけにし
 * （Slack は 3 秒で答えを待つのをやめる）、受け手が GitHub の needs:* を外す。指揮の番は、外れた出来事（unlabeled）で動く。
 */
import {
  classifyGithubResponse,
  DEFAULT_RETRY_AFTER_SECONDS,
  GITHUB_SYNC_MAX_ATTEMPTS,
  writeResult,
  type WriteResult,
} from "../dispatch/core/dispatch.ts";
import { repositoryOf } from "../repository/repository.ts";
import {
  continuedText,
  continuePress,
  ephemeral,
  isSlackContinue,
  REFUSAL_TEXT,
  releaseLabel,
  slackContinue,
  type SlackContinue,
  verifySlackSignature,
} from "./core/slack-action.ts";
import { isSlackAnswer } from "./core/slack-answer.ts";
import { handleAnswerPayload, handleSlackAnswer } from "./slack-answer.ts";
import { handleConsultPayload } from "./slack-consult.ts";
import {
  CALL_TIMEOUT_MS,
  defaultDeps,
  EDGE_TIMEOUT_MS,
  githubApi,
  githubHeaders,
  refusalOf,
  releaseKey,
  REPOSITORY,
  type SlackActionDeps,
  type SlackActionEnv,
  takeKey,
  tellPresser,
} from "./slack-edge.ts";
import type { NoticeDirector } from "./slack.ts";

export const SLACK_UPDATE_URL = "https://slack.com/api/chat.update";

/**
 * 断る応答を作る。理由の印を付けて数えるのは ingest（src/ingest/rejection.ts）で、slack は ingest を読めない（モジュールの向き）ので、
 * src/index.ts が渡す
 */
export type SlackReject = (
  error: string,
  status: number,
  reason: "not-configured" | "no-signature" | "too-large" | "bad-signature",
) => Response;

/** Slack の block_actions の payload は、元のメッセージのブロックを含むので数十 KB になりうる */
const MAX_BODY_BYTES = 256 * 1024;

const encoder = new TextEncoder();

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * `POST /slack`。署名が合わない・時刻が離れている・秘密の値が無い要求は 401。このボタンの押しでなければ 200 で何もしない。
 * 断るときは GitHub に何も書かず、押した人にだけ見える文で答える。古さ（まだ人の番か）は受け手が書く前に確かめる
 */
export async function handleSlackRequest(
  request: Request,
  env: SlackActionEnv,
  deps: Partial<SlackActionDeps> & { reject: SlackReject },
): Promise<Response> {
  const d = { ...defaultDeps(), ...deps };
  if (!env.SLACK_SIGNING_SECRET) return deps.reject("受けていません", 401, "not-configured");
  const timestamp = request.headers.get("x-slack-request-timestamp");
  const signature = request.headers.get("x-slack-signature");
  if (timestamp === null || signature === null) {
    return deps.reject("署名がありません", 401, "no-signature");
  }
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) {
    return deps.reject("本文が大きすぎます", 413, "too-large");
  }
  const body = await request.text();
  const verified = await verifySlackSignature({
    secret: env.SLACK_SIGNING_SECRET,
    timestamp,
    signature,
    body,
    now: d.now(),
    hmac: hmacHex,
  });
  if (!verified) return deps.reject("署名が合いません", 401, "bad-signature");
  const payload = new URLSearchParams(body).get("payload");
  const answered = await handleAnswerPayload(payload, env, d);
  if (answered !== null) return answered;
  const consulted = await handleConsultPayload(payload, env, d);
  if (consulted !== null) return consulted;
  const press = continuePress(payload);
  if (press === null) return new Response(null, { status: 200 });
  const refusal = await refusalOf(env, { user: press.user, issue: press.value.issue }, d);
  if (refusal !== null) {
    await tellPresser(d, press.responseUrl, REFUSAL_TEXT[refusal], EDGE_TIMEOUT_MS);
    return Response.json(ephemeral(REFUSAL_TEXT[refusal]));
  }
  await env.GITHUB_SYNC_QUEUE.send(slackContinue(press));
  return new Response(null, { status: 200 });
}

/** 理由に合うラベルだけを外す。もう無い（404）は外せたものとする */
async function removeLabel(
  env: SlackActionEnv,
  press: SlackContinue,
  attempts: number,
  d: SlackActionDeps,
): Promise<{ result: WriteResult; delaySeconds: number }> {
  const token = env.GITHUB_WRITE_TOKEN;
  const repository = env.GITHUB_REPOSITORY ?? "";
  if (!token || !REPOSITORY.test(repository)) return { result: "gave-up", delaySeconds: 0 };
  const label = encodeURIComponent(releaseLabel(press.wait));
  const response = await d.fetch(
    `${githubApi(env)}/repos/${repository}/issues/${press.issue}/labels/${label}`,
    {
      method: "DELETE",
      headers: githubHeaders(token),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    },
  );
  await response.body?.cancel();
  const h = response.headers;
  const verdict = classifyGithubResponse(
    {
      status: response.status,
      retryAfter: h.get("retry-after"),
      rateLimitRemaining: h.get("x-ratelimit-remaining"),
      rateLimitReset: h.get("x-ratelimit-reset"),
    },
    true,
    attempts,
    d.now(),
  );
  const delaySeconds = verdict.kind === "retry" ? verdict.delaySeconds : 0;
  return { result: writeResult(verdict, "written", attempts), delaySeconds };
}

/**
 * 押した DM が slack_notices にあり、channel・ts が残っていれば（前からある DM には無い）、ボタンを消した文に書き換える。
 * 失敗しても、外したラベルは戻さない
 */
async function updateDm(env: SlackActionEnv, press: SlackContinue, d: SlackActionDeps) {
  const token = env.SLACK_BOT_TOKEN;
  if (!token || press.channel === null || press.ts === null) return;
  try {
    const row = await env.DB.prepare(
      `SELECT channel, ts FROM slack_notices
       WHERE repository = ? AND kind = 'dm' AND channel = ? AND ts = ? LIMIT 1`,
    )
      .bind(repositoryOf(env), press.channel, press.ts)
      .first<{ channel: string; ts: string }>();
    if (!row) return;
    const text = continuedText(press.issue, press.wait, press.user);
    const response = await d.fetch(SLACK_UPDATE_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json; charset=utf-8",
      },
      body: JSON.stringify({
        channel: row.channel,
        ts: row.ts,
        text,
        blocks: [{ type: "section", text: { type: "mrkdwn", text } }],
      }),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    const answer: unknown = await response.json().catch(() => null);
    if (!response.ok || (answer as { ok?: unknown } | null)?.ok !== true) {
      console.error("元の DM を書き換えられませんでした", press.issue, response.status);
    }
  } catch (error) {
    console.error("元の DM を書き換えられませんでした", press.issue, error);
  }
}

type Step = { kind: "written" | "left" | "gave-up" } | { kind: "retry"; delaySeconds: number };

async function pressOnce(
  env: SlackActionEnv,
  press: SlackContinue,
  attempts: number,
  d: SlackActionDeps & { director: NoticeDirector },
): Promise<Step> {
  if (!(await d.director.isHumanEntry(press.issue, press.entry))) {
    await tellPresser(d, press.responseUrl, REFUSAL_TEXT.left, CALL_TIMEOUT_MS);
    return { kind: "left" };
  }
  const removed = await removeLabel(env, press, attempts, d);
  if (removed.result === "retry") return { kind: "retry", delaySeconds: removed.delaySeconds };
  if (removed.result === "gave-up") {
    console.error("Slack の押しで、ラベルを外すのをあきらめました", press.issue, press.wait);
    return { kind: "gave-up" };
  }
  await updateDm(env, press, d);
  return { kind: "written" };
}

/**
 * GITHUB_SYNC_QUEUE の「答えた・続ける」の受け手（handleSlackPress から渡される）。押しの鍵を D1 で取ってから書くので、
 * 同じ押しが 2 回届いても外すのは 1 回。外せずに受け直す・あきらめるときは鍵を戻し、受け直しや押し直しで書けるようにする
 */
async function handleSlackContinue(
  message: Message<unknown>,
  press: SlackContinue,
  env: SlackActionEnv,
  deps: Partial<SlackActionDeps> = {},
): Promise<void> {
  if (isShadow(env.DIRECTOR_MODE)) {
    console.warn("影なので、Slack の押しを GitHub に書かずに捨てます", press.issue);
    message.ack();
    return;
  }
  const d = {
    ...defaultDeps(),
    ...deps,
    director: deps.director ?? env.DIRECTOR.getByName(DIRECTOR_NAME),
  };
  let taken: boolean;
  try {
    taken = await takeKey(env, press, "continue", d.now());
  } catch (error) {
    console.error("押しの鍵を取れませんでした", press.issue, error);
    message.retry({ delaySeconds: DEFAULT_RETRY_AFTER_SECONDS });
    return;
  }
  if (!taken) {
    message.ack();
    return;
  }
  let step: Step;
  try {
    step = await pressOnce(env, press, message.attempts, d);
  } catch (error) {
    console.error("Slack の押しを書けませんでした", press.issue, error);
    step =
      message.attempts >= GITHUB_SYNC_MAX_ATTEMPTS
        ? { kind: "gave-up" }
        : { kind: "retry", delaySeconds: DEFAULT_RETRY_AFTER_SECONDS };
  }
  // 古い押し（left）の鍵は戻さない: 人の番を出た入りは今の番に戻らないので、押し直しても書くことは無い
  if (step.kind === "retry" || step.kind === "gave-up") await releaseKey(env, press);
  if (step.kind === "retry") message.retry({ delaySeconds: step.delaySeconds });
  else message.ack();
}

/**
 * GITHUB_SYNC_QUEUE に積まれた Slack の押し（「続ける」「答える」）を受けたら true。
 * src/index.ts が GitHub への写しの受け手（src/dispatch/github-sync.ts）に渡す（dispatch は slack を読めない）
 */
export async function handleSlackPress(
  message: Message<unknown>,
  env: SlackActionEnv,
  deps: Partial<SlackActionDeps> = {},
): Promise<boolean> {
  const body = message.body;
  if (isSlackContinue(body)) await handleSlackContinue(message, body, env, deps);
  else if (isSlackAnswer(body)) await handleSlackAnswer(message, body, env, deps);
  else return false;
  return true;
}
