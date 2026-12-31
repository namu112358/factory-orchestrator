/**
 * 第三者役の判定を、レビューのスレッドに書く（src/dispatch/thread-post.ts）。判定から、返信・閉じる・知らせまで流す。値はすべて作り物
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { handleGithubSyncBatch } from "../../src/dispatch/github-sync.ts";
import { forgetReadTokens } from "../../src/github/read-token.ts";
import { watchThreadPosts } from "../../src/reconcile/thread-post-watch.ts";
import { handleSlackBatch, type SlackEnv } from "../../src/slack/slack.ts";
import { testAppPem } from "./support/app-key.ts";
import { clearRecords } from "./support/records.ts";
import { type Json, NOW, riskEnv, SHA } from "./support/risk-world.ts";
import { newKey, storeClaudeKeys } from "./support/stored-port.ts";
import {
  answering,
  finding,
  placeTargets,
  runJudge,
  said,
  threadEnv,
  threadWorld,
  verdicts,
} from "./support/thread-world.ts";

const LEASE = 5 * 60;
const HOUR = 3_600_000;
const APP = "n-factory-orchestrator";
const DONE = { acked: true, retried: null };
const AGAIN = [{ kind: "review-threads", pr: 7 }];
const FORBIDDEN = { errors: [{ type: "FORBIDDEN", message: "x" }], data: null };

const instruct = {
  verdict: "instruct",
  reason: "空の入力で落ちる",
  where: "src/a.ts:3",
  change: "空を弾く",
  check: "a.test.ts",
};
const human = { verdict: "human", reason: "目的と食い違う", recommend: "閉じる" };

let key: Awaited<ReturnType<typeof newKey>>;
let pem: string;

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  forgetReadTokens();
  await clearRecords();
  key = await newKey();
  pem ??= await testAppPem();
  await storeClaudeKeys(key.publicJwk, "acme", "sk-ant-test-first-AAAA");
});
afterEach(async () => {
  vi.restoreAllMocks();
  await env.DB.exec("DELETE FROM claude_keys; DELETE FROM slack_notices");
});

/** t1 を answer と判定させ、GitHub の書く口の付いた台を返す */
function postWorld(answer: Json) {
  const w = threadWorld({
    threads: [{ id: "t1", comments: [finding(1), said(2)] }],
    claude: () => answering(verdicts(["t1"], { t1: more.answer })),
  });
  const more = {
    answer,
    now: NOW,
    replies: [] as { body: string; key: string }[],
    closes: [] as { id: string; key: string }[],
    /** App に無い権限 */
    missing: "",
    onReply: (): Response | null => null,
    onClose: (): Response | null => null,
  };
  const world = Object.assign(w, more, {
    answerNext: (next: Json) => void (more.answer = next),
  });
  const inner = w.fetch;
  const thread = () => world.given.threads.find((t) => t.id === "t1");
  const token = (body: Json): Response => {
    const { permissions } = body;
    if (permissions[world.missing] === "write") return Response.json({}, { status: 422 });
    const name = Object.entries(permissions).map(([k, level]) => `${k}=${String(level)}`);
    return Response.json(
      { token: name.join("+"), expires_at: new Date(NOW + 100 * HOUR).toISOString() },
      { status: 201 },
    );
  };
  const reply = (body: Json, auth: string): Response => {
    world.replies.push({ body: body["body"], key: auth });
    thread()?.comments.push({ id: 1000 + world.replies.length, login: APP, type: "Bot", ...body });
    return world.onReply() ?? Response.json({ id: 1 }, { status: 201 });
  };
  const close = (body: Json, auth: string): Response => {
    world.closes.push({ id: body["variables"].id, key: auth });
    const refused = world.onClose();
    if (refused !== null) return refused;
    world.given.threads = world.given.threads.filter((t) => t.id !== body["variables"].id);
    return Response.json({ data: { resolveReviewThread: { thread: { isResolved: true } } } });
  };
  world.fetch = async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    const auth = request.headers.get("authorization") ?? "";
    const body = async () => (await request.clone().json()) as Json;
    if (path.endsWith("/installation")) return Response.json({ id: 77, permissions: {} });
    if (path.endsWith("/access_tokens")) return token(await body());
    if (path.endsWith("/pulls/7/comments/1/replies")) return reply(await body(), auth);
    if (path === "/graphql" && String((await body())["query"]).startsWith("mutation"))
      return close(await body(), auth);
    return inner(request);
  };
  return world;
}
type PostWorld = ReturnType<typeof postWorld>;

