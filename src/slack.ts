import { backoffSeconds, DEFAULT_RETRY_AFTER_SECONDS } from "./core/dispatch.ts";
import { reconcileWindow } from "./core/reconcile.ts";
import {
  classifySlack,
  type ApprovalEntry,
  digest,
  digestChannel,
  digestCount,
  digestId,
  digestText,
  digestWanted,
  dmText,
  type DigestNotice,
  type DmNotice,
  type HumanEntry,
  issueMeta,
  type IssueMeta,
  isSlackNotice,
  type NoticeResult,
  noticeResult,
  parseSlackUsers,
  type QueueStats,
  restDmText,
  type RestNotice,
  type SqlUsage,
  SLACK_MAX_ATTEMPTS,
  slackUsersBroken,
  type SlackNotice,
  type SlackVerdict,
  slackError,
  unreachable,
} from "./core/slack.ts";
import { DIRECTOR_NAME, isShadow } from "./director.ts";
import { repositoryOf } from "./repository.ts";

/** 人の番の知らせのキューの名前（wrangler.jsonc の queues。1 つめのリポジトリの名前。受け手は名前の終わりで見分ける: src/core/queues.ts） */
export const SLACK_QUEUE_NAME = "routines-metrics-slack";

/** Slack の `chat.postMessage` */
export const SLACK_POST_URL = "https://slack.com/api/chat.postMessage";

/** 1 通を送っている受け手の印の長さ。この間に同じ知らせが来たら、後で受け直す（同じ知らせを 2 通送らない） */
export const SLACK_LEASE_MS = 2 * 60_000;

/** 外への 1 回の呼び出しを待つ長さ */
const CALL_TIMEOUT_MS = 30_000;

const REPOSITORY = /^[\w.-]+\/[\w.-]+$/;

/**
 * 知らせが読む設定。SLACK_BOT_TOKEN・SLACK_USERS・SLACK_DIGEST_CHANNEL（どれも秘密の値。利用者・チャンネルの ID とログイン名を
 * public のリポジトリに書かないため）と GITHUB_READ_TOKEN は任意なので、生成した Env の型には無い。
 * GITHUB_REPOSITORY は、仮の値（空）の型になるので、文字列として読み直す
 */
export type SlackEnv = Omit<Env, "GITHUB_REPOSITORY"> & {
  SLACK_USERS?: string;
  SLACK_DIGEST_CHANNEL?: string;
  GITHUB_REPOSITORY?: string;
  SLACK_BOT_TOKEN?: string;
  GITHUB_READ_TOKEN?: string;
};

/**
 * DM の知らせを、知らせのキューに送る（指揮が、人の番に入った Issue の知らせと、アカウントがどれも休みになった知らせ
 * （Issue #326）を渡す。影のときは呼ばない）
 */
export async function sendNotices(
  env: Env,
  notices: readonly (DmNotice | RestNotice)[],
): Promise<void> {
  if (notices.length > 0) await env.SLACK_QUEUE.sendBatch(notices.map((body) => ({ body })));
}

/** 受け手が外に出るときに使うもの（テストで、偽の Slack・偽の GitHub に差し替える） */
export type SlackDeps = {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  now: () => number;
};

const defaultDeps = (): SlackDeps => ({
  fetch: (input, init) => fetch(input, init),
  now: Date.now,
});

/** D1 の slack_notices の 1 行の中身（文面は持たない） */
type NoticeRow = {
  id: string;
  kind: "dm" | "digest" | "rest";
  issue?: number | null;
  count?: number | null;
  slackId?: string | null;
  reason?: string | null;
};

/**
 * 送らなかった知らせを 1 行残す（影・トークンが無い・宛先が無い など）。同じ id の行があれば何もしない（配り直しで行を増やさない）。
 * 書けなくても受け手は止めない（ログに残すだけ）
 */
