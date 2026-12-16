/**
 * 人の番を Slack で知らせる（Issue #71）。指揮 → 知らせのキュー → 受け手 → 偽の Slack・偽の GitHub。本物の Slack は呼ばない。
 * Slack の ID・ログイン名・トークンは、すべて作り物。
 */
import {
  createExecutionContext,
  createMessageBatch,
  getQueueResult,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import {
  digestId,
  SLACK_MAX_ATTEMPTS,
  type DigestNotice,
  type DmNotice,
  type SlackNotice,
} from "../../src/core/slack.ts";
import type { Action } from "../../src/core/types.ts";
import type { Director } from "../../src/director.ts";
import {
  handleSlackBatch,
  runDigest,
  SLACK_POST_URL,
  SLACK_QUEUE_NAME,
  type NoticeDirector,
  type SlackEnv,
} from "../../src/slack.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.UTC(2031, 0, 6, 9, 5);
const TOKEN = "xoxb-test-not-a-real-token";
const USERS = JSON.stringify({ alice: "U0AAAAAAA", bob: "U0BBBBBBB" });
const CHANNEL = "C0CCCCCCC";

let seq = 0;
const newDirector = () => env.DIRECTOR.getByName(`slack-${Date.now()}-${++seq}`);
type Stub = ReturnType<typeof newDirector>;
type Patchable = {
  now: () => number;
  env: Env;
  dispatch: (actions: Action[]) => Promise<void>;
  notify: (notices: DmNotice[]) => Promise<void>;
};

const liveEnv = { ...env, DIRECTOR_MODE: "live" } as unknown as Env;
const slackEnv = (extra: Partial<SlackEnv> = {}): SlackEnv =>
  ({
    ...env,
    DIRECTOR_MODE: "live",
    SLACK_BOT_TOKEN: TOKEN,
    SLACK_USERS: USERS,
    SLACK_DIGEST_CHANNEL: CHANNEL,
    ...extra,
  }) as SlackEnv;

/** 指揮を live にし、送る口を差し替える（「すること」と知らせを箱に入れる。notify は失敗させられる） */
async function liveDirector(t = T0) {
  const stub = newDirector();
  const box = {
    actions: [] as Action[],
    notices: [] as DmNotice[],
    failNotify: false,
  };
  await runInDurableObject(stub, (instance: Director) => {
    const p = instance as unknown as Patchable;
    p.env = liveEnv;
    p.now = () => t;
    p.dispatch = async (actions) => {
      box.actions.push(...actions);
    };
    p.notify = async (notices) => {
      if (box.failNotify) throw new Error("知らせのキューに渡せない（試験）");
      box.notices.push(...notices);
    };
  });
  return { stub, box };
}

const setClock = (stub: Stub, t: number) =>
  runInDurableObject(stub, (instance: Director) => {
    (instance as unknown as Patchable).now = () => t;
  });

let delivery = 0;
const send = (stub: Stub, issue: number, event: Parameters<Stub["receive"]>[0]["event"]) =>
  stub.receive({ deliveryId: `d-${++delivery}`, issue, event });

/** 待ちを経て AI の番にし、PR を出して外の番にし、チェックが止まって（係が）人の番にする（理由は「助けが要る」） */
async function toHelpWait(stub: Stub, issue: number, t: number) {
  await setClock(stub, t);
  await send(stub, issue, { type: "ready", at: t });
  await send(stub, issue, { type: "pr-opened", at: t + 1 });
  await setClock(stub, t + MIN);
  await send(stub, issue, { type: "check-halted", at: t + MIN });
}

/** 受け手が聞く指揮の代わり（その入りはいつも今の人の番。受け手だけを確かめるとき） */
const alwaysCurrent = { isHumanEntry: async () => true };

/** 偽の Slack と偽の GitHub。Slack への POST と GitHub の読みを数え、決めた答えを返す */
class FakeSlack {
  posts: { channel: string; text: string; auth: string | null }[] = [];
  githubReads = 0;
  /** 次の Slack の答え（空になったら ok: true） */
  answers: (() => Response)[] = [];
  issues = new Map<number, unknown>();

  fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === SLACK_POST_URL) {
      const body = JSON.parse(String(init?.body)) as { channel: string; text: string };
      const auth = new Headers(init?.headers).get("authorization");
      const answer = this.answers.shift();
      if (answer) return answer();
      this.posts.push({ channel: body.channel, text: body.text, auth });
      return Response.json({ ok: true });
    }
    const m = /\/repos\/test-owner\/test-repo\/issues\/(\d+)$/.exec(url);
    if (m) {
      this.githubReads++;
      const issue = this.issues.get(Number(m[1]));
      return issue ? Response.json(issue) : new Response("{}", { status: 404 });
    }
    throw new Error(`外へ出ようとしました: ${url}`);
  };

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

