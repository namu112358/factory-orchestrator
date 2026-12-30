import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import * as v from "valibot";

import { accountPath, request } from "./api.ts";

export const TIMELINE_KINDS = ["run", "merge", "mode"] as const;
export type TimelineKind = (typeof TIMELINE_KINDS)[number];

const record = { id: v.string(), at: v.number(), repository: v.string() };

const itemSchema = v.variant("kind", [
  v.object({
    ...record,
    kind: v.literal("run"),
    issue: v.number(),
    title: v.nullable(v.string()),
    job: v.nullable(v.string()),
    /** 終わり方の言葉。動いていれば null */
    end: v.nullable(v.string()),
  }),
  v.object({
    ...record,
    kind: v.literal("merge"),
    pr: v.number(),
    title: v.nullable(v.string()),
    /** 人が承認かマージをした */
    by_person: v.boolean(),
  }),
  v.object({
    ...record,
    kind: v.literal("mode"),
    from_mode: v.string(),
    to_mode: v.string(),
    changed_by: v.string(),
  }),
]);
export type TimelineItem = v.InferOutput<typeof itemSchema>;

const timelineSchema = v.object({
  items: v.array(itemSchema),
  /** 続きを読む位置（無ければ null） */
  next: v.nullable(v.string()),
});

/** repository が null なら、見られるリポジトリの全部。kind が null なら、すべての種類 */
type Asked = { repository: string | null; kind: TimelineKind | null };

async function read(account: string, { repository, kind }: Asked, before: string | null) {
  const asked = Object.entries({ repository, kind, before }).flatMap(([name, value]) =>
    value === null ? [] : [[name, value]],
  );
  const path = accountPath(account, `timeline?${new URLSearchParams(asked)}`);
  return v.parse(timelineSchema, await request(path));
}

export const timelineQuery = (account: string, asked: Asked) =>
  infiniteQueryOptions({
    queryKey: ["account", account, "timeline", asked],
    queryFn: ({ pageParam }) => read(account, asked, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: ({ next }) => next,
  });

/** ホームに出す、先頭の分だけ */
export const recentQuery = (account: string, repository: string) =>
  queryOptions({
    queryKey: ["account", account, "recent", repository],
    queryFn: () => read(account, { repository, kind: null }, null),
  });
