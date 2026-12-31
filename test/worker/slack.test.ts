/**
 * 人の番を Slack で知らせる。オーケストレーター → 知らせのキュー → 受け手 → 偽の Slack・偽の GitHub。本物の Slack は呼ばない。
 * Slack の ID・ログイン名・トークンは、すべて作り物。
 */
import {
  createExecutionContext,
  createMessageBatch,
  getQueueResult,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Director } from "../../src/director/director.ts";
import { byCodeUnit } from "../../src/flow/core/order.ts";
import { promiseOf } from "../../src/flow/core/promise.ts";
import {
  digestId,
  SLACK_MAX_ATTEMPTS,
  type DigestNotice,
  type DmNotice,
  type RestNotice,
  type SlackNotice,
} from "../../src/slack/core/slack.ts";
import {
  handleSlackBatch,
  runDigest,
  SLACK_POST_URL,
  SLACK_QUEUE_NAME,
  type NoticeDirector,
  type SlackEnv,
} from "../../src/slack/slack.ts";
import { Factory, type Mode } from "./support/factory.ts";
import { FakeGithub } from "./support/fake-github.ts";
import { HOUR, issueLabel, MIN, T0 } from "./support/inputs.ts";
import {
  checks,
  fires,
  GO,
  implemented,
  label,
  poke,
  pullOf,
  SHA,
  start,
} from "./support/plan-flow.ts";
import { clearRecords } from "./support/records.ts";

const TOKEN = "xoxb-test-not-a-real-token";
const USERS = JSON.stringify({ alice: "U0AAAAAAA", bob: "U0BBBBBBB" });
const CHANNEL = "C0CCCCCCC";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

type Patchable = { notify: (notices: DmNotice[]) => Promise<void> };

const slackEnv = (extra: { [K in keyof SlackEnv]?: SlackEnv[K] | undefined } = {}): SlackEnv =>
  ({
    ...env,
    DIRECTOR_MODE: "live",
    SLACK_BOT_TOKEN: TOKEN,
    SLACK_USERS: USERS,
    SLACK_DIGEST_CHANNEL: CHANNEL,
    ...extra,
  }) as SlackEnv;

/**
 * 試験のオーケストレーターを作り、DM の知らせを送る口を差し替える（知らせを箱に入れる。notify は失敗させられる）。
 * 起動・ラベルの写しは試験の台の箱と偽の GitHub に流れる
 */
async function director(mode: Mode = "live") {
  const f = await Factory.create(mode);
  const box = { notices: [] as DmNotice[], failNotify: false, notified: 0 };
  await runInDurableObject(f.stub, (instance: Director) => {
    (instance as unknown as Patchable).notify = (notices) =>
      promiseOf(() => {
        box.notified++;
        if (box.failNotify) throw new Error("知らせのキューに渡せない（試験）");
        box.notices.push(...notices);
      });
  });
  return { f, box };
}

/** 実装の回が PR を作ってレビュー待ちにし、チェックが取り消されて、オーケストレーターが人待ちにする（理由は「助けが要る」） */
async function toHelpWait(f: Factory, issue: number) {
  await implemented(f, issue);
  checks(f, SHA(issue), "cancelled", "pending");
  await poke(f, issue);
  await f.settle();
  expect(await f.planOf(issue)).toMatchObject({
    phase: "human-wait",
    wait: "check-halted",
    turn: "human",
  });
}

/** 人が state:needs-help を外して、人待ちから出す（チェックは取り消されたままなので、レビュー待ちに戻る） */
async function leaveHelpWait(f: Factory, issue: number) {
  f.github.removeLabel(issue, "state:needs-help");
  await poke(f, issue);
  await f.settle();
  expect(await f.planOf(issue)).toMatchObject({ phase: "review-wait", wait: null });
}

/** 受け手が聞くオーケストレーターの代わり（その入りはいつも今の人の番。受け手だけを確かめるとき） */
const alwaysCurrent = { isHumanEntry: () => Promise.resolve(true) };

/** 偽の Slack と偽の GitHub。Slack への POST と GitHub の読みを数え、決めた答えを返す */
class FakeSlack {
  posts: { channel: string; text: string; blocks?: unknown; auth: string | null }[] = [];
  githubReads = 0;
  /** 次の Slack の答え（空になったら ok: true） */
  answers: (() => Response)[] = [];
  issues = new Map<number, unknown>();
  /** あれば、Issue の読みにこの答えを返す（投げれば届かない） */
  issueAnswer: (() => Response) | null = null;
  /** 問いのコメントを読む口（`issueComments`・`failNext`） */
  github = new FakeGithub();

  fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
    promiseOf(() => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === SLACK_POST_URL) {
        const body = JSON.parse(String(init?.body)) as {
          channel: string;
          text: string;
          blocks?: unknown;
        };
        const auth = new Headers(init?.headers).get("authorization");
        const answer = this.answers.shift();
        if (answer) return answer();
        this.posts.push({ channel: body.channel, text: body.text, blocks: body.blocks, auth });
        return Response.json({
          ok: true,
          channel: dmChannel(body.channel),
          ts: `${this.posts.length}.000100`,
        });
      }
      if (/\/repos\/[^/]+\/[^/]+\/issues\/comments\/\d+$/u.test(url))
        return this.github.fetch(input, init);
      const m = /\/repos\/test-owner\/test-repo\/issues\/(\d+)$/u.exec(url);
      if (m) {
        this.githubReads++;
        if (this.issueAnswer) return this.issueAnswer();
        const issue = this.issues.get(Number(m[1]));
        return issue ? Response.json(issue) : new Response("{}", { status: 404 });
      }
      throw new Error(`外へ出ようとしました: ${url}`);
    });

  issue(n: number, people: { assignees?: string[]; author?: string }, state = "open") {
    this.issues.set(n, {
      number: n,
      title: `題 ${n}`,
      state,
      body: "本文（知らせに入れない）",
      user: { login: people.author ?? "author" },
      assignees: (people.assignees ?? []).map((login) => ({ login })),
    });
  }
}

