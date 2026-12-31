/**
 * 書けない状態から戻ったときの追いつき。D1 に書けない状態・書く量の絞りから戻った最初の回で、
 * 開いている Issue を全部見直しに積み（2 回め以降は積まない）、書けなくなった時刻以降に失敗した Webhook の配達を数えて
 * `GET /state` の `catchUp` に出す。印はオーケストレーターの作り直しをまたいで残り、1 回だけ使われる。配達の一覧を読めなくても見直しは進む。
 * リポジトリの受け口の Webhook が無ければ、受け口を指す GitHub App の Webhook の配達を、このリポジトリの分だけ数える。
 */
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RETRY_MS } from "../../src/director/director.ts";
import { forgetReadTokens } from "../../src/github/read-token.ts";
import { handleState } from "../../src/telemetry/state.ts";
import { testAppPem } from "./support/app-key.ts";
import { Factory } from "./support/factory.ts";
import { FAKE_INSTALLATION_TOKEN, FAKE_REPOSITORY } from "./support/fake-github.ts";
import { MIN } from "./support/inputs.ts";
import { GO } from "./support/plan-flow.ts";
import { clearRecords } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

/** session_signals の 1 行 */
const statement = (id: string) => ({
  sql: `INSERT INTO session_signals (kind, session_id, hook, at, received_at, repository)
        VALUES ('alive', ?, 'PostToolUse', 1, 1, 'test')`,
  params: [id],
});

/** 毎時の突き合わせと追いつきが読む */
const openListReads = (f: Factory) =>
  f.github.calls.filter((c) => c.method === "GET" && c.path === `/repos/${FAKE_REPOSITORY}/issues`)
    .length;

const deliveryReads = (f: Factory) =>
  f.github.calls.filter((c) => /\/hooks\/\d+\/deliveries$/u.test(c.path)).length;

/** アラームの書き込みで「書けない」にする。書けなくなった時刻を返す */
async function d1GoesDown(f: Factory): Promise<number> {
  f.directorDbDown = true;
  await f.stub.defer([statement(`down-${f.now}`)]);
  await f.advance(RETRY_MS);
  const d1 = await f.stub.d1Status();
  expect(d1.failing, "D1 に書けない").toBe(true);
  return d1.since as number;
}

/** D1 を戻し、次のアラームで書き戻させる */
async function d1ComesBack(f: Factory): Promise<void> {
  f.directorDbDown = false;
  await f.advance(RETRY_MS);
  expect((await f.stub.d1Status()).failing, "D1 に書ける").toBe(false);
}

/** 今日の書き込みの上限を、今日書いた行に下げる */
async function throttleOn(f: Factory): Promise<number> {
  await f.stub.receive({ deliveryId: `warm-${f.now}`, issue: 3279, event: null });
  const written = (await f.stub.sqlUsage()).rowsWritten;
  f.extraVars = { DIRECTOR_ROWS_WRITTEN_LIMIT: String(written) };
  await f.stub.d1Status();
  const throttle = (await f.stub.sqlUsage()).throttle;
  expect(throttle.active, "絞っている").toBe(true);
  f.extraVars = {};
  return throttle.since as number;
}

/** T0 は 2031-01-06 */
const NEXT_DAY = Date.UTC(2031, 0, 7, 0, 0, 1);

const stateOf = async (f: Factory) => {
  const env = f.workerEnv();
  const response = await handleState(
    new Request("https://worker.example/state", {
      headers: { authorization: `Bearer ${env.STATE_READ_KEY}` },
    }),
    env,
  );
  expect(response.status).toBe(200);
  return response.json<{ catchUp: Awaited<ReturnType<typeof f.stub.catchUpStatus>> }>();
};

/** 本物の ID・ホストではない */
const INGEST_HOOK = { id: 41, config: { url: "https://worker.example/github" } };

