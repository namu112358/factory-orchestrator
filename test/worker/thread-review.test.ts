/**
 * 第三者役の判定を、別の AI に見直させる（src/dispatch/thread-review.ts・thread-review-pick.ts）。Routine のセッションは、このテストが演じる
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { handleAskClaim, handleAskDone, handleAskFile } from "../../src/dispatch/ask-endpoints.ts";
import { JUDGE_MODEL } from "../../src/dispatch/claude-reading.ts";
import { postBody } from "../../src/dispatch/core/thread-post.ts";
import { lastWeek } from "../../src/dispatch/core/thread-review.ts";
import { handleIssueLabelBatch } from "../../src/dispatch/issue-label.ts";
import { askThreadReviews } from "../../src/dispatch/thread-review-pick.ts";
import { REVIEW_MODEL } from "../../src/dispatch/thread-review.ts";
import { forgetJudgments } from "../../src/reconcile/judgments.ts";
import { clearRecords } from "./support/factory.ts";
import { askCall, type Json, NOW, REPO, riskEnv, world } from "./support/risk-world.ts";
import { newKey, storeAskRoutine, storeClaudeKeys } from "./support/stored-port.ts";
import { answering } from "./support/thread-world.ts";

const DAY = 86_400_000;
const { from, until } = lastWeek(NOW);
const JUDGED = from + DAY;
const DONE = { acked: true, retried: null };
const SHAS = { t1: "1".repeat(40), t2: "2".repeat(40) } as Record<string, string>;
const SECRET_REASON = "閉じた役の理由";

let key: Awaited<ReturnType<typeof newKey>>;
beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  await clearRecords();
  key = await newKey();
  await storeAskRoutine(key.publicJwk, "acme");
  await storeClaudeKeys(key.publicJwk, "acme", "sk-ant-test-first-AAAA");
});
afterEach(async () => {
  vi.restoreAllMocks();
  await env.DB.exec("DELETE FROM claude_keys; DELETE FROM ask_routines; DELETE FROM repositories");
});

const judged = (thread: string, over: Json = {}) => {
  const row: Json = {
    repository: REPO,
    thread,
    sha: SHAS[thread] ?? "a".repeat(40),
    last_reply: 0,
    pr: 7,
    base_sha: "b",
    url: "https://github.test/pull/7#discussion_r1",
    path: "src/a.ts",
    line: 2,
    finding_by: "bot",
    finding: `指摘 ${thread}`,
    replies: "[]",
    code: "前後の行",
    answered: "close",
    verdict: "close",
    reason: SECRET_REASON,
    dropped: "[]",
    guide: "g",
    model: null,
    judged_by: "routine",
    judged_at: JUDGED,
    ...over,
  };
  const names = Object.keys(row);
  return env.DB.prepare(
    `INSERT INTO review_thread_judgments (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`,
  ).bind(...Object.values(row));
};
const rows = async (): Promise<Json[]> =>
  (await env.DB.prepare("SELECT * FROM review_thread_reviews ORDER BY thread").all<Json>()).results;

const envWith = (sent: Json[], over: Json = {}) =>
  riskEnv(key.privateJwk, {
    REVIEW_THREAD_JUDGE: "true",
    GITHUB_READ_TOKEN: "test-read-token-not-real",
    ISSUE_LABEL_QUEUE: { send: (body: Json) => Promise.resolve(void sent.push(body)) },
    ...over,
  });

type Comment = { body: string; at?: number; editedAt?: number; login?: string };
/** comments: GitHub の今のスレッド（t1）。無ければ、消えている */
const github = (comments: Comment[] | null, more: Parameters<typeof world>[0] = {}) =>
  world({
    files: { "src/a.ts": "1 行め\n2 行め\n" },
    routes: {
      "/graphql": () =>
        Response.json(
          comments === null
            ? { data: { node: null }, errors: [{ type: "NOT_FOUND" }] }
            : { data: { node: { comments: { nodes: comments.map(nodeOf) } } } },
        ),
      [`git/commits/${SHAS["t1"]}`]: () => Response.json({}),
    },
    ...more,
  });