/** chat.postMessage は、利用者の ID に送ると、DM の会話の ID（D で始まる）を答えに返す */
const dmChannel = (id: string) => id.replace(/^U/u, "D");

let messageSeq = 0;
/** 知らせのキューの受け手に 1 つの batch を渡し、受け取り・受け直しの結果を返す */
async function deliver(
  fake: FakeSlack,
  bodies: SlackNotice[],
  workerEnv: SlackEnv,
  attempts = 1,
  noticeDirector: NoticeDirector = alwaysCurrent,
) {
  const messages = bodies.map((body) => ({
    id: `m-${++messageSeq}`,
    timestamp: new Date(),
    body,
    attempts,
  }));
  const batch = createMessageBatch(SLACK_QUEUE_NAME, messages);
  const delays = new Map<string, number | undefined>();
  for (const message of batch.messages) {
    const retry = message.retry.bind(message);
    Object.defineProperty(message, "retry", {
      value: (options?: QueueRetryOptions) => {
        delays.set(message.id, options?.delaySeconds);
        retry(options);
      },
    });
  }
  const ctx = createExecutionContext();
  await handleSlackBatch(batch, workerEnv, {
    fetch: fake.fetch,
    now: () => T0,
    director: noticeDirector,
  });
  const result = await getQueueResult(batch, ctx);
  return {
    ...result,
    retryMessages: result.retryMessages.map((m) => ({ ...m, delaySeconds: delays.get(m.msgId) })),
  };
}

const rows = async (where: string, ...binds: unknown[]) =>
  (
    await env.DB.prepare(
      `SELECT id, kind, issue, count, slack_id, reason, result, detail, http_status, slack_error, attempts
       FROM slack_notices WHERE ${where} ORDER BY id`,
    )
      .bind(...binds)
      .all()
  ).results;

/** 後から書き換えるために残した、送った DM の宛先と時刻の印 */
const refs = async (where: string, ...binds: unknown[]) =>
  (
    await env.DB.prepare(
      `SELECT id, kind, result, channel, ts FROM slack_notices WHERE ${where} ORDER BY id`,
    )
      .bind(...binds)
      .all()
  ).results;

const section = (text: string) => ({ type: "section", text: { type: "mrkdwn", text } });
const issueButton = (issue: number) => ({
  type: "button",
  text: { type: "plain_text", text: "Issue を開く" },
  url: `https://github.com/test-owner/test-repo/issues/${issue}`,
});

