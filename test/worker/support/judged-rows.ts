/** 第三者役の判定の控えと、それを GitHub に書いた記録の行。値は作り物 */
import { env } from "cloudflare:workers";

import { lastWeek } from "../../../src/dispatch/core/thread-review.ts";
import { type Json, NOW, REPO } from "./risk-world.ts";

const { from } = lastWeek(NOW);

const insert = (table: string, row: Json) => {
  const names = Object.keys(row);
  const marks = names.map(() => "?").join(",");
  return env.DB.prepare(`INSERT INTO ${table} (${names.join(",")}) VALUES (${marks})`).bind(
    ...Object.values(row),
  );
};
/** ふつうは、閉じ終えたもの */
export const judged = (thread: string, over: Json = {}, written: Json = {}) => {
  const row: Json = {
    repository: REPO,
    thread,
    sha: "a",
    last_reply: 0,
    pr: 7,
    base_sha: "b",
    url: "u",
    path: "src/a.ts",
    finding_by: "bot",
    replies: "[]",
    answered: "close",
    verdict: "close",
    dropped: "[]",
    guide: "g",
    judged_by: "routine",
    judged_at: from,
    ...over,
  };
  const { repository, sha, last_reply, pr, verdict } = row;
  const target = { repository, thread, sha, last_reply, pr, verdict, posted: verdict };
  const ends = { round: 1, state: "judged", post: "written", found_at: from, updated_at: from };
  return [
    insert("review_thread_judgments", row),
    insert("review_thread_targets", { ...target, ...ends, ...written }),
  ];
};

export const reviews = async (): Promise<Json[]> =>
  (await env.DB.prepare("SELECT * FROM review_thread_reviews ORDER BY thread, id").all<Json>())
    .results;
