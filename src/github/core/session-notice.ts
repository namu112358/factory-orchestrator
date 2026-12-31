import * as v from "valibot";

import { nonEmptyText, positiveInt, record } from "../../flow/core/schema.ts";

/**
 * 実装の済んだ、止まった会話の Issue を人の番にした知らせ。人の番の台帳（human_entries）に入りが無いので、dm とは別の種類にする。
 * dispatch が積み、slack が送る（dispatch は slack を読めないので、形をここに置く）
 */
export const SessionNoticeSchema = record({
  kind: v.literal("merged-session"),
  id: nonEmptyText(),
  issue: positiveInt,
});

export type SessionNotice = v.InferOutput<typeof SessionNoticeSchema>;

/** markedAt（印を付けた時刻）で決まるので、受け直しと毎時の突き合わせでは同じ ID、印を付け直した後は別の ID になる */
export const sessionNotice = (issue: number, markedAt: number | null): SessionNotice => ({
  kind: "merged-session",
  id: `merged-session:${issue}:${markedAt ?? 0}`,
  issue,
});
