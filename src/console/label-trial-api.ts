import {
  type LabelTrial,
  parseLabelTrial,
  parseTrialAnswers,
  trialProblem,
} from "./core/label-trial.ts";
import { parseFacts } from "./core/modes.ts";
import { isAdmin } from "./core/ports-input.ts";
import { type ApiAnswer, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { whenReady } from "./settings-store.ts";
import { visible } from "./view.ts";
import { originOf } from "./worker-url.ts";

/**
 * 保存する前の指示とモデルを、過去の Issue で試す（docs/design/console.md の「過去の Issue で試す」）。
 * この Worker は、登録したキーを開けず、GitHub の Issue も読めないので、頼みを D1 に置いて本体の Worker に知らせる
 */
const DAY_MS = 24 * 60 * 60 * 1000;
/** 1 回で、最大 5 件 × モデルの数だけ Claude API を呼ぶ */
const DAILY_LIMIT = 20;
/** 本体の Worker が Claude API を待つ 75 秒に、前後の分を足す */
const TIMEOUT_MS = 90_000;

type Target = { repository: string; url: string | null };

async function targetOf(
  env: PortsEnv,
  who: Session,
  account: string,
  asked: string,
): Promise<Target | null> {
  const row = await env.DB.prepare(
    `SELECT r.repository, (SELECT facts FROM worker_status WHERE account = ?3) AS facts
     FROM repositories r
     WHERE lower(r.repository) = lower(?1) AND lower(r.repository) LIKE ?4
       AND ${visible("r.repository", { id: "?2", account: "?3" })}`,
  )
    .bind(asked, who.view, account, `${account}/%`)
    .first<{ repository: string; facts: string | null }>();
  return row === null
    ? null
    : { repository: row.repository, url: originOf(parseFacts(row.facts ?? undefined)?.url ?? "") };
}

async function place(
  env: PortsEnv,
  who: Session,
  { trial, now }: { trial: LabelTrial; now: number },
): Promise<string | null> {
  // 保存していない指示と Issue の題を、上限を数え終えた後まで残さない
  await env.DB.prepare("DELETE FROM label_trials WHERE created_at <= ?")
    .bind(now - DAY_MS)
    .run();
  const id = crypto.randomUUID();
  const done = await env.DB.prepare(
    `INSERT INTO label_trials (id, repository, instructions, models, result, created_by, created_at)
     SELECT ?1, ?2, ?3, ?4, 'queued', ?5, ?6
     WHERE (SELECT COUNT(*) FROM label_trials WHERE repository = ?2 AND created_at > ?7) < ?8`,
  )
    .bind(
      id,
      trial.repository.toLowerCase(),
      trial.instructions,
      trial.models.join(","),
      who.login.toLowerCase(),
      now,
      now - DAY_MS,
      DAILY_LIMIT,
    )
    .run();
  return done.meta.changes > 0 ? id : null;
}

/** 届いたかは、本体の Worker の答えでなく、D1 の結果で見る */
async function notify(url: string, id: string, fetcher: typeof fetch): Promise<void> {
  try {
    const response = await fetcher(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id }),
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await response.body?.cancel();
    if (!response.ok) console.error("本体の Worker が試しを断りました", response.status);
  } catch (error) {
    console.error("本体の Worker に試しを知らせられませんでした", error);
  }
}

async function resultOf(env: PortsEnv, id: string, models: readonly string[]): Promise<ApiAnswer> {
  const row = await env.DB.prepare("SELECT result, answers FROM label_trials WHERE id = ?")
    .bind(id)
    .first<{ result: string; answers: string | null }>();
  const answers = row?.result === "done" ? parseTrialAnswers(row.answers) : null;
  return answers === null
    ? refuse(502, trialProblem(row?.result ?? ""))
    : { status: 200, body: { models, answers } };
}

export async function tryLabels(
  env: PortsEnv,
  who: Session,
  account: string,
  given: { body: unknown; now: number; fetch: typeof fetch },
): Promise<ApiAnswer> {
  if (!isAdmin(env.CONSOLE_ADMINS, who.login)) {
    return refuse(403, "過去の Issue で試せるのは、管理する人だけです");
  }
  const trial = parseLabelTrial(given.body);
  if (trial === null) return refuse(400, "試す指示かモデルの形が合いません");
  return await whenReady(async () => {
    const target = await targetOf(env, who, account, trial.repository);
    if (target === null) return refuse(400, "本体の Worker が見ていないリポジトリです");
    if (target.url === null) return refuse(409, "本体の Worker が、まだ URL を置いていません");
    const id = await place(env, who, { trial, now: given.now });
    if (id === null)
      return refuse(429, `試せるのは、リポジトリごとに 24 時間で ${DAILY_LIMIT} 回までです`);
    await notify(`${target.url}/r/${target.repository}/trial`, id, given.fetch);
    return resultOf(env, id, trial.models);
  });
}