describe("人の番に入ったときの DM", () => {
  it("人待ちに入ると、DM の知らせが 1 つ送られ、宛先に 1 通届く（本文は入れない）", async () => {
    const { f, box } = await director();
    await toHelpWait(f, 101);
    expect(box.notices).toEqual([
      { kind: "dm", id: expect.any(String), issue: 101, reason: "help", pr: null },
    ]);
    // 人待ちとラベルの写しは、知らせと別に進む
    expect(f.github.labelsOf(101)).toContain("state:needs-help");

    const fake = new FakeSlack();
    fake.issue(101, { assignees: ["Alice"] });
    const result = await deliver(fake, box.notices, slackEnv(), 1, f.stub);
    expect(result.explicitAcks).toHaveLength(1);
    expect(fake.posts).toHaveLength(1);
    expect(fake.posts[0].channel).toBe("U0AAAAAAA");
    expect(fake.posts[0].auth).toBe(`Bearer ${TOKEN}`);
    expect(fake.posts[0].text).toContain("#101 題 101");
    expect(fake.posts[0].text).toContain("助けが要る");
    expect(fake.posts[0].text).not.toContain("https://");
    expect(fake.posts[0].text).not.toContain("本文");
    const blocks = fake.posts[0].blocks as { type: string }[];
    expect(blocks.map((b) => b.type)).toEqual([
      "section",
      "context",
      "divider",
      "context",
      "actions",
    ]);
    expect(blocks.slice(0, 2)).toEqual([
      section("*<https://github.com/test-owner/test-repo/issues/101|#101> 題 101*"),
      { type: "context", elements: [{ type: "mrkdwn", text: "🙋 人の番 ・ 助けが要る" }] },
    ]);
    expect(blocks[4]).toEqual({ type: "actions", elements: [issueButton(101)] });
    const id = box.notices[0].id;
    expect(await rows("id = ?", `${id}:U0AAAAAAA`)).toEqual([
      expect.objectContaining({
        kind: "dm",
        issue: 101,
        slack_id: "U0AAAAAAA",
        reason: "help",
        result: "sent",
        http_status: 200,
        attempts: 1,
      }),
    ]);
  });

  it("配り直し（同じ配送・同じ知らせを 2 回受ける）でも 1 通", async () => {
    const { f, box } = await director();
    await implemented(f, 102);
    checks(f, SHA(102), "cancelled", "pending");
    // 合図の同じ配送が 2 回届く。続けて見直しをもう 1 回流しても、知らせは 1 つ
    const signal = issueLabel(102, "next:implement", f.now, { others: f.github.labelsOf(102) });
    expect((await f.webhook(signal, "same-102")).status).toBe(200);
    expect((await f.webhook(signal, "same-102")).status).toBe(200);
    await f.settle();
    expect(await f.planOf(102)).toMatchObject({ phase: "human-wait", wait: "check-halted" });
    await poke(f, 102);
    await f.settle();
    expect(box.notices).toHaveLength(1);

    const fake = new FakeSlack();
    fake.issue(102, { author: "bob" });
    await deliver(fake, [box.notices[0], box.notices[0]], slackEnv(), 1, f.stub);
    await deliver(fake, box.notices, slackEnv(), 2, f.stub);
    expect(fake.posts.map((p) => p.channel)).toEqual(["U0BBBBBBB"]);
  });

  it("人待ちから出て、また入ると 2 通め", async () => {
    const { f, box } = await director();
    const fake = new FakeSlack();
    fake.issue(103, { assignees: ["alice"] });
    await toHelpWait(f, 103);
    await deliver(fake, box.notices, slackEnv(), 1, f.stub);
    await leaveHelpWait(f, 103);
    // レビュー待ちの間に PR がマージされずに閉じた: オーケストレーターがまた人待ちにする
    const pull = pullOf(f, 103);
    if (pull) pull.state = "closed";
    await poke(f, 103);
    await f.settle();
    expect(await f.planOf(103)).toMatchObject({ phase: "human-wait", wait: "pr-closed" });
    expect(box.notices).toHaveLength(2);
    expect(box.notices[0].id).not.toBe(box.notices[1].id);
    expect(box.notices[1].reason).toBe("pr-closed");
    await deliver(fake, [box.notices[1]], slackEnv(), 1, f.stub);
    expect(fake.posts).toHaveLength(2);
  });

  it("人待ちから出た後に届いた古い知らせは送らず、left として残す", async () => {
    const { f, box } = await director();
    await toHelpWait(f, 114);
    await leaveHelpWait(f, 114);
    const fake = new FakeSlack();
    fake.issue(114, { assignees: ["alice"] });
    const result = await deliver(fake, box.notices, slackEnv(), 1, f.stub);
    expect(result.explicitAcks).toHaveLength(1);
    expect(fake.posts).toEqual([]);
    expect(fake.githubReads).toBe(0);
    expect(await rows("id = ?", box.notices[0].id)).toEqual([
      expect.objectContaining({ result: "skipped", detail: "left" }),
    ]);
  });

  it("人が state:needs-answer を付けて人待ちにしたときは知らせない", async () => {
    const { f, box } = await director();
    await start(f, 115);
    f.github.addLabel(115, "state:needs-answer");
    await poke(f, 115);
    await f.settle();
    expect(await f.planOf(115)).toMatchObject({ phase: "human-wait", wait: "human" });
    expect(box.notices).toEqual([]);
    expect(await f.stub.humanEntries()).toEqual([]);
  });

  it("SLACK_USERS が読めないときは、設定の誤りとして残し、送らない", async () => {
    const fake = new FakeSlack();
    fake.issue(116, { assignees: ["alice"] });
    const notice: DmNotice = { kind: "dm", id: "n-116", issue: 116, reason: "help", pr: null };
    await deliver(fake, [notice], slackEnv({ SLACK_USERS: "{alice: U0AAAAAAA" }));
    expect(fake.posts).toEqual([]);
    expect(await rows("id = ?", "n-116")).toEqual([
      expect.objectContaining({ result: "skipped", detail: "bad-slack-users" }),
    ]);
  });

  it("オーケストレーター・D1 に届かないまま受け直しの上限になったら、受け取って終える（キューに積み続けない）", async () => {
    const fake = new FakeSlack();
    const notice: DmNotice = { kind: "dm", id: "n-117", issue: 117, reason: "help", pr: null };
    const broken = {
      isHumanEntry: () => Promise.reject(new Error("オーケストレーターに届かない（試験）")),
    };
    const early = await deliver(fake, [notice], slackEnv(), 1, broken);
    expect(early.retryMessages).toHaveLength(1);
    const last = await deliver(fake, [notice], slackEnv(), SLACK_MAX_ATTEMPTS, broken);
    expect(last.explicitAcks).toHaveLength(1);
    expect(fake.posts).toEqual([]);
  });

  it("人が自分で人待ちに移したとき（レビュー待ちに state:needs-help を付けた）は知らせない", async () => {
    const { f, box } = await director();
    await implemented(f, 104);
    f.github.addLabel(104, "state:needs-help");
    await poke(f, 104);
    await f.settle();
    expect(await f.planOf(104)).toMatchObject({ phase: "human-wait", wait: "human" });
    expect(box.notices).toEqual([]);
    expect(await f.stub.humanEntries()).toEqual([]);
  });

  it("対応の無いログイン名には DM を送らず、送らなかったことを残す", async () => {
    const fake = new FakeSlack();
    fake.issue(105, { assignees: ["stranger"] });
    const notice: DmNotice = { kind: "dm", id: "n-105", issue: 105, reason: "help", pr: 9 };
    const result = await deliver(fake, [notice], slackEnv());
    expect(result.explicitAcks).toHaveLength(1);
    expect(fake.posts).toEqual([]);
    expect(await rows("id = ?", "n-105")).toEqual([
      expect.objectContaining({ result: "skipped", detail: "no-slack-user", slack_id: null }),
    ]);
  });

  it("担当者が何人もいれば、対応のある人それぞれに 1 通", async () => {
    const fake = new FakeSlack();
    fake.issue(106, { assignees: ["alice", "bob", "stranger"] });
    const notice: DmNotice = { kind: "dm", id: "n-106", issue: 106, reason: "approve", pr: 12 };
    await deliver(fake, [notice], slackEnv());
    expect(fake.posts.map((p) => p.channel).sort(byCodeUnit)).toEqual(["U0AAAAAAA", "U0BBBBBBB"]);
    expect(JSON.stringify(fake.posts[0].blocks)).toContain(
      "https://github.com/test-owner/test-repo/pull/12",
    );
  });

  it("Slack が 429 なら Retry-After を待って受け直し、次に送る。送れた宛先には送り直さない", async () => {
    const fake = new FakeSlack();
    fake.issue(107, { assignees: ["alice", "bob"] });
    // 1 通めは送れ、2 通めが 429
    fake.answers = [
      () => {
        fake.posts.push({ channel: "first", text: "", auth: null });
        return Response.json({ ok: true });
      },
      () => new Response("", { status: 429, headers: { "retry-after": "42" } }),
    ];
    const notice: DmNotice = { kind: "dm", id: "n-107", issue: 107, reason: "help", pr: null };
    const first = await deliver(fake, [notice], slackEnv());
    expect(first.retryMessages).toEqual([expect.objectContaining({ delaySeconds: 42 })]);
    expect(await rows("id LIKE ?", "n-107:%")).toEqual([
      expect.objectContaining({ slack_id: "U0AAAAAAA", result: "sent" }),
      expect.objectContaining({ slack_id: "U0BBBBBBB", result: "retry", http_status: 429 }),
    ]);
    const second = await deliver(fake, [notice], slackEnv(), 2);
    expect(second.explicitAcks).toHaveLength(1);
    expect(fake.posts.map((p) => p.channel)).toEqual(["first", "U0BBBBBBB"]);
    expect(await rows("id = ?", "n-107:U0BBBBBBB")).toEqual([
      expect.objectContaining({ result: "sent", attempts: 2 }),
    ]);
  });

  it("やり直しても無駄な答え（channel_not_found）は、あきらめて残す", async () => {
    const fake = new FakeSlack();
    fake.issue(108, { assignees: ["alice"] });
    fake.answers = [() => Response.json({ ok: false, error: "channel_not_found" })];
    const notice: DmNotice = { kind: "dm", id: "n-108", issue: 108, reason: "help", pr: null };
    const result = await deliver(fake, [notice], slackEnv());
    expect(result.explicitAcks).toHaveLength(1);
    expect(await rows("id = ?", "n-108:U0AAAAAAA")).toEqual([
      expect.objectContaining({ result: "gave-up", slack_error: "channel_not_found" }),
    ]);
  });

  it("トークンが無いときは、Slack も GitHub も呼ばず、送るはずだった中身だけを残す", async () => {
    const fake = new FakeSlack();
    const notice: DmNotice = { kind: "dm", id: "n-109", issue: 109, reason: "pr-closed", pr: 3 };
    await deliver(fake, [notice], slackEnv({ SLACK_BOT_TOKEN: undefined }));
    expect(fake.posts).toEqual([]);
    expect(fake.githubReads).toBe(0);
    expect(await rows("id = ?", "n-109")).toEqual([
      expect.objectContaining({
        kind: "dm",
        issue: 109,
        reason: "pr-closed",
        result: "skipped",
        detail: "no-token",
      }),
    ]);
  });

  it("影のオーケストレーターは知らせを送らず、送るはずだった中身を D1 に残す", async () => {
    const { f, box } = await director("shadow");
    const token = await start(f, 110);
    expect(await f.done(110, 1, "failed", token)).toBe(200);
    await f.settle();
    expect(await f.planOf(110)).toMatchObject({ phase: "human-wait", wait: "routine-failed" });
    expect(box.notified).toBe(0);
    expect(await rows("issue = ? AND kind = 'dm'", 110)).toEqual([
      expect.objectContaining({ reason: "help", result: "skipped", detail: "not-live" }),
    ]);
  });

  it("知らせのキューに渡せなくても、人待ち・起動・ラベルの写しは進み、知らせは後で渡し直す", async () => {
    const { f, box } = await director();
    box.failNotify = true;
    await toHelpWait(f, 111);
    expect(fires(f, 111)).toHaveLength(1);
    expect(f.github.labelsOf(111)).toContain("state:needs-help");
    expect(box.notices).toEqual([]);
    // ほかの Issue は、知らせが渡せない間も起動する
    await label(f, 112, GO);
    await f.settle();
    expect(fires(f, 112)).toHaveLength(1);
    // 渡せるようになったら、次の書き込みで渡す
    box.failNotify = false;
    expect(await f.heartbeat(112, 1, "session-112")).toBe(200);
    expect(box.notices).toEqual([expect.objectContaining({ issue: 111, reason: "help" })]);
  });

  it("Slack が落ちていても、受け手は受け直すだけで、オーケストレーターには触れない", async () => {
    const fake = new FakeSlack();
    fake.issue(113, { assignees: ["alice"] });
    fake.answers = [() => new Response("", { status: 503 })];
    const notice: DmNotice = { kind: "dm", id: "n-113", issue: 113, reason: "help", pr: null };
    const result = await deliver(fake, [notice], slackEnv());
    expect(result.retryMessages).toHaveLength(1);
    expect(await rows("id = ?", "n-113:U0AAAAAAA")).toEqual([
      expect.objectContaining({ result: "retry", http_status: 503 }),
    ]);
  });
});

