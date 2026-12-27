import type { Assessment } from "../flow/core/assessment.ts";
import { repositoryOf } from "../repository/repository.ts";
import { labelList, storedAnswer } from "./core/issue-label.ts";
import type { OpinionResult } from "./core/second-opinion.ts";

/** リファインメントの後の 2 つめの見立ての記録（D1 の label_reviews）。Issue の本文と AI の答えの全文は残さない */

const DAY_MS = 24 * 60 * 60 * 1000;

export type OpinionAt = { issue: number; run: number; now: number };

/** 聞いている途中の記録は、これを過ぎたら、答えを待たない（Claude API を待つ上限の 60 秒に、書く分を足す） */
const CALLING_MS = 70_000;

/** 同じ回で、もう決めた見立て（adopted。2 つめを取れなかったものも）。asking: 重なって届いた同じ `/done` が、まだ聞いている */
export async function opinionBefore(
  env: Env,
  at: OpinionAt,
): Promise<{ adopted: Assessment | null; asking: boolean }> {
  const row = await env.DB.prepare(
    `SELECT result, adopted, updated_at FROM label_reviews
     WHERE repository = ? AND issue = ? AND run = ?`,
  )
    .bind(repositoryOf(env), at.issue, at.run)
    .first<{ result: string; adopted: string; updated_at: number }>();
  if (row === null) return { adopted: null, asking: false };
  return {
    adopted: row.result === "calling" ? null : storedAnswer(row.adopted),
    asking: row.result === "calling" && row.updated_at > at.now - CALLING_MS,
  };
}

/**
 * Claude API を呼ぶ前に、呼ぶ回数を 1 つ取る。24 時間の上限に達していれば false。作られたときのラベル付けとは別に数える
 * （だれでも作れる Issue で上限を使い切らせて、2 つめの見立てを止めさせない）。同じ回でもう決めた・まだ聞いているときも false
 */
export async function takeOpinionCall(
  env: Env,
  at: OpinionAt,
  { refined, dailyLimit }: { refined: Assessment; dailyLimit: number },
): Promise<boolean> {
  const done = await env.DB.prepare(
    `INSERT INTO label_reviews (repository, issue, run, result, refined, adopted, calls, updated_at)
     SELECT ?1, ?2, ?3, 'calling', ?4, ?4, 1, ?5
     WHERE (SELECT COALESCE(SUM(calls), 0) FROM label_reviews
             WHERE repository = ?1 AND updated_at > ?6) < ?7
     ON CONFLICT (repository, issue, run) DO UPDATE SET result = excluded.result,
       calls = calls + 1, updated_at = excluded.updated_at
       WHERE label_reviews.result = 'calling' AND label_reviews.updated_at <= ?8`,
  )
    .bind(
      repositoryOf(env),
      at.issue,
      at.run,
      labelList(refined),
      at.now,
      at.now - DAY_MS,
      dailyLimit,
      at.now - CALLING_MS,
    )
    .run();
  return done.meta.changes > 0;
}

export type Opinion = {
  result: OpinionResult;
  opinion?: Assessment;
  /** 実際に答えたモデル（断られて、別のモデルが答えることがある） */
  model?: string;
  /** 答えたキーの末尾 */
  keyTail?: string;
  usage?: { input: number; output: number };
  httpStatus?: number | null;
};

/** 書けたか。呼ぶ回数を取っていなければ（taken が false）、重なった `/done` の記録は、途中で落ちたもののほか上書きしない */
export async function noteOpinion(
  env: Env,
  at: OpinionAt,
  seen: { refined: Assessment; adopted: Assessment },
  given: Opinion & { taken: boolean },
): Promise<boolean> {
  const done = await env.DB.prepare(
    `INSERT INTO label_reviews (repository, issue, run, result, refined, opinion, adopted, model,
       input_tokens, output_tokens, http_status, updated_at, key_tail)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?15)
     ON CONFLICT (repository, issue, run) DO UPDATE SET result = ?4, refined = ?5, opinion = ?6,
       adopted = ?7, model = ?8, input_tokens = input_tokens + ?9,
       output_tokens = output_tokens + ?10, http_status = ?11, updated_at = ?12, key_tail = ?15
       WHERE ?13 OR (label_reviews.result = 'calling' AND label_reviews.updated_at <= ?14)`,
  )
    .bind(
      repositoryOf(env),
      at.issue,
      at.run,
      given.result,
      labelList(seen.refined),
      given.opinion === undefined ? "" : labelList(given.opinion),
      labelList(seen.adopted),
      given.model ?? null,
      given.usage?.input ?? 0,
      given.usage?.output ?? 0,
      given.httpStatus ?? null,
      at.now,
      given.taken ? 1 : 0,
      at.now - CALLING_MS,
      given.keyTail ?? null,
    )
    .run();
  return done.meta.changes > 0;
}
