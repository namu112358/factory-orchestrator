/** 第三者役の判定から、別の AI に見直させるものを選ぶ（src/dispatch/thread-review-pick.ts） */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { lastWeek } from "../../src/dispatch/core/thread-review.ts";
import { pickThreadReviews } from "../../src/dispatch/thread-review-pick.ts";
import { forgetJudgments } from "../../src/reconcile/judgments.ts";
import { clearRecords } from "./support/factory.ts";
import { type Json, NOW, REPO, riskEnv } from "./support/risk-world.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const { from, until } = lastWeek(NOW);

beforeEach(clearRecords);
afterEach(async () => {
  await env.DB.exec("DELETE FROM repositories");
});

const judged = (thread: string, over: Json = {}) => {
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
  const names = Object.keys(row);
  const marks = names.map(() => "?").join(",");
  return env.DB.prepare(
    `INSERT INTO review_thread_judgments (${names.join(",")}) VALUES (${marks})`,
  ).bind(...Object.values(row));
};
const many = (count: number, name: string, over: Json = {}) =>
  Array.from({ length: count }, (_, i) => judged(`${name}${i}`, over));

const pick = (over: Json = {}, now = NOW) =>
  pickThreadReviews(riskEnv("", { REVIEW_THREAD_JUDGE: "true", ...over }), now);
const rows = async (): Promise<Json[]> =>
  (await env.DB.prepare("SELECT * FROM review_thread_reviews ORDER BY thread").all<Json>()).results;
const threads = async () => (await rows()).map((row) => row["thread"]);

describe("見直す判定を選ぶ", () => {
  it("前の週の判定だけを、少なければ全部選ぶ", async () => {
    await env.DB.batch([
      judged("first"),
      judged("last", { judged_at: until - 1, verdict: "human" }),
      judged("before", { judged_at: from - 1 }),
      judged("after", { judged_at: until }),
      judged("other", { repository: "Acme/other" }),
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

  it("リポジトリごとに数える", async () => {
    await env.DB.batch([...many(31, "a"), ...many(31, "b", { repository: "Acme/other" })]);
    await pick();
    await pick({ GITHUB_REPOSITORY: "Acme/other" });
    expect(await rows()).toHaveLength(60);
  });

  it("設定が切・止め札なら選ばない。影なら選ぶ", async () => {
    await judged("t1").run();
    await pick({ REVIEW_THREAD_JUDGE: "false" });
    await pick({ DIRECTOR_MODE: "paused" });
    expect(await rows()).toEqual([]);
    await pick({ DIRECTOR_MODE: "shadow" });
    expect(await threads()).toEqual(["t1"]);
  });
});

describe("選んだ行を消す", () => {
  it("90 日で消す", async () => {
    await judged("t1").run();
    await pick();
    await forgetJudgments(env, NOW + 90 * DAY - 1);
    expect(await threads()).toEqual(["t1"]);
    await forgetJudgments(env, NOW + 90 * DAY);
    expect(await threads()).toEqual([]);
  });

  it("台帳から外したリポジトリの分だけを消す", async () => {
    await env.DB.batch([judged("t1"), judged("t2", { repository: "Acme/other" })]);
    await pick();
    await pick({ GITHUB_REPOSITORY: "Acme/other" });
    await env.DB.exec(
      "INSERT INTO repositories (repository, updated_at) VALUES ('acme/app', 0); DELETE FROM repositories WHERE repository = 'acme/app'",
    );
    expect(await threads()).toEqual(["t2"]);
  });
});