async function recordSkipped(env: SlackEnv, row: NoticeRow, detail: string, at: number) {
  try {
    await env.DB.prepare(
      `INSERT INTO slack_notices (repository, id, kind, issue, count, slack_id, reason, result, detail, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'skipped', ?, ?)
       ON CONFLICT (repository, id) DO NOTHING`,
    )
      .bind(
        repositoryOf(env),
        row.id,
        row.kind,
        row.issue ?? null,
        row.count ?? null,
        row.slackId ?? null,
        row.reason ?? null,
        detail,
        at,
      )
      .run();
  } catch (error) {
    console.error("送らなかった知らせを D1 に残せませんでした", row.kind, row.id, error);
  }
}

/**
 * 1 通を送る印を取る。go: 送ってよい・final: もう送った・送らない・あきらめた（受け取って終える）・busy: 別の受け手が送っている。
 * 行が無ければ、送っている途中（result が NULL）の行を作る。やり直し（retry）の行と、印の切れた途中の行は、印を取り直せる。
 */
async function claimRow(
  env: SlackEnv,
  row: NoticeRow,
  now: number,
): Promise<"go" | "final" | "busy"> {
  const taken = await env.DB.prepare(
    `INSERT INTO slack_notices
       (repository, id, kind, issue, count, slack_id, reason, result, attempts, lease_until, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?)
     ON CONFLICT (repository, id) DO UPDATE SET lease_until = excluded.lease_until
     WHERE (slack_notices.result IS NULL OR slack_notices.result = 'retry')
       AND (slack_notices.lease_until IS NULL OR slack_notices.lease_until <= ?)
     RETURNING id`,
  )
    .bind(
      repositoryOf(env),
      row.id,
      row.kind,
      row.issue ?? null,
      row.count ?? null,
      row.slackId ?? null,
      row.reason ?? null,
      now + SLACK_LEASE_MS,
      now,
      now,
    )
    .first<{ id: string }>();
  if (taken) return "go";
  const current = await env.DB.prepare(
    "SELECT result FROM slack_notices WHERE repository = ? AND id = ?",
  )
    .bind(repositoryOf(env), row.id)
    .first<{ result: NoticeResult | null }>();
  return current?.result === null || current?.result === "retry" ? "busy" : "final";
}

/** 1 通の結果を書き、印を外す。書けなくても受け手は止めない（送った後に書けないとき、送り直さないため） */
async function finishRow(
  env: SlackEnv,
  id: string,
  result: NoticeResult,
  httpStatus: number | null,
  error: string | null,
  at: number,
) {
  try {
    await env.DB.prepare(
      `UPDATE slack_notices SET result = ?, http_status = ?, slack_error = ?,
         attempts = attempts + 1, lease_until = NULL, at = ?
       WHERE repository = ? AND id = ?`,
    )
      .bind(result, httpStatus, error, at, repositoryOf(env), id)
      .run();
  } catch (e) {
    console.error("知らせの結果を D1 に残せませんでした", id, result, e);
  }
}