describe("D1 に書けない状態からの戻り（Issue #327）", () => {
  it("戻った最初の回で開いている Issue を全部見直しに積み、2 回め以降は積まない", async () => {
    const f = await Factory.create("live");
    f.github.labels.set(3271, new Set(GO));
    f.github.labels.set(3272, new Set(["question"]));

    await d1GoesDown(f);
    expect(openListReads(f), "書けない間は読み直さない").toBe(0);
    expect((await f.stub.catchUpStatus()).pending, "戻る前は印が無い").toBeNull();

    await d1ComesBack(f);
    expect(openListReads(f), "戻った最初の回で 1 回読む").toBe(1);
    const status = await f.stub.catchUpStatus();
    expect(status.pending, "印を下ろした").toBeNull();
    expect(status.last).toMatchObject({ cause: "d1", sweepStatus: "ok", swept: 1 });
    expect(await f.planOf(3271), "合図のラベルの Issue を見直した").toMatchObject({
      phase: "implement-wait",
    });

    // 2 回め以降のアラーム・合図では積まない
    await f.stub.receive({ deliveryId: "after-1", issue: 3273, event: null });
    await f.advance(30 * MIN);
    await f.stub.defer([statement("after-2")]);
    await f.advance(RETRY_MS);
    expect(openListReads(f), "2 回め以降は読み直さない").toBe(1);
  });

  it("ふだん（書ける・絞っていない）は、アラームと合図で読み直さない", async () => {
    const f = await Factory.create("live");
    f.github.labels.set(3274, new Set(GO));
    await f.stub.receive({ deliveryId: "normal-1", issue: 3274, event: null });
    await f.advance(10 * MIN);
    await f.stub.defer([statement("normal-2")]);
    await f.advance(RETRY_MS);
    expect(openListReads(f)).toBe(0);
    expect(await f.stub.catchUpStatus()).toEqual({ pending: null, last: null });
  });

  it("開いている Issue の一覧を読めなくても、台帳の Issue は積み、印は下ろす", async () => {
    const f = await Factory.create("live");
    f.github.labels.set(3275, new Set(GO));
    await f.stub.receive({ deliveryId: "ledger-1", issue: 3275, event: null });
    await f.advance(10 * MIN);
    await d1GoesDown(f);

    f.github.failNext = { count: 1, status: 500 };
    await d1ComesBack(f);
    const status = await f.stub.catchUpStatus();
    expect(status.pending).toBeNull();
    expect(status.last).toMatchObject({ cause: "d1", sweepStatus: "failed" });
    expect(status.last?.swept, "台帳の Issue は積む").toBeGreaterThan(0);
  });
});

describe("書く量の絞りからの戻り（Issue #327）", () => {
  it("日替わりで絞りが解けた最初の回で開いている Issue を全部見直しに積み、2 回め以降は積まない", async () => {
    const f = await Factory.create("live");
    f.github.labels.set(3276, new Set(GO));
    const since = await throttleOn(f);
    await f.advance(10 * MIN);
    expect(openListReads(f), "絞っている間は読み直さない").toBe(0);

    vi.setSystemTime(NEXT_DAY);
    await f.stub.defer([statement("next-day")]);
    expect((await f.stub.sqlUsage()).throttle.active, "絞りが解けた").toBe(false);
    expect((await f.stub.catchUpStatus()).pending, "印を立てた").toEqual({
      cause: "throttle",
      since,
      at: NEXT_DAY,
    });
    expect(await f.alarmAt(), "すぐのアラームで読み直す").toBeLessThanOrEqual(f.now);

    await f.advance(0);
    expect(openListReads(f), "戻った最初の回で 1 回読む").toBe(1);
    const status = await f.stub.catchUpStatus();
    expect(status.pending).toBeNull();
    expect(status.last).toMatchObject({ cause: "throttle", since, swept: 1 });

    await f.stub.receive({ deliveryId: "after-throttle", issue: 3276, event: null });
    await f.advance(30 * MIN);
    expect(openListReads(f), "2 回め以降は読み直さない").toBe(1);
  });

  it("印はオーケストレーターの作り直しをまたいで残り、作り直した後に 1 回だけ使われる", async () => {
    const f = await Factory.create("live");
    f.github.labels.set(3277, new Set(GO));
    await throttleOn(f);
    vi.setSystemTime(NEXT_DAY);
    await f.stub.defer([statement("before-restart")]);

    // 印を使う前に作り直す
    await f.restart();
    const rows = await runInDurableObject(f.stub, (_instance, state) =>
      state.storage.sql.exec("SELECT cause FROM catch_up").toArray(),
    );
    expect(rows, "印が残っている").toEqual([{ cause: "throttle" }]);
    expect(await f.alarmAt(), "作り直した後も、すぐのアラームが掛かる").toBeLessThanOrEqual(f.now);

    await f.advance(0);
    expect(openListReads(f), "作り直した後に 1 回だけ読む").toBe(1);
    expect((await f.stub.catchUpStatus()).pending).toBeNull();

    // もう一度作り直しても、印は使い終えている
    await f.restart();
    await f.stub.receive({ deliveryId: "after-restart", issue: 3277, event: null });
    await f.advance(30 * MIN);
    expect(openListReads(f)).toBe(1);
  });
});

