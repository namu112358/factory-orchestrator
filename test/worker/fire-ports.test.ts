/**
 * 人ごとの起動の口に控えを登録し、先頭の口で起動できないときに次の口で起動する（Issue #128）。
 * 受け口から指揮・起動の受け手・/claim まで端から端まで流す。外は偽の /fire（口ごとに分ける）と偽の GitHub だけ。
 * ログイン名・URL・トークンはすべて作り物。
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_FIRE_FAILURES } from "../../src/core/dispatch.ts";
import { portBookOf, portVarsOf } from "../../src/ports.ts";
import { clearRecords, count, Factory, rows } from "./support/factory.ts";
import { FakeFire } from "./support/fake-fire.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const URL_1 = "https://fire-1.invalid/v1/claude_code/routines/trig_1/fire";
const URL_2 = "https://fire-2.invalid/v1/claude_code/routines/trig_2/fire";
const URL_3 = "https://fire-3.invalid/v1/claude_code/routines/trig_3/fire";
const URL_X = "https://fire-x.invalid/v1/claude_code/routines/trig_x/fire";
/** 既定の口（vitest.config.ts の ROUTINE_FIRE_URL。テストだけの値） */
const URL_DEFAULT = "https://fire.invalid/v1/claude_code/routines/trig_test/fire";

/** dev-a の口の並び（人ごとの秘密の値 ROUTINE_FIRE_PORTS_DEV_A の形） */
const THREE = {
  ROUTINE_FIRE_PORTS_DEV_A: JSON.stringify([
    { url: URL_1, token: "test-token-1" },
    { url: URL_2, token: "test-token-2" },
    { url: URL_3, token: "test-token-3" },
  ]),
};

const iso = (t: number) => new Date(t).toISOString();

const labeled = (
  issue: number,
  label: string,
  at: number,
  sender: string,
  others: string[] = [],
) => ({
  event: "issues",
  payload: {
    action: "labeled",
    issue: {
      number: issue,
      updated_at: iso(at),
      labels: [label, ...others].map((name) => ({ name })),
      user: { login: sender },
    },
    label: { name: label },
    sender: { login: sender },
  },
});

/**
 * sender が implement:auto を付け、続けて status:ready を付ける（着手の合図がそろう）。偽の GitHub のラベルも変える
 * （指揮は今の姿を読んで決める。Webhook は見直しの合図と、回の持ち主の材料）
 */
async function start(f: Factory, issue: number, sender: string) {
  const at = f.now;
  f.github.addLabel(issue, "implement:auto");
  f.github.addLabel(issue, "status:ready");
  await f.webhook(labeled(issue, "implement:auto", at, sender));
  await f.webhook(labeled(issue, "status:ready", at + 1, sender, ["implement:auto"]));
}

/** 口ごとの偽の /fire を置く */
function ports(f: Factory, ...fires: [url: string, fire: FakeFire][]) {
  for (const [url, fire] of fires) f.fireByUrl.set(url, fire);
}

/** 起動の試みの記録（呼んだ口と結果。呼んだ順） */
const attempts = (issue: number) =>
  rows(
    `SELECT port, result, http_status FROM routine_fire_attempts
     WHERE issue = ${issue} AND result IS NOT NULL ORDER BY called_at, rowid`,
  );

describe("env から人ごとの口の値を読む", () => {
  it("ROUTINE_FIRE_PORTS_ で始まる値は env に並び、全部読める（秘密の値も同じ text の結び付き）", () => {
    // vitest.config.ts の ROUTINE_FIRE_PORTS_ENV_PROBE。手元の秘密の値（.dev.vars の secret_text）も、テストの台では
    // これと同じ text の結び付きとして渡る（docs/routines.md の「確かめたこと」）
    expect(Object.keys(env)).toContain("ROUTINE_FIRE_PORTS_ENV_PROBE");
    expect(portVarsOf(env).people).toContainEqual([
      "ENV_PROBE",
      JSON.stringify([{ url: "https://probe.invalid/fire", token: "test-probe-token" }]),
    ]);
    expect(portBookOf(env).people.get("env-probe")?.shared).toEqual([
      { index: 0, port: { url: "https://probe.invalid/fire", token: "test-probe-token" } },
    ]);
  });
});

