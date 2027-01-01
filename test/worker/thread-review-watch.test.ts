/** 判定の見直しの結果を、週に 1 通 Slack で知らせる（src/slack/thread-review-watch.ts）と、横断の集計（queries/thread-review-weeks.sql） */
import { createScheduledController } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import weeks from "../../queries/thread-review-weeks.sql?raw";
import { lastWeek } from "../../src/dispatch/core/thread-review.ts";
import worker from "../../src/index.ts";
import { handleSlackBatch, type SlackEnv } from "../../src/slack/slack.ts";
import { watchThreadReviews } from "../../src/slack/thread-review-watch.ts";
import { judged } from "./support/judged-rows.ts";
import { clearRecords } from "./support/records.ts";
import { type Json, NOW, REPO, riskEnv } from "./support/risk-world.ts";

const MIN = 60_000;
const WEEK = 7 * 24 * 60 * MIN;
const { from } = lastWeek(NOW);
/** 見本の週を選ぶ時期が終わった後 */
const SENDING = NOW + WEEK;
const SPOKEN = "スレッドの文";

const clear = async () => {
  await clearRecords();
  await env.DB.exec("DELETE FROM slack_notices");
};
beforeEach(clear);
afterEach(async () => {
  vi.restoreAllMocks();
  await clear();
});

type Review = { kept?: Json; target?: Json; review?: Json };
const reviewed = async (thread: string, { kept = {}, target = {}, review = {} }: Review = {}) => {
  const url = `https://example.test/${thread}`;
  const texts = { finding: SPOKEN, code: SPOKEN, reason: SPOKEN };
  const at = { judged_at: from + 10 * MIN, ...kept };
  await env.DB.batch(judged(thread, { url, ...texts, ...at }, target));
  const row: Json = {
    repository: REPO,
    thread,
    sha: "a",
    last_reply: 0,
    judged_at: from + 10 * MIN,
    week: from,
    closed: 1,
    state: "reviewed",
    verdict: "close",
    reason: SPOKEN,
    conclusion_state: "concluded",
    conclusion: "valid",
    conclusion_reason: SPOKEN,
    picked_at: NOW,
    ...review,
  };
  const names = Object.keys(row);
  await env.DB.prepare(
    `INSERT INTO review_thread_reviews (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`,
  )
    .bind(...Object.values(row))
    .run();
};
const waiting = { conclusion_state: null, conclusion: null, conclusion_reason: null };

const queued = async (now = SENDING, over: Json = {}) => {
  const sent: Json[] = [];
  const queue = { send: (body: Json) => Promise.resolve(void sent.push(body)) };
  const given = { REVIEW_THREAD_JUDGE: "true", SLACK_QUEUE: queue, ...over };
  await watchThreadReviews(riskEnv("", given), now);
  return sent;
};

const deliver = async (bodies: Json[]) => {
  const posted: { channel: string; text: string }[] = [];
  const live = riskEnv("", {
    SLACK_BOT_TOKEN: "test-slack-token-not-real",
    SLACK_DIGEST_CHANNEL: "C0123ABCD",
  }) as unknown as Env & SlackEnv;
  const messages = bodies.map((body) => ({ id: "s", attempts: 1, body, ack: () => undefined }));
  await handleSlackBatch({ messages } as unknown as MessageBatch<unknown>, live, {
    now: () => SENDING,
    fetch: (_, init) => {
      posted.push(JSON.parse(String(init?.body)) as (typeof posted)[number]);
      return Promise.resolve(Response.json({ ok: true, channel: "C0123ABCD", ts: "1.0" }));
    },
  });
  return posted;
};