describe("DM の宛先を読む GitHub の Issue", () => {
  it("Issue を読めないとき、上限・5xx・届かないは受け直し（受け直しの上限まで）、ほか（404 など）は github・閉じていれば closed で残す", async () => {
    const none = { "x-ratelimit-remaining": "0" };
    // 受け直すものは、1 回めの受け取りで待つ秒数
    const cases: [string, () => Response, number | "github" | "closed"][] = [
      ["上限", () => new Response("", { status: 403, headers: none }), 60],
      ["上限（429）", () => new Response("", { status: 429 }), 60],
      ["5xx", () => new Response("", { status: 502 }), 60],
      [
        "届かない",
        () => {
          throw new TypeError("fetch failed");
        },
        30,
      ],
      [
        "時間切れ",
        () => {
          throw new DOMException("timed out", "AbortError");
        },
        30,
      ],
      ["無い", () => new Response("{}", { status: 404 }), "github"],
      ["権限が無い", () => new Response("{}", { status: 403 }), "github"],
      ["PR の番号", () => Response.json({ number: 1, pull_request: {} }), "github"],
      ["閉じている", () => Response.json({ number: 1, state: "closed" }), "closed"],
    ];
    for (const [i, [name, answer, outcome]] of cases.entries()) {
      const retry = typeof outcome === "number";
      const fake = new FakeSlack();
      fake.issueAnswer = answer;
      const id = `n-14${i}`;
      const notice: DmNotice = { kind: "dm", id, issue: 140 + i, reason: "help", pr: 9 };
      const result = await deliver(fake, [notice], slackEnv());
      expect(fake.posts, name).toEqual([]);
      if (retry) {
        expect(result.retryMessages, name).toEqual([
          expect.objectContaining({ delaySeconds: outcome }),
        ]);
        const third = await deliver(fake, [notice], slackEnv(), 3);
        expect(third.retryMessages[0]?.delaySeconds, name).toBe(120);
        expect(await rows("id = ?", id), name).toEqual([]);
      }
      // 受け直す誤りも、受け直しの上限では受け直さずに github で残す
      const last = retry ? await deliver(fake, [notice], slackEnv(), SLACK_MAX_ATTEMPTS) : result;
      expect(last.retryMessages, name).toEqual([]);
      expect(last.explicitAcks, name).toHaveLength(1);
      expect(await rows("id = ?", id), name).toEqual([
        expect.objectContaining({ result: "skipped", detail: retry ? "github" : outcome }),
      ]);
    }
  });

  it("GitHub のトークンが無ければ、GitHub を読まずに github で残す", async () => {
    const fake = new FakeSlack();
    fake.issue(150, { assignees: ["alice"] });
    const notice: DmNotice = { kind: "dm", id: "n-150", issue: 150, reason: "help", pr: null };
    const noGithub = slackEnv({
      GITHUB_READ_TOKEN: undefined,
      GITHUB_WRITE_TOKEN: undefined,
      GITHUB_APP_ID: undefined,
    });
    const result = await deliver(fake, [notice], noGithub);
    expect(result.explicitAcks).toHaveLength(1);
    expect(fake.githubReads).toBe(0);
    expect(fake.posts).toEqual([]);
    expect(await rows("id = ?", "n-150")).toEqual([
      expect.objectContaining({ result: "skipped", detail: "github" }),
    ]);
  });
});

