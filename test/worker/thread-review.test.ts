/** 第三者役の判定から、別の AI に見直させるものを選んで頼む（src/dispatch/thread-review-pick.ts） */
import { createScheduledController } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { lastWeek } from "../../src/dispatch/core/thread-review.ts";
import { takeBatch } from "../../src/dispatch/review-threads-store.ts";
import { noteJudgments } from "../../src/dispatch/thread-judge-store.ts";
import { askThreadReviews } from "../../src/dispatch/thread-review-pick.ts";
import worker from "../../src/index.ts";
import { forgetJudgments } from "../../src/reconcile/judgments.ts";
import { judged, reviews as rows } from "./support/judged-rows.ts";
import { clearRecords } from "./support/records.ts";
import { type Json, NOW, riskEnv } from "./support/risk-world.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const { from, until } = lastWeek(NOW);

beforeEach(clearRecords);
afterEach(async () => {
  vi.restoreAllMocks();
  await env.DB.exec("DELETE FROM repositories");
});

const many = (count: number, name: string, over: Json = {}) =>
  Array.from({ length: count }, (_, i) => judged(`${name}${i}`, over)).flat();

/** 頼んだものを返す */
const pick = async (over: Json = {}, now = NOW) => {
  const sent: Json[] = [];
  const queue = { send: (body: Json) => Promise.resolve(void sent.push(body)) };
  const given = { REVIEW_THREAD_JUDGE: "true", ISSUE_LABEL_QUEUE: queue, ...over };
  await askThreadReviews(riskEnv("", given), now);
  return sent;
};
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
      { thread: "first", closed: 1, state: "asked", week: from, picked_at: NOW, verdict: null },
      { thread: "last", closed: 0, state: "asked", week: from, picked_at: NOW, verdict: null },
    ]);
  });

  it("超えたら、閉じた判定は 30 件・閉じなかった判定は 10 件を選び、毎時に流しても増えない", async () => {
    await env.DB.batch([...many(33, "c"), ...many(12, "o", { verdict: "instruct" })]);
    expect(await pick(), "5 件ずつまとめる").toHaveLength(8);
    const picked = await rows();
    expect(picked.filter((row) => row["closed"] === 1)).toHaveLength(30);
    expect(picked.filter((row) => row["closed"] === 0)).toHaveLength(10);
    expect(await pick({}, NOW + HOUR)).toEqual([]);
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

  it("閉じなかった判定は、書き込みが終わったものだけを選ぶ。まだのものは、同じ組のまま判定し直されうる", async () => {
    const open = (post: string | null) =>
      judged(`${post}`, { verdict: "instruct" }, { post, posted: null });
    const posts = ["written", "shadow", "failed", "waiting", "replied", "moved", null];
    await env.DB.batch(posts.flatMap(open));
    await pick();
    expect(await threads()).toEqual(["failed", "shadow", "written"]);
  });

  it("積めなければ次の時間に、失われた依頼は 6 時間後に、新しいまとまりで頼み直す", async () => {
    await env.DB.batch(judged("t1"));
    const full = { send: () => Promise.reject(new Error("積めない")) };
    await expect(pick({ ISSUE_LABEL_QUEUE: full })).rejects.toThrow();
    expect(await rows()).toMatchObject([{ state: "picked" }]);
    const [first] = await pick();
    expect(await pick({}, NOW + 5 * HOUR)).toEqual([]);
    const [again] = await pick({}, NOW + 6 * HOUR);
    expect(again?.["batch"]).not.toBe(first?.["batch"]);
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

  it("毎時の仕事が選んで頼む", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    await env.DB.batch(judged("t1", { repository: env.GITHUB_REPOSITORY }));
    const controller = createScheduledController({ scheduledTime: new Date(NOW) });
    const send = vi.fn(() => Promise.resolve());
    const given = { ...env, REVIEW_THREAD_JUDGE: "true", ISSUE_LABEL_QUEUE: { send } };
    await worker.scheduled(controller, given as unknown as Env);
    expect(await rows()).toMatchObject([{ thread: "t1", state: "asked" }]);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ kind: "thread-review" }));
  });
});

/** 書き込みの依頼が失われたスレッドを、同じ頭の commit と返信のまま判定し直す（本物の受け手と同じ書き方） */
const rejudge = async (thread: string, now: number) => {
  await env.DB.prepare(
    "UPDATE review_thread_targets SET post = 'waiting', updated_at = 0 WHERE thread = ?",
  )
    .bind(thread)
    .run();
  const at = riskEnv("", {});
  const batch = crypto.randomUUID();
  expect(await takeBatch(at, { sha: "a", now, batch }, [{ thread, lastReply: 0 }])).toBe(1);
  const given = {
    thread: { id: thread, path: "p", line: 1, finding: { url: "u", by: "bot" } },
    settled: { answered: "close", verdict: "close" },
    texts: { finding: "f", replies: [], code: null, reason: "r", instruction: null, dropped: [] },
    postId: crypto.randomUUID(),
  };
  await noteJudgments(
    at,
    { baseSha: "b", batch, now, guide: "g", judgedBy: { by: "routine", model: null } },
    [given as unknown as Parameters<typeof noteJudgments>[2][number]],
  );
};

describe("選んだ後に、控えが替わったもの", () => {
  it.each(["picked", "asked"])(
    "%s なら replaced として残し、同じ回で代わりを選ぶ",
    async (state) => {
      await env.DB.batch(many(31, "c"));
      await pick();
      await env.DB.prepare("UPDATE review_thread_reviews SET state = ?").bind(state).run();
      const before = await threads();
      const [thread] = before;
      await rejudge(String(thread), NOW);
      await pick({}, NOW + HOUR);
      const after = await rows();
      const replaced = after.filter((row) => row["failure"] === "replaced");
      expect(replaced).toMatchObject([{ thread, state: "undecided", verdict: null }]);
      expect(after).toHaveLength(31);
      const rest = after.filter((row) => row["failure"] === null).map((row) => row["thread"]);
      expect(rest).toHaveLength(30);
      expect(before).not.toEqual(expect.arrayContaining(rest));
    },
  );

  it("前の週のうちに判定し直され、書き終えていれば、新しい控えのほうを選ぶ", async () => {
    await env.DB.batch(judged("t1"));
    await pick();
    await rejudge("t1", until - 1);
    await env.DB.exec("UPDATE review_thread_targets SET post = 'written', posted = 'close'");
    await pick({}, NOW + HOUR);
    expect(await rows()).toMatchObject([
      { judged_at: from, state: "undecided", failure: "replaced" },
      { judged_at: until - 1, state: "asked", failure: null },
    ]);
  });

  it("控えが消えていても、判断できなかったものと混ぜない", async () => {
    await env.DB.batch(judged("t1"));
    await pick();
    await env.DB.exec("DELETE FROM review_thread_judgments");
    await pick({}, NOW + HOUR);
    expect(await rows()).toMatchObject([{ state: "undecided", failure: "replaced" }]);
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