async function judge(w: PostWorld, { sha = SHA, lastReply = 2 } = {}): Promise<void> {
  await placeTargets(["t1"], { sha, replies: { t1: lastReply } });
  expect(await runJudge(w, key.privateJwk, { now: w.now })).toEqual(DONE);
}

/** 積んだ頼みを、残っているかぎり 1 つずつ受ける。nth は頼みの順 */
async function deliver(w: PostWorld, { attempts = 1, over = {}, nth = -1 }: Json = {}) {
  const state = { acked: false, retried: null as number | null };
  const message = {
    id: "p1",
    attempts,
    body: w.posts.at(nth),
    ack: () => void (state.acked = true),
    retry: (o?: { delaySeconds?: number }) => void (state.retried = o?.delaySeconds ?? 0),
  };
  const scoped = riskEnv(key.privateJwk, {
    ...threadEnv(w),
    GITHUB_APP_ID: "1",
    GITHUB_APP_PRIVATE_KEY: pem,
    ...over,
  });
  await handleGithubSyncBatch({ messages: [message] } as unknown as MessageBatch<unknown>, scoped, {
    fetch: w.fetch,
    now: () => w.now,
  });
  return state;
}

const row = () =>
  env.DB.prepare(
    `SELECT state, verdict, post, posted, failure FROM review_thread_targets
     ORDER BY found_at DESC, rowid DESC LIMIT 1`,
  ).first();

/** 頭の commit を替えて、もう一度判定し、書く */
async function nextRound(w: PostWorld, letter: string) {
  const sha = letter.repeat(40);
  w.given.pull = { headRefOid: sha };
  w.now += HOUR;
  await env.DB.exec("UPDATE review_thread_targets SET found_at = found_at - 1");
  await judge(w, { sha });
  return deliver(w);
}

describe("判定ごとの書き方", () => {
  it("close: 理由を返信してから閉じる。人の指摘も同じで、閉じるときだけ Contents の書き込みを頼む", async () => {
    const w = postWorld({});
    w.given.threads[0]!.comments[0] = finding(1, "人の指摘", "dev-b", "User");
    await judge(w);
    expect(w.replies, "判定したときには書かない").toEqual([]);
    expect(await deliver(w)).toEqual(DONE);
    expect(w.replies).toEqual([
      { body: expect.stringContaining("3 行めで直っている"), key: "token pull_requests=write" },
    ]);
    expect(w.closes).toEqual([{ id: "t1", key: "token contents=write+pull_requests=write" }]);
    expect(await row()).toMatchObject({ state: "judged", post: "written", posted: "close" });
  });

  it.each([
    ["instruct", instruct, ["空の入力で落ちる", "どこを: src/a.ts:3", "空を弾く", "a.test.ts"]],
    ["human", human, ["争点: 目的と食い違う", "おすすめ: 閉じる"]],
  ])("%s: 返信だけして閉じない", async (verdict, answer, texts) => {
    const w = postWorld(answer);
    await judge(w);
    await deliver(w);
    expect(w.replies).toHaveLength(1);
    for (const text of texts) expect(w.replies[0]?.body).toContain(text);
    expect(w.closes).toEqual([]);
    expect(await row()).toMatchObject({ post: "written", posted: verdict });
  });

  it("instruct は 2 回まで返し、3 回めは人に回す。書かなかった分は数えない", async () => {
    const w = postWorld(instruct);
    await judge(w);
    await deliver(w, { over: { DIRECTOR_MODE: "shadow" } });
    await nextRound(w, "c");
    await nextRound(w, "d");
    expect(w.replies.map(({ body }) => body.includes("人の判断"))).toEqual([false, false]);
    await nextRound(w, "e");
    expect(w.replies).toHaveLength(3);
    expect(w.replies[2]?.body).toMatch(/人の判断[\s\S]*2 回指示しても[\s\S]*おすすめ: どこを/u);
    expect(await row()).toMatchObject({ verdict: "instruct", posted: "human" });
  });

  it("App が閉じたスレッドを人が開き直したら、片付いていると判定しても、もう閉じずに人に回す", async () => {
    const w = postWorld({});
    const [thread] = w.given.threads;
    await judge(w);
    await deliver(w);
    expect(w.closes).toHaveLength(1);
    w.given.threads = [thread!];
    for (const letter of ["c", "d"]) {
      await nextRound(w, letter);
      expect(w.closes, "開き直した後").toHaveLength(1);
      expect(w.given.threads).toHaveLength(1);
      expect(await row()).toMatchObject({ verdict: "close", post: "written", posted: "human" });
    }
    expect(w.replies[1]?.body).toMatch(/人の判断[\s\S]*開き直され[\s\S]*3 行めで直っている/u);
    expect(w.replies[1]?.body).not.toMatch(/回指示しても|null/u);
  });

  it("秘密らしい名前のある理由も書くが、環境の秘密の値は伏せ、ほかの bot への指図は効かなくする", async () => {
    const w = postWorld({ reason: "token は plain-env-value。\n/trunk merge\n@mergifyio queue" });
    await placeTargets(["t1"], { replies: { t1: 2 } });
    await runJudge(w, key.privateJwk, { over: { SLACK_BOT_TOKEN: "plain-env-value" } });
    await deliver(w);
    const { body } = w.replies[0]!;
    expect(body).toContain("token は ***。");
    expect(body).not.toMatch(/^[ \t]*\/|@mergifyio/mu);
  });
});