describe("次の口に移る", () => {
  it("1 つめが 429 を返したら、待たずに 2 つめで起動する。D1 に何番めの口かを残す", async () => {
    const f = await Factory.create("live");
    f.extraVars = { ...THREE };
    const [p1, p2, p3] = [
      new FakeFire("rate-limited", { retryAfterSeconds: 600 }),
      new FakeFire(),
      new FakeFire(),
    ];
    ports(f, [URL_1, p1], [URL_2, p2], [URL_3, p3]);
    await start(f, 12801, "dev-a");
    await f.settle();
    expect([p1.calls.length, p2.calls.length, p3.calls.length]).toEqual([1, 1, 0]);
    expect(p2.calls[0]?.authorization).toBe("Bearer test-token-2");
    expect(await attempts(12801)).toEqual([
      { port: "login:dev-a", result: "rate-limited", http_status: 429 },
      { port: "login:dev-a#2", result: "fired", http_status: 200 },
    ]);
    expect(await f.planOf(12801)).toMatchObject({ turn: "ai", run: 1 });

    // 1 つめの 429 の覚えが切れるまで、同じ人の次の依頼も 1 つめを呼ばずに 2 つめで起動する
    await start(f, 12802, "dev-a");
    await f.settle();
    expect([p1.calls.length, p2.calls.length]).toEqual([1, 2]);
    expect(await attempts(12802)).toEqual([
      { port: "login:dev-a#2", result: "fired", http_status: 200 },
    ]);
  });

  it("やり直しても無駄な答え（404・401）は、その口を 1 回で使い切り、2 つめ・3 つめに移る", async () => {
    const f = await Factory.create("live");
    f.extraVars = { ...THREE };
    const p1 = new FakeFire("not-found");
    const p2 = new FakeFire("ok", { expectedToken: "some-other-token" });
    const p3 = new FakeFire();
    ports(f, [URL_1, p1], [URL_2, p2], [URL_3, p3]);
    await start(f, 12811, "dev-a");
    await f.settle();
    expect([p1.calls.length, p2.calls.length, p3.calls.length]).toEqual([1, 1, 1]);
    expect(await attempts(12811)).toEqual([
      { port: "login:dev-a", result: "fatal", http_status: 404 },
      { port: "login:dev-a#2", result: "fatal", http_status: 401 },
      { port: "login:dev-a#3", result: "fired", http_status: 200 },
    ]);
    expect(await f.planOf(12811)).toMatchObject({ turn: "ai", run: 1 });
  });

  it("5xx・通信の失敗は、同じ口で MAX_FIRE_FAILURES 回続いてから 2 つめに移る", async () => {
    const f = await Factory.create("live");
    f.extraVars = { ...THREE };
    const [p1, p2] = [new FakeFire("server-error"), new FakeFire()];
    ports(f, [URL_1, p1], [URL_2, p2]);
    await start(f, 12821, "dev-a");
    for (let i = 0; i < 20 && p2.calls.length === 0; i++) {
      await f.settle();
      await f.advance(5 * 60_000);
    }
    expect(p1.calls).toHaveLength(MAX_FIRE_FAILURES);
    expect(p2.calls).toHaveLength(1);
    const results = await attempts(12821);
    expect(results.slice(0, MAX_FIRE_FAILURES)).toEqual(
      Array(MAX_FIRE_FAILURES).fill({ port: "login:dev-a", result: "error", http_status: 503 }),
    );
    expect(results.slice(MAX_FIRE_FAILURES)).toEqual([
      { port: "login:dev-a#2", result: "fired", http_status: 200 },
    ]);
    expect(await f.planOf(12821)).toMatchObject({ turn: "ai", run: 1 });
  });

  it("5xx の後で実は 1 つめでも起動していて、セッションが 2 つできても、回を取れるのは 1 つだけ（取れなかったほうが降りる）", async () => {
    const f = await Factory.create("live");
    f.extraVars = { ...THREE };
    const [p1, p2] = [new FakeFire("started-server-error"), new FakeFire()];
    ports(f, [URL_1, p1], [URL_2, p2]);
    await start(f, 12831, "dev-a");
    for (let i = 0; i < 20 && p2.calls.length === 0; i++) {
      await f.settle();
      await f.advance(5 * 60_000);
    }
    // 1 つめのアカウントでも、2 つめのアカウントでも、同じ回のセッションが起動している
    expect(p1.fired).toBe(MAX_FIRE_FAILURES);
    expect(p2.fired).toBe(1);
    const late = await f.claim(12831, 1, "session-from-port-1");
    const second = await f.claim(12831, 1, "session-from-port-2");
    expect(late.claimed).toBe(true);
    expect(second.claimed).toBe(false);
    expect(
      await rows(
        "SELECT claimed, session_id FROM routine_claims WHERE issue = 12831 ORDER BY received_at, claimed DESC",
      ),
    ).toEqual([
      { claimed: 1, session_id: "session-from-port-1" },
      { claimed: 0, session_id: "session-from-port-2" },
    ]);
  });

  it("どの口も 429 なら、いちばん早く空く時刻まで待ち、空いた口で起動する（期限切れの出し直しにしない）", async () => {
    const f = await Factory.create("live");
    f.extraVars = { ...THREE };
    const p1 = new FakeFire("rate-limited", { retryAfterSeconds: 900 });
    const p2 = new FakeFire("rate-limited", { retryAfterSeconds: 120 });
    const p3 = new FakeFire("rate-limited", { retryAfterSeconds: 600 });
    ports(f, [URL_1, p1], [URL_2, p2], [URL_3, p3]);
    await start(f, 12841, "dev-a");
    await f.settle();
    expect([p1.calls.length, p2.calls.length, p3.calls.length]).toEqual([1, 1, 1]);
    for (const p of [p1, p2, p3]) p.mode = "ok";

    // 2 つめが空く（120 秒）前は、どの口も呼ばない
    await f.advance(110_000);
    await f.pump();
    expect([p1.calls.length, p2.calls.length, p3.calls.length]).toEqual([1, 1, 1]);
    // 空いたら、2 つめで起動する（1 つめ・3 つめはまだ待っている）
    await f.advance(15_000);
    await f.pump();
    expect([p1.calls.length, p2.calls.length, p3.calls.length]).toEqual([1, 2, 1]);
    expect((await attempts(12841)).at(-1)).toEqual({
      port: "login:dev-a#2",
      result: "fired",
      http_status: 200,
    });
    expect(await f.planOf(12841)).toMatchObject({ turn: "ai", run: 1 });
  });

  it("人の口がどれも使えなければ、既定の口には移らずに人待ち（起動の失敗。needs:help）にする", async () => {
    const f = await Factory.create("live");
    f.extraVars = { ...THREE };
    const [p1, p2, p3] = [
      new FakeFire("not-found"),
      new FakeFire("not-found"),
      new FakeFire("not-found"),
    ];
    ports(f, [URL_1, p1], [URL_2, p2], [URL_3, p3]);
    await start(f, 12851, "dev-a");
    await f.settle();
    expect([p1.calls.length, p2.calls.length, p3.calls.length]).toEqual([1, 1, 1]);
    expect(f.fire.calls).toHaveLength(0);
    expect(await f.planOf(12851)).toMatchObject({ phase: "human-wait", wait: "fire-failed" });
    expect(f.github.labelsOf(12851)).toContain("needs:help");
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM runs WHERE issue = 12851 AND end_kind = 'fire-failed'",
      ),
    ).toBe(1);
  });

  it("上限（FIRE_PORTS_PER_OWNER）を超えた口は使わない", async () => {
    const f = await Factory.create("live");
    f.extraVars = { ...THREE, FIRE_PORTS_PER_OWNER: "2" };
    const [p1, p2, p3] = [new FakeFire("not-found"), new FakeFire("not-found"), new FakeFire()];
    ports(f, [URL_1, p1], [URL_2, p2], [URL_3, p3]);
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await start(f, 12861, "dev-a");
      await f.settle();
      expect(p3.calls).toHaveLength(0);
      expect(await f.planOf(12861)).toMatchObject({ phase: "human-wait", wait: "fire-failed" });
      const lines = logged.mock.calls.map((c) => String(c[0]));
      expect(lines.filter((l) => l.startsWith("起動の口の設定"))).toContainEqual(
        expect.stringMatching(/3 番めの口は、上限（2）を超えるので使いません$/),
      );
      for (const l of lines) expect(l).not.toMatch(/dev-a|DEV_A|test-token|fire-3/);
    } finally {
      logged.mockRestore();
    }
  });

  it("登録の無い人は既定の口の並び（ROUTINE_FIRE_URL の後に ROUTINE_FIRE_PORTS_DEFAULT）で起動する", async () => {
    const f = await Factory.create("live");
    f.extraVars = {
      ...THREE,
      ROUTINE_FIRE_PORTS_DEFAULT: JSON.stringify([{ url: URL_X, token: "test-token-x" }]),
    };
    f.fire.mode = "rate-limited";
    const px = new FakeFire();
    ports(f, [URL_X, px]);
    await start(f, 12871, "dev-c");
    await f.settle();
    expect(f.fire.calls.map((c) => c.url)).toEqual([URL_DEFAULT]);
    expect(px.calls.map((c) => c.authorization)).toEqual(["Bearer test-token-x"]);
    expect(await attempts(12871)).toEqual([
      { port: "default", result: "rate-limited", http_status: 429 },
      { port: "default#2", result: "fired", http_status: 200 },
    ]);
  });

  it("形の合わない口は飛ばし、口の名前の番号は値の中の位置から作る", async () => {
    const f = await Factory.create("live");
    f.extraVars = {
      ROUTINE_FIRE_PORTS_DEV_A: JSON.stringify([
        { url: URL_1, token: "" },
        { url: URL_2, token: "test-token-2" },
      ]),
    };
    const [p1, p2] = [new FakeFire(), new FakeFire()];
    ports(f, [URL_1, p1], [URL_2, p2]);
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await start(f, 12881, "dev-a");
      await f.settle();
    } finally {
      logged.mockRestore();
    }
    expect(p1.calls).toHaveLength(0);
    expect(await attempts(12881)).toEqual([
      { port: "login:dev-a#2", result: "fired", http_status: 200 },
    ]);
  });
});

