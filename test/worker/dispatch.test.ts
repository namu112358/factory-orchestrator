/**
 * キューの受け手（起動の /fire・GitHub のラベルの写し）と、オーケストレーターの送る口。受け手には、試験の台（factory.ts）のオーケストレーター
 * （今の姿を読んで決める形）を渡し、キューの batch は自分で作って渡す（受け直しの秒数を確かめるため）。
 */
import {
  createExecutionContext,
  createMessageBatch,
  getQueueResult,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RETRY_MS, type Director } from "../../src/director/director.ts";
import {
  MAX_FIRE_FAILURES,
  type FireRequest,
  type LabelSync,
} from "../../src/dispatch/core/dispatch.ts";
import type { LabelDirector } from "../../src/dispatch/deps.ts";
import {
  FIRE_QUEUE_NAME,
  GITHUB_SYNC_QUEUE_NAME,
  sendActions,
} from "../../src/dispatch/dispatch.ts";
import { handleFireBatch } from "../../src/dispatch/fire.ts";
import { handleGithubSyncBatch } from "../../src/dispatch/github-sync.ts";
import { promiseOf } from "../../src/flow/core/promise.ts";
import { START_DEADLINE_MS } from "../../src/flow/core/rules.ts";
import type { Action } from "../../src/flow/core/types.ts";
import { Factory, PLAN_COALESCE_MS } from "./support/factory.ts";
import { FakeFire } from "./support/fake-fire.ts";
import { FakeGithub } from "./support/fake-github.ts";
import { MIN } from "./support/inputs.ts";
import { GO, label, labelWrites, start } from "./support/plan-flow.ts";
import { clearRecords, rows } from "./support/records.ts";
import { newKey, register, STORED_TOKEN, STORED_URL } from "./support/stored-port.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

type Stub = Factory["stub"];
type Patchable = { dispatch: (actions: Action[]) => Promise<void> };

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

/** 依頼は箱から取り出し、受け手には自分で渡す（台の pump では渡さない） */
async function started(f: Factory, issue: number): Promise<FireRequest> {
  await label(f, issue, GO);
  await f.advance(PLAN_COALESCE_MS);
  const request: FireRequest = { issue, run: 1, job: "implement" };
  expect(
    f.fireQueue.map((m) => m.body),
    "起動の依頼が出た",
  ).toEqual([request]);
  f.fireQueue.length = 0;
  return request;
}

let messageSeq = 0;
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
/** GitHub への書き方だけを確かめるとき */
const alwaysWrite: LabelDirector = {
  beginLabel: () => Promise.resolve({ go: true }),
  endLabel: async () => {},
  readyFailed: async () => {},
  heldByAi: () => Promise.resolve(false),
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

/** 本物のキューに入れると、手元の受け手が外へ出ようとするため */
function capturingEnv() {
  const sent: { queue: string; body: unknown }[] = [];
  const queue = (name: string) =>
    ({
      sendBatch: (messages: Iterable<MessageSendRequest>) =>
        promiseOf(() => {
          for (const m of messages) sent.push({ queue: name, body: m.body });
        }),
    }) as unknown as Queue;
  return { sent, env: { ...env, FIRE_QUEUE: queue("fire"), GITHUB_SYNC_QUEUE: queue("github") } };
}

/** /fire の本文の文（起動の札は、起動ごとに作る 43 文字） */
const fireBody = (issue: number, run: number) => ({
  issue,
  run,
  repository: env.GITHUB_REPOSITORY,
  claim_url: "https://worker.example/claim",
  claim_token: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u),
});

describe("台帳のリポジトリの起動", () => {
  it("台帳のリポジトリの起動の文には、その行のリポジトリと、頭の付いた /claim の送り先が入る", async () => {
    const repository = "Acme/app";
    const scoped = {
      ...liveEnv,
      GITHUB_REPOSITORY: repository,
      directorName: repository,
      ROUTINE_FIRE_PORTS_DEV_A: JSON.stringify([
        { url: "https://fire.invalid/acme", token: "test-acme-token", repository },
      ]),
    } as unknown as Env;
    const director = {
      beginFire: () =>
        Promise.resolve({
          go: true as const,
          attemptId: "a-1",
          port: "login:dev-a",
          claimToken: "t".repeat(43),
        }),
      fireResult: () => Promise.resolve({ delaySeconds: null }),
      dropFire: () => Promise.resolve(),
    } as unknown as Stub;
    const fake = new FakeFire("ok", { expectedToken: "test-acme-token" });
    await fireBatch(director, fake, [{ issue: 7, run: 2, job: "implement" }], 1, scoped);

    expect(fake.calls.map((c) => c.url)).toEqual(["https://fire.invalid/acme"]);
    const { text } = fake.calls[0].body as { text: string };
    expect(JSON.parse(text)).toEqual({
      issue: 7,
      run: 2,
      repository,
      claim_url: `https://worker.example/r/${repository}/claim`,
      claim_token: "t".repeat(43),
    });
  });
});