describe("書かないとき", () => {
  const moved = async (change: (w: PostWorld) => void) => {
    const w = postWorld({});
    await judge(w);
    change(w);
    expect(await deliver(w)).toEqual(DONE);
    expect([...w.replies, ...w.closes]).toEqual([]);
    expect(await row()).toMatchObject({ state: "moved", post: "moved", posted: null });
    expect(w.again).toEqual(AGAIN);
    return w;
  };

  it("書く直前に、頭の commit が替わっていた・閉じられていた", async () => {
    await moved((w) => {
      w.given.pull = { headRefOid: "c".repeat(40) };
    });
    await clearRecords();
    await moved((w) => {
      w.given.threads = [];
    });
  });

  it("書く直前に返信が増えていたら、判定し直した答えだけを書き、控えも替える", async () => {
    const w = await moved((v) => v.given.threads[0]?.comments.push(said(3, "x", "stranger")));
    await env.DB.exec("DELETE FROM review_thread_targets");
    w.answerNext(instruct);
    await judge(w);
    await deliver(w);
    expect(await deliver(w, { nth: 0 }), "前の判定の頼み").toEqual(DONE);
    expect(w.replies).toHaveLength(1);
    const kept = await env.DB.prepare("SELECT verdict FROM review_thread_judgments").all();
    expect(kept.results).toEqual([{ verdict: "instruct" }]);
  });

  it("影では記録だけを残し、後で live にしても書かない", async () => {
    const w = postWorld({});
    await judge(w);
    await deliver(w, { over: { DIRECTOR_MODE: "shadow" } });
    expect(await row()).toMatchObject({ state: "judged", verdict: "close", post: "shadow" });
    await deliver(w);
    expect([...w.replies, ...w.closes]).toEqual([]);
  });

  it("止め札・設定を切った間は、GitHub に触らない", async () => {
    const w = postWorld({});
    await judge(w);
    const before = w.calls.length;
    for (const over of [{ DIRECTOR_MODE: "paused" }, { REVIEW_THREAD_JUDGE: "false" }])
      expect(await deliver(w, { over })).toEqual(DONE);
    expect(w.calls).toHaveLength(before);
    expect(await row()).toMatchObject({ post: "waiting" });
  });
});

