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
} from "./core/dispatch.ts";
import {
  continuedText,
  continuePress,
  type ContinuePress,
  ephemeral,
  isIssuePerson,
  loginOfSlackId,
  type Refusal,
  REFUSAL_TEXT,
  releaseLabel,
  slackContinue,
  type SlackContinue,
  verifySlackSignature,
} from "./core/slack-action.ts";
import { issueMeta, parseSlackUsers } from "./core/slack.ts";
import { DIRECTOR_NAME, isShadow } from "./director-contract.ts";
import { GITHUB_API_VERSION } from "./github-api.ts";
import { rejectJson } from "./rejection.ts";
import { repositoryOf } from "./repository.ts";
import type { NoticeDirector, SlackEnv } from "./slack.ts";
import { fetchWriter } from "./writer.ts";

export const SLACK_UPDATE_URL = "https://slack.com/api/chat.update";

/** Slack の答えの 3 秒に収めるため、受け口から外へ呼ぶ 1 回の上限は短くする */
const EDGE_TIMEOUT_MS = 800;
const CALL_TIMEOUT_MS = 30_000;
/** Slack の block_actions の payload は、元のメッセージのブロックを含むので数十 KB になりうる */
const MAX_BODY_BYTES = 256 * 1024;

const REPOSITORY = /^[\w.-]+\/[\w.-]+$/;

export type SlackActionEnv = SlackEnv & { SLACK_SIGNING_SECRET?: string };

/** テストで、偽の Slack・偽の GitHub・別の名前の指揮に差し替える */
export type SlackActionDeps = {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  now: () => number;
  director?: NoticeDirector;
};

const defaultDeps = (): SlackActionDeps => ({
  fetch: (input, init) => fetch(input, init),
  now: Date.now,
});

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

const githubHeaders = (token: string) => ({
  accept: "application/vnd.github+json",
  authorization: `Bearer ${token}`,
  "x-github-api-version": GITHUB_API_VERSION,
  "user-agent": "routines-metrics-slack",
});

/** 押した人にだけ見える文を送る。届かなくても押しの扱いは変えない */
async function tellPresser(
  d: SlackActionDeps,
  responseUrl: string | null,
  text: string,
  timeoutMs: number,
): Promise<void> {
  if (responseUrl === null) return;
  try {
    const response = await d.fetch(responseUrl, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify(ephemeral(text)),
      signal: AbortSignal.timeout(timeoutMs),
    });
    await response.body?.cancel();
  } catch (error) {
    console.warn("押した人に文を送れませんでした", error);
  }
}

/** 担当者（いなければ作った人）のログイン名。読めなければ null */
async function issuePeople(
  env: SlackActionEnv,
  issue: number,
  d: SlackActionDeps,
): Promise<string[] | null> {
  const token = env.GITHUB_READ_TOKEN || env.GITHUB_WRITE_TOKEN;
  const repository = env.GITHUB_REPOSITORY ?? "";
  if (!token || !REPOSITORY.test(repository)) return null;
  try {
    const response = await d.fetch(
      `${env.GITHUB_API_URL || "https://api.github.com"}/repos/${repository}/issues/${issue}`,
      { headers: githubHeaders(token), signal: AbortSignal.timeout(EDGE_TIMEOUT_MS) },
    );
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    return issueMeta(await response.json().catch(() => null))?.people ?? null;
  } catch (error) {
    console.warn("押しの Issue を読めませんでした", issue, error);
    return null;
  }
}

/** 通れば null。担当者でなければ、書き込みの権限を聞く（聞けなければ断る側に倒す） */
async function refusalOf(
  env: SlackActionEnv,
  press: ContinuePress,
  d: SlackActionDeps,
): Promise<Refusal | null> {
  const login = loginOfSlackId(parseSlackUsers(env.SLACK_USERS), press.user);
  if (login === null) return "unknown-user";
  const people = await issuePeople(env, press.value.issue, d);
  if (people !== null && isIssuePerson(people, login)) return null;
  const writer = await fetchWriter(env, login, d.fetch, EDGE_TIMEOUT_MS);
  if (writer === true) return null;
  return people === null || writer === null ? "unverified" : "not-allowed";
}

/**
 * `POST /slack`。署名が合わない・時刻が離れている・秘密の値が無い要求は 401。このボタンの押しでなければ 200 で何もしない。
 * 断るときは GitHub に何も書かず、押した人にだけ見える文で答える。古さ（まだ人の番か）は受け手が書く前に確かめる
 */
export async function handleSlackRequest(
  request: Request,
  env: SlackActionEnv,
  deps: Partial<SlackActionDeps> = {},
): Promise<Response> {
  const d = { ...defaultDeps(), ...deps };
  if (!env.SLACK_SIGNING_SECRET) return rejectJson("受けていません", 401, "not-configured");
  const timestamp = request.headers.get("x-slack-request-timestamp");
  const signature = request.headers.get("x-slack-signature");
  if (timestamp === null || signature === null) {
    return rejectJson("署名がありません", 401, "no-signature");
  }
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) {
    return rejectJson("本文が大きすぎます", 413, "too-large");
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
  if (!verified) return rejectJson("署名が合いません", 401, "bad-signature");
  const press = continuePress(new URLSearchParams(body).get("payload"));
  if (press === null) return new Response(null, { status: 200 });
  const refusal = await refusalOf(env, press, d);
  if (refusal !== null) {
    await tellPresser(d, press.responseUrl, REFUSAL_TEXT[refusal], EDGE_TIMEOUT_MS);
    return Response.json(ephemeral(REFUSAL_TEXT[refusal]));
  }
  await env.GITHUB_SYNC_QUEUE.send(slackContinue(press));
  return new Response(null, { status: 200 });
}

/** 取れたら true。もう取られていれば false */
async function takeKey(env: SlackActionEnv, press: SlackContinue, now: number): Promise<boolean> {
  const result = await env.DB.prepare(
    `INSERT OR IGNORE INTO slack_actions (repository, key, kind, issue, at)
     VALUES (?, ?, 'continue', ?, ?)`,
  )
    .bind(repositoryOf(env), press.key, press.issue, now)
    .run();
  return result.meta.changes > 0;
}

/** 戻せなければ、同じ押しはもう書かれない（ログに残す。人は GitHub でラベルを外せる） */
async function releaseKey(env: SlackActionEnv, press: SlackContinue): Promise<void> {
  try {
    await env.DB.prepare("DELETE FROM slack_actions WHERE repository = ? AND key = ?")
      .bind(repositoryOf(env), press.key)
      .run();
  } catch (error) {
    console.error("押しの鍵を戻せませんでした", press.issue, press.key, error);
  }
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
    `${env.GITHUB_API_URL || "https://api.github.com"}/repos/${repository}/issues/${press.issue}/labels/${label}`,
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
 * GITHUB_SYNC_QUEUE の「答えた・続ける」の受け手（src/dispatch.ts から渡される）。押しの鍵を D1 で取ってから書くので、
 * 同じ押しが 2 回届いても外すのは 1 回。外せずに受け直す・あきらめるときは鍵を戻し、受け直しや押し直しで書けるようにする
 */
export async function handleSlackContinue(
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
    taken = await takeKey(env, press, d.now());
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