/** 人待ちの再通知の知らせだけ */
const reminders = (notices: DmNotice[]) => notices.filter((n) => n.remind === true);

describe("送った DM の channel と ts を残す（Issue #430）", () => {
  const dm = (id: string, issue: number): DmNotice => ({
    kind: "dm",
    id,
    issue,
    reason: "help",
    pr: null,
  });

  it("人の番の DM を送ると、その行に答えの channel と ts が入る", async () => {
    const fake = new FakeSlack();
    fake.issue(431, { assignees: ["alice", "bob"] });
    const result = await deliver(fake, [dm("ref-431", 431)], slackEnv());
    expect(result.explicitAcks).toHaveLength(1);
    expect(await refs("id LIKE 'ref-431:%'")).toEqual([
      { id: "ref-431:U0AAAAAAA", kind: "dm", result: "sent", channel: "D0AAAAAAA", ts: "1.000100" },
      { id: "ref-431:U0BBBBBBB", kind: "dm", result: "sent", channel: "D0BBBBBBB", ts: "2.000100" },
    ]);
  });

  it("答えに channel・ts が無い・形が合わないときも sent で残り、channel・ts は NULL", async () => {
    const fake = new FakeSlack();
    fake.answers.push(
      () => Response.json({ ok: true }),
      () => Response.json({ ok: true, channel: "", ts: 1700000000 }),
      () => new Response("ok", { status: 200 }),
    );
    for (const [i, issue] of [432, 433, 434].entries()) {
      fake.issue(issue, { assignees: ["alice"] });
      await deliver(fake, [dm(`ref-${issue}`, issue)], slackEnv(), i + 1);
    }
    expect(await refs("id IN (?, ?)", "ref-432:U0AAAAAAA", "ref-433:U0AAAAAAA")).toEqual([
      { id: "ref-432:U0AAAAAAA", kind: "dm", result: "sent", channel: null, ts: null },
      { id: "ref-433:U0AAAAAAA", kind: "dm", result: "sent", channel: null, ts: null },
    ]);
    // 本文が JSON として読めない 200 は、今までどおり送れなかったとする（classifySlack の判定は変えない）
    expect(await refs("id = ?", "ref-434:U0AAAAAAA")).toEqual([
      { id: "ref-434:U0AAAAAAA", kind: "dm", result: "gave-up", channel: null, ts: null },
    ]);
  });

  it("まとめと休みの DM は、答えに channel・ts があっても残さない", async () => {
    const fake = new FakeSlack();
    const digestNotice: DigestNotice = {
      kind: "digest",
      id: digestId(Date.UTC(2031, 0, 8, 3)),
      at: T0,
      count: 1,
      groups: [
        { login: "alice", total: 1, items: [{ issue: 1, title: "t", reason: "help", since: T0 }] },
      ],
    };
    const restNotice: RestNotice = {
      kind: "rest",
      id: "account-rest:alice:430",
      owner: "alice",
      until: T0 + HOUR,
    };
    const result = await deliver(fake, [digestNotice, restNotice], slackEnv());
    expect(result.explicitAcks).toHaveLength(2);
    expect(fake.posts.map((p) => p.channel)).toEqual([CHANNEL, "U0AAAAAAA"]);
    expect(await refs("id IN (?, ?)", restNotice.id, digestNotice.id)).toEqual([
      { id: restNotice.id, kind: "rest", result: "sent", channel: null, ts: null },
      { id: digestNotice.id, kind: "digest", result: "sent", channel: null, ts: null },
    ]);
  });
});

describe("どのアカウントも休みになった知らせ（Issue #326）", () => {
  const rest = (id: string, owner: string | null): RestNotice => ({
    kind: "rest",
    id,
    owner,
    until: T0 + HOUR,
  });

  it("持ち主に DM を 1 通送り、休みが解ける時刻を入れる。GitHub は読まない。配り直しでも 2 通にしない", async () => {
    const fake = new FakeSlack();
    const notice = rest("account-rest:alice:1", "alice");
    const result = await deliver(fake, [notice], slackEnv());
    expect(result.explicitAcks).toHaveLength(1);
    expect(fake.githubReads).toBe(0);
    expect(fake.posts).toEqual([
      {
        channel: "U0AAAAAAA",
        text: expect.stringContaining(new Date(T0 + HOUR).toISOString()),
        auth: `Bearer ${TOKEN}`,
      },
    ]);
    expect(fake.posts[0].blocks).toBeUndefined();
    expect(await rows("id = ?", notice.id)).toEqual([
      expect.objectContaining({ kind: "rest", issue: null, slack_id: "U0AAAAAAA", result: "sent" }),
    ]);
    await deliver(fake, [notice], slackEnv());
    expect(fake.posts).toHaveLength(1);
  });

  it("影では送らず、送るはずだった知らせを残す（skipped・not-live）", async () => {
    const fake = new FakeSlack();
    const notice = rest("account-rest:alice:2", "alice");
    const result = await deliver(fake, [notice], slackEnv({ DIRECTOR_MODE: "shadow" }));
    expect(result.explicitAcks).toHaveLength(1);
    expect(fake.posts).toEqual([]);
    expect(await rows("id = ?", notice.id)).toEqual([
      expect.objectContaining({ kind: "rest", issue: null, result: "skipped", detail: "not-live" }),
    ]);
  });

  it("持ち主なし（既定の口）・SLACK_USERS に対応が無いときは送らず、skipped（no-slack-user）で残す", async () => {
    const fake = new FakeSlack();
    const none = rest("account-rest::3", null);
    const stranger = rest("account-rest:stranger:3", "stranger");
    const result = await deliver(fake, [none, stranger], slackEnv());
    expect(result.explicitAcks).toHaveLength(2);
    expect(fake.posts).toEqual([]);
    expect(await rows("kind = 'rest' AND id IN (?, ?)", none.id, stranger.id)).toEqual([
      expect.objectContaining({
        id: none.id,
        result: "skipped",
        detail: "no-slack-user",
        slack_id: null,
      }),
      expect.objectContaining({
        id: stranger.id,
        result: "skipped",
        detail: "no-slack-user",
        slack_id: null,
      }),
    ]);
  });

  it("429 は Retry-After を待って受け直す", async () => {
    const fake = new FakeSlack();
    fake.answers.push(() => new Response("", { status: 429, headers: { "retry-after": "30" } }));
    const notice = rest("account-rest:bob:4", "bob");
    const first = await deliver(fake, [notice], slackEnv());
    expect(first.retryMessages).toEqual([expect.objectContaining({ delaySeconds: 30 })]);
    const second = await deliver(fake, [notice], slackEnv(), 2);
    expect(second.explicitAcks).toHaveLength(1);
    expect(fake.posts.map((p) => p.channel)).toEqual(["U0BBBBBBB"]);
  });
});

