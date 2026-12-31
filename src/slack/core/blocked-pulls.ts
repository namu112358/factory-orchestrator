/** 毎時のまとめに出す、人の名義で作られて既定のブランチに入らない PR（見分け方は docs/design/merge-protections.md） */
import * as v from "valibot";

import {
  finiteNumber,
  intAtLeast,
  nonEmptyText,
  positiveInt,
  record,
} from "../../flow/core/schema.ts";
import { SOURCE_REPOSITORY } from "../../repository/core/source-repository.ts";
import { formatAge, mention, shortTitle } from "./mrkdwn.ts";

/** items: 古い順・unread: 数の上限か失敗で、入るかを確かめていない人の名義の PR の数 */
export const BlockedPullsSchema = record({
  items: v.array(
    record({
      pr: positiveInt,
      title: v.string(),
      people: v.array(nonEmptyText()),
      createdAt: finiteNumber,
    }),
  ),
  unread: intAtLeast(0),
});

type BlockedPulls = v.InferOutput<typeof BlockedPullsSchema>;

/** 作り直し方は配布元にだけある */
const REMAKE_URL = `https://github.com/${SOURCE_REPOSITORY}/blob/main/docs/runbooks/setup.md`;

/** 確かめていない PR も出す（黙って落とすと、止まっていないように見える） */
export const blockedPullsWanted = (b: BlockedPulls | undefined): b is BlockedPulls =>
  b !== undefined && b.items.length + b.unread > 0;

/** 出すものが無ければ空 */
export function blockedPullsText(
  blocked: BlockedPulls | undefined,
  users: ReadonlyMap<string, string>,
  repository: string,
  now: number,
): string {
  if (!blockedPullsWanted(blocked)) return "";
  const { items, unread } = blocked;
  const unknown = `人の名義の PR が ${unread} 件（マージに進めるかは確かめていません）`;
  if (items.length === 0) return unknown;
  return [
    `マージに進めない PR（${items.length} 件）`,
    ...items.map((p) => {
      const who = p.people.map((login) => mention(users, login)).join(" ");
      const link = `<https://github.com/${repository}/pull/${p.pr}|#${p.pr}>`;
      return `• ${link} ${shortTitle(p.title)}（${who}・${formatAge(now - p.createdAt)}）`;
    }),
    ...(unread > 0 ? [`ほかに、${unknown}`] : []),
    "理由: 人の名義の PR は、既定のブランチに入りません",
    `すること: bot の名義で作り直すか、閉じる（<${REMAKE_URL}|作り直し方>）`,
  ].join("\n");
}
