import * as v from "valibot";

import { record } from "../../flow/core/schema.ts";
import { readEvent } from "./schema.ts";

/**
 * マージの決まりを判定し、App の名前でチェックを書く頼み。答えは commit に付くので、PR でなく頭の commit で頼む。
 * sha が null なら、開いている PR の頭の commit ごとに頼み直す（毎時の突き合わせ）
 */
const ProtectionsCheckRequestSchema = record({
  kind: v.literal("protections-check"),
  sha: v.nullable(v.string()),
});

export type ProtectionsCheckRequest = v.InferOutput<typeof ProtectionsCheckRequestSchema>;

export const isProtectionsCheckRequest = (x: unknown): x is ProtectionsCheckRequest =>
  v.is(ProtectionsCheckRequestSchema, x);

/**
 * 答えが変わりうる出来事。チェックは 1 つずつ（check_run）でなく組の終わりで見る。1 回の判定で GitHub を何度も読むため。
 * 自分の書いたチェックの組の終わりでも判定し直すが、同じ答えは書かないので止まる
 */
export function protectionsCheckRequestOf(
  event: string,
  payload: unknown,
): ProtectionsCheckRequest | null {
  const sha = changedSha(event, readEvent(payload));
  return sha === null ? null : { kind: "protections-check", sha };
}

function changedSha(
  event: string,
  { action, pull_request: pull, check_suite: suite }: ReturnType<typeof readEvent>,
): string | null {
  if (event === "check_suite") return action === "completed" ? suite.head_sha : null;
  if (event === "pull_request") return action === "closed" ? null : pull.head.sha;
  return event === "pull_request_review" ? pull.head.sha : null;
}
