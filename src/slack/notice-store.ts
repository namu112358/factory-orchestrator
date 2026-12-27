import { AUTO_APPROVER } from "../flow/core/split.ts";
import { repositoryOf } from "../repository/repository.ts";
import type { NoticeResult, SlackMessageRef, SlackVerdict } from "./core/slack.ts";

type StoreEnv = { DB: D1Database; GITHUB_REPOSITORY?: string };

/** 1 通を送っている受け手の印の長さ。この間に同じ知らせが来たら、後で受け直す（2 通送らない） */
export const SLACK_LEASE_MS = 2 * 60_000;

/** Slack の答えのうち D1 に残すもの。本文は残さない */
export type Posted = {
  verdict: SlackVerdict;
  httpStatus: number | null;
  error: string | null;
  ref: SlackMessageRef | null;
};

/** D1 の slack_notices の 1 行（文面は持たない） */
export type NoticeRow = {
  id: string;
  kind: "dm" | "digest" | "rest";
  issue?: number | null;
  count?: number | null;
  slackId?: string | null;
  reason?: string | null;
};

/** 同じ id の行があれば何もしない（配り直しで行を増やさない）。書けなくても受け手は止めない（ログに残すだけ） */
export async function recordSkipped(env: StoreEnv, row: NoticeRow, detail: string, at: number) {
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
 * go: 送ってよい・final: もう送った・送らない・あきらめた（受け取って終える）・busy: 別の受け手が送っている。
 * 行が無ければ、送っている途中（result が NULL）の行を作る。やり直し（retry）の行と、印の切れた途中の行は、印を取り直せる。
 */
export async function claimRow(
  env: StoreEnv,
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

/**
 * 書けなくても受け手は止めない（送った後に書けないとき、送り直さないため）。
 * channel・ts は結果と同じ 1 回の書き込みで残す（別に書くと、2 つめだけ落ちて欠ける）。再送の NULL で前の値を消さない
 */
export async function finishRow(
  env: StoreEnv,
  id: string,
  outcome: Omit<Posted, "verdict"> & { result: NoticeResult },
  at: number,
) {
  const { result, httpStatus, error, ref } = outcome;
  try {
    await env.DB.prepare(
      `UPDATE slack_notices SET result = ?, http_status = ?, slack_error = ?,
         channel = COALESCE(?, channel), ts = COALESCE(?, ts),
         attempts = attempts + 1, lease_until = NULL, at = ?
       WHERE repository = ? AND id = ?`,
    )
      .bind(
        result,
        httpStatus,
        error,
        ref?.channel ?? null,
        ref?.ts ?? null,
        at,
        repositoryOf(env),
        id,
      )
      .run();
  } catch (error_) {
    console.error("知らせの結果を D1 に残せませんでした", id, result, error_);
  }
}

/** そのコメントの案は、人の承認を待たずに分けるものか（分割の台帳の持ち主は src/dispatch/split-store.ts） */
export async function isAutoSplit(
  env: StoreEnv,
  issue: number,
  commentId: number,
): Promise<boolean> {
  const found = await env.DB.prepare(
    "SELECT 1 FROM issue_splits WHERE repository = ? AND issue = ? AND comment_id = ? AND approved_by = ?",
  )
    .bind(repositoryOf(env), issue, commentId, AUTO_APPROVER)
    .first();
  return found !== null;
}