describe("落とした Webhook を数える（Issue #327）", () => {
  it("書けなくなった時刻以降の 2xx でない配達を数え、/state に出す（前の配達・2xx は数えない）", async () => {
    const f = await Factory.create("live");
    f.github.labels.set(3278, new Set(GO));
    f.github.hooks.push({ id: 7, config: { url: "https://ci.example/hook" } }, INGEST_HOOK);
    const since = await d1GoesDown(f);

    // 新しい順に 120 件（2 ページ）。3 件に 1 件が失敗。書けなくなる前の失敗 2 件は数えない
    const after = Array.from({ length: 120 }, (_, i) => ({
      id: 1000 + i,
      delivered_at: new Date(since + (120 - i) * 1000).toISOString(),
      status_code: (120 - i) % 3 === 0 ? 502 : 200,
    }));
    const before = [1, 2].map((i) => ({
      id: i,
      delivered_at: new Date(since - i * 1000).toISOString(),
      status_code: 500,
    }));
    f.github.deliveries.set(INGEST_HOOK.id, [...after, ...before]);
    f.github.deliveries.set(7, [
      { id: 9, delivered_at: new Date(since + 1).toISOString(), status_code: 500 },
    ]);

    await d1ComesBack(f);
    expect(deliveryReads(f), "2 ページ読む").toBe(2);
    const body = await stateOf(f);
    expect(body.catchUp.pending).toBeNull();
    expect(body.catchUp.last).toMatchObject({
      cause: "d1",
      since,
      dropped: 40,
      complete: true,
      unreadable: null,
      sweepStatus: "ok",
      swept: 1,
    });
  });

  it.each([
    { count: 500, complete: true },
    { count: 501, complete: false },
  ])(
    "読むのは 5 ページまで。$count 件なら読み切れたかは complete: $complete",
    async ({ count, complete }) => {
      const f = await Factory.create("live");
      f.github.labels.set(3278, new Set(GO));
      f.github.hooks.push(INGEST_HOOK);
      const since = await d1GoesDown(f);
      f.github.deliveries.set(
        INGEST_HOOK.id,
        Array.from({ length: count }, (_, i) => ({
          id: 1000 + i,
          delivered_at: new Date(since + (count - i) * 1000).toISOString(),
          status_code: 502,
        })),
      );

      await d1ComesBack(f);
      expect(deliveryReads(f), "6 ページめは読まない").toBe(5);
      expect((await stateOf(f)).catchUp.last).toMatchObject({ dropped: 500, complete });
    },
  );

  it.each([
    {
      name: "権限が無い（403）",
      set: (f: Factory) => {
        f.github.hooks.push(INGEST_HOOK);
        f.github.hooksStatus = 403;
      },
      reason: "forbidden",
    },
    {
      name: "受け口の Webhook が見つからない",
      set: (f: Factory) => {
        f.github.hooks.push({ id: 7, config: { url: "https://ci.example/hook" } });
      },
      reason: "not-found",
    },
    {
      name: "受け口の Webhook が 2 つある",
      set: (f: Factory) => {
        f.github.hooks.push(INGEST_HOOK, {
          id: 42,
          config: { url: "https://other.example/github" },
        });
      },
      reason: "ambiguous",
    },
    {
      name: "配達の一覧の API が 500",
      set: (f: Factory) => {
        f.github.hooks.push(INGEST_HOOK);
        f.github.deliveriesStatus = 500;
      },
      reason: "api-error",
    },
  ])("配達の一覧を読めない（$name）ときも見直しは進み、/state に読めない理由が出る", async (c) => {
    const f = await Factory.create("live");
    f.github.labels.set(3278, new Set(GO));
    c.set(f);
    await d1GoesDown(f);
    await d1ComesBack(f);

    const body = await stateOf(f);
    expect(body.catchUp.pending, "印は下ろす").toBeNull();
    expect(body.catchUp.last).toMatchObject({
      dropped: null,
      complete: false,
      unreadable: c.reason,
      sweepStatus: "ok",
      swept: 1,
    });
    expect(await f.planOf(3278), "見直しは進む").toMatchObject({ phase: "implement-wait" });
  });

  it("読みのトークンが無ければ、一覧も配達も読まずに台帳と網の Issue を積み、読めない理由を出す", async () => {
    const f = await Factory.create("live");
    f.extraVars = { GITHUB_READ_TOKEN: "" };
    await d1GoesDown(f);
    await d1ComesBack(f);
    const status = await f.stub.catchUpStatus();
    expect(status.pending).toBeNull();
    expect(status.last).toMatchObject({
      sweepStatus: "skipped",
      dropped: null,
      unreadable: "no-token",
    });
    expect(openListReads(f) + deliveryReads(f)).toBe(0);
  });
});