describe("D1 に登録した口の起動", () => {
  afterEach(async () => {
    await env.DB.exec("DELETE FROM fire_ports");
  });

  const director = (calls: unknown[]) =>
    ({
      beginFire: () =>
        Promise.resolve({
          go: true as const,
          attemptId: "a-1",
          port: "login:dev-a",
          claimToken: "t".repeat(43),
        }),
      fireResult: (...result: unknown[]) => {
        calls.push(result);
        return Promise.resolve({ delaySeconds: null });
      },
      dropFire: () => Promise.resolve(),
    }) as unknown as Stub;

  const worker = (privateJwk: string) =>
    ({ ...liveEnv, FIRE_PORTS_PRIVATE_KEY: privateJwk }) as unknown as Env;

  const place = {
    account: "test-owner",
    login: "dev-a",
    repository: "test-owner/test-repo",
    kind: "",
    slot: 0,
  } as const;

  it("受け手は、オーケストレーターが決めた口の URL とトークンを D1 から引いて /fire を呼ぶ", async () => {
    const key = await newKey();
    await register(key.publicJwk, place);
    const fake = new FakeFire("ok", { expectedToken: STORED_TOKEN });
    await fireBatch(
      director([]),
      fake,
      [{ issue: 7, run: 2, job: "implement" }],
      1,
      worker(key.privateJwk),
    );
    expect(fake.calls.map((c) => c.url)).toEqual([STORED_URL]);
    expect(fake.calls[0]?.authorization).toBe(`Bearer ${STORED_TOKEN}`);
  });

  it("D1 が答えないときは、口を使い切らずに受け直す（やり直せる失敗）", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const key = await newKey();
    await register(key.publicJwk, place);
    const down = {
      ...worker(key.privateJwk),
      DB: {
        prepare: () => {
          throw new Error("D1_ERROR: Network connection lost.");
        },
      },
    } as unknown as Env;
    const fake = new FakeFire();
    const results: unknown[] = [];
    await fireBatch(director(results), fake, [{ issue: 7, run: 2, job: "implement" }], 1, down);
    expect(fake.calls).toHaveLength(0);
    expect(JSON.stringify(results)).toContain('"retryable":true');
  });
});

