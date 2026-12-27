import * as v from "valibot";

import { LABELS } from "../../flow/core/labels.ts";
import { positiveInt, record } from "../../flow/core/schema.ts";
import { id, isoTime, nested, read, rows, text } from "./schema.ts";

/**
 * 会話のセッションが付けた `state:working` が、会話の止まった後も残っていれば外す頼み。毎時の突き合わせ（reconcile）が積み、
 * 写しの受け手（dispatch）が Issue を引き直して書く。残すと、AI の回がその Issue をずっと拾わない
 */
const StaleSessionRequestSchema = record({ kind: v.literal("stale-session"), issue: positiveInt });

export type StaleSessionRequest = v.InferOutput<typeof StaleSessionRequestSchema>;

export const isStaleSessionRequest = (x: unknown): x is StaleSessionRequest =>
  v.is(StaleSessionRequestSchema, x);

const DAYS = 3;

/** 週末をまたいでも外れない長さ。外れた後は、整えの回がその Issue を拾いうる */
export const STALE_SESSION_MS = DAYS * 86_400_000;

const issueShape = record({
  number: id,
  /** PR の行は、この欄がある（値は問わない） */
  pull_request: v.optional(v.unknown()),
  state: text,
  labels: rows(nested({ name: text })),
  updated_at: isoTime,
  body: text,
});

type IssueRow = v.InferOutput<typeof issueShape>;

const working = (issue: IssueRow): boolean =>
  issue.state === "open" &&
  issue.pull_request === undefined &&
  issue.labels.some((l) => l?.name === LABELS.working);

/** 動いた時刻を読めなければ、止まったと見なさない */
const stale = (issue: IssueRow, now: number): boolean =>
  working(issue) && now - (issue.updated_at ?? now) >= STALE_SESSION_MS;

/** `GET /issues/{n}` の答えが、今も外してよい姿か */
export function isStaleSession(json: unknown, now: number): boolean {
  const issue = read(issueShape, json);
  return issue !== null && stale(issue, now);
}

const MENTION = /(?:#|\/issues\/)(\d+)\b/gu;

/**
 * 開いている Issue と PR の一覧（`GET /repos/{owner}/{repo}/issues?state=open` のすべてのページの行）から、頼みを作る。
 * 開いた PR の本文に番号が出てくる Issue は、結び方（`Closes`・`Refs`）を問わず外す（承認を何日も待つ PR があるため）
 */
export function staleSessionRequests(json: readonly unknown[], now: number): StaleSessionRequest[] {
  const all = v.parse(rows(issueShape), json).filter((r) => r !== null);
  const inPulls = new Set(
    all
      .filter((r) => r.pull_request !== undefined)
      .flatMap((r) => [...(r.body ?? "").matchAll(MENTION)].map((m) => Number(m[1]))),
  );
  return all.flatMap((r) =>
    r.number !== null && stale(r, now) && !inPulls.has(r.number)
      ? [{ kind: "stale-session", issue: r.number }]
      : [],
  );
}

export const staleSessionComment = (): string =>
  [
    "<!-- routines-metrics:stale-session -->",
    `${DAYS} 日のあいだ動きが無く、開いている PR も無いので、\`${LABELS.working}\` を外しました。この後、AI の回がこの Issue を拾うことがあります。`,
    "",
    `- 会話で続けるなら、\`${LABELS.working}\` を付け直してください。`,
    "- 終わっているなら、結果をコメントに書いて閉じてください。",
  ].join("\n");