const iso = (at: number) => new Date(at).toISOString();
const nodeOf = ({ body, at = JUDGED - 1000, editedAt, login }: Comment, i: number) => ({
  fullDatabaseId: String(i + 1),
  createdAt: iso(at),
  lastEditedAt: editedAt === undefined ? null : iso(editedAt),
  url: "u",
  body,
  author: login === undefined ? { type: "Bot", login: "x" } : { type: "User", login },
});

/** 選んで頼み、積まれた頼みを 1 つ受ける */
async function run(w: ReturnType<typeof world>, { attempts = 1, now = NOW, over = {} } = {}) {
  const sent: Json[] = [];
  if (attempts === 1) await askThreadReviews(envWith(sent, over), NOW);
  const batch = (await rows())[0]?.["batch"];
  const state = { acked: false, retried: null as number | null };
  const message = {
    id: "m1",
    attempts,
    body: { kind: "thread-review", batch },
    ack: () => void (state.acked = true),
    retry: (o?: { delaySeconds?: number }) => void (state.retried = o?.delaySeconds ?? 0),
  };
  await handleIssueLabelBatch(
    { messages: [message] } as unknown as MessageBatch<unknown>,
    envWith(sent, over),
    { fetch: w.fetch, now: () => now },
  );
  return { sent, state };
}
const call = (w: ReturnType<typeof world>, handle: typeof handleAskClaim, given: Json = {}) =>
  askCall(w, key.privateJwk, handle, { over: envWith([]), ...given });
const answer = (threads: string[], over: Json = {}) => ({
  threads: threads.map((thread) => ({ thread, verdict: "close", reason: "困らない", ...over })),
});

describe("選ぶ", () => {
  const pick = async (over: Json = {}, now = NOW) => {
    const sent: Json[] = [];
    await askThreadReviews(envWith(sent, over), now);
    return sent;
  };

  it("前の週の判定を、閉じたものは 30 件・閉じなかったものは 10 件まで、5 件ずつ頼む。毎時に流しても増えない", async () => {
    await env.DB.batch([
      ...Array.from({ length: 33 }, (_, i) => judged(`c${i}`)),
      ...Array.from({ length: 12 }, (_, i) => judged(`o${i}`, { verdict: "human" })),
      judged("before", { judged_at: from - 1 }),
      judged("after", { judged_at: until }),
      judged("other", { repository: "Acme/other" }),
    ]);
    expect(await pick()).toHaveLength(8);
    const picked = await rows();
    expect(picked.filter((r) => r["closed"] === 1)).toHaveLength(30);
    expect(picked.filter((r) => r["closed"] === 0)).toHaveLength(10);
    expect(picked.every((r) => r["state"] === "asked" && r["week"] === from)).toBe(true);
    expect(picked.map((r) => r["thread"])).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/before|after|other/u)]),
    );
    expect(await pick({}, NOW + 3_600_000)).toEqual([]);
    expect(await rows()).toHaveLength(40);
  });

  it("設定が切・止め札なら選ばない。積めなければ次の時間に、失われた依頼は 6 時間後に頼み直す", async () => {
    await judged("t1").run();
    await pick({ REVIEW_THREAD_JUDGE: "false" });
    await pick({ DIRECTOR_MODE: "paused" });
    expect(await rows()).toEqual([]);
    const full = { send: () => Promise.reject(new Error("積めない")) };
    await expect(pick({ ISSUE_LABEL_QUEUE: full })).rejects.toThrow();
    expect(await rows()).toMatchObject([{ state: "picked" }]);
    const [first] = await pick();
    expect(await pick({}, NOW + 5 * 3_600_000)).toEqual([]);
    const [again] = await pick({}, NOW + 6 * 3_600_000);
    expect(again?.["batch"]).not.toBe(first?.["batch"]);
  });
});

