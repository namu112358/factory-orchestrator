import { RequestError } from "@octokit/request-error";

import { isShadow } from "../director/contract.ts";
import { DEFAULT_RETRY_AFTER_SECONDS } from "../dispatch/core/dispatch.ts";
import { parseSlackUsers, slackUsersBroken } from "../flow/core/slack-target.ts";
import { type GithubClient, githubClient, shownError } from "../github/client.ts";
import { readToken, type WriteTokenEnv } from "../github/read-token.ts";
import { routePrefix } from "../repository/core/registry.ts";
import { directorOf } from "../repository/scope.ts";
import { type DeployNotice, deployText } from "./core/deploy-notice.ts";
import { type HookNotice, hookText } from "./core/hook-notice.ts";
import { issueReadRetrySeconds } from "./core/issue-read.ts";
import { type JudgeNotice, judgeText } from "./core/judge-notice.ts";
import { reconcileWindow } from "./core/reconcile-window.ts";
import {
  classifySlack,
  commentBody,
  type ApprovalEntry,
  digest,
  digestChannel,
  digestCount,
  digestId,
  digestText,
  digestWanted,
  dmBlocks,
  dmRow,
  type DmBlock,
  dmText,
  entryIdOf,
  type DigestNotice,
  type DmNotice,
  type HumanEntry,
  issueMeta,
  type IssueDm,
  type IssueMeta,
  isSlackNotice,
  noticeResult,
  type OpenRead,
  type QueueStats,
  restDmText,
  type RestNotice,
  sessionDmText,
  type SqlUsage,
  SLACK_MAX_ATTEMPTS,
  type SlackNotice,
  slackError,
  slackMessageRef,
  unreachable,
} from "./core/slack.ts";
import { type ThreadPostNotice, threadPostText } from "./core/thread-post-notice.ts";
import {
  claimRow,
  finishRow,
  isAutoSplit,
  type NoticeRow,
  type Posted,
  recordSkipped,
  SLACK_LEASE_MS,
} from "./notice-store.ts";

/** wrangler.jsonc の queues と合わせる（1 つめのリポジトリの名前。受け手は名前の終わりで見分ける: src/repository/core/queues.ts） */
export const SLACK_QUEUE_NAME = "routines-metrics-slack";

export const SLACK_POST_URL = "https://slack.com/api/chat.postMessage";

const CALL_TIMEOUT_MS = 30_000;

const REPOSITORY = /^[\w.-]+\/[\w.-]+$/u;

/**
 * 知らせが読む設定。SLACK_BOT_TOKEN・SLACK_USERS・SLACK_DIGEST_CHANNEL（利用者・チャンネルの ID とログイン名を
 * public のリポジトリに書かないため、wrangler.jsonc に置かない）と GITHUB_READ_TOKEN は任意なので、生成した Env の型には無い。
 * GITHUB_REPOSITORY は、仮の値（空）の型になるので、文字列として読み直す
 */
export type SlackEnv = Omit<Env, "GITHUB_REPOSITORY"> &
  WriteTokenEnv & { SLACK_USERS?: string; SLACK_DIGEST_CHANNEL?: string; SLACK_BOT_TOKEN?: string };

/** 影のときは呼ばない */
export async function sendNotices(
  env: Env,
  notices: readonly (DmNotice | RestNotice)[],
): Promise<void> {
  if (notices.length > 0) await env.SLACK_QUEUE.sendBatch(notices.map((body) => ({ body })));
}

/** テストで、偽の Slack・偽の GitHub に差し替える */
export type SlackDeps = {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  now: () => number;
};

const defaultDeps = (): SlackDeps => ({
  fetch: (input, init) => fetch(input, init),
  now: Date.now,
});

type SlackGithub = { client: GithubClient; repo: { owner: string; repo: string } };

/** Slack の側が GitHub を読む Octokit。トークン（読み取り、無ければ書き込み）かリポジトリの名前が無ければ null */
export async function slackGithub(
  env: SlackEnv,
  fetcher: SlackDeps["fetch"],
  timeoutMs: number,
): Promise<SlackGithub | null> {
  const token = (await readToken(env, fetcher)) || env.GITHUB_WRITE_TOKEN;
  const repository = env.GITHUB_REPOSITORY ?? "";
  if (!token || !REPOSITORY.test(repository)) return null;
  const [owner = "", repo = ""] = repository.split("/");
  return {
    client: githubClient({
      token,
      fetcher,
      userAgent: "routines-metrics-slack",
      baseUrl: env.GITHUB_API_URL,
      timeoutMs,
    }),
    repo: { owner, repo },
  };
}