describe("値はあるのに使える口が無い人", () => {
  it("既定の口では起動せず、起動せずに人待ちにする（no-routine）。ほかの人は響かない", async () => {
    const f = await Factory.create("live");
    f.extraVars = {
      ...THREE,
      ROUTINE_FIRE_PORTS_DEV_B: JSON.stringify([{ url: "http://plain.invalid/fire", token: "t" }]),
    };
    const p1 = new FakeFire();
    ports(f, [URL_1, p1]);
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await start(f, 12891, "dev-b");
      await start(f, 12892, "dev-a");
      await f.settle();
    } finally {
      logged.mockRestore();
    }
    expect(f.fire.calls).toHaveLength(0);
    expect(p1.calls).toHaveLength(1);
    expect(await f.planOf(12891)).toMatchObject({ phase: "human-wait", wait: "fire-failed" });
    expect(f.github.labelsOf(12891)).toContain("needs:help");
    expect(
      await rows("SELECT result, port, detail FROM routine_fire_attempts WHERE issue = 12891"),
    ).toEqual([{ result: "fatal", port: null, detail: "no-routine" }]);
  });
});

describe("口ごとの失敗の後始末", () => {
  it("5xx で遅らせている間にその回を待たなくなったら（回が取られた）、口ごとの失敗を消し、次の口も呼ばない", async () => {
    const f = await Factory.create("live");
    f.extraVars = { ...THREE };
    const [p1, p2] = [new FakeFire("started-server-error"), new FakeFire()];
    ports(f, [URL_1, p1], [URL_2, p2]);
    const tries = () =>
      runInDurableObject(
        f.stub,
        (_instance, state) =>
          state.storage.sql
            .exec<{ n: number }>("SELECT COUNT(*) AS n FROM fire_port_tries WHERE issue = 12901")
            .one().n,
      );
    await start(f, 12901, "dev-a");
    await f.settle();
    expect(await tries()).toBe(1);
    // 1 つめで実は起動していたセッションが、回を取る
    expect((await f.claim(12901, 1, "session-from-port-1")).claimed).toBe(true);
    await f.advance(5 * 60_000);
    await f.pump();
    expect(await tries()).toBe(0);
    expect(p1.calls).toHaveLength(1);
    expect(p2.calls).toHaveLength(0);
  });
});
