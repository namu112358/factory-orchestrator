import { DIRECTOR_NAME, isShadow } from "../director/contract.ts";
/**
 * Slack の「答える」のボタン（docs/runbooks/slack.md）。受け口は署名と押した人を確かめて入力欄を開き、送りを GITHUB_SYNC_QUEUE に
 * 積むだけにする（Slack は 3 秒で答えを待つのをやめる）。受け手が答えを Issue のコメントに書き、「まだ続けない」でなければ、
 * needs:answer を外す「答えた・続ける」の押しを同じキューに積む（外すのは src/slack/slack-action.ts）
 */
import {
  classifyGithubResponse,
  DEFAULT_RETRY_AFTER_SECONDS,
  GITHUB_SYNC_MAX_ATTEMPTS,
  writeResult,
} from "../dispatch/core/dispatch.ts";
import { parseQuestions, type Question } from "./core/questions.ts";
import { ephemeral, loginOfSlackId, REFUSAL_TEXT } from "./core/slack-action.ts";
import {
  ANSWER_TEXT,
  answerComment,
  answerMeta,
  type AnswerMeta,
  answerPress,
  type AnswerPress,
  answerView,
  continueOfAnswer,
  loadingView,
  readSubmission,
  slackAnswer,
  type SlackAnswer,
} from "./core/slack-answer.ts";
import { commentBody, parseSlackUsers } from "./core/slack.ts";
import {
  CALL_TIMEOUT_MS,
  defaultDeps,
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

export const SLACK_VIEWS_OPEN_URL = "https://slack.com/api/views.open";
export const SLACK_VIEWS_UPDATE_URL = "https://slack.com/api/views.update";

/** trigger_id は押してから 3 秒で切れる。押した人の確かめ（GitHub を 2 回まで）の後に呼ぶので短くする */
const OPEN_TIMEOUT_MS = 1_200;

type ViewRef = { id: string; hash: string | null };

/** Slack の views.open・views.update を呼ぶ。開けた（書けた）入力欄を返し、だめなら null */
async function callViews(
  call: { token: string; url: string; body: Record<string, unknown>; timeoutMs: number },
  d: SlackActionDeps,
): Promise<ViewRef | null> {
  const { token, url, body, timeoutMs } = call;
  try {
    const response = await d.fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const answer = (await response.json().catch(() => null)) as {
      ok?: unknown;
      error?: unknown;
      view?: { id?: unknown; hash?: unknown };
    } | null;
    const id = answer?.view?.id;
    if (response.ok && answer?.ok === true && typeof id === "string") {
      return { id, hash: typeof answer.view?.hash === "string" ? answer.view.hash : null };
    }
    console.error("Slack の入力欄を開けませんでした", url, response.status, answer?.error);
    return null;
  } catch (error) {
    console.error("Slack の入力欄を開けませんでした", url, error);
    return null;
  }
}

type CommentRead = { kind: "ok"; body: string } | { kind: "none" } | { kind: "retry" };

/** 問いのコメントを読む。別の Issue のコメント・見つからない・権限が無いは none（読み直しても同じ）、上限と 5xx は retry */
async function readComment(
  env: SlackActionEnv,
  { issue, comment }: { issue: number; comment: number | null },
  d: SlackActionDeps,
): Promise<CommentRead> {
  const token = env.GITHUB_READ_TOKEN || env.GITHUB_WRITE_TOKEN;
  const repository = env.GITHUB_REPOSITORY ?? "";
  if (comment === null || !token || !REPOSITORY.test(repository)) return { kind: "none" };
  try {
    const response = await d.fetch(
      `${githubApi(env)}/repos/${repository}/issues/comments/${comment}`,
      {
        headers: githubHeaders(token),
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      },
    );
    if (!response.ok) {
      await response.body?.cancel();
      console.warn("問いのコメントを読めませんでした", issue, comment, response.status);
      return response.status === 429 || response.status >= 500
        ? { kind: "retry" }
        : { kind: "none" };
    }
    const body = commentBody(await response.json().catch(() => null), repository, issue);
    return body === null ? { kind: "none" } : { kind: "ok", body };
  } catch (error) {
    console.warn("問いのコメントを読めませんでした", issue, comment, error);
    return { kind: "retry" };
  }
}

/** 開いた入力欄に、問いを読んで中身を入れる。読めなければ自由記述の欄 1 つだけにする */
async function fillView(
  env: SlackActionEnv,
  { token, view, meta }: { token: string; view: ViewRef; meta: AnswerMeta },
  d: SlackActionDeps,
): Promise<void> {
  const read = await readComment(env, meta, d);
  const questions = read.kind === "ok" ? parseQuestions(read.body) : null;
  const body = {
    view_id: view.id,
    ...(view.hash === null ? {} : { hash: view.hash }),
    view: answerView(meta, questions),
  };
  const updated = await callViews(
    { token, url: SLACK_VIEWS_UPDATE_URL, body, timeoutMs: CALL_TIMEOUT_MS },
    d,
  );
  if (updated === null)
    await tellPresser(d, meta.responseUrl, ANSWER_TEXT["cannot-open"], CALL_TIMEOUT_MS);
}

async function openAnswer(
  press: AnswerPress,
  env: SlackActionEnv,
  d: SlackActionDeps,
): Promise<Response> {
  const refusal = await refusalOf(env, { user: press.user, issue: press.value.issue }, d);
  if (refusal !== null) {
    await tellPresser(d, press.responseUrl, REFUSAL_TEXT[refusal], OPEN_TIMEOUT_MS);
    return Response.json(ephemeral(REFUSAL_TEXT[refusal]));
  }
  const token = env.SLACK_BOT_TOKEN;
  const meta = answerMeta(press);
  const view = token
    ? await callViews(
        {
          token,
          url: SLACK_VIEWS_OPEN_URL,
          body: { trigger_id: press.triggerId, view: loadingView(meta) },
          timeoutMs: OPEN_TIMEOUT_MS,
        },
        d,
      )
    : null;
  if (token === undefined || token === "" || view === null) {
    await tellPresser(d, press.responseUrl, ANSWER_TEXT["cannot-open"], OPEN_TIMEOUT_MS);
    return new Response(null, { status: 200 });
  }
  const fill = fillView(env, { token, view, meta }, d);
  if (d.waitUntil) d.waitUntil(fill);
  else await fill;
  return new Response(null, { status: 200 });
}

/**
 * 「答える」の押しと、その入力欄の送りを受ける。どちらでもなければ null（呼び手が「答えた・続ける」を読む）。
 * 送りは、何も入れていなければ入力欄の誤りとして閉じずに返し、それ以外はキューに積んで閉じる
 */
export async function handleAnswerPayload(
  payload: string | null,
  env: SlackActionEnv,
  d: SlackActionDeps,
): Promise<Response | null> {
  const press = answerPress(payload);
  if (press !== null) return openAnswer(press, env, d);
  const submission = readSubmission(payload);
  if (submission === null) return null;
  if ("kind" in submission)
    return Response.json({ response_action: "errors", errors: submission.errors });
  const login = loginOfSlackId(parseSlackUsers(env.SLACK_USERS), submission.user);
  if (login === null) {
    const errors = { [submission.firstBlock]: ANSWER_TEXT["unknown-user"] };
    return Response.json({ response_action: "errors", errors });
  }
  await env.GITHUB_SYNC_QUEUE.send(slackAnswer(submission, login));
  return new Response(null, { status: 200 });
}

type Step = { kind: "written" | "left" | "gave-up" } | { kind: "retry"; delaySeconds: number };

async function postAnswer(
  env: SlackActionEnv,
  item: SlackAnswer,
  { questions, attempts }: { questions: readonly Question[] | null; attempts: number },
  d: SlackActionDeps,
): Promise<Step> {
  const token = env.GITHUB_WRITE_TOKEN;
  const repository = env.GITHUB_REPOSITORY ?? "";
  if (!token || !REPOSITORY.test(repository)) return { kind: "gave-up" };
  const response = await d.fetch(
    `${githubApi(env)}/repos/${repository}/issues/${item.issue}/comments`,
    {
      method: "POST",
      headers: { ...githubHeaders(token), "content-type": "application/json" },
      body: JSON.stringify({ body: answerComment(item, questions) }),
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
    false,
    attempts,
    d.now(),
  );
  const result = writeResult(verdict, "written", attempts);
  if (result === "retry")
    return { kind: "retry", delaySeconds: verdict.kind === "retry" ? verdict.delaySeconds : 0 };
  return { kind: result === "written" ? "written" : "gave-up" };
}

async function answerOnce(
  env: SlackActionEnv,
  item: SlackAnswer,
  attempts: number,
  d: SlackActionDeps & { director: NoticeDirector },
): Promise<Step> {
  if (!(await d.director.isHumanEntry(item.issue, item.entry))) {
    await tellPresser(d, item.responseUrl, REFUSAL_TEXT.left, CALL_TIMEOUT_MS);
    return { kind: "left" };
  }
  const chose = item.answers.some((a) => a.choice !== null);
  const read = chose ? await readComment(env, item, d) : { kind: "none" as const };
  if (read.kind === "retry" && attempts < GITHUB_SYNC_MAX_ATTEMPTS) {
    return { kind: "retry", delaySeconds: DEFAULT_RETRY_AFTER_SECONDS };
  }
  const questions = read.kind === "ok" ? parseQuestions(read.body) : null;
  const step = await postAnswer(env, item, { questions, attempts }, d);
  if (step.kind === "written") {
    const text = item.release === true ? await askContinue(env, item) : ANSWER_TEXT.written;
    await tellPresser(d, item.responseUrl, text, CALL_TIMEOUT_MS);
  }
  if (step.kind === "gave-up") console.error("Slack の答えを書くのをあきらめました", item.issue);
  return step;
}

/**
 * 外すのは別の件にする: この件の鍵はコメントを書けた後は戻せない（戻すと、受け直しでコメントが 2 つになる）ので、
 * 外す段の受け直しは、外す件の鍵で数える。積めなければ、押した人に DM のボタンで続けさせる
 */
async function askContinue(
  env: SlackActionEnv,
  item: SlackAnswer,
): Promise<(typeof ANSWER_TEXT)["continued" | "cannot-continue"]> {
  try {
    await env.GITHUB_SYNC_QUEUE.send(continueOfAnswer(item));
    return ANSWER_TEXT.continued;
  } catch (error) {
    console.error("needs:answer を外す件を積めませんでした", item.issue, error);
    return ANSWER_TEXT["cannot-continue"];
  }
}

/**
 * GITHUB_SYNC_QUEUE の「答える」の送りの受け手（src/slack/slack-action.ts の handleSlackPress から渡される）。押しの鍵を D1 で取ってから書くので、同じ送りが
 * 2 回届いてもコメントは 1 つ。書けずに受け直す・あきらめるときは鍵を戻す
 */
export async function handleSlackAnswer(
  message: Message<unknown>,
  item: SlackAnswer,
  env: SlackActionEnv,
  deps: Partial<SlackActionDeps> = {},
): Promise<void> {
  if (isShadow(env.DIRECTOR_MODE)) {
    console.warn("影なので、Slack の答えを GitHub に書かずに捨てます", item.issue);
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
    taken = await takeKey(env, item, "answer", d.now());
  } catch (error) {
    console.error("押しの鍵を取れませんでした", item.issue, error);
    message.retry({ delaySeconds: DEFAULT_RETRY_AFTER_SECONDS });
    return;
  }
  if (!taken) {
    message.ack();
    return;
  }
  let step: Step;
  try {
    step = await answerOnce(env, item, message.attempts, d);
  } catch (error) {
    console.error("Slack の答えを書けませんでした", item.issue, error);
    step =
      message.attempts >= GITHUB_SYNC_MAX_ATTEMPTS
        ? { kind: "gave-up" }
        : { kind: "retry", delaySeconds: DEFAULT_RETRY_AFTER_SECONDS };
  }
  // 古い送り（left）の鍵は戻さない: 人の番を出た入りは今の番に戻らないので、送り直しても書くことは無い
  if (step.kind === "retry" || step.kind === "gave-up") await releaseKey(env, item);
  if (step.kind === "retry") message.retry({ delaySeconds: step.delaySeconds });
  else message.ack();
}
