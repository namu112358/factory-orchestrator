/**
 * 見直した判定に、閉じた役の理由と後で起きたことを見せて、結論を出させる（src/dispatch/thread-review.ts の 2 段目）。Routine の
 * セッションは、このテストが演じる
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { handleAskClaim, handleAskDone, handleAskFile } from "../../src/dispatch/ask-endpoints.ts";
import { postBody } from "../../src/dispatch/core/thread-post.ts";
import { lastWeek } from "../../src/dispatch/core/thread-review.ts";
import { handleIssueLabelBatch } from "../../src/dispatch/issue-label.ts";
import { askThreadReviews } from "../../src/dispatch/thread-review-pick.ts";
import { REVIEW_MODEL } from "../../src/dispatch/thread-review.ts";
import { forgetJudgments } from "../../src/reconcile/judgments.ts";
import { judged, reviews as rows } from "./support/judged-rows.ts";
import { clearRecords } from "./support/records.ts";
import { askCall, type Json, NOW, REPO, riskEnv, world } from "./support/risk-world.ts";
import { newKey, storeAskRoutine, storeClaudeKeys } from "./support/stored-port.ts";
import { answering } from "./support/thread-world.ts";

const HOUR = 3_600_000;
const { from } = lastWeek(NOW);
const JUDGED = from + 24 * HOUR;
const WEEK = 7 * 24 * HOUR;
const SHA = "1".repeat(40);
const HEAD = "refs/pull/7/head";
const POST = crypto.randomUUID();
const [OWN, FIX, UNKNOWN] = ["a", "b", "c"].map((c) => c.repeat(40)) as [string, string, string];
const DONE = { acked: true, retried: null };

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
  await env.DB.exec("DELETE FROM claude_keys; DELETE FROM ask_routines");
});

/** 1 段目まで終わった行 */
const reviewed = async (thread: string, over: Json = {}, written: Json = {}, review: Json = {}) => {
  const texts = { finding: "指摘", code: "前後の行", reason: "閉じた役の理由", line: 2 };
  const target = { post_id: POST, updated_at: JUDGED, ...written };
  await env.DB.batch(judged(thread, { sha: SHA, ...texts, judged_at: JUDGED, ...over }, target));
  const row: Json = {
    repository: REPO,
    thread,
    sha: SHA,
    last_reply: 0,
    judged_at: JUDGED,
    week: from,
    closed: (over["verdict"] ?? "close") === "close" ? 1 : 0,
    state: "reviewed",
    verdict: "keep",
    reason: "見直しの理由",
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

const merged = (pr: number, sha: string) =>
  env.DB.prepare(
    "INSERT INTO pull_requests (repository, pr, merged_at, merge_sha) VALUES (?, ?, 1, ?)",
  ).bind(REPO, pr, sha);
const outcome = (pr: number, kind: string, source: number) =>
  env.DB.prepare(
    `INSERT INTO pull_outcomes (repository, pr, kind, source_kind, source, at, received_at)
     VALUES (?, ?, ?, 'pull', ?, 1, 1)`,
  ).bind(REPO, pr, kind, source);

const commit = (sha: string, title: string) => ({
  sha,
  commit: { message: `${title}\n\n本文`, committer: { date: "2027-01-10T00:00:00Z" } },
});
const failing = () => Response.json({}, { status: 502 });

/** pushed: 判定した commit より後に、PR に足された commit・onPull: PR の頭から読む、このファイルを変えた commit */
type Now = {
  resolved?: boolean;
  reply?: string;
  commits?: Json[];
  pushed?: string[];
  onPull?: Json[];
};
const github = (
  { resolved = true, reply = "返信", commits = [], pushed = [], onPull = [] }: Now = {},
  { routes, ...more }: Parameters<typeof world>[0] = {},
) => {
  const comment = {
    fullDatabaseId: "9",
    createdAt: "2027-01-10T00:00:00Z",
    lastEditedAt: null,
    url: "u",
    body: reply,
    author: { type: "Bot", login: "x" },
  };
  const node = { isResolved: resolved, comments: { nodes: [comment] } };
  const file = { filename: "src/a.ts", status: "modified", patch: "+直した行" };
  return world({
    files: { "src/a.ts": "1 行め\n" },
    routes: {
      "/graphql": () => Response.json({ data: { node } }),
      commits: ({ url }) => Response.json(url.searchParams.get("sha") === HEAD ? onPull : commits),
      [`compare/${SHA}...${HEAD}`]: () =>
        Response.json({ total_commits: pushed.length, commits: pushed.map((sha) => ({ sha })) }),
      [`commits/${FIX}`]: () => Response.json({ files: [file] }),
      ...routes,
    },
    ...more,
  });
};

const envWith = (sent: Json[], over: Json = {}) =>
  riskEnv(key.privateJwk, {
    REVIEW_THREAD_JUDGE: "true",
    GITHUB_READ_TOKEN: "test-read-token-not-real",
    ISSUE_LABEL_QUEUE: { send: (body: Json) => Promise.resolve(void sent.push(body)) },
    ...over,
  });

const askAll = async (now = NOW, over: Json = {}) => {
  const sent: Json[] = [];
  await askThreadReviews(envWith(sent, over), now);
  return sent;
};

type Received = { attempts?: number; now?: number; over?: Json };
async function receive(
  w: ReturnType<typeof world>,
  body: Json,
  { attempts = 1, now = NOW, over = {} }: Received = {},
) {
  const state = { acked: false, retried: null as number | null };
  const message = {
    id: "m1",
    attempts,
    body,
    ack: () => void (state.acked = true),
    retry: (o?: { delaySeconds?: number }) => void (state.retried = o?.delaySeconds ?? 0),
  };
  await handleIssueLabelBatch(
    { messages: [message] } as unknown as MessageBatch<unknown>,
    envWith([], over),
    { fetch: w.fetch, now: () => now },
  );
  return state;
}

/** 頼んで、Routine のセッションに材料を渡す */
async function claimed(w: ReturnType<typeof world>) {
  const [body = {}] = await askAll();
  await receive(w, body);
  const claim = await call(w, handleAskClaim);
  return { ...claim, thread: claim.body["material"]?.threads[0] as Json };
}
const call = (w: ReturnType<typeof world>, handle: typeof handleAskClaim, given: Json = {}) =>
  askCall(w, key.privateJwk, handle, { over: envWith([]), ...given });
const answer = (over: Json = {}, thread = "1") => ({
  threads: [{ thread, verdict: "doubtful", reason: "直っていない", ...over }],
});

describe("結論を頼む", () => {
  it("見直したものだけを頼み、一致したかを残す。「判断できない」は AI に聞かずに終える", async () => {
    await reviewed("agree", {}, {}, { verdict: "close" });
    await reviewed("differ");
    await reviewed("open", { verdict: "instruct" });
    await reviewed("unknown", {}, {}, { verdict: "unknown", failure: "unreadable" });
    await reviewed("undecided", {}, {}, { state: "undecided", verdict: null });
    const sent = await askAll();
    expect(sent).toEqual([{ kind: "thread-conclusion", batch: expect.any(String) }]);
    const asked = { conclusion_state: "asked", conclusion: null };
    expect(await rows()).toMatchObject([
      { thread: "agree", ...asked, agreed: 1 },
      { thread: "differ", ...asked, agreed: 0 },
      { thread: "open", ...asked, agreed: 1 },
      { thread: "undecided", conclusion_state: null, conclusion: null, agreed: null },
      { thread: "unknown", conclusion_state: "concluded", conclusion: "unknown", agreed: null },
    ]);
    expect(await askAll(NOW + HOUR), "終わるまで、頼み直さない").toEqual([]);
    expect(await askAll(NOW + 6 * HOUR), "失われたら頼み直す").toHaveLength(1);
  });

  it("判定から 7 日たつ前は頼まず、たったら 1 度だけ頼む。控えは、待つ間に消えない", async () => {
    await reviewed("t1");
    await reviewed("unknown", {}, {}, { verdict: "unknown" });
    const due = JUDGED + WEEK;
    expect(await askAll(due - 1)).toEqual([]);
    expect(await rows(), "「判断できない」は待たない").toMatchObject([
      { conclusion_state: null },
      { conclusion_state: "concluded", conclusion: "unknown" },
    ]);
    await forgetJudgments(env, due);
    expect(await askAll(due)).toHaveLength(1);
    expect(await askAll(due + HOUR)).toEqual([]);
    expect(await rows()).toMatchObject([{ conclusion_state: "asked" }, {}]);
  });

  it("同時に頼んでも、同じ行を 2 つのまとまりに入れない", async () => {
    for (let i = 0; i < 7; i += 1) await reviewed(`t${i}`);
    const sent = (await Promise.all([askAll(), askAll(), askAll()])).flat();
    const marked = new Set((await rows()).map((row) => row["conclusion_batch"]));
    expect(new Set(sent.map(({ batch }) => batch))).toEqual(marked);
    expect(sent).toHaveLength(2);
  });

  it("設定が切・止め札なら、何もしない", async () => {
    await reviewed("t1");
    await reviewed("t2", {}, {}, { verdict: "unknown" });
    await askAll(NOW, { REVIEW_THREAD_JUDGE: "false" });
    await askAll(NOW, { DIRECTOR_MODE: "paused" });
    expect(await rows()).toMatchObject([{ conclusion_state: null }, { conclusion_state: null }]);
  });
});

describe("見直しが終わったとき、もう 7 日たっていれば、毎時の仕事を待たずに結論を頼む", () => {
  const waiting = { state: "picked", verdict: null, reason: null };
  const keep = answer({ verdict: "keep" });
  const queueTo = (sent: Json[]) => ({
    send: (body: Json) => Promise.resolve(void sent.push(body)),
  });
  const NEXT = [{ kind: "thread-conclusion", batch: expect.any(String) }];
  const ASKED = { state: "reviewed", verdict: "keep", conclusion_state: "asked", agreed: 0 };

  it("Routine の答えを受けたとき", async () => {
    await reviewed("t1", {}, {}, waiting);
    const w = github();
    await claimed(w);
    const sent: Json[] = [];
    const over = envWith(sent);
    expect((await call(w, handleAskDone, { answer: keep, over })).status).toBe(200);
    expect(sent).toEqual(NEXT);
    expect(await rows()).toMatchObject([ASKED]);
    expect(await askAll(NOW + HOUR), "毎時の仕事は、重ねて頼まない").toEqual([]);
  });

  it("Claude API の答えを受けたとき。結論の答えの後には、何も頼まない", async () => {
    await env.DB.exec("DELETE FROM ask_routines");
    await reviewed("t1", {}, {}, waiting);
    const [body = {}] = await askAll();
    const sent: Json[] = [];
    const over = { ISSUE_LABEL_QUEUE: queueTo(sent) };
    expect(await receive(github({}, { claude: () => answering(keep) }), body, { over })).toEqual(
      DONE,
    );
    expect(sent).toEqual(NEXT);
    expect(await rows()).toMatchObject([ASKED]);
    const claude = () => answering(answer());
    expect(await receive(github({}, { claude }), sent[0] ?? {}, { over })).toEqual(DONE);
    expect(sent).toHaveLength(1);
    expect(await rows()).toMatchObject([{ conclusion: "doubtful" }]);
  });

  it("7 日たっていなければ、時が来るまで頼まない", async () => {
    const judgedAt = NOW - WEEK + HOUR;
    await reviewed("t1", { judged_at: judgedAt }, {}, { ...waiting, judged_at: judgedAt });
    const w = github();
    await claimed(w);
    const sent: Json[] = [];
    await call(w, handleAskDone, { answer: keep, over: envWith(sent) });
    expect(sent).toEqual([]);
    expect(await rows()).toMatchObject([{ state: "reviewed", conclusion_state: null }]);
    expect(await askAll(NOW + HOUR)).toEqual(NEXT);
  });

  it("積めなくても、見直しの答えは受け終え、毎時の仕事が頼み直す", async () => {
    await reviewed("t1", {}, {}, waiting);
    const w = github();
    await claimed(w);
    const over = envWith([], {
      ISSUE_LABEL_QUEUE: { send: () => Promise.reject(new Error("積めない")) },
    });
    expect((await call(w, handleAskDone, { answer: keep, over })).status).toBe(200);
    expect(await rows()).toMatchObject([{ state: "reviewed", conclusion_state: null }]);
    expect(await askAll(NOW + HOUR)).toEqual(NEXT);
  });
});

describe("判定用の Routine での結論", () => {
  it("閉じた役の理由・見直しの結果・後で起きたことを見せ、後の変更の差分を読ませ、結論を残す", async () => {
    await reviewed("t1");
    await env.DB.batch([
      merged(7, OWN),
      merged(8, FIX),
      outcome(8, "reverted", 9),
      outcome(7, "caused-fix", 8),
    ]);
    const commits = [commit(FIX, "直し (#8)"), commit(UNKNOWN, "直に"), commit(OWN, "元 (#7)")];
    const w = github({ resolved: false, commits });
    const { body, thread } = await claimed(w);
    const at = "2027-01-10T00:00:00Z";
    expect(thread).toEqual({
      thread: "1",
      path: "src/a.ts",
      line: 2,
      finding: { by: "bot", body: "指摘" },
      replies: [],
      code: "前後の行",
      closed: true,
      judge: { verdict: "close", reason: "閉じた役の理由", instruction: null },
      review: { verdict: "keep", reason: "見直しの理由" },
      after: {
        reopened: "yes",
        pull: { number: 7, merged: true, reverted: "no-record", fixedBy: [8] },
        changes: {
          state: "all",
          list: [
            { change: "1", title: "直し (#8)", at, pull: 8, own: false, reverted: "yes" },
            { change: "2", title: "直に", at, pull: null, own: false, reverted: "no-record" },
            { change: "3", title: "元 (#7)", at, pull: 7, own: true, reverted: "no-record" },
          ],
        },
      },
    });
    expect(body["guide"]).toContain("何も起きていないことは、妥当の根拠にしません");
    const listed = w.calls.find((c) => c.url.pathname.endsWith("/commits"))?.url.searchParams;
    expect(Object.fromEntries(listed ?? [])).toMatchObject({
      path: "src/a.ts",
      sha: "main",
      since: new Date(JUDGED).toISOString(),
    });

    const patch = await call(w, handleAskFile, { path: "1@1/src/a.ts" });
    expect(patch.body["content"]).toContain("+直した行");
    const file = await call(w, handleAskFile, { path: "1/src/a.ts" });
    expect(file.body).toEqual({ content: "1 行め\n" });

    expect((await call(w, handleAskDone, { answer: answer({ verdict: "keep" }) })).status).toBe(
      400,
    );
    expect((await call(w, handleAskDone, { answer: answer() })).status).toBe(200);
    expect(await rows()).toMatchObject([
      {
        verdict: "keep",
        reason: "見直しの理由",
        conclusion_state: "concluded",
        conclusion: "doubtful",
        conclusion_reason: "直っていない",
        concluded_by: "routine",
        conclusion_guide: expect.stringMatching(/^[0-9a-f]{12}$/u),
      },
    ]);
    const { results } = await env.DB.prepare("SELECT context FROM routine_asks").all();
    expect(JSON.stringify(results), "頼みの記録に文を残さない").not.toMatch(/指摘|理由|直し/u);
    expect(await askAll(NOW + 24 * HOUR), "2 度頼まない").toEqual([]);
  });

  it("マージ前の PR に、判定の後に push された変更も、元の PR のものとして見せ、差分を読ませる", async () => {
    await reviewed("t1");
    const before = commit("d".repeat(40), "判定の前から PR にある");
    const taken = commit(OWN, "土台の変更");
    const late = { onPull: [commit(FIX, "後で push"), taken, before], pushed: [FIX, OWN] };
    const w = github({ commits: [taken], ...late });
    const { thread } = await claimed(w);
    expect(thread["after"]).toMatchObject({
      pull: { merged: false },
      changes: {
        state: "all",
        list: [
          { change: "1", title: "土台の変更", pull: null, own: false },
          { change: "2", title: "後で push", pull: 7, own: true },
        ],
      },
    });
    const patch = await call(w, handleAskFile, { path: "1@2/src/a.ts" });
    expect(patch.body["content"]).toContain("+直した行");
  });

  it("マージされた PR では、土台のブランチだけを読む", async () => {
    await reviewed("t1");
    await merged(7, OWN).run();
    const w = github({ onPull: [commit(FIX, "後で push")], pushed: [FIX] });
    const { thread } = await claimed(w);
    expect(thread["after"].changes).toEqual({ state: "none", list: [] });
    expect(w.calls.filter((c) => c.url.pathname.includes("/compare/"))).toEqual([]);
  });

  it("控えに残さなかった理由は、App の返信の文で代える", async () => {
    await reviewed("t1", { reason: null });
    const request = {
      kind: "thread-post" as const,
      id: POST,
      pr: 7,
      sha: SHA,
      thread: "t1",
      comment: 1,
      mark: "m",
      reason: "token を消した",
      instruction: null,
    };
    const reply = postBody(request, { judged: "close", post: "close" });
    const { thread } = await claimed(github({ reply }));
    expect(thread["judge"].reason).toContain("token を消した");
    expect(JSON.stringify(await rows())).not.toContain("token");
  });

  it.each([
    ["今は閉じていても、閉じた後にまた対象になっていれば、開き直された", {}, true, "yes"],
    ["開き直された記録が無い", {}, false, "no-record"],
    [
      "影では閉じていないので、当てはまらない",
      { post: "shadow", posted: null },
      false,
      "not-closed",
    ],
  ])("%s", async (_, written, again, reopened) => {
    await reviewed("t1", {}, written);
    if (again)
      await env.DB.exec(
        `INSERT INTO review_thread_targets (repository, thread, sha, last_reply, pr, round, state, found_at, updated_at) VALUES ('${REPO}', 't1', 'z', 1, 7, 2, 'found', ${JUDGED + 1}, ${JUDGED + 1})`,
      );
    const { thread } = await claimed(github());
    expect(thread["after"].reopened).toBe(reopened);
  });
});

describe("Routine が使えないとき", () => {
  it("Claude API で、後の変更の差分を読ませて結論を出し、秘密らしい名前のある理由は残さない", async () => {
    await reviewed("t1");
    const read = { type: "tool_use", id: "t", name: "read_file", input: { path: "1@1/src/a.ts" } };
    const claude = (_: unknown, nth: number) =>
      nth === 1
        ? answering({}, { stop_reason: "tool_use", content: [read] })
        : answering(answer({ reason: "password が残る" }), { model: REVIEW_MODEL });
    const w = github({ commits: [commit(FIX, "直し")] }, { claude });
    const [body = {}] = await askAll();
    await receive(w, body);
    const late = { attempts: 2, now: NOW + 20 * 60_000 };
    expect(await receive(w, body, late)).toEqual(DONE);
    expect(JSON.stringify(w.asked()[1]?.body)).toContain("+直した行");
    const kept = {
      conclusion: "doubtful",
      conclusion_reason: null,
      conclusion_reason_dropped: "secret-name",
      concluded_by: "claude",
      conclusion_model: REVIEW_MODEL,
    };
    expect(await rows()).toMatchObject([kept]);
    const asked = w.asked().length;
    expect(await receive(w, body, late), "同じ頼みが 2 度届いても、聞き直さない").toEqual(DONE);
    expect(w.asked()).toHaveLength(asked);
    expect(await rows()).toMatchObject([kept]);
  });

  it("どの方法でも出せなければ、出せなかったと残す", async () => {
    await env.DB.exec("DELETE FROM ask_routines");
    await reviewed("t1");
    const [body = {}] = await askAll();
    expect(await receive(github({}, { claude: () => answering(answer({}, "9")) }), body)).toEqual(
      DONE,
    );
    const failed = { conclusion_state: "undecided", conclusion: null, state: "reviewed" };
    expect(await rows()).toMatchObject([{ ...failed, conclusion_failure: "unusable" }]);
    expect(await askAll(NOW + 24 * HOUR)).toEqual([]);
  });
});

describe("読めなかったとき・替わったとき", () => {
  it("後の出来事を読めなければ受け直し、使い切ったら「読めなかった」と見せて続ける", async () => {
    await env.DB.exec("DELETE FROM ask_routines");
    await reviewed("t1");
    const [body = {}] = await askAll();
    const w = github(
      {},
      {
        claude: () => answering(answer()),
        routes: { "/graphql": failing, commits: failing, [`compare/${SHA}...${HEAD}`]: failing },
      },
    );
    expect((await receive(w, body)).retried).toBeGreaterThan(0);
    expect(w.asked()).toEqual([]);
    expect(await receive(w, body, { attempts: 10 })).toEqual(DONE);
    const question = JSON.stringify(w.asked()[0]?.body["messages"]);
    expect(question).toContain(String.raw`\"reopened\":\"unreadable\"`);
    expect(question).toContain(String.raw`\"state\":\"unreadable\"`);
    expect(await rows()).toMatchObject([{ conclusion: "doubtful" }]);
  });

  it("残さなかった文を読み直せなければ、AI に聞かずに「判断できない」とする", async () => {
    await reviewed("t1", { finding: null });
    const [body = {}] = await askAll();
    const gone = () => Response.json({ data: { node: null }, errors: [{ type: "NOT_FOUND" }] });
    const w = github({}, { routes: { "/graphql": gone } });
    expect(await receive(w, body)).toEqual(DONE);
    expect(w.fired().length + w.asked().length).toBe(0);
    expect(await rows()).toMatchObject([
      { conclusion: "unknown", conclusion_failure: "unreadable", concluded_by: null },
    ]);
  });

  it("控えが替わったものは、届いた答えも使わず、数えないもの（replaced）にする。結論の出たものは変えない", async () => {
    await reviewed("t1");
    await reviewed("t2", {}, {}, { conclusion_state: "concluded", conclusion: "valid" });
    const w = github();
    await claimed(w);
    await env.DB.exec("UPDATE review_thread_judgments SET judged_at = judged_at + 1");
    expect((await call(w, handleAskDone, { answer: answer() })).status).toBe(200);
    expect(await rows()).toMatchObject([
      { thread: "t1", state: "undecided", failure: "replaced", conclusion: null },
      { thread: "t2", state: "reviewed", failure: null, conclusion: "valid" },
    ]);
  });
});