describe("人待ちの再通知（Issue #197）", () => {
  it("理由のある人待ちが 24 時間続くと、再通知を 1 回だけ渡し、持ち主に 1 通届く", async () => {
    const { f, box } = await director();
    await toHelpWait(f, 151);
    const first = box.notices[0];
    await f.advance(23 * HOUR);
    expect(reminders(box.notices)).toEqual([]);
    await f.advance(2 * HOUR);
    expect(reminders(box.notices)).toEqual([
      { kind: "dm", id: `${first.id}:remind`, issue: 151, reason: "help", pr: null, remind: true },
    ]);
    // その後は送らない（毎時のまとめだけ）
    await f.advance(72 * HOUR);
    expect(reminders(box.notices)).toHaveLength(1);

    const fake = new FakeSlack();
    fake.issue(151, { assignees: ["alice"] });
    await deliver(fake, box.notices, slackEnv(), 1, f.stub);
    expect(fake.posts.map((p) => p.text.split("\n")[1])).toEqual([
      "人の番です（助けが要る）",
      "人の番のまま 24 時間たちました（助けが要る）",
    ]);
    // 配り直し（同じ再通知を 2 回受ける）でも 1 通
    const remind = reminders(box.notices)[0];
    await deliver(fake, [remind, remind], slackEnv(), 2, f.stub);
    expect(fake.posts).toHaveLength(2);
    expect(await rows("id = ?", `${remind.id}:U0AAAAAAA`)).toEqual([
      expect.objectContaining({ kind: "dm", issue: 151, reason: "help", result: "sent" }),
    ]);
  });

  it("24 時間たつ前に人待ちを出たら、前の入りの再通知は送らない。入り直したら、新しい入りから 24 時間で送る", async () => {
    const { f, box } = await director();
    await toHelpWait(f, 152);
    const first = box.notices[0];
    await f.advance(10 * HOUR);
    await leaveHelpWait(f, 152);
    // PR が閉じて、また人待ちに入る（入りから 10 時間）
    const pull = pullOf(f, 152);
    if (pull) pull.state = "closed";
    await poke(f, 152);
    await f.settle();
    expect(await f.planOf(152)).toMatchObject({ phase: "human-wait", wait: "pr-closed" });
    const second = box.notices.at(-1);
    expect(second?.reason).toBe("pr-closed");
    expect(second?.id).not.toBe(first.id);
    // 前の入りから 24 時間を過ぎても、前の入りの再通知は渡さない
    await f.advance(20 * HOUR);
    expect(reminders(box.notices)).toEqual([]);
    // 新しい入りから 24 時間で 1 回
    await f.advance(5 * HOUR);
    expect(reminders(box.notices)).toEqual([
      expect.objectContaining({ id: `${second?.id}:remind`, issue: 152, reason: "pr-closed" }),
    ]);
    // 前の入りの再通知が届いても送らない（left）
    const fake = new FakeSlack();
    fake.issue(152, { assignees: ["alice"] });
    const stale: DmNotice = { ...first, id: `${first.id}:remind`, remind: true };
    await deliver(fake, [stale], slackEnv(), 1, f.stub);
    expect(fake.posts).toEqual([]);
    expect(await rows("id = ?", stale.id)).toEqual([
      expect.objectContaining({ result: "skipped", detail: "left" }),
    ]);
  });

  it("24 時間たつ前に人待ちを出たまま（外の番）なら、再通知しない", async () => {
    const { f, box } = await director();
    await toHelpWait(f, 156);
    await f.advance(HOUR);
    // 人が state:needs-help を外し、チェックも通って、オーケストレーターが先へ進める
    f.github.removeLabel(156, "state:needs-help");
    checks(f, SHA(156), "success", "success");
    await poke(f, 156);
    await f.settle();
    expect((await f.planOf(156))?.phase).not.toBe("human-wait");
    await f.advance(30 * HOUR);
    expect(reminders(box.notices)).toEqual([]);
  });

  it("理由の無い人待ち（人が state:needs-answer を付けた）は再通知しない", async () => {
    const { f, box } = await director();
    await start(f, 153);
    f.github.addLabel(153, "state:needs-answer");
    await poke(f, 153);
    await f.settle();
    expect(await f.planOf(153)).toMatchObject({ phase: "human-wait", wait: "human" });
    await f.advance(30 * HOUR);
    expect(box.notices).toEqual([]);
  });

  it("前からある人待ちの行（再通知の時刻が無い）は再通知しない", async () => {
    const { f, box } = await director();
    await toHelpWait(f, 154);
    await runInDurableObject(f.stub, (_: Director, state: DurableObjectState) => {
      state.storage.sql.exec("UPDATE human_entries SET remind_at = NULL WHERE issue = 154");
    });
    await f.advance(30 * HOUR);
    expect(reminders(box.notices)).toEqual([]);
  });

  it("影のオーケストレーターは再通知を送らず、送らないと決めた記録を D1 に残す", async () => {
    const { f, box } = await director("shadow");
    const token = await start(f, 155);
    expect(await f.done(155, 1, "failed", token)).toBe(200);
    await f.settle();
    expect(await f.planOf(155)).toMatchObject({ phase: "human-wait", wait: "routine-failed" });
    await f.advance(25 * HOUR);
    expect(box.notified).toBe(0);
    const remind = await rows("issue = ? AND kind = 'dm' AND id LIKE '%:remind'", 155);
    expect(remind).toEqual([
      expect.objectContaining({ reason: "help", result: "skipped", detail: "not-live" }),
    ]);
    const first = await rows("issue = ? AND kind = 'dm' AND id NOT LIKE '%:remind'", 155);
    expect(remind[0].id).toBe(`${first[0].id}:remind`);
  });
});