/** 何を送るか。blocks があれば、text は通知とブロックを出せない所の文になる */
type SlackMessage = { text: string; blocks?: DmBlock[] };

/** 本文は残さない */
export async function postMessage(
  token: string,
  channel: string,
  message: SlackMessage,
  attempts: number,
  d: SlackDeps,
): Promise<Posted> {
  let response: Response;
  try {
    response = await d.fetch(SLACK_POST_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json; charset=utf-8",
      },
      body: JSON.stringify({ channel, ...message, unfurl_links: false, unfurl_media: false }),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
  } catch (error) {
    console.error("Slack に届きませんでした", error);
    return { verdict: unreachable(attempts), httpStatus: null, error: null, ref: null };
  }
  const body: unknown = response.ok ? await response.json().catch(() => null) : null;
  if (!response.ok) await response.body?.cancel();
  const verdict = classifySlack(
    response.status,
    body,
    response.headers.get("retry-after"),
    attempts,
    d.now(),
  );
  return {
    verdict,
    httpStatus: response.status,
    error: slackError(body),
    ref: slackMessageRef(body),
  };
}

/** done: 送った・もう送った・あきらめた */
type SendOne = { kind: "done" } | { kind: "retry"; delaySeconds: number };

async function sendOne(
  env: SlackEnv,
  token: string,
  row: NoticeRow & { slackId: string },
  message: SlackMessage,
  attempts: number,
  d: SlackDeps,
): Promise<SendOne> {
  const claim = await claimRow(env, row, d.now());
  if (claim === "final") return { kind: "done" };
  if (claim === "busy") return { kind: "retry", delaySeconds: SLACK_LEASE_MS / 1000 };
  const sent = await postMessage(token, row.slackId, message, attempts, d);
  const result = noticeResult(sent.verdict, attempts);
  const ref = row.kind === "dm" ? sent.ref : null;
  await finishRow(env, row.id, { ...sent, result, ref }, d.now());
  if (result === "gave-up") console.error("Slack の知らせをあきらめました", row.kind, row.id);
  return result === "retry" && sent.verdict.kind === "retry"
    ? { kind: "retry", delaySeconds: sent.verdict.delaySeconds }
    : { kind: "done" };
}

type DmTarget =
  | { kind: "send"; meta: IssueMeta; github: SlackGithub }
  | { kind: "retry"; delaySeconds: number }
  | { kind: "skip"; detail: string };

/** 受け直しの上限では、受け直さずに残す */
function unreadIssue(error: unknown, issue: number, attempts: number): DmTarget {
  const response = error instanceof RequestError ? error.response : undefined;
  if (response === undefined) {
    console.error("GitHub の Issue を読めませんでした", issue, shownError(error));
  }
  const delaySeconds = issueReadRetrySeconds(response, attempts);
  return delaySeconds === null || attempts >= SLACK_MAX_ATTEMPTS
    ? { kind: "skip", detail: "github" }
    : { kind: "retry", delaySeconds };
}

/** DM の宛先を決めるために Issue を読む（本文は使わない） */
async function dmTarget(
  github: SlackGithub | null,
  issue: number,
  attempts: number,
): Promise<DmTarget> {
  if (github === null) return { kind: "skip", detail: "github" };
  try {
    const { data } = await github.client.request(
      "GET /repos/{owner}/{repo}/issues/{issue_number}",
      {
        ...github.repo,
        issue_number: issue,
      },
    );
    const meta = issueMeta(data);
    return meta?.open
      ? { kind: "send", meta, github }
      : { kind: "skip", detail: meta ? "closed" : "github" };
  } catch (error) {
    return unreadIssue(error, issue, attempts);
  }
}

/**
 * 答え待ちの DM に出す問いの文を読む。答え待ちでない・問いのコメントが無い・読めない（誤り・上限・通信）・別の Issue の
 * コメントなら null を返し、受け直さない（定型文のまま送る）。文はここで使うだけで、残さない
 */
async function readQuestion(github: SlackGithub, notice: DmNotice): Promise<string | null> {
  const { issue, commentId } = notice;
  if (notice.reason !== "answer" || commentId === undefined) return null;
  try {
    const { data } = await github.client.request(
      "GET /repos/{owner}/{repo}/issues/comments/{comment_id}",
      { ...github.repo, comment_id: commentId },
    );
    return commentBody(data, `${github.repo.owner}/${github.repo.repo}`, issue);
  } catch (error) {
    console.warn("問いのコメントを読めませんでした", issue, commentId, shownError(error));
    return null;
  }
}

/** テストで、別の名前のオーケストレーターに差し替える */
export type NoticeDirector = { isHumanEntry(issue: number, id: string): Promise<boolean> };