describe("判定用の Routine での見直し", () => {
  const APP = postBody(
    {
      kind: "thread-post",
      id: crypto.randomUUID(),
      pr: 7,
      sha: "s",
      thread: "t1",
      comment: 1,
      mark: "m",
      reason: "前の回の理由",
      instruction: "前の回の指示",
    },
    { judged: "instruct", post: "instruct" },
  );

  it("閉じた役の判定も、App の返信も渡さず、そのときの commit を読ませ、結果を残す", async () => {
    const replies = [
      { by: "bot", text: APP },
      { by: "person", text: "直した" },
    ];
    await env.DB.batch([
      judged("t1", { replies: JSON.stringify(replies) }),
      judged("t2", { verdict: "instruct", judged_by: "claude", model: JUDGE_MODEL }),
    ]);
    const w = github(null);
    const { state } = await run(w);
    expect(state).toEqual({ acked: false, retried: 20 * 60 });
    expect(w.fired()).toHaveLength(1);

    const { body } = await call(w, handleAskClaim);
    const at = { path: "src/a.ts", line: 2, code: "前後の行" };
    expect(body["material"]).toEqual({
      threads: [
        {
          thread: "1",
          ...at,
          finding: { by: "bot", body: "指摘 t1" },
          replies: [{ by: "person", body: "直した" }],
        },
        { thread: "2", ...at, finding: { by: "bot", body: "指摘 t2" }, replies: [] },
      ],
    });
    expect(JSON.stringify(body)).not.toMatch(new RegExp(`${SECRET_REASON}|前の回`, "u"));
    expect(body["guide"]).toContain("閉じたままにすると、何が困るか");

    const file = await call(w, handleAskFile, { path: "2/src/a.ts" });
    expect(file.body).toEqual({ content: "1 行め\n2 行め\n" });
    expect(w.calls.at(-1)?.url.search).toBe(`?ref=${SHAS["t2"]}`);
    const outside = await call(w, handleAskFile, { path: "3/src/a.ts" });
    expect(outside.body).toEqual({ problem: "パスの形が合わない" });

    expect((await call(w, handleAskDone, { answer: answer(["1"]) })).status).toBe(400);
    const done = { answer: answer(["1", "2"], { verdict: "keep", reason: "落ちる" }) };
    expect((await call(w, handleAskDone, done)).status).toBe(200);
    const kept = { state: "reviewed", verdict: "keep", reason: "落ちる", reviewed_by: "routine" };
    expect(await rows()).toMatchObject([
      { ...kept, model: null, same_model: 1, guide: expect.stringMatching(/^[0-9a-f]{12}$/u) },
      { ...kept, model: null, same_model: null },
    ]);
    const { results } = await env.DB.prepare("SELECT context FROM routine_asks").all();
    expect(JSON.stringify(results), "頼みの記録に文を残さない").not.toContain("指摘");
  });

  it("期限までに答えが無ければ、閉じた役と別のモデルの Claude API で見直す", async () => {
    await judged("t1", { judged_by: "claude", model: JUDGE_MODEL }).run();
    const claude = () =>
      answering(answer(["1"], { reason: "password が要る" }), { model: REVIEW_MODEL });
    const w = github(null, { claude });
    await run(w);
    expect((await run(w, { attempts: 2, now: NOW + 20 * 60_000 })).state).toEqual(DONE);
    expect(REVIEW_MODEL).not.toBe(JUDGE_MODEL);
    expect(w.asked()[0]?.body["model"]).toBe(REVIEW_MODEL);
    expect(JSON.stringify(w.asked()[0]?.body)).not.toContain(SECRET_REASON);
    expect(await rows()).toMatchObject([
      {
        state: "reviewed",
        verdict: "close",
        reason: null,
        reason_dropped: "secret-name",
        reviewed_by: "claude",
        model: REVIEW_MODEL,
        same_model: 0,
      },
    ]);
  });
});