let messageSeq = 0;
/** 知らせのキューの受け手に 1 つの batch を渡し、受け取り・受け直しの結果を返す */
async function deliver(
  fake: FakeSlack,
  bodies: SlackNotice[],
  workerEnv: SlackEnv,
  attempts = 1,
  director: NoticeDirector = alwaysCurrent,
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
  await handleSlackBatch(batch, workerEnv, { fetch: fake.fetch, now: () => T0, director });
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

describe("人の番に入ったときの DM", () => {
  it("人の番に入ると、DM の知らせが 1 つ送られ、宛先に 1 通届く（本文は入れない）", async () => {
    const { stub, box } = await liveDirector();
    await toHelpWait(stub, 101, T0);
    expect(box.notices).toEqual([
      { kind: "dm", id: expect.any(String), issue: 101, reason: "help", pr: null },
    ]);
    // 番の移りとラベルの写しは、知らせと別に進む
    expect((await stub.snapshot()).find((s) => s.issue === 101)?.turn).toBe("human");
    expect(box.actions.some((a) => a.type === "label" && a.add.includes("needs:help"))).toBe(true);

    const fake = new FakeSlack();
    fake.issue(101, { assignees: ["Alice"] });
    const result = await deliver(fake, box.notices, slackEnv(), 1, stub);
    expect(result.explicitAcks).toHaveLength(1);
    expect(fake.posts).toHaveLength(1);
    expect(fake.posts[0].channel).toBe("U0AAAAAAA");
    expect(fake.posts[0].auth).toBe(`Bearer ${TOKEN}`);
    expect(fake.posts[0].text).toContain("#101 題 101");
    expect(fake.posts[0].text).toContain("助けが要る");
    expect(fake.posts[0].text).toContain("https://github.com/test-owner/test-repo/issues/101");
    expect(fake.posts[0].text).not.toContain("本文");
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
    const { stub, box } = await liveDirector();
    await setClock(stub, T0);
    await send(stub, 102, { type: "ready", at: T0 });
    await send(stub, 102, { type: "pr-opened", at: T0 + 1 });
    const halted = {
      deliveryId: "same-102",
      issue: 102,
      event: { type: "check-halted" as const, at: T0 + MIN },
    };
    await stub.receive(halted);
    await stub.receive(halted);
    expect(box.notices).toHaveLength(1);

    const fake = new FakeSlack();
    fake.issue(102, { author: "bob" });
    await deliver(fake, [box.notices[0], box.notices[0]], slackEnv(), 1, stub);
    await deliver(fake, box.notices, slackEnv(), 2, stub);
    expect(fake.posts.map((p) => p.channel)).toEqual(["U0BBBBBBB"]);
  });

  it("人の番から出て、また入ると 2 通め", async () => {
    const { stub, box } = await liveDirector();
    const fake = new FakeSlack();
    fake.issue(103, { assignees: ["alice"] });
    await toHelpWait(stub, 103, T0);
    await deliver(fake, box.notices, slackEnv(), 1, stub);
    await setClock(stub, T0 + 2 * MIN);
    await send(stub, 103, { type: "resume", auto: true, ready: true, at: T0 + 2 * MIN });
    expect((await stub.snapshot()).find((s) => s.issue === 103)?.turn).not.toBe("human");
    // 直しの回の間に PR が閉じた: 係がまた人の番にする
    await setClock(stub, T0 + 3 * MIN);
    await send(stub, 103, { type: "pr-closed", at: T0 + 3 * MIN });
    expect(box.notices).toHaveLength(2);
    expect(box.notices[0].id).not.toBe(box.notices[1].id);
    expect(box.notices[1].reason).toBe("pr-closed");
    await deliver(fake, [box.notices[1]], slackEnv(), 1, stub);
    expect(fake.posts).toHaveLength(2);
  });

  it("人の番から出た後に届いた古い知らせは送らず、left として残す", async () => {
    const { stub, box } = await liveDirector();
    await toHelpWait(stub, 114, T0);
    await setClock(stub, T0 + 2 * MIN);
    await send(stub, 114, { type: "resume", auto: true, ready: true, at: T0 + 2 * MIN });
    const fake = new FakeSlack();
    fake.issue(114, { assignees: ["alice"] });
    const result = await deliver(fake, box.notices, slackEnv(), 1, stub);
    expect(result.explicitAcks).toHaveLength(1);
    expect(fake.posts).toEqual([]);
    expect(fake.githubReads).toBe(0);
    expect(await rows("id = ?", box.notices[0].id)).toEqual([
      expect.objectContaining({ result: "skipped", detail: "left" }),
    ]);
  });

  it("人が needs:answer を付けて人の番にしたときは知らせない", async () => {
    const { stub, box } = await liveDirector();
    await setClock(stub, T0);
    await send(stub, 115, { type: "ready", at: T0 });
    await send(stub, 115, { type: "blocked", at: T0 + MIN });
    expect((await stub.snapshot()).find((s) => s.issue === 115)?.turn).toBe("human");
    expect(box.notices).toEqual([]);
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

  it("指揮・D1 に届かないまま受け直しの上限になったら、受け取って終える（キューに積み続けない）", async () => {
    const fake = new FakeSlack();
    const notice: DmNotice = { kind: "dm", id: "n-117", issue: 117, reason: "help", pr: null };
    const broken = {
      isHumanEntry: async () => {
        throw new Error("指揮に届かない（試験）");
      },
    };
    const early = await deliver(fake, [notice], slackEnv(), 1, broken);
    expect(early.retryMessages).toHaveLength(1);
    const last = await deliver(fake, [notice], slackEnv(), SLACK_MAX_ATTEMPTS, broken);
    expect(last.explicitAcks).toHaveLength(1);
    expect(fake.posts).toEqual([]);
  });

  it("人が自分で人の番に移したとき（needs:help を付けた）は知らせない", async () => {
    const { stub, box } = await liveDirector();
    await setClock(stub, T0);
    await send(stub, 104, { type: "ready", at: T0 });
    // 関門の空きが無いと待ちのまま。どちらでも hold で人の番になる
    await send(stub, 104, { type: "hold", at: T0 + MIN });
    expect((await stub.snapshot()).find((s) => s.issue === 104)?.turn).toBe("human");
    expect(box.notices).toEqual([]);
    expect(await stub.humanEntries()).toEqual([]);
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
    expect(fake.posts.map((p) => p.channel).sort()).toEqual(["U0AAAAAAA", "U0BBBBBBB"]);
    expect(fake.posts[0].text).toContain("https://github.com/test-owner/test-repo/pull/12");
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

  it("影の指揮は知らせを送らず、送るはずだった中身を D1 に残す", async () => {
    const stub = newDirector();
    let notified = 0;
    await runInDurableObject(stub, (instance: Director) => {
      const p = instance as unknown as Patchable;
      p.notify = async () => {
        notified++;
      };
    });
    await toHelpWait(stub, 110, T0);
    expect(notified).toBe(0);
    expect(await rows("issue = ? AND kind = 'dm'", 110)).toEqual([
      expect.objectContaining({ reason: "help", result: "skipped", detail: "not-live" }),
    ]);
  });

  it("知らせのキューに渡せなくても、番の移り・起動・ラベルの写しは進み、知らせは後で渡し直す", async () => {
    const { stub, box } = await liveDirector();
    box.failNotify = true;
    await toHelpWait(stub, 111, T0);
    expect((await stub.snapshot()).find((s) => s.issue === 111)?.turn).toBe("human");
    expect(box.actions.some((a) => a.type === "fire")).toBe(true);
    expect(box.actions.some((a) => a.type === "label" && a.add.includes("needs:help"))).toBe(true);
    expect(box.notices).toEqual([]);
    // ほかの Issue は、知らせが渡せない間も起動する
    await setClock(stub, T0 + 2 * MIN);
    await send(stub, 112, { type: "ready", at: T0 + 2 * MIN });
    const fires = box.actions.filter(
      (a): a is Extract<Action, { type: "fire" }> => a.type === "fire",
    );
    expect(fires.map((f) => f.issue)).toContain(112);
    // 渡せるようになったら、次の書き込みで渡す
    box.failNotify = false;
    await send(stub, 112, { type: "heartbeat", run: 1, at: T0 + 3 * MIN });
    expect(box.notices).toEqual([expect.objectContaining({ issue: 111, reason: "help" })]);
  });

  it("Slack が落ちていても、受け手は受け直すだけで、指揮には触れない", async () => {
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

describe("毎時のまとめ", () => {
  /** まとめをキューに渡す代わりに捕まえる env */
  const capture = () => {
    const sent: unknown[] = [];
    const queue = {
      send: async (body: unknown) => {
        sent.push(body);
      },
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
    const { stub } = await liveDirector();
    await toHelpWait(stub, 201, T0 + 2 * HOUR);
    await toHelpWait(stub, 202, T0);
    await toHelpWait(stub, 203, T0 + HOUR);
    const { sent, env: cronEnv } = capture();
    const metas = [meta(201, ["alice"]), meta(202, ["alice"]), meta(203, ["bob"])].map((m) => ({
      issue: m.number,
      title: m.title,
      people: m.assignees.map((a) => a.login),
      open: true,
    }));
    const scheduled = T0 + 3 * HOUR;
    const run = await runDigest(cronEnv, scheduled, metas, stub);
    expect(run).toEqual({ status: "queued", count: 3 });
    const notice = sent[0] as DigestNotice;
    expect(notice.id).toBe(digestId(Date.UTC(2031, 0, 6, 12)));
    expect(notice.groups.map((g) => [g.login, g.items.map((i) => i.issue)])).toEqual([
      ["alice", [202, 201]],
      ["bob", [203]],
    ]);

    // Cron が同じ時間帯にもう 1 回動いても、受け手は 2 通めを出さない
    await runDigest(cronEnv, scheduled + 10 * MIN, metas, stub);
    const fake = new FakeSlack();
    await deliver(fake, sent as SlackNotice[], slackEnv());
    expect(fake.posts).toHaveLength(1);
    expect(fake.posts[0].channel).toBe(CHANNEL);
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

  it("対応の要る Issue が 0 件なら出さない（人の番から出た Issue・閉じた Issue は入れない）", async () => {
    const { stub } = await liveDirector();
    await toHelpWait(stub, 211, T0);
    await setClock(stub, T0 + 2 * MIN);
    await send(stub, 211, { type: "resume", auto: true, ready: true, at: T0 + 2 * MIN });
    await toHelpWait(stub, 212, T0);
    const { sent, env: cronEnv } = capture();
    const run = await runDigest(
      cronEnv,
      T0 + HOUR,
      [
        { issue: 211, title: "t", people: ["alice"], open: true },
        { issue: 212, title: "t", people: ["alice"], open: false },
      ],
      stub,
    );
    expect(run).toEqual({ status: "empty", count: 0 });
    expect(sent).toEqual([]);
  });

  it("Issue の姿を読めなかった回は出さない", async () => {
    const { sent, env: cronEnv } = capture();
    const run = await runDigest(cronEnv, T0, null, {
      humanEntries: async () => [],
      approvalEntries: async () => [],
      queueStats: async () => ({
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