/**
 * 人がすることの無い知らせなら、送らない理由。left: もう今の人の番でない・auto-split: 承認を待たずに分ける案の答え待ち
 * （分かれないまま残ったら、再通知で知らせる）。止まった会話の知らせは、人の番の台帳に入りが無いので聞かない
 */
async function idleReason(
  env: SlackEnv,
  notice: IssueDm,
  director: NoticeDirector,
): Promise<string | null> {
  if (notice.kind !== "dm") return null;
  const { id, issue, commentId, remind } = notice;
  if (!(await director.isHumanEntry(issue, id))) return "left";
  if (remind === true || commentId === undefined) return null;
  return (await isAutoSplit(env, issue, commentId)) ? "auto-split" : null;
}

async function targetUnlessIdle(
  env: SlackEnv,
  notice: IssueDm,
  o: { d: SlackDeps; director: NoticeDirector; attempts: number },
): ReturnType<typeof dmTarget> {
  const idle = await idleReason(env, notice, o.director);
  if (idle !== null) return { kind: "skip", detail: idle };
  const github = await slackGithub(env, o.d.fetch, CALL_TIMEOUT_MS);
  return dmTarget(github, notice.issue, o.attempts);
}

/** DM を送れる設定か。送れなければ、送らずに残す理由 */
function dmSetting(env: SlackEnv): { token: string } | { skip: string } {
  const token = env.SLACK_BOT_TOKEN;
  if (isShadow(env.DIRECTOR_MODE)) return { skip: "not-live" };
  if (!token) return { skip: "no-token" };
  if (slackUsersBroken(env.SLACK_USERS)) {
    console.error("SLACK_USERS が読めません（設定の誤り）。DM を送りません");
    return { skip: "bad-slack-users" };
  }
  return { token };
}

type FoundIssue = Extract<DmTarget, { kind: "send" }>;

async function dmMessage(
  env: SlackEnv,
  notice: IssueDm,
  { meta, github }: FoundIssue,
): Promise<SlackMessage> {
  if (notice.kind !== "dm") return { text: sessionDmText(env.GITHUB_REPOSITORY ?? "", meta) };
  const question = await readQuestion(github, notice);
  const input = {
    repository: env.GITHUB_REPOSITORY ?? "",
    scoped: routePrefix(env) !== "",
    issue: notice.issue,
    title: meta.title,
    reason: notice.reason,
    pr: notice.pr,
    remind: notice.remind === true,
    entry: entryIdOf(notice.id),
    ...(question === null ? {} : { question }),
  };
  return { text: dmText(input), blocks: dmBlocks(input) };
}

/**
 * 影・トークンが無いときは、Slack も GitHub も呼ばず、送るはずだった中身（宛先の種類・Issue・理由）だけを残す。
 * 送る前にオーケストレーターに聞き、その入りがもう今の人の番でない（人の番から出た・入り直した）なら送らない。
 * 宛先ごとに 1 通・1 行。行の id（知らせの ID と宛先）で、配り直しでも 2 通にしない。
 */
async function handleDm(
  message: Message<unknown>,
  notice: IssueDm,
  env: SlackEnv,
  d: SlackDeps,
  director: NoticeDirector,
): Promise<void> {
  const base = dmRow(notice);
  const skip = async (detail: string) => {
    await recordSkipped(env, base, detail, d.now());
    message.ack();
  };
  const setting = dmSetting(env);
  if ("skip" in setting) return skip(setting.skip);
  const target = await targetUnlessIdle(env, notice, { d, director, attempts: message.attempts });
  if (target.kind === "retry") {
    message.retry({ delaySeconds: target.delaySeconds });
    return;
  }
  if (target.kind === "skip") return skip(target.detail);
  const users = parseSlackUsers(env.SLACK_USERS);
  const ids = [
    ...new Set(target.meta.people.flatMap((login) => users.get(login.toLowerCase()) ?? [])),
  ];
  if (ids.length === 0) return skip("no-slack-user");
  const dm = await dmMessage(env, notice, target);
  let delay: number | null = null;
  for (const slackId of ids) {
    const row = { ...base, id: `${notice.id}:${slackId}`, slackId };
    const sent = await sendOne(env, setting.token, row, dm, message.attempts, d);
    if (sent.kind === "retry") delay = Math.max(delay ?? 0, sent.delaySeconds);
  }
  if (delay === null) message.ack();
  else message.retry({ delaySeconds: delay });
}

