import { notifyWorker, targetOf } from "./ask-worker.ts";
import {
  type LabelTrial,
  parseLabelTrial,
  parseTrialAnswers,
  trialProblem,
} from "./core/label-trial.ts";
import { whenManaged } from "./managers.ts";
import { type ApiAnswer, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";

/**
 * 保存する前の指示とモデルを、過去の Issue で試す（docs/design/console.md の「過去の Issue で試す」）。
 * この Worker は、登録したキーを開けず、GitHub の Issue も読めないので、頼みを D1 に置いて本体の Worker に知らせる
 */
const DAY_MS = 24 * 60 * 60 * 1000;
/** 本体の Worker が Claude API を待つ 75 秒に、前後の分を足す */
const TIMEOUT_MS = 90_000;

async function place(
  env: PortsEnv,
  who: Session,
  { trial, now }: { trial: LabelTrial; now: number },
): Promise<string> {
  // 保存していない指示と Issue の題を、残し続けない
  await env.DB.prepare("DELETE FROM label_trials WHERE created_at <= ?")
    .bind(now - DAY_MS)
    .run();
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO label_trials (id, repository, instructions, models, result, created_by, created_at)
     VALUES (?, ?, ?, ?, 'queued', ?, ?)`,
  )
    .bind(
      id,
      trial.repository.toLowerCase(),
      trial.instructions,
      trial.models.join(","),
      who.login.toLowerCase(),
      now,
    )
    .run();
  return id;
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

export const tryLabels = (
  env: PortsEnv,
  who: Session,
  account: string,
  given: { body: unknown; now: number; fetch: typeof fetch },
): Promise<ApiAnswer> =>
  whenManaged(env, who, account, {
    asked: parseLabelTrial(given.body),
    malformed: "試す指示かモデルの形が合いません",
    refused: "過去の Issue で試せるのは、管理する人だけです",
    run: async (trial) => {
      const target = await targetOf(env, who, account, trial.repository);
      if (target === null) return refuse(400, "本体の Worker が見ていないリポジトリです");
      if (target.url === null) return refuse(409, "本体の Worker が、まだ URL を置いていません");
      const id = await place(env, who, { trial, now: given.now });
      await notifyWorker(`${target.url}/r/${target.repository}/trial`, {
        id,
        what: "試し",
        timeoutMs: TIMEOUT_MS,
        fetcher: given.fetch,
      });
      return resultOf(env, id, trial.models);
    },
  });