describe("GitHub App の Webhook の配達を数える（Issue #835）", () => {
  beforeEach(() => {
    forgetReadTokens();
  });

  const OTHER_REPOSITORY_ID = 9999;

  /** App の値を置き、App の Webhook を受け口に向ける */
  async function appFactory(): Promise<Factory> {
    const f = await Factory.create("live");
    f.extraVars = { GITHUB_APP_ID: "12345", GITHUB_APP_PRIVATE_KEY: await testAppPem() };
    f.github.labels.set(3278, new Set(GO));
    f.github.appHookUrl = "https://worker.example/github";
    return f;
  }

  const appCalls = (f: Factory) =>
    f.github.authorizations.filter((c) => c.path.startsWith("/app/hook/"));

  const appDeliveryReads = (f: Factory) =>
    appCalls(f).filter((c) => c.path === "/app/hook/deliveries").length;

  const delivery = (id: number, at: number, status: number, repositoryId: number | null) => ({
    id,
    delivered_at: new Date(at).toISOString(),
    status_code: status,
    repository_id: repositoryId,
  });

  it("このリポジトリの、書けなくなった時刻以降の 2xx でない配達だけを数え、1 ページめがほかのリポジトリだけでも次のページを読む", async () => {
    const f = await appFactory();
    const own = f.github.repositoryId;
    const since = await d1GoesDown(f);
    f.github.appDeliveries.push(
      // 1 ページめ（100 件）は、ほかのリポジトリの失敗だけ
      ...Array.from({ length: 100 }, (_, i) =>
        delivery(5000 + i, since + (300 - i) * 1000, 502, OTHER_REPOSITORY_ID),
      ),
      delivery(1, since + 90_000, 500, own),
      delivery(2, since + 80_000, 200, own),
      delivery(3, since + 70_000, 0, own),
      delivery(4, since + 60_000, 500, null),
      delivery(5, since - 1000, 500, own),
      delivery(6, since - 2000, 500, own),
    );

    await d1ComesBack(f);
    expect(appDeliveryReads(f), "since に届くまで 2 ページ読む").toBe(2);
    expect(deliveryReads(f), "リポジトリの Webhook の配達は読まない").toBe(0);
    for (const call of appCalls(f)) {
      expect(call.authorization, call.path).toMatch(/^bearer [\w-]+\.[\w-]+\.[\w-]+$/iu);
      expect(call.authorization, "インストールのトークンでない").not.toContain(
        FAKE_INSTALLATION_TOKEN,
      );
    }
    expect((await stateOf(f)).catchUp.last).toMatchObject({
      since,
      dropped: 2,
      complete: true,
      unreadable: null,
      sweepStatus: "ok",
      swept: 1,
    });
  });

  it("5 ページで since に届かなければ complete: false", async () => {
    const f = await appFactory();
    const since = await d1GoesDown(f);
    f.github.appDeliveries.push(
      ...Array.from({ length: 501 }, (_, i) =>
        delivery(5000 + i, since + (600 - i) * 1000, 502, OTHER_REPOSITORY_ID),
      ),
    );

    await d1ComesBack(f);
    expect(appDeliveryReads(f), "6 ページめは読まない").toBe(5);
    expect((await stateOf(f)).catchUp.last).toMatchObject({
      dropped: 0,
      complete: false,
      unreadable: null,
    });
  });

  it("リポジトリの受け口の Webhook が 1 つあれば、App の口を呼ばずに、その配達を数える", async () => {
    const f = await appFactory();
    f.github.hooks.push(INGEST_HOOK);
    const since = await d1GoesDown(f);
    f.github.deliveries.set(INGEST_HOOK.id, [
      { id: 1, delivered_at: new Date(since + 1000).toISOString(), status_code: 502 },
    ]);
    f.github.appDeliveries.push(delivery(2, since + 1000, 502, f.github.repositoryId));

    await d1ComesBack(f);
    expect(appCalls(f)).toEqual([]);
    expect((await stateOf(f)).catchUp.last).toMatchObject({ dropped: 1, unreadable: null });
  });

  it("リポジトリの Webhook の一覧が 403 でも、App が受け口を指していれば数える", async () => {
    const f = await appFactory();
    f.github.hooksStatus = 403;
    const since = await d1GoesDown(f);
    f.github.appDeliveries.push(delivery(1, since + 1000, 502, f.github.repositoryId));

    await d1ComesBack(f);
    expect((await stateOf(f)).catchUp.last).toMatchObject({
      dropped: 1,
      complete: true,
      unreadable: null,
    });
  });

  it.each([
    { name: "一覧が 403", hooksStatus: 403, reason: "forbidden" },
    { name: "受け口の Webhook が無い", hooksStatus: null, reason: "not-found" },
  ])(
    "App の Webhook が受け口を指さない（$name）なら、配達を読まずに今までの理由を出す",
    async (c) => {
      const f = await appFactory();
      f.github.appHookUrl = "https://ci.example/hook";
      f.github.hooksStatus = c.hooksStatus;
      await d1GoesDown(f);
      await d1ComesBack(f);
      expect(appDeliveryReads(f)).toBe(0);
      expect((await stateOf(f)).catchUp.last).toMatchObject({
        dropped: null,
        unreadable: c.reason,
      });
    },
  );

  it.each([
    { name: "一覧が 403", hooksStatus: 403, reason: "forbidden" },
    { name: "受け口の Webhook が無い", hooksStatus: null, reason: "not-found" },
  ])(
    "App に Webhook が無い（設定が 404。$name）なら、配達を読まずにリポジトリの Webhook の理由を出す",
    async (c) => {
      const f = await appFactory();
      f.github.appHookUrl = null;
      f.github.hooksStatus = c.hooksStatus;
      await d1GoesDown(f);
      await d1ComesBack(f);
      expect(appCalls(f).map((call) => call.path)).toEqual(["/app/hook/config"]);
      expect((await stateOf(f)).catchUp.last).toMatchObject({
        dropped: null,
        unreadable: c.reason,
      });
    },
  );

  it("App の配達の一覧が 500 なら api-error を出し、見直しは進み、印は下りる", async () => {
    const f = await appFactory();
    f.github.appDeliveriesStatus = 500;
    await d1GoesDown(f);
    await d1ComesBack(f);

    const body = await stateOf(f);
    expect(body.catchUp.pending, "印は下ろす").toBeNull();
    expect(body.catchUp.last).toMatchObject({
      dropped: null,
      complete: false,
      unreadable: "api-error",
      sweepStatus: "ok",
      swept: 1,
    });
    expect(await f.planOf(3278), "見直しは進む").toMatchObject({ phase: "implement-wait" });
  });
});