/** まとめのチャンネルに送る。影・トークンかチャンネルが無いときは、送らずに件数だけを残す */
async function sendToChannel(
  message: Message<unknown>,
  content: { row: Pick<NoticeRow, "id" | "count" | "reason">; text: () => string },
  env: SlackEnv,
  d: SlackDeps,
): Promise<void> {
  const base = { ...content.row, kind: "digest" as const };
  const skip = async (detail: string) => {
    await recordSkipped(env, base, detail, d.now());
    message.ack();
  };
  if (isShadow(env.DIRECTOR_MODE)) return skip("not-live");
  const token = env.SLACK_BOT_TOKEN;
  if (!token) return skip("no-token");
  const channel = digestChannel(env.SLACK_DIGEST_CHANNEL);
  if (!channel) return skip("no-channel");
  const sent = await sendOne(
    env,
    token,
    { ...base, slackId: channel },
    { text: content.text() },
    message.attempts,
    d,
  );
  if (sent.kind === "retry") message.retry({ delaySeconds: sent.delaySeconds });
  else message.ack();
}

function handleDigest(
  message: Message<unknown>,
  notice: DigestNotice,
  env: SlackEnv,
  d: SlackDeps,
): Promise<void> {
  const text = () =>
    digestText(notice, parseSlackUsers(env.SLACK_USERS), env.GITHUB_REPOSITORY ?? "", notice.at);
  return sendToChannel(
    message,
    { row: { id: notice.id, count: digestCount(notice) }, text },
    env,
    d,
  );
}

/** slack_notices の kind は CHECK で限られ、足すには表の作り直しが要るので、digest の行に理由を付けて見分ける */
function handleDeploy(
  message: Message<unknown>,
  notice: DeployNotice,
  env: SlackEnv,
  d: SlackDeps,
): Promise<void> {
  const row = { id: notice.id, count: notice.worsened.length, reason: "deploy" };
  return sendToChannel(message, { row, text: () => deployText(notice) }, env, d);
}

type WatchNotice = JudgeNotice | ThreadPostNotice | HookNotice;

function watchContent(notice: WatchNotice, repository: string): { count: number; text: string } {
  if (notice.kind === "judge")
    return { count: notice.pulls.length, text: judgeText(notice, repository) };
  if (notice.kind === "hooks") return { count: notice.runs, text: hookText(notice, repository) };
  return { count: notice.replies + notice.closes, text: threadPostText(notice, repository) };
}

/** 毎時の見張りの知らせ（判定のチェック・判定をスレッドに書けなかったこと・リポジトリのフック） */
function handleWatch(
  message: Message<unknown>,
  notice: WatchNotice,
  env: SlackEnv,
  d: SlackDeps,
): Promise<void> {
  const { count, text } = watchContent(notice, env.GITHUB_REPOSITORY ?? "");
  const row = { id: notice.id, count, reason: notice.kind };
  return sendToChannel(message, { row, text: () => text }, env, d);
}

/** 行の id は知らせの ID（休みのひと続きごと）なので、配り直しでも 2 通にしない */
async function handleRest(
  message: Message<unknown>,
  notice: RestNotice,
  env: SlackEnv,
  d: SlackDeps,
): Promise<void> {
  const base = { id: notice.id, kind: "rest" as const };
  const skip = async (detail: string) => {
    await recordSkipped(env, base, detail, d.now());
    message.ack();
  };
  if (isShadow(env.DIRECTOR_MODE)) return skip("not-live");
  const token = env.SLACK_BOT_TOKEN;
  if (!token) return skip("no-token");
  if (slackUsersBroken(env.SLACK_USERS)) {
    console.error("SLACK_USERS が読めません（設定の誤り）。休みの知らせを送りません");
    return skip("bad-slack-users");
  }
  const slackId =
    notice.owner === null
      ? undefined
      : parseSlackUsers(env.SLACK_USERS).get(notice.owner.toLowerCase());
  if (slackId === undefined) return skip("no-slack-user");
  const text = restDmText({ until: notice.until });
  const sent = await sendOne(env, token, { ...base, slackId }, { text }, message.attempts, d);
  if (sent.kind === "retry") message.retry({ delaySeconds: sent.delaySeconds });
  else message.ack();
}

/** オーケストレーターに聞かずに送る知らせ */
function handlePlain(
  message: Message<unknown>,
  notice: Exclude<SlackNotice, IssueDm>,
  env: SlackEnv,
  d: SlackDeps,
): Promise<void> {
  if (notice.kind === "rest") return handleRest(message, notice, env, d);
  if (notice.kind === "deploy") return handleDeploy(message, notice, env, d);
  if (notice.kind === "digest") return handleDigest(message, notice, env, d);
  return handleWatch(message, notice, env, d);
}