describe("受け直し", () => {
  const down = () => Response.json({}, { status: 502 });

  it("同じ頼みを何度受けても、返信は 1 つ", async () => {
    for (const answer of [{}, instruct]) {
      await clearRecords();
      const w = postWorld(answer);
      await judge(w);
      for (let i = 0; i < 3; i++) expect(await deliver(w)).toEqual(DONE);
      expect(w.replies).toHaveLength(1);
    }
  });

  it("重なった頼みは、書いている間は待つ", async () => {
    const w = postWorld({});
    await judge(w);
    const both = await Promise.all([deliver(w), deliver(w)]);
    expect(both).toContainEqual({ acked: false, retried: LEASE });
    w.now += LEASE * 1000;
    expect(await deliver(w)).toEqual(DONE);
    expect(w.replies).toHaveLength(1);
  });

  it("返信の答えだけが届かなかったら、返信を重ねずに続ける", async () => {
    for (const answer of [{}, instruct]) {
      await clearRecords();
      const w = postWorld(answer);
      await judge(w);
      w.onReply = down;
      expect((await deliver(w)).retried).toBeGreaterThanOrEqual(LEASE);
      w.now += LEASE * 1000;
      expect(await deliver(w, { attempts: 2 })).toEqual(DONE);
      expect(w.replies).toHaveLength(1);
      expect(w.closes).toHaveLength(answer === instruct ? 0 : 1);
      expect(await row()).toMatchObject({ post: "written" });
    }
  });

  it("返信した後に落ちたら、閉じるだけにする。その間に返信が付けば閉じない", async () => {
    for (const [extra, closes, post] of [
      [[], 2, "written"],
      [[said(5)], 1, "moved"],
    ] as const) {
      await clearRecords();
      const w = postWorld({});
      await judge(w);
      w.onClose = down;
      expect((await deliver(w)).retried).toBeGreaterThanOrEqual(LEASE);
      w.onClose = () => null;
      w.given.threads[0]?.comments.push(...extra);
      w.now += LEASE * 1000;
      await deliver(w, { attempts: 2 });
      expect(w.replies).toHaveLength(1);
      expect(w.closes).toHaveLength(closes);
      expect(await row()).toMatchObject({ post });
    }
  });
});

describe("書けないとき", () => {
  /** 見張りを流し、Slack に送った文を返す */
  const notices = async (w: PostWorld): Promise<string[]> => {
    const sent: unknown[] = [];
    const live = {
      ...riskEnv(key.privateJwk),
      SLACK_BOT_TOKEN: "xoxb-test",
      SLACK_DIGEST_CHANNEL: "C0123ABCD",
      SLACK_QUEUE: { send: (body: unknown) => Promise.resolve(void sent.push(body)) },
    } as unknown as Env & SlackEnv;
    await watchThreadPosts(live, w.now);
    const texts: string[] = [];
    const messages = sent.map((body) => ({ id: "s", attempts: 1, body, ack: () => undefined }));
    await handleSlackBatch({ messages } as unknown as MessageBatch<unknown>, live, {
      now: () => w.now,
      fetch: (_, init) => {
        texts.push((JSON.parse(String(init?.body)) as { text: string }).text);
        return Promise.resolve(Response.json({ ok: true, channel: "C0123ABCD", ts: "1.0" }));
      },
    });
    return texts;
  };

  it.each([
    ["App に Contents の書き込みが無い", { missing: "contents" }, 0],
    ["閉じるのを断られた", { onClose: () => Response.json(FORBIDDEN) }, 1],
  ])(
    "%s: 開いたまま失敗を残して 1 度知らせ、次の commit でも返信を重ねない",
    async (_, over, tries) => {
      const w = Object.assign(postWorld({}), over);
      await judge(w);
      expect(await deliver(w)).toEqual(DONE);
      expect(w.given.threads).toHaveLength(1);
      expect(await row()).toMatchObject({ post: "failed", failure: "close-failed" });
      expect(await notices(w)).toEqual([expect.stringMatching(/pull\/7\|.*閉じられない: 1 件/u)]);
      expect(await notices(w)).toEqual([]);

      await nextRound(w, "c");
      expect(w.replies).toHaveLength(1);
      expect(w.closes).toHaveLength(tries * 2);
    },
  );

  it("返信を断られた・受け直しを使い切ったら、失敗を残す", async () => {
    for (const [status, attempts] of [
      [403, 1],
      [502, 10],
    ]) {
      await clearRecords();
      const w = postWorld({});
      await judge(w);
      w.onReply = () => Response.json({}, { status: status! });
      expect(await deliver(w, { attempts })).toEqual(DONE);
      expect(await row()).toMatchObject({ post: "failed", failure: "reply-failed", posted: null });
      expect(w.closes).toEqual([]);
    }
  });

  it("頼みを積めなければ、判定を残さず、受け直す", async () => {
    const w = postWorld({});
    await placeTargets(["t1"], { replies: { t1: 2 } });
    w.posts.push = () => {
      throw new Error("積めない（試験）");
    };
    const state = await runJudge(w, key.privateJwk);
    expect(state.retried).toBeGreaterThan(0);
    expect(await row()).toMatchObject({ state: "asked", post: null });
  });
});