describe("答え待ちの DM に問いの文を出す（Issue #403）", () => {
  const QUESTION = "<!channel> どちらの形にしますか？ A & B";
  const SHOWN = "&lt;!channel&gt; どちらの形にしますか？ A &amp; B";

  /** 実装の回が問いをコメントに書いて blocked で終え、答え待ちの人待ちになる */
  async function toAnswerWait(f: Factory, issue: number, extra: Record<string, unknown>) {
    const token = await start(f, issue);
    expect(await f.done(issue, 1, "blocked", token, extra)).toBe(200);
    await f.settle();
    expect(await f.planOf(issue)).toMatchObject({ phase: "human-wait", turn: "human" });
  }

  /** 問いの section は、題の section の後の、最初の divider の次に並ぶ */
  const questionOf = (post: { blocks?: unknown }): string | null => {
    const blocks = post.blocks as { type: string; text?: { text: string } }[];
    const question = blocks.filter((b) => b.type === "section").slice(1);
    return question.length > 0 ? question.map((b) => b.text?.text ?? "").join("\n") : null;
  };

  /** オーケストレーターの表のどこにも、文が入っていない */
  async function directorHasNoText(f: Factory) {
    await runInDurableObject(f.stub, (_: Director, state: DurableObjectState) => {
      const tables = state.storage.sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .toArray()
        .map((t) => t.name)
        .filter((name) => !name.startsWith("_cf") && !name.startsWith("sqlite"));
      for (const name of tables) {
        const dump = JSON.stringify(state.storage.sql.exec(`SELECT * FROM "${name}"`).toArray());
        expect(dump, name).not.toContain("どちらの形");
      }
    });
  }

  it("comment_id 付きの blocked の後の DM と再通知に、コメントの文が入る。D1 とオーケストレーターの表には入らない", async () => {
    const { f, box } = await director();
    await toAnswerWait(f, 161, { comment_id: 9001 });
    expect(box.notices).toEqual([
      {
        kind: "dm",
        id: expect.any(String),
        issue: 161,
        reason: "answer",
        pr: null,
        commentId: 9001,
      },
    ]);
    await f.advance(25 * HOUR);
    expect(reminders(box.notices)).toEqual([
      expect.objectContaining({ reason: "answer", remind: true, commentId: 9001 }),
    ]);

    const fake = new FakeSlack();
    fake.issue(161, { assignees: ["alice"] });
    fake.github.issueComments.set(9001, { issue: 161, body: QUESTION });
    const result = await deliver(fake, box.notices, slackEnv(), 1, f.stub);
    expect(result.explicitAcks).toHaveLength(2);
    expect(fake.posts).toHaveLength(2);
    for (const post of fake.posts) {
      expect(questionOf(post)).toBe(SHOWN);
      expect(post.text).not.toContain("どちらの形");
    }
    expect(fake.github.calls.map((c) => c.path)).toEqual([
      "/repos/test-owner/test-repo/issues/comments/9001",
      "/repos/test-owner/test-repo/issues/comments/9001",
    ]);

    const recorded = await env.DB.prepare("SELECT * FROM slack_notices WHERE issue = ?")
      .bind(161)
      .all();
    expect(recorded.results).toHaveLength(2);
    expect(JSON.stringify(recorded.results)).not.toContain("どちらの形");
    await directorHasNoText(f);
  });

  it("comment_id が無いときは、今の定型文のまま送り、コメントを読まない", async () => {
    const { f, box } = await director();
    await toAnswerWait(f, 162, {});
    expect(box.notices).toEqual([
      { kind: "dm", id: expect.any(String), issue: 162, reason: "answer", pr: null },
    ]);
    const fake = new FakeSlack();
    fake.issue(162, { assignees: ["alice"] });
    await deliver(fake, box.notices, slackEnv(), 1, f.stub);
    expect(fake.posts).toHaveLength(1);
    expect(questionOf(fake.posts[0])).toBeNull();
    expect(fake.github.calls).toEqual([]);
  });

  it("コメントを読めない（無い・上限・誤り）・別の Issue のコメントのときは、受け直さずに今の定型文のまま送る", async () => {
    const { f, box } = await director();
    await toAnswerWait(f, 163, { comment_id: 9003 });
    const [notice] = box.notices;
    const cases: [string, (fake: FakeSlack) => void][] = [
      ["無い", () => {}],
      ["上限", (fake) => (fake.github.failNext = { count: 1, status: 429 })],
      ["誤り", (fake) => (fake.github.failNext = { count: 1, status: 500 })],
      ["別の Issue", (fake) => fake.github.issueComments.set(9003, { issue: 999, body: QUESTION })],
      [
        "別のリポジトリ",
        (fake) =>
          fake.github.issueComments.set(9003, {
            issue: 163,
            body: QUESTION,
            repository: "stranger/repo",
          }),
      ],
    ];
    for (const [index, [name, arrange]] of cases.entries()) {
      const fake = new FakeSlack();
      fake.issue(163, { assignees: ["alice"] });
      arrange(fake);
      // 宛先ごとの行を分けるため、場合ごとに別の知らせにする（受け手だけを確かめる）
      const result = await deliver(fake, [{ ...notice, id: `${notice.id}-${index}` }], slackEnv());
      expect(result.retryMessages, name).toEqual([]);
      expect(result.explicitAcks, name).toHaveLength(1);
      expect(fake.posts, name).toHaveLength(1);
      expect(questionOf(fake.posts[0]), name).toBeNull();
      expect(fake.posts[0].text, name).toContain("問いへの答え待ち");
    }
  });

  it("理由が answer でない DM は、comment_id があってもコメントを読まない", async () => {
    const fake = new FakeSlack();
    fake.issue(164, { assignees: ["alice"] });
    fake.github.issueComments.set(9004, { issue: 164, body: QUESTION });
    const notice: DmNotice = {
      kind: "dm",
      id: "n-164",
      issue: 164,
      reason: "help",
      pr: null,
      commentId: 9004,
    };
    await deliver(fake, [notice], slackEnv());
    expect(fake.posts).toHaveLength(1);
    expect(questionOf(fake.posts[0])).toBeNull();
    expect(fake.github.calls).toEqual([]);
  });
});