/** `chat.postMessage` を 1 回呼ぶ。本文は残さない */
async function postMessage(
  token: string,
  channel: string,
  text: string,
  attempts: number,
  d: SlackDeps,
): Promise<{ verdict: SlackVerdict; httpStatus: number | null; error: string | null }> {
  let response: Response;
  try {
    response = await d.fetch(SLACK_POST_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json; charset=utf-8",
      },
      body: JSON.stringify({ channel, text, unfurl_links: false, unfurl_media: false }),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
  } catch (error) {
    console.error("Slack に届きませんでした", error);
    return { verdict: unreachable(attempts), httpStatus: null, error: null };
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
  return { verdict, httpStatus: response.status, error: slackError(body) };
}

/** 1 通を送った答え。done: 終えた（送った・もう送った・あきらめた）・retry: delaySeconds 秒後に受け直す */
type SendOne = { kind: "done" } | { kind: "retry"; delaySeconds: number };

/** 1 通を、印を取ってから送り、結果を残す */
async function sendOne(
  env: SlackEnv,
  token: string,
  row: NoticeRow & { slackId: string },
  text: string,
  attempts: number,
  d: SlackDeps,
): Promise<SendOne> {
  const claim = await claimRow(env, row, d.now());
  if (claim === "final") return { kind: "done" };
  if (claim === "busy") return { kind: "retry", delaySeconds: SLACK_LEASE_MS / 1000 };
  const sent = await postMessage(token, row.slackId, text, attempts, d);
  const result = noticeResult(sent.verdict, attempts);
  await finishRow(env, row.id, result, sent.httpStatus, sent.error, d.now());
  if (result === "gave-up") console.error("Slack の知らせをあきらめました", row.kind, row.id);
  return result === "retry" && sent.verdict.kind === "retry"
    ? { kind: "retry", delaySeconds: sent.verdict.delaySeconds }
    : { kind: "done" };
}

/** GitHub の Issue を読んだ答え */
type IssueRead =
  | { kind: "ok"; meta: IssueMeta }
  | { kind: "retry"; delaySeconds: number }
  | { kind: "fatal" };

/** DM の宛先を決めるために、GitHub の Issue を 1 件読む（担当者・作った人・題・開いているか。本文は使わない） */
async function readIssue(env: SlackEnv, issue: number, attempts: number, d: SlackDeps) {
  const token = env.GITHUB_READ_TOKEN || env.GITHUB_WRITE_TOKEN;
  const repository = env.GITHUB_REPOSITORY ?? "";
  if (!token || !REPOSITORY.test(repository)) return { kind: "fatal" } as IssueRead;
  let response: Response;
  try {
    response = await d.fetch(
      `${env.GITHUB_API_URL || "https://api.github.com"}/repos/${repository}/issues/${issue}`,
      {
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token}`,
          "x-github-api-version": "2022-11-28",
          "user-agent": "routines-metrics-slack",
        },
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      },
    );
  } catch (error) {
    console.error("GitHub の Issue を読めませんでした", issue, error);
    return { kind: "retry", delaySeconds: backoffSeconds(attempts) } as IssueRead;
  }
  if (!response.ok) {
    await response.body?.cancel();
    const limited =
      response.status === 429 ||
      (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0");
    if (limited || response.status >= 500) {
      return {
        kind: "retry",
        delaySeconds: Math.max(DEFAULT_RETRY_AFTER_SECONDS, backoffSeconds(attempts)),
      } as IssueRead;
    }
    return { kind: "fatal" } as IssueRead;
  }
  const meta = issueMeta(await response.json().catch(() => null));
  return (meta ? { kind: "ok", meta } : { kind: "fatal" }) as IssueRead;
}

/** DM の受け手が、送る前に指揮に聞く口（テストで、別の名前の指揮に差し替える） */
export type NoticeDirector = { isHumanEntry(issue: number, id: string): Promise<boolean> };

/**
 * 人の番に入った Issue の DM（Issue #71）。
 * - 影・トークン（SLACK_BOT_TOKEN）が無いときは、Slack も GitHub も呼ばず、送るはずだった中身（宛先の種類・Issue・理由）だけを残す。
 * - 送る前に指揮に聞き、その入りがもう今の人の番でない（人の番から出た・入り直した）なら送らない（skipped: left）。
 * - SLACK_USERS が設定の誤り（読めない JSON・形の合わない組）なら送らない（skipped: bad-slack-users）。
 * - GitHub の Issue を読み、対応する人（担当者。いなければ作った人）を決める。SLACK_USERS に対応の無い人には送らない。
 * - 宛先ごとに 1 通・1 行。行の id（知らせの ID と宛先）で、配り直しでも 2 通にしない。
 * - 429 は Retry-After を待って受け直す。5xx・通信の失敗は間を空けて受け直す。受け直しの上限であきらめる。
 */
async function handleDm(
  message: Message<unknown>,
  notice: DmNotice,
  env: SlackEnv,
  d: SlackDeps,
  director: NoticeDirector,
): Promise<void> {
  const base = { id: notice.id, kind: "dm" as const, issue: notice.issue, reason: notice.reason };
  const skip = async (detail: string) => {
    await recordSkipped(env, base, detail, d.now());
    message.ack();
  };
  if (isShadow(env.DIRECTOR_MODE)) return skip("not-live");
  const token = env.SLACK_BOT_TOKEN;
  if (!token) return skip("no-token");
  if (slackUsersBroken(env.SLACK_USERS)) {
    console.error("SLACK_USERS が読めません（設定の誤り）。DM を送りません");
    return skip("bad-slack-users");
  }
  if (!(await director.isHumanEntry(notice.issue, notice.id))) return skip("left");
  const read = await readIssue(env, notice.issue, message.attempts, d);
  if (read.kind === "retry") {
    if (message.attempts >= SLACK_MAX_ATTEMPTS) return skip("github");
    message.retry({ delaySeconds: read.delaySeconds });
    return;
  }
  if (read.kind === "fatal") return skip("github");
  if (!read.meta.open) return skip("closed");
  const users = parseSlackUsers(env.SLACK_USERS);
  const ids = [
    ...new Set(read.meta.people.flatMap((login) => users.get(login.toLowerCase()) ?? [])),
  ];
  if (ids.length === 0) return skip("no-slack-user");
  const text = dmText({
    repository: env.GITHUB_REPOSITORY ?? "",
    issue: notice.issue,
    title: read.meta.title,
    reason: notice.reason,
    pr: notice.pr,
    remind: notice.remind === true,
  });
  let delay: number | null = null;
  for (const slackId of ids) {
    const row = { ...base, id: `${notice.id}:${slackId}`, slackId };
    const sent = await sendOne(env, token, row, text, message.attempts, d);
    if (sent.kind === "retry") delay = Math.max(delay ?? 0, sent.delaySeconds);
  }
  if (delay === null) message.ack();
  else message.retry({ delaySeconds: delay });
}

/** 毎時のまとめを、決めたチャンネルに 1 通で出す。影・トークンかチャンネルが無いときは、送らずに件数だけを残す */
async function handleDigest(
  message: Message<unknown>,
  notice: DigestNotice,
  env: SlackEnv,
  d: SlackDeps,
): Promise<void> {
  const base = { id: notice.id, kind: "digest" as const, count: digestCount(notice) };
  const skip = async (detail: string) => {
    await recordSkipped(env, base, detail, d.now());
    message.ack();
  };
  if (isShadow(env.DIRECTOR_MODE)) return skip("not-live");
  const token = env.SLACK_BOT_TOKEN;
  if (!token) return skip("no-token");
  const channel = digestChannel(env.SLACK_DIGEST_CHANNEL);
  if (!channel) return skip("no-channel");
  const text = digestText(
    notice,
    parseSlackUsers(env.SLACK_USERS),
    env.GITHUB_REPOSITORY ?? "",
    notice.at,
  );
  const sent = await sendOne(env, token, { ...base, slackId: channel }, text, message.attempts, d);
  if (sent.kind === "retry") message.retry({ delaySeconds: sent.delaySeconds });
  else message.ack();
}

/**
 * 持ち主の口のアカウントがどれも休みになった知らせ（Issue #326）。持ち主に DM を 1 通送る。GitHub は読まない。
 * - 影・トークンが無いときは送らず、送るはずだった知らせを残す（skipped: not-live・no-token）。
 * - 持ち主なし（既定の口）・SLACK_USERS に対応が無いときは送らない（skipped: no-slack-user。設定の誤りは bad-slack-users）。
 * - 行の id は知らせの ID（休みのひと続きごと）。配り直しでも 2 通にしない。429・5xx の受け直しは人の番の DM と同じ。
 */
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
  const sent = await sendOne(env, token, { ...base, slackId }, text, message.attempts, d);
  if (sent.kind === "retry") message.retry({ delaySeconds: sent.delaySeconds });
  else message.ack();
}

/**
 * 人の番の知らせのキューの受け手（DM と毎時のまとめ。アカウントの休みの知らせも）。Slack に書けなくても、番の移り・起動・ラベルの写しには関わらない
 * （別のキュー。指揮は知らせを渡すだけ）。D1 に書けない（印を取れない）ときは、後で受け直す。
 */
export async function handleSlackBatch(
  batch: MessageBatch<unknown>,
  env: SlackEnv,
  deps: Partial<SlackDeps> & { director?: NoticeDirector } = {},
): Promise<void> {
  const d = { ...defaultDeps(), ...deps };
  const director = deps.director ?? env.DIRECTOR.getByName(DIRECTOR_NAME);
  for (const message of batch.messages) {
    const notice = message.body;
    if (!isSlackNotice(notice)) {
      console.error("知らせの形が合いません", message.id);
      message.ack();
      continue;
    }
    try {
      if (notice.kind === "dm") await handleDm(message, notice, env, d, director);
      else if (notice.kind === "rest") await handleRest(message, notice, env, d);
      else await handleDigest(message, notice, env, d);
    } catch (error) {
      // D1・指揮に届かない。受け直しの上限なら、キューが黙って捨てる前に、何を捨てたかをログに残して受け取る
      // （D1 に書けないので、記録はログだけになる。配るときはマイグレーションを先に当てる）
      if (message.attempts >= SLACK_MAX_ATTEMPTS) {
        console.error(
          "知らせをあきらめました（D1・指揮に届かない）",
          JSON.stringify({
            kind: notice.kind,
            id: notice.id,
            issue: notice.kind === "dm" ? notice.issue : null,
            count: notice.kind === "digest" ? notice.count : null,
          }),
          error,
        );
        message.ack();
        continue;
      }
      console.error("知らせを処理できませんでした", message.id, error);
      message.retry({ delaySeconds: DEFAULT_RETRY_AFTER_SECONDS });
    }
  }
}

/** まとめを作る口（テストで、別の名前の指揮に差し替える） */
export type DigestDirector = {
  humanEntries(): Promise<HumanEntry[]>;
  approvalEntries(): Promise<ApprovalEntry[]>;
  queueStats(): Promise<QueueStats>;
  /** 指揮の SQLite の今日の読み書きの行（Issue #285。無い口なら行を足さない） */
  sqlUsage?(): Promise<SqlUsage>;
};

/**
 * 毎時のまとめの答え。queued: キューに渡した・empty: 人の番・Approve 待ち・待ちの列が 0 件なので出さない・
 * no-github: Issue の姿を読めなかったので出さない。count: 人の番と Approve 待ちの件数
 */
export type DigestRun = { status: "queued" | "empty" | "no-github"; count: number };

/**
 * 毎時のまとめ（Issue #71）。指揮の人の番の一覧・Approve 待ちの一覧（Issue #122。別の見出し）と、突き合わせが読んだ開いている
 * Issue の姿（題・担当者・作った人）から、人ごとのまとめを作り、知らせのキューに渡す（送るのは受け手）。先頭に、指揮の待ちの列と
 * 枠の数字（Issue #193）を載せる。人の番・Approve 待ち・待ちの列の 3 つとも 0 件なら出さない（作業中だけのときも出さない）。
 * 指揮の SQLite の読み書きの行（Issue #285）も載せ、しきい値を超えていれば文面に 1 行足す（それだけでは出さない）。
 * Issue の姿が無い（突き合わせが GitHub を読めなかった）ときは出さない（その時間帯はまとめない）。
 * 知らせの ID は時間帯で決まるので、Cron が同じ時間帯に 2 回動いても、受け手が 2 通めを出さない。
 */
/** 読み書きの行を読む。読めなくてもまとめは出す（行を足さないだけ。Issue #285） */
async function sqlUsageOf(director: DigestDirector): Promise<SqlUsage | undefined> {
  try {
    return await director.sqlUsage?.();
  } catch (error) {
    console.error("指揮の読み書きの行を読めませんでした", error);
    return undefined;
  }
}

export async function runDigest(
  env: Env,
  scheduledTime: number,
  metas: readonly IssueMeta[] | null,
  director: DigestDirector = env.DIRECTOR.getByName(DIRECTOR_NAME),
): Promise<DigestRun> {
  if (metas === null) return { status: "no-github", count: 0 };
  const made = digest(
    await director.humanEntries(),
    metas,
    await director.approvalEntries(),
    await director.queueStats(),
    await sqlUsageOf(director),
  );
  const count = digestCount(made);
  if (!digestWanted(made)) return { status: "empty", count: 0 };
  const notice: DigestNotice = {
    kind: "digest",
    id: digestId(reconcileWindow(scheduledTime)),
    at: scheduledTime,
    ...made,
  };
  await env.SLACK_QUEUE.send(notice satisfies SlackNotice);
  return { status: "queued", count };
}