describe("判定の見直しの結果の知らせ", () => {
  it("出そろってから 1 通だけ送る。疑わしいものはリンクだけで、文は載せない", async () => {
    await reviewed("t1");
    await reviewed("t2", { review: { conclusion: "doubtful" } });
    await reviewed("t3", { review: waiting });
    expect(await queued()).toEqual([]);

    await env.DB.exec(
      "UPDATE review_thread_reviews SET conclusion_state = 'undecided' WHERE thread = 't3'",
    );
    const first = await queued();
    // 受け手が送る前に、次の時間の仕事がもう 1 度積んでも、1 通だけ
    const posted = await deliver([...first, ...(await queued())]);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ channel: "C0123ABCD" });
    expect(posted[0]?.text).toContain("見直した 2 件・妥当 50%（1 件）・疑わしい 1 件");
    expect(posted[0]?.text).toContain("判定できなかった: 1 件");
    expect(posted[0]?.text).toContain("中央値: 10 分");
    expect(posted[0]?.text).toContain("<https://example.test/t2|#7>");
    expect(posted[0]?.text).not.toContain("example.test/t1");
    expect(JSON.stringify([first, posted])).not.toContain(SPOKEN);
    expect(await queued()).toEqual([]);
    const { results } = await env.DB.prepare(
      "SELECT kind, reason, count, result FROM slack_notices",
    ).all();
    expect(results).toEqual([
      { kind: "digest", reason: "thread-review", count: 2, result: "sent" },
    ]);
  });

  it("選ぶ時期の間・対象が 0 件・替わったものだけの週は送らない", async () => {
    expect(await queued()).toEqual([]);
    await reviewed("t1", { review: { ...waiting, state: "undecided", failure: "replaced" } });
    expect(await queued()).toEqual([]);
    await reviewed("t2");
    expect(await queued(NOW)).toEqual([]);
    expect(await queued()).toMatchObject([{ closed: { valid: 1 }, undecided: 0 }]);
  });

  it("まだ見直していないもの・見直せなかったものも、出そろったかに数える", async () => {
    await reviewed("t1", { review: { ...waiting, state: "undecided", failure: "no-key" } });
    expect(await queued()).toMatchObject([{ undecided: 1, late: 0 }]);
    await reviewed("t2", { review: { ...waiting, state: "asked" } });
    expect(await queued()).toEqual([]);
    expect(await queued(SENDING + WEEK)).toMatchObject([{ undecided: 2, late: 1 }]);
  });

  it("結論の後に判定し直されて控えが替わっても、リンクを出す", async () => {
    await reviewed("t1", {
      kept: { judged_at: from + 99 * MIN },
      review: { conclusion: "doubtful" },
    });
    const links = [{ pr: 7, url: "https://example.test/t1" }];
    expect(await queued()).toMatchObject([{ closed: { links } }]);
  });

  it("設定が切なら動かず、ほかのリポジトリの分は混ぜない", async () => {
    await reviewed("t1");
    expect(await queued(SENDING, { REVIEW_THREAD_JUDGE: undefined })).toEqual([]);
    expect(await queued(SENDING, { GITHUB_REPOSITORY: "Acme/other" })).toEqual([]);
  });

  it("毎時の仕事が送る", async () => {
    vi.spyOn(Date, "now").mockReturnValue(SENDING);
    const repository = env.GITHUB_REPOSITORY;
    await reviewed("t1", { kept: { repository }, review: { repository } });
    const send = vi.fn(() => Promise.resolve());
    const given = { ...env, REVIEW_THREAD_JUDGE: "true", SLACK_QUEUE: { send } };
    const controller = createScheduledController({ scheduledTime: new Date(SENDING) });
    await worker.scheduled(controller, given as unknown as Env);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ id: `thread-review:${from}` }));
  });
});

describe("queries/thread-review-weeks.sql", () => {
  it("リポジトリごとと全部の合計を、週と閉じたかで数える", async () => {
    const other = { repository: "Acme/other" };
    await reviewed("t1");
    await reviewed("t2", {
      review: { conclusion: "doubtful" },
      target: { found_at: from - 20 * MIN },
    });
    await reviewed("t3", { review: { ...waiting, state: "undecided", failure: "no-key" } });
    await reviewed("t4", { review: { ...waiting, state: "undecided", failure: "replaced" } });
    await reviewed("t5", { review: { ...waiting, closed: 0 } });
    await reviewed("t6", { kept: other, review: { ...other, conclusion: "unknown" } });
    const { results } = await env.DB.prepare(weeks).all<Json>();
    const shown = results.map((r) => [
      r["repository"],
      r["closed"],
      r["reviewed"],
      r["valid"],
      r["doubtful"],
      r["unknown"],
      r["valid_pct"],
      r["undecided"],
      r["waiting"],
      r["median_min"],
    ]);
    expect(shown).toEqual([
      ["*", 1, 3, 1, 1, 1, 33.3, 1, 0, 10],
      ["*", 0, 0, 0, 0, 0, null, 0, 1, 10],
      [REPO, 1, 2, 1, 1, 0, 50, 1, 0, 10],
      [REPO, 0, 0, 0, 0, 0, null, 0, 1, 10],
      ["Acme/other", 1, 1, 0, 0, 1, 0, 0, 0, 10],
    ]);
    const day = new Date(from + 9 * 60 * MIN).toISOString().slice(0, 10);
    expect(results.every((r) => r["week"] === day)).toBe(true);
  });
});
