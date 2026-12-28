import * as v from "valibot";

import { record } from "../../flow/core/schema.ts";
import { readEvent } from "./schema.ts";

/**
 * マージの決まりを判定し、App の名前でチェックを書く頼み。答えは commit に付くので、PR でなく頭の commit で頼む。
 * sha が null なら、開いている PR の頭の commit ごとに頼み直す（毎時の突き合わせと、設定を変える PR がマージされたとき）。
 * merged は、マージされた PR の番号。設定を変えていなければ、何もしない
 */
const ProtectionsCheckRequestSchema = record({
  kind: v.literal("protections-check"),
  sha: v.nullable(v.string()),
  merged: v.optional(v.number()),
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
  const read = readEvent(payload);
  if (event === "pull_request" && read.action === "closed") return mergedRequest(read.pull_request);
  const sha = changedSha(event, read);
  return sha === null ? null : { kind: "protections-check", sha };
}

type Event = ReturnType<typeof readEvent>;

const mergedRequest = ({ merged, number }: Event["pull_request"]): ProtectionsCheckRequest | null =>
  merged === true && number !== null
    ? { kind: "protections-check", sha: null, merged: number }
    : null;

function changedSha(event: string, { action, pull_request, check_suite }: Event): string | null {
  if (event === "check_suite") return action === "completed" ? check_suite.head_sha : null;
  return ["pull_request", "pull_request_review"].includes(event) ? pull_request.head.sha : null;
}
