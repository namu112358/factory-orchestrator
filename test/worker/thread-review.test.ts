/** 第三者役の判定から、別の AI に見直させるものを選ぶ（src/dispatch/thread-review-pick.ts） */
import { createScheduledController } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { lastWeek } from "../../src/dispatch/core/thread-review.ts";
import { pickThreadReviews } from "../../src/dispatch/thread-review-pick.ts";
import worker from "../../src/index.ts";
import { forgetJudgments } from "../../src/reconcile/judgments.ts";
import { clearRecords } from "./support/factory.ts";
import { type Json, NOW, REPO, riskEnv } from "./support/risk-world.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const { from, until } = lastWeek(NOW);

beforeEach(clearRecords);
afterEach(async () => {
  vi.restoreAllMocks();
  await env.DB.exec("DELETE FROM repositories");
});

const insert = (table: string, row: Json) => {
  const names = Object.keys(row);
  const marks = names.map(() => "?").join(",");
  return env.DB.prepare(`INSERT INTO ${table} (${names.join(",")}) VALUES (${marks})`).bind(
    ...Object.values(row),
  );
};
/** 判定の控えと、それを GitHub に書いた記録。ふつうは、閉じ終えたもの */
const judged = (thread: string, over: Json = {}, written: Json = {}) => {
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
const many = (count: number, name: string, over: Json = {}) =>
  Array.from({ length: count }, (_, i) => judged(`${name}${i}`, over)).flat();

const pick = (over: Json = {}, now = NOW) =>
  pickThreadReviews(riskEnv("", { REVIEW_THREAD_JUDGE: "true", ...over }), now);
const rows = async (): Promise<Json[]> =>
  (await env.DB.prepare("SELECT * FROM review_thread_reviews ORDER BY thread").all<Json>()).results;
const threads = async () => (await rows()).map((row) => row["thread"]);

describe("見直す判定を選ぶ", () => {
  it("前の週の判定だけを、少なければ全部選ぶ", async () => {
    await env.DB.batch([
      ...judged("first"),
      ...judged("last", { judged_at: until - 1, verdict: "human" }),
      ...judged("before", { judged_at: from - 1 }),
      ...judged("after", { judged_at: until }),
      ...judged("other", { repository: "Acme/other" }),
    ]);
    await pick();
    expect(await rows()).toMatchObject([
      { thread: "first", closed: 1, state: "picked", week: from, picked_at: NOW, verdict: null },
      { thread: "last", closed: 0, state: "picked", week: from, picked_at: NOW, verdict: null },
    ]);
  });

  it("超えたら、閉じた判定は 30 件・閉じなかった判定は 10 件を選び、毎時に流しても増えない", async () => {
    await env.DB.batch([...many(33, "c"), ...many(12, "o", { verdict: "instruct" })]);
    await pick();
    const picked = await rows();
    expect(picked.filter((row) => row["closed"] === 1)).toHaveLength(30);
    expect(picked.filter((row) => row["closed"] === 0)).toHaveLength(10);
    await pick({}, NOW + HOUR);
    expect(await rows()).toEqual(picked);
  });

  it("閉じると判定しても、実際に閉じなかったものは、どちらにも選ばない。影で書かなかったものは選ぶ", async () => {
    await env.DB.batch([
      ...judged("closed"),
      ...judged("shadow", {}, { post: "shadow", posted: null }),
      ...judged("handed-over", {}, { posted: "human" }),
      ...judged("not-closed", {}, { post: "failed" }),
      ...judged("moved", {}, { post: "moved", posted: null }),
      ...judged("waiting", {}, { post: "waiting", posted: null }),
    ]);
    await pick();
    expect(await rows()).toMatchObject([
      { thread: "closed", closed: 1 },
      { thread: "shadow", closed: 1 },
    ]);
  });

  it("リポジトリごとに数える", async () => {
    await env.DB.batch([...many(31, "a"), ...many(31, "b", { repository: "Acme/other" })]);
    await pick();
    await pick({ GITHUB_REPOSITORY: "Acme/other" });
    expect(await rows()).toHaveLength(60);
  });

  it("設定が切・止め札なら選ばない。影なら選ぶ", async () => {
    await env.DB.batch(judged("t1"));
    await pick({ REVIEW_THREAD_JUDGE: "false" });
    await pick({ DIRECTOR_MODE: "paused" });
    expect(await rows()).toEqual([]);
    await pick({ DIRECTOR_MODE: "shadow" });
    expect(await threads()).toEqual(["t1"]);
  });

  it("毎時の仕事が選ぶ", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    await env.DB.batch(judged("t1", { repository: env.GITHUB_REPOSITORY }));
    const controller = createScheduledController({ scheduledTime: new Date(NOW) });
    await worker.scheduled(controller, { ...env, REVIEW_THREAD_JUDGE: "true" } as unknown as Env);
    expect(await threads()).toEqual(["t1"]);
  });
});

describe("選んだ行を消す", () => {
  it("90 日で消す", async () => {
    await env.DB.batch(judged("t1"));
    await pick();
    await forgetJudgments(env, NOW + 90 * DAY - 1);
    expect(await threads()).toEqual(["t1"]);
    await forgetJudgments(env, NOW + 90 * DAY);
    expect(await threads()).toEqual([]);
  });

  it("台帳から外したリポジトリの分だけを消す", async () => {
    await env.DB.batch([...judged("t1"), ...judged("t2", { repository: "Acme/other" })]);
    await pick();
    await pick({ GITHUB_REPOSITORY: "Acme/other" });
    await env.DB.exec(
      "INSERT INTO repositories (repository, updated_at) VALUES ('acme/app', 0); DELETE FROM repositories WHERE repository = 'acme/app'",
    );
    expect(await threads()).toEqual(["t2"]);
  });
});
