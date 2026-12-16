import {
  createExecutionContext,
  createMessageBatch,
  getQueueResult,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { MAX_FIRE_FAILURES, type FireRequest, type LabelSync } from "../../src/core/dispatch.ts";
import { START_DEADLINE_MS } from "../../src/core/rules.ts";
import type { Action } from "../../src/core/types.ts";
import {
  FIRE_QUEUE_NAME,
  GITHUB_SYNC_QUEUE_NAME,
  handleFireBatch,
  handleGithubSyncBatch,
  sendActions,
  type LabelDirector,
} from "../../src/dispatch.ts";
import { RETRY_MS, type Director } from "../../src/director.ts";
import { FakeFire } from "./support/fake-fire.ts";
import { FakeGithub } from "./support/fake-github.ts";

const MIN = 60_000;
let seq = 0;
const newDirector = () => env.DIRECTOR.getByName(`dispatch-${Date.now()}-${++seq}`);
type Stub = ReturnType<typeof newDirector>;

type Patchable = {
  now: () => number;
  dispatch: (actions: Action[]) => Promise<void>;
  env: Env;
};
const patch = (stub: Stub, change: (instance: Patchable) => void) =>
  runInDurableObject(stub, (instance: Director) => change(instance as unknown as Patchable));
const setClock = (stub: Stub, t: number) =>
  patch(stub, (instance) => {
    instance.now = () => t;
  });
const stateOf = async (stub: Stub, issue: number) =>
  (await stub.snapshot()).find((s) => s.issue === issue);
const fireRow = (stub: Stub, issue: number, run: number) =>
  runInDurableObject(stub, (_instance, state) =>
    state.storage.sql
      .exec(
        "SELECT status, failures, session_id FROM fires WHERE issue = ? AND run = ?",
        issue,
        run,
      )
      .toArray(),
  );

/** 待ちの番を経て、関門で AI の番（回 1）にする */
async function started(stub: Stub, issue: number, t: number) {
  await setClock(stub, t);
  await stub.receive({ deliveryId: `ready-${issue}-${t}`, issue, event: { type: "ready", at: t } });
}

let messageSeq = 0;
/** キューの受け手に、1 つの batch を渡し、受け取り・受け直しの結果を返す */
async function deliver<T>(
  queue: string,
  bodies: T[],
  handle: (batch: MessageBatch<unknown>) => Promise<void>,
  attempts = 1,
) {
  const messages = bodies.map((body) => ({
    id: `m-${++messageSeq}`,
    timestamp: new Date(),
    body,
    attempts,
  }));
  const batch = createMessageBatch(queue, messages);
  // getQueueResult は遅らせる秒数を返さないので、retry に渡した値をここで控える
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
  await handle(batch);
  const result = await getQueueResult(batch, ctx);
  const retryMessages = result.retryMessages.map((m) => ({
    msgId: m.msgId,
    delaySeconds: delays.get(m.msgId),
  }));
  return { ids: messages.map((m) => m.id), ...result, retryMessages };
}
/** 受け手は、live のときだけ外へ出る（既定の env は影） */
const liveEnv = { ...env, DIRECTOR_MODE: "live" } as unknown as Env;
const fireBatch = (
  stub: Stub,
  fake: FakeFire,
  bodies: FireRequest[],
  attempts = 1,
  workerEnv: Env = liveEnv,
) =>
  deliver(
    FIRE_QUEUE_NAME,
    bodies,
    (b) => handleFireBatch(b, workerEnv, { fetch: fake.fetch, director: stub }),
    attempts,
  );
/** 写しの受け手が聞く指揮。いつも「書いてよい」と答える（GitHub への書き方だけを確かめるとき） */
const alwaysWrite: LabelDirector = {
  beginLabel: async () => ({ go: true }),
  endLabel: async () => {},
  readyFailed: async () => {},
};
const labelBatch = (
  fake: FakeGithub,
  bodies: LabelSync[],
  attempts = 1,
  workerEnv: Env = liveEnv,
  director: LabelDirector = alwaysWrite,
) =>
  deliver(
    GITHUB_SYNC_QUEUE_NAME,
    bodies,
    (b) => handleGithubSyncBatch(b, workerEnv, { fetch: fake.fetch, director }),
    attempts,
  );

/** キューに送ったものを捕まえる env（本物のキューに入れると、手元の受け手が外へ出ようとするため） */
function capturingEnv() {
  const sent: { queue: string; body: unknown }[] = [];
  const queue = (name: string) =>
    ({
      sendBatch: async (messages: Iterable<MessageSendRequest>) => {
        for (const m of messages) sent.push({ queue: name, body: m.body });
      },
    }) as unknown as Queue;
  return { sent, env: { ...env, FIRE_QUEUE: queue("fire"), GITHUB_SYNC_QUEUE: queue("github") } };
}

describe("起動の受け手（/fire）", () => {
  it("429 の後は Retry-After だけ遅らせて受け直し、待つ間に期限切れにせず、遅れて 1 回起動する", async () => {
    const stub = newDirector();
    const t = Date.now();
    await started(stub, 2001, t);
    const fake = new FakeFire("rate-limited-once", { retryAfterSeconds: 1800 });
    const request: FireRequest = { issue: 2001, run: 1, job: "implement" };

    const first = await fireBatch(stub, fake, [request]);
    expect(first.retryMessages, "消さずに、待ち時間だけ遅らせて受け直す").toEqual([
      { msgId: first.ids[0], delaySeconds: 1800 },
    ]);
    expect(first.explicitAcks).toEqual([]);
    expect((await stateOf(stub, 2001))?.deadline, "起動できる時刻から着手までの期限を数える").toBe(
      t + 1800_000 + START_DEADLINE_MS,
    );
    // 期限（着手まで 15 分）が過ぎても、待っている間は出し直さない
    await setClock(stub, t + START_DEADLINE_MS + MIN);
    await runDurableObjectAlarm(stub);
    expect(await stateOf(stub, 2001)).toMatchObject({ turn: "ai", run: 1, expired: 0 });

    // 待つ間に同じ依頼の 2 通めが届いても、/fire を呼ばずに、待ち終わりまで後へ回す
    const copy = await fireBatch(stub, fake, [request]);
    expect(copy.retryMessages).toEqual([{ msgId: copy.ids[0], delaySeconds: 1800 - 16 * 60 }]);
    expect(fake.calls, "待つ間は呼ばない").toHaveLength(1);

    await setClock(stub, t + 1800_000);
    const second = await fireBatch(stub, fake, [request], 2);
    expect(second.explicitAcks, "2 回めで起動して受け取る").toEqual(second.ids);
    expect(fake.calls).toHaveLength(2);
    expect(fake.fired).toBe(1);
    expect(await fireRow(stub, 2001, 1)).toEqual([
      { status: "fired", failures: 0, session_id: "session_fake_1" },
    ]);
    const row = await env.DB.prepare(
      "SELECT fired_at IS NOT NULL AS fired, session_id, fire_failures FROM runs WHERE issue = ? AND run = ?",
    )
      .bind(2001, 1)
      .first();
    expect(row, "D1 の回（runs）にも起動を残す").toEqual({
      fired: 1,
      session_id: "session_fake_1",
      fire_failures: 0,
    });
    const attempts = await env.DB.prepare(
      `SELECT result, http_status, retry_after_seconds, session_id FROM routine_fire_attempts
       WHERE issue = ? ORDER BY called_at, rowid`,
    )
      .bind(2001)
      .all();
    expect(attempts.results, "/fire を呼ぶたびに 1 行（やり直しも残す）").toEqual([
      { result: "rate-limited", http_status: 429, retry_after_seconds: 1800, session_id: null },
      {
        result: "fired",
        http_status: 200,
        retry_after_seconds: null,
        session_id: "session_fake_1",
      },
    ]);
  });

  it("/fire には、トークン・版・beta のヘッダと、Issue の番号・回・/claim の送り先だけの本文を渡す", async () => {
    const stub = newDirector();
    await started(stub, 2002, Date.now());
    const fake = new FakeFire("ok", { expectedToken: env.ROUTINE_FIRE_TOKEN });
    await fireBatch(stub, fake, [{ issue: 2002, run: 1, job: "implement" }]);

    expect(fake.calls).toHaveLength(1);
    const call = fake.calls[0];
    expect(call.url).toBe(env.ROUTINE_FIRE_URL);
    expect(call.authorization).toBe(`Bearer ${env.ROUTINE_FIRE_TOKEN}`);
    expect(call.version).toBe("2023-06-01");
    expect(call.beta).toBe("experimental-cc-routine-2026-04-01");
    const { text } = call.body as { text: string };
    expect(Object.keys(call.body as object)).toEqual(["text"]);
    expect(JSON.parse(text)).toEqual({
      issue: 2002,
      run: 1,
      claim_url: "https://worker.example/claim",
    });
  });

  it("答えの上限のヘッダーを、起動でも 429 でも D1 に残し、返らなければ NULL にする（口の URL・トークンは残さない。#186）", async () => {
    // 429 はその口を待たせる（同じ指揮のほかの依頼も呼ばずに待つ）ので、Issue ごとに指揮を分ける
    const fireOnce = async (issue: number, fake: FakeFire) => {
      const stub = newDirector();
      await started(stub, issue, Date.now());
      await fireBatch(stub, fake, [{ issue, run: 1, job: "implement" }]);
    };
    const reset = Date.UTC(2026, 11, 16, 8, 0, 0);
    const limitHeaders = {
      "anthropic-ratelimit-requests-limit": "50",
      "anthropic-ratelimit-requests-remaining": "7",
      "anthropic-ratelimit-requests-reset": new Date(reset).toISOString(),
      // 許可リストに無いヘッダーは残さない（口の URL・トークンが入っていても）
      location: env.ROUTINE_FIRE_URL,
      "set-cookie": `token=${env.ROUTINE_FIRE_TOKEN}`,
      "x-echo-authorization": `Bearer ${env.ROUTINE_FIRE_TOKEN}`,
    };
    await fireOnce(2011, new FakeFire("ok", { headers: limitHeaders }));
    await fireOnce(
      2012,
      new FakeFire("rate-limited", { headers: { ...limitHeaders, "x-ratelimit-reset": "1" } }),
    );
    await fireOnce(2013, new FakeFire("ok"));
    await fireOnce(2014, new FakeFire("rate-limited"));

    const attempts = await env.DB.prepare(
      `SELECT issue, result, rate_limit_headers, rate_limit_remaining, rate_limit_reset_at
       FROM routine_fire_attempts WHERE issue BETWEEN 2011 AND 2014 ORDER BY issue`,
    ).all<{
      issue: number;
      result: string;
      rate_limit_headers: string | null;
      rate_limit_remaining: number | null;
      rate_limit_reset_at: number | null;
    }>();
    const rows = attempts.results.map((r) => ({
      ...r,
      rate_limit_headers: r.rate_limit_headers === null ? null : JSON.parse(r.rate_limit_headers),
    }));
    const kept = {
      "anthropic-ratelimit-requests-limit": "50",
      "anthropic-ratelimit-requests-remaining": "7",
      "anthropic-ratelimit-requests-reset": new Date(reset).toISOString(),
    };
    expect(rows).toEqual([
      {
        issue: 2011,
        result: "fired",
        rate_limit_headers: kept,
        rate_limit_remaining: 7,
        rate_limit_reset_at: reset,
      },
      {
        issue: 2012,
        result: "rate-limited",
        rate_limit_headers: { ...kept, "x-ratelimit-reset": "1", "retry-after": "120" },
        rate_limit_remaining: 7,
        rate_limit_reset_at: reset,
      },
      {
        issue: 2013,
        result: "fired",
        rate_limit_headers: null,
        rate_limit_remaining: null,
        rate_limit_reset_at: null,
      },
      {
        // 429 の Retry-After は許可リストに合うので残る。残りと戻る時刻は返らないので NULL
        issue: 2014,
        result: "rate-limited",
        rate_limit_headers: { "retry-after": "120" },
        rate_limit_remaining: null,
        rate_limit_reset_at: null,
      },
    ]);
    for (const r of attempts.results) {
      expect(r.rate_limit_headers ?? "").not.toContain(env.ROUTINE_FIRE_TOKEN);
      expect(r.rate_limit_headers ?? "").not.toContain(env.ROUTINE_FIRE_URL);
    }
  });

  it("通信の失敗（応答を受けなかった）では、上限の列は NULL のまま", async () => {
    const stub = newDirector();
    await started(stub, 2015, Date.now());
    await fireBatch(stub, new FakeFire("network-error"), [
      { issue: 2015, run: 1, job: "implement" },
    ]);
    const row = await env.DB.prepare(
      `SELECT result, rate_limit_headers, rate_limit_remaining, rate_limit_reset_at
       FROM routine_fire_attempts WHERE issue = 2015`,
    ).first();
    expect(row).toEqual({
      result: "error",
      rate_limit_headers: null,
      rate_limit_remaining: null,
      rate_limit_reset_at: null,
    });
  });

  it("同じ依頼を 2 回受けても（同じ batch・別の batch・同時）、/fire を呼ぶのは 1 回", async () => {
    const stub = newDirector();
    await started(stub, 2003, Date.now());
    const fake = new FakeFire("ok");
    const request: FireRequest = { issue: 2003, run: 1, job: "implement" };

    const same = await fireBatch(stub, fake, [request, request]);
    expect(same.explicitAcks).toEqual(same.ids);
    const again = await fireBatch(stub, fake, [request]);
    expect(again.explicitAcks).toEqual(again.ids);
    expect(fake.calls, "同じ batch・別の batch").toHaveLength(1);

    const stub2 = newDirector();
    await started(stub2, 2004, Date.now());
    const fake2 = new FakeFire("ok");
    const r2: FireRequest = { issue: 2004, run: 1, job: "implement" };
    const results = await Promise.all([
      fireBatch(stub2, fake2, [r2]),
      fireBatch(stub2, fake2, [r2]),
    ]);
    expect(fake2.calls, "同時に受けても 1 回").toHaveLength(1);
    const retried = results.flatMap((r) => r.retryMessages);
    // 片方は起動中なので後で受け直す。受け直すと、もう起動しているので受け取って終える
    for (const _ of retried) {
      const late = await fireBatch(stub2, fake2, [r2], 2);
      expect(late.explicitAcks).toEqual(late.ids);
    }
    expect(fake2.calls).toHaveLength(1);
  });

  it("5xx が続くと間を空けて受け直し、決まった回数で起動をあきらめて人の番にする", async () => {
    const stub = newDirector();
    let now = Date.now();
    await started(stub, 2005, now);
    const fake = new FakeFire("server-error");
    const request: FireRequest = { issue: 2005, run: 1, job: "implement" };

    const delays: number[] = [];
    for (let attempt = 1; attempt < MAX_FIRE_FAILURES; attempt++) {
      const r = await fireBatch(stub, fake, [request], attempt);
      const delay = r.retryMessages[0]?.delaySeconds ?? 0;
      delays.push(delay);
      // 遅らせた時間が過ぎてから受け直す（それより前は、待っている印で後へ回される）
      now += delay * 1000;
      await setClock(stub, now);
    }
    expect(delays, "30 秒から倍に延ばす").toEqual([30, 60, 120, 240]);
    expect((await stateOf(stub, 2005))?.turn).toBe("ai");

    const last = await fireBatch(stub, fake, [request], MAX_FIRE_FAILURES);
    expect(last.explicitAcks, "あきらめて受け取る").toEqual(last.ids);
    expect(await stateOf(stub, 2005)).toMatchObject({ turn: "human", deadline: null });
    const recorded = await env.DB.prepare(
      "SELECT label_add, reason FROM director_actions WHERE issue = ? AND type = 'label'",
    )
      .bind(2005)
      .all();
    expect(recorded.results).toEqual([{ label_add: '["needs:help"]', reason: "fire-failed" }]);
    expect(
      await env.DB.prepare("SELECT end_kind, fire_failures FROM runs WHERE issue = ? AND run = ?")
        .bind(2005, 1)
        .first(),
    ).toEqual({ end_kind: "fire-failed", fire_failures: MAX_FIRE_FAILURES });
  });

  it("やり直しても無駄な応答（401 など）は、すぐあきらめて人の番にする", async () => {
    const stub = newDirector();
    await started(stub, 2006, Date.now());
    const fake = new FakeFire("ok", { expectedToken: "another-token" });
    const r = await fireBatch(stub, fake, [{ issue: 2006, run: 1, job: "implement" }]);
    expect(r.explicitAcks).toEqual(r.ids);
    expect((await stateOf(stub, 2006))?.turn).toBe("human");
  });

  it("その回をもう待っていない依頼（古い回・取られた後）は、呼ばずに受け取る", async () => {
    const stub = newDirector();
    const t = Date.now();
    await started(stub, 2007, t);
    await stub.receive({
      deliveryId: `claim-2007-${t}`,
      issue: 2007,
      event: { type: "claim", run: 1, at: t },
    });
    const fake = new FakeFire("ok");
    const r = await fireBatch(stub, fake, [
      { issue: 2007, run: 1, job: "implement" },
      { issue: 2007, run: 9, job: "implement" },
      { issue: 2007, run: 1, job: "rereview" },
    ]);
    expect(r.explicitAcks).toEqual(r.ids);
    expect(fake.calls).toHaveLength(0);
  });
});

describe("影へ戻した後に届いた依頼", () => {
  it("起動の依頼は /fire を呼ばずに受け取り、捨てたことを D1 に残す", async () => {
    const stub = newDirector();
    await started(stub, 2201, Date.now());
    const fake = new FakeFire("ok");
    const r = await fireBatch(stub, fake, [{ issue: 2201, run: 1, job: "implement" }], 3, env);
    expect(r.explicitAcks).toEqual(r.ids);
    expect(r.retryMessages).toEqual([]);
    expect(fake.calls, "影なので外へ出ない").toHaveLength(0);
    const rows = await env.DB.prepare(
      "SELECT result, http_status FROM routine_fire_attempts WHERE issue = ?",
    )
      .bind(2201)
      .all();
    expect(rows.results).toEqual([{ result: "dropped-shadow", http_status: null }]);
    expect(await stateOf(stub, 2201), "依頼の状態は変えない").toMatchObject({ turn: "ai", run: 1 });
  });

  it("ラベルの写しは GitHub に書かずに受け取る", async () => {
    const github = new FakeGithub({ 2202: ["status:ready"] });
    const r = await labelBatch(
      github,
      [{ issue: 2202, add: ["status:in-progress"], remove: ["status:ready"], seq: 1 }],
      1,
      env,
    );
    expect(r.explicitAcks).toEqual(r.ids);
    expect(github.calls, "影なので外へ出ない").toHaveLength(0);
    expect(github.labelsOf(2202)).toEqual(["status:ready"]);
  });
});

describe("GitHub への写し", () => {
  it("付けてから外す（#66）。同じ写しを 2 回受けても結果は同じ", async () => {
    const github = new FakeGithub({ 3001: ["status:ready", "type:feature"] });
    const sync: LabelSync = {
      issue: 3001,
      add: ["status:in-progress"],
      remove: ["status:ready"],
      seq: 1,
    };

    const first = await labelBatch(github, [sync]);
    expect(first.explicitAcks).toEqual(first.ids);
    expect(github.labelsOf(3001)).toEqual(["status:in-progress", "type:feature"]);
    expect(
      github.calls.map((c) => c.method),
      "付けるのが先",
    ).toEqual(["POST", "DELETE"]);

    // 付けた後にもう付いていないラベルは、外しに行かない（POST の答えで絞る）
    github.calls.length = 0;
    const wide: LabelSync = { ...sync, remove: ["status:ready", "needs:help", "refine"], seq: 2 };
    await labelBatch(github, [wide]);
    expect(
      github.calls.map((c) => c.method),
      "付いていないものは DELETE しない",
    ).toEqual(["POST"]);

    const second = await labelBatch(github, [sync, sync]);
    expect(second.explicitAcks, "外すラベルが無い 404 も成功").toEqual(second.ids);
    expect(github.labelsOf(3001)).toEqual(["status:in-progress", "type:feature"]);
  });

  it("5xx は間を空けて受け直し、やり直しても無駄な失敗は受け取って終える", async () => {
    const github = new FakeGithub();
    github.failNext = { count: 1, status: 502 };
    const sync: LabelSync = { issue: 3002, add: ["needs:help"], remove: [], seq: 1 };
    const r = await labelBatch(github, [sync], 2);
    expect(r.retryMessages).toEqual([{ msgId: r.ids[0], delaySeconds: 60 }]);

    github.failNext = { count: 1, status: 422 };
    const fatal = await labelBatch(github, [sync]);
    expect(fatal.explicitAcks).toEqual(fatal.ids);
    expect(github.labelsOf(3002)).toEqual([]);
  });
});

describe("送る口と、影から切り替えるときの穴", () => {
  it("起動の依頼は起動のキューへ、ラベルは写しのキューへ送る（写しの番号が無いものは送らない）", async () => {
    const { sent, env: fakeEnv } = capturingEnv();
    await sendActions(fakeEnv, [
      { type: "fire", issue: 7, run: 2, job: "implement" },
      { type: "label", issue: 7, add: ["status:in-progress"], remove: ["status:ready"], seq: 3 },
      { type: "label", issue: 7, add: ["needs:help"], remove: [] },
    ]);
    expect(sent).toEqual([
      { queue: "fire", body: { issue: 7, run: 2, job: "implement" } },
      {
        queue: "github",
        body: { issue: 7, add: ["status:in-progress"], remove: ["status:ready"], seq: 3 },
      },
    ]);
  });

  it("影で判定したものは、live に替えた後に書き直しても送らない", async () => {
    const stub = newDirector();
    const t = Date.now();
    const sent: Action[][] = [];
    let failing = true;
    await patch(stub, (instance) => {
      instance.now = () => t;
      const db = instance.env.DB;
      instance.env = {
        ...instance.env,
        DB: {
          prepare: (q: string) => db.prepare(q),
          batch: (s: D1PreparedStatement[]) =>
            failing ? Promise.reject(new Error("D1 に書けない（テストで起こす）")) : db.batch(s),
        },
      } as unknown as Env;
      instance.dispatch = async (a) => {
        sent.push(a);
      };
    });
    // 影のまま判定（D1 に書けず、記録が指揮に溜まる）
    await stub.receive({ deliveryId: `shadow-${t}`, issue: 2101, event: { type: "ready", at: t } });
    expect((await stateOf(stub, 2101))?.turn).toBe("ai");

    // live に替え、D1 が直った後のアラームで書き直す
    await patch(stub, (instance) => {
      instance.env = { ...instance.env, DIRECTOR_MODE: "live" } as unknown as Env;
      instance.now = () => t + RETRY_MS;
    });
    failing = false;
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(sent, "影で判定したものは送らない").toEqual([]);
    const rows = await env.DB.prepare("SELECT type, shadow FROM director_actions WHERE issue = ?")
      .bind(2101)
      .all();
    expect(rows.results).toEqual([{ type: "fire", shadow: 1 }]);

    // live で判定したものは送る
    await stub.receive({
      deliveryId: `live-${t}`,
      issue: 2101,
      event: { type: "claim", run: 1, at: t + RETRY_MS },
    });
    expect(sent).toEqual([
      [
        {
          type: "label",
          issue: 2101,
          add: ["status:in-progress"],
          remove: [
            "status:ready",
            "needs:answer",
            "needs:help",
            "refine",
            "refine:auto",
            "status:blocked-question",
            "status:needs-human",
          ],
          seq: 1,
        },
      ],
    ]);
  });

  it("live で送る口に渡した後に例外が出て同じものをもう一度送っても、受け手で重複を捨てる（/fire は 1 回・ラベルは同じ）", async () => {
    const stub = newDirector();
    const t = Date.now();
    const { sent, env: queueEnv } = capturingEnv();
    let failures = 1;
    await patch(stub, (instance) => {
      instance.now = () => t;
      instance.env = { ...instance.env, DIRECTOR_MODE: "live" } as unknown as Env;
      // 送る口がキューに渡した後で例外を投げる（渡せたかが分からないので、指揮は次に送り直す）
      instance.dispatch = async (a) => {
        await sendActions(queueEnv, a);
        if (failures-- > 0) throw new Error("渡した後に送る口が落ちた（テストで起こす）");
      };
    });
    await stub.receive({
      deliveryId: `live-ready-${t}`,
      issue: 2102,
      event: { type: "ready", at: t },
    });
    await setClock(stub, t + RETRY_MS);
    await runDurableObjectAlarm(stub);
    const fires = sent.filter((s) => s.queue === "fire").map((s) => s.body as FireRequest);
    expect(fires, "同じ依頼が 2 回送られる").toEqual([
      { issue: 2102, run: 1, job: "implement" },
      { issue: 2102, run: 1, job: "implement" },
    ]);
    const fake = new FakeFire("ok");
    await fireBatch(stub, fake, [fires[0]]);
    await fireBatch(stub, fake, [fires[1]]);
    expect(fake.calls, "/fire は 1 回").toHaveLength(1);

    // 回を取ったときのラベルの写しも、2 回送られて 2 回受けても結果は同じ
    failures = 1;
    await stub.receive({
      deliveryId: `live-claim-${t}`,
      issue: 2102,
      event: { type: "claim", run: 1, at: t + RETRY_MS },
    });
    await setClock(stub, t + 2 * RETRY_MS);
    await runDurableObjectAlarm(stub);
    const labels = sent.filter((s) => s.queue === "github").map((s) => s.body as LabelSync);
    expect(labels).toHaveLength(2);
    const github = new FakeGithub({ 2102: ["status:ready"] });
    for (const l of labels) await labelBatch(github, [l], 1, liveEnv, stub);
    expect(github.labelsOf(2102)).toEqual(["status:in-progress"]);
    expect(
      github.writes.filter((c) => c.method === "POST"),
      "2 通めは、もう書いた写しなので書かない",
    ).toHaveLength(1);
  });
});