describe("控えに残さなかった文", () => {
  const NOT_KEPT = {
    finding: null,
    replies: JSON.stringify([{ by: "person", text: null }]),
    code: null,
    dropped: JSON.stringify(
      ["finding", "reply:1", "code"].map((text) => ({ text, why: "secret-name" })),
    ),
  };
  const now: Comment[] = [
    { body: "token が漏れる" },
    { body: "password を消した", login: "dev-a" },
    { body: "閉じた後の返信", at: JUDGED + 60_000 },
  ];

  it("GitHub で読み直して渡し、後の返信は渡さず、D1 には書かない", async () => {
    await judged("t1", NOT_KEPT).run();
    const w = github(now);
    await run(w);
    const { body } = await call(w, handleAskClaim);
    expect(body["material"].threads).toMatchObject([
      {
        finding: { body: "token が漏れる" },
        replies: [{ by: "person", body: "password を消した" }],
        code: "1 行め\n2 行め\n",
      },
    ]);
    const { results } = await env.DB.prepare(
      "SELECT context AS text FROM routine_asks UNION ALL SELECT finding FROM review_thread_judgments",
    ).all();
    expect(JSON.stringify([results, await rows()])).not.toMatch(/漏れる|消した/u);
  });

  it.each([
    ["スレッドが消えた", null, {}],
    ["コメントが消された", now.slice(1), {}],
    ["判定の後に書き換えられた", [{ body: "x", editedAt: JUDGED + 1000 }, ...now.slice(1)], {}],
    ["ファイルが文字でない", now, { files: { "src/a.ts": "PNG\0" } }],
  ])("%sら、AI に聞かずに「判断できない」とする", async (_, comments, more) => {
    await judged("t1", NOT_KEPT).run();
    const w = github(comments, more);
    expect((await run(w)).state).toEqual(DONE);
    expect(w.fired().length + w.asked().length).toBe(0);
    expect(await rows()).toMatchObject([
      { state: "reviewed", verdict: "unknown", failure: "unreadable", reviewed_by: null },
    ]);
  });

  it("GitHub が落ちていれば受け直し、使い切ったら「判断できない」とする", async () => {
    await judged("t1", NOT_KEPT).run();
    const w = github(now, { routes: { "/graphql": () => Response.json({}, { status: 502 }) } });
    expect((await run(w)).state.retried).toBeGreaterThan(0);
    expect(await rows()).toMatchObject([{ state: "asked", verdict: null }]);
    expect((await run(w, { attempts: 10 })).state).toEqual(DONE);
    expect(await rows()).toMatchObject([{ verdict: "unknown", failure: "unreadable" }]);
  });
});

describe("見直せないときと、消すとき", () => {
  it("使えない答え・使えないキーは、判定できなかったと残す。設定を切れば AI を呼ばない", async () => {
    await env.DB.exec("DELETE FROM ask_routines");
    await judged("t1").run();
    await askThreadReviews(envWith([]), NOW);
    const over = { REVIEW_THREAD_JUDGE: "false" };
    const w = github(null);
    expect((await run(w, { over, attempts: 2 })).state).toEqual(DONE);
    expect(w.calls).toEqual([]);

    await run(github(null, { claude: () => answering(answer(["9"])) }), { attempts: 2 });
    expect(await rows()).toMatchObject([{ state: "undecided", failure: "unusable" }]);

    await env.DB.exec(
      "DELETE FROM claude_keys; UPDATE review_thread_reviews SET state = 'asked', failure = NULL",
    );
    await run(github(null), { attempts: 2 });
    expect(await rows()).toMatchObject([{ state: "undecided", failure: "no-key", verdict: null }]);
  });

  it("90 日で消し、台帳から外したリポジトリの分も消す", async () => {
    await judged("t1").run();
    await askThreadReviews(envWith([]), NOW);
    await forgetJudgments(env, NOW + 90 * DAY - 1);
    expect(await rows()).toHaveLength(1);
    await forgetJudgments(env, NOW + 90 * DAY);
    expect(await rows()).toEqual([]);

    await judged("t1").run();
    await askThreadReviews(envWith([]), NOW);
    await env.DB.exec("INSERT INTO repositories (repository, updated_at) VALUES ('acme/app', 0)");
    await env.DB.exec("DELETE FROM repositories WHERE repository = 'acme/app'");
    expect(await rows()).toEqual([]);
  });
});