describe("毎時のまとめ", () => {
  /** まとめをキューに渡す代わりに捕まえる env */
  const capture = () => {
    const sent: unknown[] = [];
    const queue = {
      send: (body: unknown) =>
        promiseOf(() => {
          sent.push(body);
        }),
    } as unknown as Queue;
    return { sent, env: { ...env, SLACK_QUEUE: queue } as Env };
  };
  const meta = (issue: number, people: string[]) => ({
    number: issue,
    title: `題 ${issue}`,
    state: "open",
    assignees: people.map((login) => ({ login })),
    user: { login: "author" },
  });

  it("人ごとにまとめ、人の中は古い順。同じ時間帯は 1 通", async () => {
    const { f } = await director();
    await toHelpWait(f, 202);
    await f.advance(HOUR);
    await toHelpWait(f, 203);
    await f.advance(HOUR);
    await toHelpWait(f, 201);
    const { sent, env: cronEnv } = capture();
    const metas = [meta(201, ["alice"]), meta(202, ["alice"]), meta(203, ["bob"])].map((m) => ({
      issue: m.number,
      title: m.title,
      people: m.assignees.map((a) => a.login),
      open: true,
    }));
    const scheduled = T0 + 3 * HOUR;
    const run = await runDigest(cronEnv, scheduled, { metas }, f.stub);
    expect(run).toEqual({ status: "queued", count: 3 });
    const notice = sent[0] as DigestNotice;
    expect(notice.id).toBe(digestId(Date.UTC(2031, 0, 6, 12)));
    expect(notice.groups.map((g) => [g.login, g.items.map((i) => i.issue)])).toEqual([
      ["alice", [202, 201]],
      ["bob", [203]],
    ]);

    // Cron が同じ時間帯にもう 1 回動いても、受け手は 2 通めを出さない
    await runDigest(cronEnv, scheduled + 10 * MIN, { metas }, f.stub);
    const fake = new FakeSlack();
    await deliver(fake, sent as SlackNotice[], slackEnv());
    expect(fake.posts).toHaveLength(1);
    expect(fake.posts[0].channel).toBe(CHANNEL);
    expect(fake.posts[0].blocks).toBeUndefined();
    const lines = fake.posts[0].text.split("\n");
    expect(lines[0]).toBe("人の番の Issue（3 件）");
    expect(lines).toContain("<@U0AAAAAAA>（2 件）");
    expect(lines.indexOf("<@U0AAAAAAA>（2 件）")).toBeLessThan(
      lines.indexOf("<@U0BBBBBBB>（1 件）"),
    );
    expect(lines.findIndex((l) => l.includes("#202"))).toBeLessThan(
      lines.findIndex((l) => l.includes("#201")),
    );
    expect(await rows("id = ?", notice.id)).toEqual([
      expect.objectContaining({ kind: "digest", count: 3, slack_id: CHANNEL, result: "sent" }),
    ]);
  });

  it("対応の要る Issue が 0 件なら出さない（人待ちから出た Issue・閉じた Issue は入れない）", async () => {
    const { f } = await director();
    await toHelpWait(f, 211);
    await leaveHelpWait(f, 211);
    await toHelpWait(f, 212);
    const { sent, env: cronEnv } = capture();
    const metas = [
      { issue: 211, title: "t", people: ["alice"], open: true },
      { issue: 212, title: "t", people: ["alice"], open: false },
    ];
    const run = await runDigest(cronEnv, T0 + HOUR, { metas }, f.stub);
    expect(run).toEqual({ status: "empty", count: 0 });
    expect(sent).toEqual([]);
  });

  it("Issue の姿を読めなかった回は出さない", async () => {
    const { sent, env: cronEnv } = capture();
    const run = await runDigest(cronEnv, T0, null, {
      humanEntries: () => Promise.resolve([]),
      approvalEntries: () => Promise.resolve([]),
      queueStats: () =>
        Promise.resolve({
          working: 0,
          waiting: 1,
          oldestWaitingSince: T0,
          owners: [],
          total: null,
        }),
    });
    expect(run.status).toBe("no-github");
    expect(sent).toEqual([]);
  });

  it("トークンかチャンネルが無いときは送らず、件数だけを残す", async () => {
    const notice: DigestNotice = {
      kind: "digest",
      id: digestId(Date.UTC(2031, 0, 7, 3)),
      at: T0,
      count: 1,
      groups: [
        { login: "alice", total: 1, items: [{ issue: 1, title: "t", reason: "help", since: T0 }] },
      ],
    };
    const fake = new FakeSlack();
    await deliver(fake, [notice], slackEnv({ SLACK_DIGEST_CHANNEL: "" }));
    expect(fake.posts).toEqual([]);
    expect(await rows("id = ?", notice.id)).toEqual([
      expect.objectContaining({
        kind: "digest",
        count: 1,
        result: "skipped",
        detail: "no-channel",
      }),
    ]);
  });
});