describe("起動の受け手（/fire）", () => {
  it("429 の後は Retry-After だけ遅らせて受け直し、待つ間に期限切れにせず、遅れて 1 回起動する", async () => {
    const f = await Factory.create("live");
    const request = await started(f, 2001);
    const t = f.now;
    const fake = new FakeFire("rate-limited-once", { retryAfterSeconds: 1800 });

    const first = await fireBatch(f.stub, fake, [request]);
    expect(first.retryMessages, "消さずに、待ち時間だけ遅らせて受け直す").toEqual([
      { msgId: first.ids[0], delaySeconds: 1800 },
    ]);
    expect(first.explicitAcks).toEqual([]);
    // 期限（着手まで 15 分）が過ぎても、待っている間は出し直さない
    await f.advanceTo(t + START_DEADLINE_MS + MIN);
    expect(await f.planOf(2001)).toMatchObject({ phase: "implement-wait", run: 1, wait: null });
    expect(f.fireQueue, "出し直しの依頼を出さない").toEqual([]);

    // 待つ間に同じ依頼の 2 通めが届いても、/fire を呼ばずに、待ち終わりまで後へ回す
    const copy = await fireBatch(f.stub, fake, [request]);
    expect(copy.retryMessages).toEqual([{ msgId: copy.ids[0], delaySeconds: 1800 - 16 * 60 }]);
    expect(fake.calls, "待つ間は呼ばない").toHaveLength(1);

    await f.advanceTo(t + 1800_000);
    const second = await fireBatch(f.stub, fake, [request], 2);
    expect(second.explicitAcks, "2 回めで起動して受け取る").toEqual(second.ids);
    expect(fake.calls).toHaveLength(2);
    expect(fake.fired).toBe(1);
    expect(await fireRow(f.stub, 2001, 1)).toEqual([
      { status: "fired", failures: 0, session_id: "session_fake_1" },
    ]);
    expect(
      await rows(
        "SELECT fired_at IS NOT NULL AS fired, session_id, fire_failures FROM runs WHERE issue = ? AND run = ?",
        2001,
        1,
      ),
      "D1 の回（runs）にも起動を残す",
    ).toEqual([{ fired: 1, session_id: "session_fake_1", fire_failures: 0 }]);
    expect(
      await rows(
        `SELECT result, http_status, retry_after_seconds, session_id FROM routine_fire_attempts
         WHERE issue = ? ORDER BY called_at, rowid`,
        2001,
      ),
      "/fire を呼ぶたびに 1 行（やり直しも残す）",
    ).toEqual([
      { result: "rate-limited", http_status: 429, retry_after_seconds: 1800, session_id: null },
      {
        result: "fired",
        http_status: 200,
        retry_after_seconds: null,
        session_id: "session_fake_1",
      },
    ]);
  });

  it("/fire には、トークン・版・beta のヘッダと、Issue の番号・回・リポジトリ・/claim の送り先・起動の札だけの本文を渡す", async () => {
    const f = await Factory.create("live");
    const request = await started(f, 2002);
    const fake = new FakeFire("ok", { expectedToken: env.ROUTINE_FIRE_TOKEN });
    await fireBatch(f.stub, fake, [request]);

    expect(fake.calls).toHaveLength(1);
    const call = fake.calls[0];
    expect(call.url).toBe(env.ROUTINE_FIRE_URL);
    expect(call.authorization).toBe(`Bearer ${env.ROUTINE_FIRE_TOKEN}`);
    expect(call.version).toBe("2023-06-01");
    expect(call.beta).toBe("experimental-cc-routine-2026-04-01");
    const { text } = call.body as { text: string };
    expect(Object.keys(call.body as object)).toEqual(["text"]);
    expect(JSON.parse(text)).toEqual(fireBody(2002, 1));
  });

  it("答えの上限のヘッダーを、起動でも 429 でも D1 に残し、返らなければ NULL にする（口の URL・トークンは残さない。#186）", async () => {
    // 429 はその口を待たせる（同じオーケストレーターのほかの依頼も呼ばずに待つ）ので、Issue ごとにオーケストレーターを分ける
    const fireOnce = async (issue: number, fake: FakeFire) => {
      const f = await Factory.create("live");
      const request = await started(f, issue);
      await fireBatch(f.stub, fake, [request]);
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
    const mapped = attempts.results.map((r) => ({
      ...r,
      rate_limit_headers: r.rate_limit_headers === null ? null : JSON.parse(r.rate_limit_headers),
    }));
    const kept = {
      "anthropic-ratelimit-requests-limit": "50",
      "anthropic-ratelimit-requests-remaining": "7",
      "anthropic-ratelimit-requests-reset": new Date(reset).toISOString(),
    };
    expect(mapped).toEqual([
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
    const f = await Factory.create("live");
    const request = await started(f, 2015);
    await fireBatch(f.stub, new FakeFire("network-error"), [request]);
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
    const f = await Factory.create("live");
    const request = await started(f, 2003);
    const fake = new FakeFire("ok");

    const same = await fireBatch(f.stub, fake, [request, request]);
    expect(same.explicitAcks).toEqual(same.ids);
    const again = await fireBatch(f.stub, fake, [request]);
    expect(again.explicitAcks).toEqual(again.ids);
    expect(fake.calls, "同じ batch・別の batch").toHaveLength(1);

    const f2 = await Factory.create("live");
    const r2 = await started(f2, 2004);
    const fake2 = new FakeFire("ok");
    const results = await Promise.all([
      fireBatch(f2.stub, fake2, [r2]),
      fireBatch(f2.stub, fake2, [r2]),
    ]);
    expect(fake2.calls, "同時に受けても 1 回").toHaveLength(1);
    const retried = results.flatMap((r) => r.retryMessages);
    // 片方は起動中なので後で受け直す。受け直すと、もう起動しているので受け取って終える
    for (const _ of retried) {
      const late = await fireBatch(f2.stub, fake2, [r2], 2);
      expect(late.explicitAcks).toEqual(late.ids);
    }
    expect(fake2.calls).toHaveLength(1);
  });

  it("5xx が続くと間を空けて受け直し、決まった回数で起動をあきらめて人待ち（起動の失敗）にする", async () => {
    const f = await Factory.create("live");
    const request = await started(f, 2005);
    const fake = new FakeFire("server-error");

    const delays: number[] = [];
    for (let attempt = 1; attempt < MAX_FIRE_FAILURES; attempt++) {
      const r = await fireBatch(f.stub, fake, [request], attempt);
      const delay = r.retryMessages[0]?.delaySeconds ?? 0;
      delays.push(delay);
      // 遅らせた時間が過ぎてから受け直す（それより前は、待っている印で後へ回される）
      await f.advance(delay * 1000);
    }
    expect(delays, "30 秒から倍に延ばす").toEqual([30, 60, 120, 240]);
    expect(await f.planOf(2005), "まだ人待ちにしない").toMatchObject({ wait: null, run: 1 });

    const last = await fireBatch(f.stub, fake, [request], MAX_FIRE_FAILURES);
    expect(last.explicitAcks, "あきらめて受け取る").toEqual(last.ids);
    await f.settle();
    expect(await f.planOf(2005)).toMatchObject({ wait: "fire-failed", run: null });
    expect(f.github.labelsOf(2005), "state:needs-help を書いた").toContain("state:needs-help");
    expect(f.fireQueue, "出し直さない").toEqual([]);
    expect(
      await rows("SELECT end_kind, fire_failures FROM runs WHERE issue = ? AND run = ?", 2005, 1),
    ).toEqual([{ end_kind: "fire-failed", fire_failures: MAX_FIRE_FAILURES }]);
  });

  it("やり直しても無駄な応答（401 など）は、すぐあきらめて人待ち（起動の失敗）にする", async () => {
    const f = await Factory.create("live");
    const request = await started(f, 2006);
    const fake = new FakeFire("ok", { expectedToken: "another-token" });
    const r = await fireBatch(f.stub, fake, [request]);
    expect(r.explicitAcks).toEqual(r.ids);
    expect(fake.calls, "やり直さない").toHaveLength(1);
    await f.settle();
    expect(await f.planOf(2006)).toMatchObject({ wait: "fire-failed", run: null });
  });

  it("その回をもう待っていない依頼（古い回・取られた後）は、呼ばずに受け取る", async () => {
    const f = await Factory.create("live");
    await start(f, 2007);
    const fake = new FakeFire("ok");
    const r = await fireBatch(f.stub, fake, [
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
    const f = await Factory.create("live");
    const request = await started(f, 2201);
    const fake = new FakeFire("ok");
    const r = await fireBatch(f.stub, fake, [request], 3, env);
    expect(r.explicitAcks).toEqual(r.ids);
    expect(r.retryMessages).toEqual([]);
    expect(fake.calls, "影なので外へ出ない").toHaveLength(0);
    expect(
      await rows("SELECT result, http_status FROM routine_fire_attempts WHERE issue = ?", 2201),
    ).toEqual([{ result: "dropped-shadow", http_status: null }]);
    expect(await f.planOf(2201), "依頼の状態は変えない").toMatchObject({
      phase: "implement-wait",
      run: 1,
    });
    expect(await fireRow(f.stub, 2201, 1), "起動の行を作らない（起動したことにしない）").toEqual(
      [],
    );
  });

  it("ラベルの写しは GitHub に書かずに受け取る", async () => {
    const github = new FakeGithub({ 2202: ["next:implement"] });
    const r = await labelBatch(
      github,
      [{ issue: 2202, add: ["state:working"], remove: ["next:implement"], seq: 1 }],
      1,
      env,
    );
    expect(r.explicitAcks).toEqual(r.ids);
    expect(github.calls, "影なので外へ出ない").toHaveLength(0);
    expect(github.labelsOf(2202)).toEqual(["next:implement"]);
  });
});

describe("GitHub への写し", () => {
  it("付けてから外す（#66）。同じ写しを 2 回受けても結果は同じ", async () => {
    const github = new FakeGithub({ 3001: ["next:implement", "type:feature"] });
    const sync: LabelSync = {
      issue: 3001,
      add: ["state:working"],
      remove: ["next:implement"],
      seq: 1,
    };

    const first = await labelBatch(github, [sync]);
    expect(first.explicitAcks).toEqual(first.ids);
    expect(github.labelsOf(3001)).toEqual(["state:working", "type:feature"]);
    expect(
      github.calls.map((c) => c.method),
      "付けるのが先",
    ).toEqual(["POST", "DELETE"]);

    // 付けた後にもう付いていないラベルは、外しに行かない（POST の答えで絞る）
    github.calls.length = 0;
    const wide: LabelSync = { ...sync, remove: ["state:needs-help", "next:refine"], seq: 2 };
    await labelBatch(github, [wide]);
    expect(
      github.calls.map((c) => c.method),
      "付いていないものは DELETE しない",
    ).toEqual(["POST"]);

    const second = await labelBatch(github, [sync, sync]);
    expect(second.explicitAcks, "外すラベルが無い 404 も成功").toEqual(second.ids);
    expect(github.labelsOf(3001)).toEqual(["state:working", "type:feature"]);
  });

  it("5xx は間を空けて受け直し、やり直しても無駄な失敗は受け取って終える", async () => {
    const github = new FakeGithub();
    github.failNext = { count: 1, status: 502 };
    const sync: LabelSync = { issue: 3002, add: ["state:needs-help"], remove: [], seq: 1 };
    const r = await labelBatch(github, [sync], 2);
    expect(r.retryMessages).toEqual([{ msgId: r.ids[0], delaySeconds: 60 }]);

    github.failNext = { count: 1, status: 422 };
    const fatal = await labelBatch(github, [sync]);
    expect(fatal.explicitAcks).toEqual(fatal.ids);
    expect(github.labelsOf(3002)).toEqual([]);
  });

  it("上限は Retry-After の分だけ遅らせ、届かないときは既定の間で受け直す", async () => {
    const github = new FakeGithub();
    const sync: LabelSync = { issue: 3003, add: ["state:needs-help"], remove: [], seq: 1 };
    github.fetch = () =>
      Promise.resolve(new Response("x", { status: 429, headers: { "retry-after": "120" } }));
    const limited = await labelBatch(github, [sync]);
    expect(limited.retryMessages).toEqual([{ msgId: limited.ids[0], delaySeconds: 120 }]);

    github.fetch = () => Promise.reject(new TypeError("偽の通信の失敗"));
    const unreachable = await labelBatch(github, [sync]);
    expect(unreachable.retryMessages).toEqual([{ msgId: unreachable.ids[0], delaySeconds: 60 }]);
  });

  const labelResults = (issue: number) =>
    rows<{ result: string }>(
      "SELECT result FROM github_writes WHERE issue = ? ORDER BY at, rowid",
      issue,
    );

  it("オーケストレーターに聞けないときは、GitHub に書かず、既定の間で受け直す", async () => {
    const github = new FakeGithub();
    const sync: LabelSync = { issue: 3004, add: ["state:needs-help"], remove: [], seq: 1 };
    const r = await labelBatch(github, [sync], 1, liveEnv, {
      ...alwaysWrite,
      beginLabel: () => Promise.reject(new Error("偽のオーケストレーターの失敗")),
    });
    expect(r.retryMessages).toEqual([{ msgId: r.ids[0], delaySeconds: 60 }]);
    expect(r.explicitAcks).toEqual([]);
    expect(github.calls).toEqual([]);
    expect(await labelResults(3004)).toEqual([]);
  });

  it("同じ Issue の別の写しを書いている間（busy）は、GitHub に書かず、言われた秒数で受け直し、結果に残さない", async () => {
    const github = new FakeGithub();
    const sync: LabelSync = { issue: 3005, add: ["state:needs-help"], remove: [], seq: 1 };
    const r = await labelBatch(github, [sync], 1, liveEnv, {
      ...alwaysWrite,
      beginLabel: () => Promise.resolve({ go: false, reason: "busy", retryAfterSeconds: 17 }),
    });
    expect(r.retryMessages).toEqual([{ msgId: r.ids[0], delaySeconds: 17 }]);
    expect(r.explicitAcks).toEqual([]);
    expect(github.calls).toEqual([]);
    expect(await labelResults(3005)).toEqual([]);
  });

  it("書き終えたことを知らせられなくても、写しは受け取り、書けたことを残す", async () => {
    const github = new FakeGithub();
    const sync: LabelSync = { issue: 3006, add: ["state:needs-help"], remove: [], seq: 1 };
    const r = await labelBatch(github, [sync], 1, liveEnv, {
      ...alwaysWrite,
      endLabel: () => Promise.reject(new Error("偽のオーケストレーターの失敗")),
    });
    expect(r.explicitAcks).toEqual(r.ids);
    expect(r.retryMessages).toEqual([]);
    expect(github.labelsOf(3006)).toEqual(["state:needs-help"]);
    expect(await labelResults(3006)).toEqual([{ result: "written" }]);
  });
});

describe("送る口と、影から切り替えるときの穴", () => {
  it("起動の依頼は起動のキューへ、ラベルは写しのキューへ送る（写しの番号が無いものは送らない）", async () => {
    const { sent, env: fakeEnv } = capturingEnv();
    await sendActions(fakeEnv, [
      { type: "fire", issue: 7, run: 2, job: "implement" },
      { type: "label", issue: 7, add: ["state:working"], remove: ["next:implement"], seq: 3 },
      { type: "label", issue: 7, add: ["state:needs-help"], remove: [] },
    ]);
    expect(sent).toEqual([
      { queue: "fire", body: { issue: 7, run: 2, job: "implement" } },
      {
        queue: "github",
        body: { issue: 7, add: ["state:working"], remove: ["next:implement"], seq: 3 },
      },
    ]);
  });

  it("影で判定したものは、live に替えた後に書き直しても送らない。live で判定したものは送る", async () => {
    const f = await Factory.create("shadow");
    // 影のまま判定（D1 に書けず、記録がオーケストレーターに溜まる）
    f.directorDbDown = true;
    await label(f, 2101, GO);
    await f.advance(PLAN_COALESCE_MS);
    expect(await f.planOf(2101)).toMatchObject({ phase: "implement-wait", run: 1 });
    expect(await rows("SELECT * FROM director_actions WHERE issue = 2101")).toEqual([]);

    // live に替え、D1 が直った後のアラームで書き直す
    f.mode = "live";
    f.directorDbDown = false;
    expect(await f.advance(RETRY_MS), "書き直しのアラームが鳴った").toBeGreaterThan(0);
    // D1 が戻った後の読み直しは live の見直しなので、そこで決めたラベルの写しは送る。影で判定した起動は送らない
    expect(f.fireQueue, "影で判定したもの（起動）は送らない").toEqual([]);
    expect(
      await rows("SELECT type, shadow FROM director_actions WHERE issue = 2101 AND type = 'fire'"),
    ).toEqual([{ type: "fire", shadow: 1 }]);
    const sentBefore = f.dispatchSizes.length;

    // live で判定したものは送る
    await label(f, 2102, GO);
    await f.advance(PLAN_COALESCE_MS);
    expect(f.dispatchSizes.slice(sentBefore)).toEqual([1]);
    expect(f.fireQueue.map((m) => m.body)).toEqual([{ issue: 2102, run: 1, job: "implement" }]);
    expect(await rows("SELECT type, shadow FROM director_actions WHERE issue = 2102")).toEqual([
      { type: "fire", shadow: 0 },
    ]);
  });

  it("live で送る口に渡した後に例外が出て同じものをもう一度送っても、受け手で重複を捨てる（/fire は 1 回・ラベルは同じ）", async () => {
    const f = await Factory.create("live");
    let failures = 1;
    // 送る口がキューに渡した後で例外を投げる（渡せたかが分からないので、オーケストレーターは次に送り直す）
    await runInDurableObject(f.stub, (instance: Director) => {
      const target = instance as unknown as Patchable;
      const passOn = target.dispatch;
      target.dispatch = async (a) => {
        await passOn(a);
        if (failures-- > 0) throw new Error("渡した後に送る口が落ちた（テストで起こす）");
      };
    });
    await label(f, 2103, GO);
    await f.advance(PLAN_COALESCE_MS);
    await f.advance(RETRY_MS);
    expect(
      f.fireQueue.map((m) => m.body),
      "同じ依頼が 2 回送られる",
    ).toEqual([
      { issue: 2103, run: 1, job: "implement" },
      { issue: 2103, run: 1, job: "implement" },
    ]);
    await f.pump();
    expect(f.fire.calls, "/fire は 1 回").toHaveLength(1);

    // 回を取ったときのラベルの写しも、2 回送られて 2 回受けても結果は同じ
    failures = 1;
    expect(await f.claim(2103, 1, "session-2103")).toMatchObject({ claimed: true });
    await f.advance(PLAN_COALESCE_MS);
    await f.advance(RETRY_MS);
    const labels = f.syncQueue.map((m) => m.body).filter((b) => b.issue === 2103);
    expect(labels, "同じ写しが 2 回送られる").toHaveLength(2);
    expect(labels[1]).toEqual(labels[0]);
    await f.pump();
    expect(f.github.labelsOf(2103), "state:working を 1 つ足しただけ").toEqual([
      "next:implement",
      "state:working",
    ]);
    expect(
      labelWrites(f, 2103).filter((w) => w.method === "POST"),
      "2 通めは、もう書いた写しなので書かない",
    ).toHaveLength(1);
  });
});
