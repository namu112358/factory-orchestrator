import { queryOptions } from "@tanstack/react-query";
import * as v from "valibot";

import { accountPath, mode, request, SLOTS } from "./api.ts";

/** src/console/core/standing.ts の Hold */
const HOLDS = ["blocked", "overlap", "person-pull", "order", "stopped", "unknown"] as const;
export type Hold = (typeof HOLDS)[number];

const standingSchema = v.object({
  issue: v.number(),
  title: v.string(),
  /** 開いている PR。無ければ、最新の PR */
  pr: v.nullable(v.number()),
  since: v.nullable(v.number()),
  place: v.picklist(["person", "waiting", "running", "manual"]),
  state: v.string(),
  /** 先頭が、いちばん先に片付けるもの */
  reasons: v.array(v.string()),
  /** 自動で進むなら null */
  todo: v.nullable(v.string()),
  people: v.array(v.string()),
  /** 今、どの仕事の数に入っているか（動いていなければ null） */
  slot: v.nullable(v.picklist(SLOTS)),
  /** 始まるとしたら、どの仕事の数に入るか（着手を待っていないか、まだ分からなければ null） */
  waits_slot: v.nullable(v.picklist(SLOTS)),
  /** 着手を待っている理由の種類（着手の待ちでなければ null） */
  hold: v.nullable(v.picklist(HOLDS)),
  /** hold が overlap のときの、重なりの相手の Issue */
  overlap_with: v.array(v.number()),
  /** 担当者（いなければ作った人）。people は、次に動く人 */
  owner: v.nullable(v.string()),
  /** 必須の検査を、次に自動で動かし直す時刻（動かし直していなければ null） */
  retry_at: v.nullable(v.number()),
});
export type Standing = v.InferOutput<typeof standingSchema>;

const statusSchema = v.object({
  repositories: v.array(
    v.object({
      repository: v.string(),
      mode,
      /** 本体の Worker がまだ控えを置いていなければ null */
      read_at: v.nullable(v.number()),
      last_fired_at: v.nullable(v.number()),
      /** 見直しが全部止まっているとき、動き出す見込みの時刻 */
      stopped_until: v.nullable(v.number()),
      /** 直近の毎時の読み取りで、開いている Issue の一覧を最後まで読めなかった */
      list_unread: v.boolean(),
      issues: v.array(standingSchema),
    }),
  ),
});
export type RepositoryStatus = v.InferOutput<typeof statusSchema>["repositories"][number];

export const statusQuery = (account: string) =>
  queryOptions({
    queryKey: ["account", account, "status"],
    queryFn: async () => v.parse(statusSchema, await request(accountPath(account, "status"))),
  });