/**
 * D1・オーケストレーターに届かない。受け直しの上限なら、キューが黙って捨てる前に、何を捨てたかをログに残して受け取る
 * （D1 に書けないので、記録はログだけになる。配るときはマイグレーションを先に当てる）
 */
function retryOrGiveUp(message: Message<unknown>, notice: SlackNotice, error: unknown): void {
  if (message.attempts >= SLACK_MAX_ATTEMPTS) {
    console.error(
      "知らせをあきらめました（D1・オーケストレーターに届かない）",
      JSON.stringify({
        kind: notice.kind,
        id: notice.id,
        issue: "issue" in notice ? notice.issue : null,
        count: notice.kind === "digest" ? notice.count : null,
      }),
      error,
    );
    message.ack();
    return;
  }
  console.error("知らせを処理できませんでした", message.id, error);
  message.retry({ delaySeconds: DEFAULT_RETRY_AFTER_SECONDS });
}

function dropMalformed(message: Message<unknown>): void {
  console.error("知らせの形が合いません", message.id);
  message.ack();
}

/** 失敗を投げない（1 通の失敗で、同じ batch の後ろの知らせを止めない） */
async function handleMessage(
  message: Message<unknown>,
  env: SlackEnv,
  d: SlackDeps,
  director: NoticeDirector,
): Promise<void> {
  const notice = message.body;
  if (!isSlackNotice(notice)) {
    dropMalformed(message);
    return;
  }
  try {
    await (notice.kind === "dm" || notice.kind === "merged-session"
      ? handleDm(message, notice, env, d, director)
      : handlePlain(message, notice, env, d));
  } catch (error) {
    retryOrGiveUp(message, notice, error);
  }
}

/** 登録した設定を読めない間は、トークンが無いものとして捨てずに、受け直す */
export function deferSlackBatch(batch: MessageBatch<unknown>): void {
  const error = new Error("登録した設定を読めません");
  for (const message of batch.messages) {
    if (isSlackNotice(message.body)) retryOrGiveUp(message, message.body, error);
    else dropMalformed(message);
  }
}

/**
 * Slack に書けなくても、番の移り・起動・ラベルの写しには関わらない（別のキュー。オーケストレーターは知らせを渡すだけ）。
 * D1 に書けない（印を取れない）ときは、後で受け直す。
 */
export async function handleSlackBatch(
  batch: MessageBatch<unknown>,
  env: SlackEnv,
  deps: Partial<SlackDeps> & { director?: NoticeDirector } = {},
): Promise<void> {
  const d = { ...defaultDeps(), ...deps };
  const director = deps.director ?? directorOf(env);
  for (const message of batch.messages) await handleMessage(message, env, d, director);
}

/** テストで、別の名前のオーケストレーターに差し替える */
type DigestDirector = {
  humanEntries(): Promise<HumanEntry[]>;
  approvalEntries(): Promise<ApprovalEntry[]>;
  queueStats(): Promise<QueueStats>;
  /** 無い口なら行を足さない */
  sqlUsage?(): Promise<SqlUsage>;
};

/** count: 人の番と Approve 待ちの件数 */
type DigestRun = { status: "queued" | "empty" | "no-github"; count: number };

/** 読めなくてもまとめは出す（行を足さないだけ） */
async function sqlUsageOf(director: DigestDirector): Promise<SqlUsage | undefined> {
  try {
    return await director.sqlUsage?.();
  } catch (error) {
    console.error("オーケストレーターの読み書きの行を読めませんでした", error);
    return undefined;
  }
}

/**
 * open は突き合わせが読んだ、開いている Issue の姿と、マージに進めない PR。null（GitHub を読めなかった）なら、その時間帯はまとめない。
 * 知らせの ID は時間帯で決まるので、Cron が同じ時間帯に 2 回動いても、受け手が 2 通めを出さない。
 */
export async function runDigest(
  env: Env,
  scheduledTime: number,
  open: OpenRead | null,
  director: DigestDirector = directorOf(env),
): Promise<DigestRun> {
  if (open === null) return { status: "no-github", count: 0 };
  const made = digest(
    await director.humanEntries(),
    open.metas,
    await director.approvalEntries(),
    await director.queueStats(),
    { sqlUsage: await sqlUsageOf(director), blocked: open.blocked },
  );
  if (!digestWanted(made)) return { status: "empty", count: 0 };
  const notice: DigestNotice = {
    kind: "digest",
    id: digestId(reconcileWindow(scheduledTime)),
    at: scheduledTime,
    ...made,
  };
  await env.SLACK_QUEUE.send(notice satisfies SlackNotice);
  return { status: "queued", count: digestCount(made) };
}
